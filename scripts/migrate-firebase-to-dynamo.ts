import "dotenv/config";
import { getFirebaseAdmin } from "../src/config/firebaseAdmin";
import {
  Address,
  NotificationItem,
  Order,
  Payment,
  Product,
  User,
} from "../src/models/domain";
import {
  addressKeys,
  locationConfigKeys,
  notificationKeys,
  orderKeys,
  paymentKeys,
  productKeys,
  scheduleKeys,
  userKeys,
} from "./dynamodb/legacy/dynamoKeys";
import {
  batchWriteAll,
  BatchWriteRequest,
} from "./dynamodb/legacy/baseRepository";
import { buildScheduleEntriesForOrder } from "../src/repositories/deliveryRepository";

function isFirestoreTimestampLike(
  value: unknown,
): value is { toDate: () => Date } | { _seconds: number; _nanoseconds?: number } {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.toDate === "function" ||
    (typeof candidate._seconds === "number" &&
      Object.keys(candidate).every((k) => k === "_seconds" || k === "_nanoseconds"))
  );
}

export function normalizeTimestamps<T>(value: T): T {
  if (value === null || value === undefined) return value;

  if (isFirestoreTimestampLike(value)) {
    if ("toDate" in value && typeof value.toDate === "function") {
      return value.toDate().toISOString() as unknown as T;
    }
    const ts = value as { _seconds: number; _nanoseconds?: number };
    const millis =
      ts._seconds * 1000 + Math.floor((ts._nanoseconds ?? 0) / 1e6);
    return new Date(millis).toISOString() as unknown as T;
  }

  if (value instanceof Date) {
    return value.toISOString() as unknown as T;
  }

  if (Array.isArray(value)) {
    return value.map((item) => normalizeTimestamps(item)) as unknown as T;
  }

  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item !== undefined) {
        out[key] = normalizeTimestamps(item);
      }
    }
    return out as T;
  }

  return value;
}

export function buildDynamoRequestsFromSnapshotData(input: {
  products: Product[];
  users: User[];
  addressesByUser: Record<string, Address[]>;
  notificationsByUser: Record<string, NotificationItem[]>;
  orders: Order[];
  payments: Payment[];
  hubLocation: { latitude: number; longitude: number } | null;
}): BatchWriteRequest[] {
  const itemMap = new Map<string, Record<string, unknown>>();
  const put = (item: Record<string, unknown>) => {
    itemMap.set(`${String(item.PK)}::${String(item.SK)}`, item);
  };

  for (const product of input.products) {
    const createdAt = product.createdAt || new Date().toISOString();
    put({
      ...product,
      createdAt,
      ...productKeys(product.id, createdAt),
    });
  }

  for (const user of input.users) {
    const createdAt = user.createdAt || new Date().toISOString();
    const role = user.role || "user";
    put({
      ...user,
      id: user.uid || user.id,
      uid: user.uid || user.id,
      role,
      createdAt,
      ...userKeys(user.uid || user.id, role, createdAt),
    });

    for (const address of input.addressesByUser[user.uid || user.id] ?? []) {
      put({
        ...address,
        ...addressKeys(user.uid || user.id, address.id),
      });
    }

    for (const notif of input.notificationsByUser[user.uid || user.id] ?? []) {
      const notifCreatedAt = notif.createdAt || new Date().toISOString();
      put({
        ...notif,
        userId: user.uid || user.id,
        createdAt: notifCreatedAt,
        ...notificationKeys(user.uid || user.id, notifCreatedAt, notif.id),
      });
    }
  }

  for (const order of input.orders) {
    const orderDate = order.orderDate || new Date().toISOString();
    const status = order.status || "pending";
    const normalizedOrder: Order = {
      ...order,
      orderDate,
      status,
    };

    put({
      ...normalizedOrder,
      ...orderKeys(normalizedOrder.id, normalizedOrder.userId, status, orderDate),
    });

    if (normalizedOrder.isRecurring) {
      for (const entry of buildScheduleEntriesForOrder(normalizedOrder)) {
        put({
          ...entry,
          ...scheduleKeys(entry.date, entry.slot, entry.orderId, entry.slotStatus),
        });
      }
    }
  }

  for (const payment of input.payments) {
    const createdAt = payment.createdAt || payment.paidAt || new Date().toISOString();
    put({
      ...payment,
      createdAt,
      ...paymentKeys(payment.id, payment.userId, createdAt),
    });
  }

  if (input.hubLocation) {
    put({
      mahaas: input.hubLocation,
      updatedAt: new Date().toISOString(),
      ...locationConfigKeys(),
    });
  }

  return [...itemMap.values()].map((Item) => ({ PutRequest: { Item } }));
}

async function runMigration() {
  const dryRun = process.argv.includes("--dry-run");
  console.log(
    `Starting Firestore -> DynamoDB migration (${dryRun ? "DRY RUN" : "LIVE"})...`,
  );

  const firestore = getFirebaseAdmin().firestore();

  const [productsSnap, usersSnap, ordersSnap, paymentsSnap, locationDoc] =
    await Promise.all([
      firestore.collection("Products").get(),
      firestore.collection("Users").get(),
      firestore.collection("Orders").get(),
      firestore.collection("Payments").get(),
      firestore.collection("Location").doc("global").get(),
    ]);

  const products: Product[] = productsSnap.docs.map((doc) => ({
    ...normalizeTimestamps(doc.data() as Omit<Product, "id">),
    id: doc.id,
  }));

  const users: User[] = [];
  const addressesByUser: Record<string, Address[]> = {};
  const notificationsByUser: Record<string, NotificationItem[]> = {};
  const fallbackOrdersById = new Map<string, Order>();
  const fallbackPaymentsById = new Map<string, Payment>();

  for (const userDoc of usersSnap.docs) {
    const uid = userDoc.id;
    const baseUser = normalizeTimestamps(userDoc.data() as Omit<User, "id" | "uid">);
    users.push({
      ...baseUser,
      id: uid,
      uid,
      role: baseUser.role ?? "user",
      isBlocked: Boolean(baseUser.isBlocked),
      notificationToken: baseUser.notificationToken ?? "",
      name: baseUser.name ?? "",
      email: baseUser.email ?? "",
      phoneNumber: baseUser.phoneNumber ?? "",
      photoURL: baseUser.photoURL ?? "",
    });

    const [addrSnap, notifSnap, userOrdersSnap, userPaymentsSnap] =
      await Promise.all([
        userDoc.ref.collection("addresses").get(),
        userDoc.ref.collection("notifications").get(),
        userDoc.ref.collection("orders").get(),
        userDoc.ref.collection("payments").get(),
      ]);

    addressesByUser[uid] = addrSnap.docs.map((doc) => ({
      ...normalizeTimestamps(doc.data() as Omit<Address, "id">),
      id: doc.id,
    }));

    notificationsByUser[uid] = notifSnap.docs.map((doc) => ({
      ...normalizeTimestamps(doc.data() as Omit<NotificationItem, "id" | "userId">),
      id: doc.id,
      userId: uid,
      read: doc.data()?.read === true,
      title: String(doc.data()?.title ?? "Notification"),
      body: String(doc.data()?.body ?? ""),
      type: String(doc.data()?.type ?? ""),
      createdAt:
        normalizeTimestamps(doc.data()?.createdAt) ?? new Date().toISOString(),
    }));

    for (const orderDoc of userOrdersSnap.docs) {
      fallbackOrdersById.set(orderDoc.id, {
        ...normalizeTimestamps(orderDoc.data() as Omit<Order, "id">),
        id: orderDoc.id,
      });
    }

    for (const paymentDoc of userPaymentsSnap.docs) {
      fallbackPaymentsById.set(paymentDoc.id, {
        ...normalizeTimestamps(paymentDoc.data() as Omit<Payment, "id">),
        id: paymentDoc.id,
      });
    }
  }

  for (const orderDoc of ordersSnap.docs) {
    fallbackOrdersById.set(orderDoc.id, {
      ...normalizeTimestamps(orderDoc.data() as Omit<Order, "id">),
      id: orderDoc.id,
    });
  }

  for (const paymentDoc of paymentsSnap.docs) {
    fallbackPaymentsById.set(paymentDoc.id, {
      ...normalizeTimestamps(paymentDoc.data() as Omit<Payment, "id">),
      id: paymentDoc.id,
    });
  }

  const orders = [...fallbackOrdersById.values()];
  const payments = [...fallbackPaymentsById.values()];
  const rawHub = locationDoc.exists ? locationDoc.data()?.mahaas : null;
  const hubLocation =
    rawHub &&
    Number.isFinite(Number(rawHub.latitude)) &&
    Number.isFinite(Number(rawHub.longitude))
      ? {
          latitude: Number(rawHub.latitude),
          longitude: Number(rawHub.longitude),
        }
      : null;

  const requests = buildDynamoRequestsFromSnapshotData({
    products,
    users,
    addressesByUser,
    notificationsByUser,
    orders,
    payments,
    hubLocation,
  });

  const totalAddresses = Object.values(addressesByUser).reduce(
    (sum, list) => sum + list.length,
    0,
  );
  const totalNotifications = Object.values(notificationsByUser).reduce(
    (sum, list) => sum + list.length,
    0,
  );

  console.log("Migration Summary:", {
    products: products.length,
    users: users.length,
    addresses: totalAddresses,
    notifications: totalNotifications,
    orders: orders.length,
    payments: payments.length,
    hubLocation: Boolean(hubLocation),
    totalDynamoItems: requests.length,
  });

  if (dryRun) {
    console.log("Dry run complete. No items were written to DynamoDB.");
    return;
  }

  await batchWriteAll(requests);
  console.log(`Successfully wrote ${requests.length} items to DynamoDB.`);
}

if (require.main === module) {
  runMigration().catch((error) => {
    console.error("Migration failed:", error);
    process.exit(1);
  });
}
