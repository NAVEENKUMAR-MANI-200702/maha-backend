import {
  DeleteTableCommand,
  DynamoDBClient,
  ResourceNotFoundException,
} from "@aws-sdk/client-dynamodb";
import dayjs from "dayjs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { assertLocalTarget } from "../../scripts/local/localEnv";
import { createLocalTable } from "../../scripts/local/table";
import { env } from "../../src/config/env";
import { Address, Order, Product } from "../../src/models/domain";
import { configRepository } from "../../src/repositories/configRepository";
import { deliveryRepository } from "../../src/repositories/deliveryRepository";
import { orderRepository } from "../../src/repositories/orderRepository";
import { paymentRepository } from "../../src/repositories/paymentRepository";
import { productRepository } from "../../src/repositories/productRepository";
import { addressService } from "../../src/services/addressService";
import { configService } from "../../src/services/configService";
import { deliveryService } from "../../src/services/deliveryService";
import { orderService } from "../../src/services/orderService";
import { paymentService } from "../../src/services/paymentService";
import { userService } from "../../src/services/userService";
import { ADDRESS_DECLINED_MESSAGE } from "../../src/utils/pricing";

// slice1.local.ts drops maha-localTestDb when it finishes and vitest runs the files in
// parallel, so this file uses its own table. Runs before src/ is imported.
vi.hoisted(() => {
  process.env.DYNAMODB_TABLE_NAME = "maha-localSlice2TestDb";
});

const client = new DynamoDBClient({
  region: env.AWS_REGION,
  endpoint: env.DYNAMODB_ENDPOINT,
});

async function dropTable() {
  try {
    await client.send(new DeleteTableCommand({ TableName: env.DYNAMODB_TABLE_NAME }));
  } catch (error) {
    if (!(error instanceof ResourceNotFoundException)) throw error;
  }
}

// ---- helpers -------------------------------------------------------------

/** "D+n": the date n days from today, as the app and the API write it. */
const day = (n: number) => dayjs().add(n, "day").format("YYYY-MM-DD");
const dayStartMs = (n: number) => dayjs().add(n, "day").startOf("day").valueOf();
const dateOf = (ms: number | null | undefined) =>
  ms === null || ms === undefined ? null : dayjs(ms).format("YYYY-MM-DD");

/** Subscription length: from D+1 to the end of that month, but at least 4 days so D+1..D+3 always exist. */
const SUB_DAYS = Math.max(dayjs().add(1, "day").endOf("month").diff(dayjs().add(1, "day").startOf("day"), "day") + 1, 4);

const addressInput = {
  customName: "Home",
  contactName: "Test",
  phoneNumber: "9999999999",
  houseNumber: "1",
  locality: "Main Road",
  landmark: "Near park",
  city: "Chennai",
  country: "India",
  state: "TN",
  postalCode: "600001",
  latitude: "13.0827",
  longitude: "80.2707",
  addressType: "Home" as const,
};

const profile = (uid: string) => ({
  uid,
  email: `${uid}@example.com`,
  name: `Name ${uid}`,
  phoneNumber: "",
  photoURL: "",
});

let counter = 0;
async function newUser(prefix: string) {
  const uid = `${prefix}-${++counter}`;
  await userService.bootstrapOrGetMe(profile(uid));
  return uid;
}

async function addAddr(uid: string, setAsDefault = false, overrides: Partial<typeof addressInput> = {}) {
  const user = await addressService.addAddress(uid, { ...addressInput, ...overrides }, setAsDefault);
  return user!.addresses!;
}

async function getAddr(uid: string, id: string): Promise<Address> {
  const user = await userService.getMe(uid);
  return user.addresses!.find((a) => a.id === id)!;
}

async function approve(uid: string, addressId: string, orderIds: string[] = []) {
  return addressService.reviewAddressApproval({
    userId: uid,
    addressId,
    isApproved: "approved",
    orderIds,
  });
}

function oneTimePayload(uid: string, address: Address, price = 90, qty = 2) {
  const total = price * qty;
  return {
    orderItems: [
      {
        productId: "local-paneer",
        quantityKey: "200 g",
        quantity: qty,
        price,
        totalPrice: total,
      },
    ],
    totalPrice: total,
    activationDate: null,
    address,
    paymentDetails: { userId: uid, amount: total, method: "cod" as const, success: false },
  };
}

function subscriptionPayload(uid: string, address: Address, days = SUB_DAYS) {
  const total = 30 * days;
  return {
    orderItems: [
      {
        productId: "local-milk",
        quantityKey: "500 ml",
        quantity: "500 ml",
        price: 30,
        totalPrice: total,
      },
    ],
    pricingSnapshot: { distanceKm: 1, quantityPrices: { "500 ml": 30, "1 litre": 58 } },
    totalPrice: total,
    recurrenceType: "custom" as const,
    quantity: "500 ml",
    routineType: "morning" as const,
    activationDate: dayStartMs(1),
    endDate: dayStartMs(days),
    durationDays: days,
    address,
    paymentDetails: { userId: uid, amount: total, method: "cod" as const, success: false },
  };
}

/** A user with an approved address and an in-progress subscription starting D+1. */
async function approvedSubscription(prefix: string) {
  const uid = await newUser(prefix);
  const [a] = await addAddr(uid);
  await approve(uid, a.id);
  const address = await getAddr(uid, a.id);
  const order = await orderService.placeRecurringOrder(uid, subscriptionPayload(uid, address));
  return { uid, address, order };
}

async function reload(orderId: string): Promise<Order> {
  return (await orderRepository.getById(orderId))!;
}

async function paymentAmount(order: Order) {
  return (await paymentRepository.getById(order.paymentId))!.amount;
}

const rowsFor = async (orderId: string) =>
  (await deliveryRepository.listByOrderId(orderId)).sort((x, y) => x.date.localeCompare(y.date));

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (e) => e as { statusCode?: number; code?: string; message: string },
  );

// ---- tests ---------------------------------------------------------------

describe("slice 2 on a real DynamoDB engine", () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");

  beforeAll(async () => {
    assertLocalTarget(env.DYNAMODB_ENDPOINT, env.DYNAMODB_TABLE_NAME);
    expect(env.DYNAMODB_TABLE_NAME).toBe("maha-localSlice2TestDb");
    await dropTable();
    await createLocalTable(client, env.DYNAMODB_TABLE_NAME);

    await configRepository.setHubLocation({ latitude: 13.0827, longitude: 80.2707 });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const base = { createdAt, updatedAt: createdAt, mainImage: "https://example.com/p.png" };
    const products: Product[] = [
      {
        ...base,
        id: "local-milk",
        name: "Local Test Milk",
        description: "LOCAL-ONLY",
        isRecurringOrder: true,
        price: 30,
        originalPrice: 35,
        quantities: {
          "500 ml": { distancePricing: [{ minKm: 0, maxKm: null, price: 30 }] },
          "1 litre": { distancePricing: [{ minKm: 0, maxKm: null, price: 58 }] },
        },
      },
      {
        ...base,
        id: "local-paneer",
        name: "Local Test Paneer",
        description: "LOCAL-ONLY",
        isRecurringOrder: false,
        price: 90,
        originalPrice: 100,
        quantities: { "200 g": { distancePricing: [{ minKm: 0, maxKm: null, price: 90 }] } },
      },
    ];
    for (const product of products) await productRepository.create(product);
  });

  afterEach(() => {
    // Test users have no notification token, so no push may ever be attempted.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  afterAll(async () => {
    fetchSpy.mockRestore();
    await dropTable();
  });

  // ---- addresses ----

  it("A1: the first address is pending and default; later ones are not; setDefault moves it", async () => {
    const uid = await newUser("a1");
    const forged = { ...addressInput, isApproved: "approved" } as typeof addressInput;
    const first = (await addressService.addAddress(uid, forged, false))!.addresses!;
    expect(first).toHaveLength(1);
    expect(first[0].isApproved).toBe("pending");
    expect(first[0].isDefault).toBe(true);

    const second = await addAddr(uid, false, { customName: "Work" });
    expect(second).toHaveLength(2);
    const work = second.find((a) => a.customName === "Work")!;
    const home = second.find((a) => a.customName === "Home")!;
    expect(work.isDefault).toBe(false);
    expect(home.isDefault).toBe(true);

    const moved = (await addressService.setDefaultAddress(uid, work.id))!.addresses!;
    expect(moved.find((a) => a.id === work.id)!.isDefault).toBe(true);
    expect(moved.find((a) => a.id === home.id)!.isDefault).toBe(false);
  });

  it("A2: editing an approved address makes it pending again and changes updatedAt", async () => {
    const uid = await newUser("a2");
    const [a] = await addAddr(uid);
    await approve(uid, a.id);
    const approved = await getAddr(uid, a.id);
    expect(approved.isApproved).toBe("approved");

    await new Promise((resolve) => setTimeout(resolve, 10));
    await addressService.editAddress(uid, a.id, { landmark: "New landmark" });
    const edited = await getAddr(uid, a.id);
    expect(edited.landmark).toBe("New landmark");
    expect(edited.isApproved).toBe("pending");
    expect(edited.updatedAt).not.toBe(approved.updatedAt);
  });

  it("A3: deleting the default address makes the other one default", async () => {
    const uid = await newUser("a3");
    const [first] = await addAddr(uid);
    const both = await addAddr(uid, false, { customName: "Work" });
    const other = both.find((a) => a.id !== first.id)!;
    expect(first.isDefault).toBe(true);

    const after = (await addressService.deleteAddress(uid, first.id))!.addresses!;
    expect(after.map((a) => a.id)).toEqual([other.id]);
    expect(after[0].isDefault).toBe(true);
  });

  it("A4: approving the address activates its pending one-time order and subscription", async () => {
    const uid = await newUser("a4");
    const [a] = await addAddr(uid);
    const pendingAddress = await getAddr(uid, a.id);

    const oneTime = await orderService.placeOneTimeOrder(uid, oneTimePayload(uid, pendingAddress));
    const sub = await orderService.placeRecurringOrder(uid, subscriptionPayload(uid, pendingAddress));
    expect(oneTime.status).toBe("pending");
    expect(sub.status).toBe("pending");

    const pending = (await orderService.listPendingApprovals()).filter((o) => o.userId === uid);
    expect(pending.map((o) => o.id).sort()).toEqual([oneTime.id, sub.id].sort());

    const result = await approve(uid, a.id, [oneTime.id, sub.id]);
    expect(result.processedOrderIds.sort()).toEqual([oneTime.id, sub.id].sort());

    const oneTimeAfter = await reload(oneTime.id);
    const subAfter = await reload(sub.id);
    expect(oneTimeAfter.status).toBe("in-progress");
    expect(subAfter.status).toBe("in-progress");
    expect(dateOf(oneTimeAfter.activationDate)).toBe(day(0));
    expect(dateOf(subAfter.activationDate)).toBe(day(1));
    expect(oneTimeAfter.address.isApproved).toBe("approved");

    const rows = await rowsFor(sub.id);
    expect(rows.length).toBe(SUB_DAYS);
    expect(rows.every((r) => r.addressIsApproved === "approved")).toBe(true);
    expect(rows.every((r) => r.orderStatus === "in-progress")).toBe(true);

    expect((await orderService.listPendingApprovals()).filter((o) => o.userId === uid)).toEqual([]);

    const second = await failure(approve(uid, a.id, [oneTime.id]));
    expect(second?.statusCode).toBe(409);
    expect(second?.code).toBe("ALREADY_REVIEWED");
  });

  it("A5: declining cancels the pending order; a new order with the declined address is refused", async () => {
    const uid = await newUser("a5");
    const [a] = await addAddr(uid);
    const pendingAddress = await getAddr(uid, a.id);
    const order = await orderService.placeOneTimeOrder(uid, oneTimePayload(uid, pendingAddress));

    await addressService.reviewAddressApproval({
      userId: uid,
      addressId: a.id,
      isApproved: "declined",
      orderIds: [order.id],
    });

    const after = await reload(order.id);
    expect(after.status).toBe("cancelled");
    expect(after.cancellationReason).toBe(ADDRESS_DECLINED_MESSAGE);
    expect(after.address.isApproved).toBe("declined");

    const declined = await getAddr(uid, a.id);
    const refused = await failure(orderService.placeOneTimeOrder(uid, oneTimePayload(uid, declined)));
    expect(refused?.statusCode).toBe(400);
    expect(refused?.code).toBe("ADDRESS_DECLINED");
  });

  // ---- orders ----

  it("O1: a one-time order and its payment are both stored with amount 180", async () => {
    const uid = await newUser("o1");
    const [a] = await addAddr(uid);
    const order = await orderService.placeOneTimeOrder(uid, oneTimePayload(uid, await getAddr(uid, a.id)));

    const stored = await reload(order.id);
    expect(stored.totalPrice).toBe(180);
    expect(stored.status).toBe("pending");
    const payment = await paymentRepository.getById(order.paymentId);
    expect(payment?.amount).toBe(180);
    expect(payment?.success).toBe(false);
    expect((await orderService.listAllOrdersForUser(uid)).map((o) => o.id)).toEqual([order.id]);
  });

  it("O2: a subscription from D+1 has one 500 ml morning slot per day, priced 30", async () => {
    const { order } = await approvedSubscription("o2");
    const stored = await reload(order.id);

    const dates = Object.keys(stored.deliveryDates ?? {}).sort();
    expect(dates).toHaveLength(SUB_DAYS);
    expect(dates[0]).toBe(day(1));
    for (const date of dates) {
      expect(stored.deliveryDates![date]).toEqual({ morning: 500 });
      expect(stored.deliveryStatus![date].morning).toMatchObject({
        status: "pending",
        quantity: 500,
        unitPrice: 30,
      });
    }
    expect(stored.totalPrice).toBe(30 * SUB_DAYS);
    expect(await paymentAmount(stored)).toBe(30 * SUB_DAYS);
    expect(await rowsFor(order.id)).toHaveLength(SUB_DAYS);
  });

  it("O3: skip D+1 morning lowers total and payment by 30; skipping twice changes nothing; restore undoes it", async () => {
    const { uid, order } = await approvedSubscription("o3");
    const params = {
      orderId: order.id,
      requesterUid: uid,
      requesterRole: "user" as const,
      routineType: "morning" as const,
      selectedDate: day(1),
    };

    const skipped = await orderService.skipDeliverySlot(params);
    expect(skipped.changed).toBe(true);
    const afterSkip = await reload(order.id);
    expect(afterSkip.deliveryDates![day(1)].morning).toBe(0);
    expect(afterSkip.deliveryStatus![day(1)].morning?.status).toBe("skipped");
    expect(afterSkip.totalPrice).toBe(30 * SUB_DAYS - 30);
    expect(await paymentAmount(afterSkip)).toBe(30 * SUB_DAYS - 30);
    const skipRow = (await rowsFor(order.id)).find((r) => r.date === day(1))!;
    expect(skipRow.slotStatus).toBe("skipped");

    const again = await orderService.skipDeliverySlot(params);
    expect(again.changed).toBe(false);
    expect((await reload(order.id)).totalPrice).toBe(30 * SUB_DAYS - 30);

    const restored = await orderService.restoreDeliverySlot(params);
    expect(restored.changed).toBe(true);
    const afterRestore = await reload(order.id);
    expect(afterRestore.deliveryDates![day(1)].morning).toBe(500);
    expect(afterRestore.deliveryStatus![day(1)].morning?.status).toBe("pending");
    expect(afterRestore.totalPrice).toBe(30 * SUB_DAYS);
    expect(await paymentAmount(afterRestore)).toBe(30 * SUB_DAYS);
    const restoreRow = (await rowsFor(order.id)).find((r) => r.date === day(1))!;
    expect(restoreRow.slotStatus).toBe("pending");
  });

  it("O4: changing D+2 to 1 litre prices it at 58 from the order's snapshot", async () => {
    const { uid, order } = await approvedSubscription("o4");
    await orderService.updateOrderQuantity({
      orderId: order.id,
      requesterUid: uid,
      requesterRole: "user",
      selectedSlotModify: "morning",
      selectedDateModify: day(2),
      newQuantity: "1 litre",
    });

    const stored = await reload(order.id);
    expect(stored.deliveryDates![day(2)].morning).toBe(1000);
    expect(stored.deliveryStatus![day(2)].morning).toMatchObject({
      quantity: 1000,
      unitPrice: 58,
      quantityKey: "1 litre",
    });
    expect(stored.totalPrice).toBe(30 * SUB_DAYS + 28);
    expect(await paymentAmount(stored)).toBe(30 * SUB_DAYS + 28);
    expect(stored.deliveryDates![day(1)].morning).toBe(500);
  });

  it("N1: a size with a base and a highest price is priced by distance and the order stores the split", async () => {
    const createdAt = "2026-01-01T00:00:00.000Z";
    await productRepository.create({
      id: "local-rule-milk",
      name: "Local Rule Milk",
      description: "LOCAL-ONLY",
      mainImage: "https://example.com/p.png",
      createdAt,
      updatedAt: createdAt,
      isRecurringOrder: true,
      price: 60,
      originalPrice: 65,
      quantities: { "1 litre": { basePrice: 60, highestPrice: 65, distancePricing: [] } },
    });
    // The service keeps what a point-only update does not send.
    await configRepository.setHubLocation({
      latitude: 13.0827,
      longitude: 80.2707,
      name: "Local shop",
      highestPriceKm: 15,
    });
    try {
      await configService.setHubLocation({ latitude: 13.0827, longitude: 80.2707 });
      expect(await configRepository.getHubLocation()).toEqual({
        latitude: 13.0827,
        longitude: 80.2707,
        name: "Local shop",
        highestPriceKm: 15,
      });

      const uid = await newUser("n1");
      // 0.044 degrees north: about 4.9 km, so the litre costs 62.
      const [a] = await addAddr(uid, false, { latitude: "13.1267" });
      await approve(uid, a.id);
      const address = await getAddr(uid, a.id);
      const days = 3;
      const order = await orderService.placeRecurringOrder(uid, {
        orderItems: [
          { productId: "local-rule-milk", quantityKey: "1 litre", quantity: "1 litre", price: 62, totalPrice: 62 * days },
        ],
        totalPrice: 62 * days,
        recurrenceType: "custom" as const,
        quantity: "1 litre",
        routineType: "morning" as const,
        activationDate: dayStartMs(1),
        endDate: dayStartMs(days),
        durationDays: days,
        address,
        paymentDetails: { userId: uid, amount: 62 * days, method: "cod" as const, success: false },
      });

      const stored = await reload(order.id);
      expect(stored.orderItems[0]).toMatchObject({ price: 62, basePrice: 60 });
      expect(stored.totalPrice).toBe(62 * days);
      expect(await paymentAmount(stored)).toBe(62 * days);
      expect(stored.pricingSnapshot).toMatchObject({
        quantityPrices: { "1 litre": 62 },
        basePrices: { "1 litre": 60 },
        highestPriceKm: 15,
        center: { latitude: 13.0827, longitude: 80.2707, name: "Local shop" },
      });
      expect(stored.pricingSnapshot!.distanceKm!).toBeGreaterThan(4.8);
      expect(stored.pricingSnapshot!.distanceKm!).toBeLessThan(5);
    } finally {
      await configRepository.setHubLocation({ latitude: 13.0827, longitude: 80.2707 });
    }
  });

  it("O5: cancelling marks the order and its schedule rows cancelled and removes it from the agent list", async () => {
    const { uid, order } = await approvedSubscription("o5");
    const listed = (date: string) =>
      deliveryService
        .listDeliveries({ date, slot: "morning", status: "all", limit: 30 })
        .then((r) => r.items.map((o) => o.id));
    expect(await listed(day(3))).toContain(order.id);

    const cancelled = await orderService.cancelOrderCompletely({
      orderId: order.id,
      requesterUid: uid,
      requesterRole: "user",
    });
    expect(cancelled.status).toBe("cancelled");
    expect((await reload(order.id)).status).toBe("cancelled");

    const rows = await rowsFor(order.id);
    expect(rows).toHaveLength(SUB_DAYS);
    expect(rows.every((r) => r.orderStatus === "cancelled")).toBe(true);
    expect(await listed(day(3))).not.toContain(order.id);
  });

  // ---- deliveries and payments ----

  it("D1: an agent marks D+1 morning delivered; the order stays in progress; a repeat is a conflict", async () => {
    const { order } = await approvedSubscription("d1");
    const call = () =>
      deliveryService.updateDeliveryBatch({
        orderIds: [order.id],
        date: day(1),
        slot: "morning",
        outcome: "delivered",
        agentId: "agent-1",
        agentName: "Agent One",
      });

    const first = await call();
    expect(first.updatedIds).toEqual([order.id]);
    expect(first.conflictIds).toEqual([]);

    const stored = await reload(order.id);
    expect(stored.deliveryStatus![day(1)].morning).toMatchObject({
      status: "delivered",
      deliveredBy: "Agent One",
    });
    expect(stored.deliveredPrice).toBe(30);
    expect(stored.deliveredQuantity).toBe(500);
    expect(stored.status).toBe("in-progress");
    const row = (await rowsFor(order.id)).find((r) => r.date === day(1))!;
    expect(row.slotStatus).toBe("delivered");

    const second = await call();
    expect(second.updatedIds).toEqual([]);
    expect(second.conflictIds).toEqual([order.id]);
  });

  it("D2: a one-time order never appears in the delivery list (known gap G12)", async () => {
    const uid = await newUser("d2");
    const [a] = await addAddr(uid);
    await approve(uid, a.id);
    const order = await orderService.placeOneTimeOrder(uid, oneTimePayload(uid, await getAddr(uid, a.id)));
    expect((await reload(order.id)).status).toBe("in-progress");

    expect(await rowsFor(order.id)).toEqual([]);
    for (const date of [day(0), day(1)]) {
      for (const slot of ["morning", "evening"] as const) {
        const listed = await deliveryService.listDeliveries({ date, slot, status: "all", limit: 30 });
        expect(listed.items.map((o) => o.id)).not.toContain(order.id);
      }
    }
  });

  it("P1: marking a subscription paid after one delivery records the delivered value", async () => {
    const { uid, order } = await approvedSubscription("p1");
    await deliveryService.updateDeliveryBatch({
      orderIds: [order.id],
      date: day(1),
      slot: "morning",
      outcome: "delivered",
      agentId: "agent-1",
      agentName: "Agent One",
    });

    const result = await paymentService.updatePaymentStatus({
      orderId: order.id,
      userId: uid,
      paymentId: order.paymentId,
      undo: false,
    });
    expect(result.payment.success).toBe(true);
    expect(result.payment.paidAt).not.toBeNull();

    const payment = (await paymentRepository.getById(order.paymentId))!;
    const stored = await reload(order.id);
    expect(payment.success).toBe(true);
    expect(payment.paidAt).not.toBeNull();
    expect(payment.amount).toBe(30);
    expect(stored.deliveredPrice).toBe(30);
    expect(stored.paymentDetails).toMatchObject({
      id: payment.id,
      userId: payment.userId,
      amount: payment.amount,
      success: payment.success,
      paidAt: payment.paidAt,
      method: payment.method,
    });
  });

  it("P2: undoing a payment marks it unpaid; a second undo is a conflict", async () => {
    const { uid, order } = await approvedSubscription("p2");
    const params = { orderId: order.id, userId: uid, paymentId: order.paymentId };
    await paymentService.updatePaymentStatus({ ...params, undo: false });
    await paymentService.updatePaymentStatus({ ...params, undo: true });

    const payment = (await paymentRepository.getById(order.paymentId))!;
    expect(payment.success).toBe(false);
    expect(payment.paidAt).toBeNull();
    expect((await reload(order.id)).paymentDetails?.success).toBe(false);

    const conflict = await failure(paymentService.updatePaymentStatus({ ...params, undo: true }));
    expect(conflict?.statusCode).toBe(409);
    expect(conflict?.code).toBe("PAYMENT_CONFLICT");
  });

  // ---- order trust (S1): the server reads address, approval and prices from the database ----

  it("G1 fixed: a snapshot that says approved for a stored pending address gives a pending order", async () => {
    const uid = await newUser("k1");
    const [a] = await addAddr(uid);
    const stored = await getAddr(uid, a.id);
    expect(stored.isApproved).toBe("pending");

    const order = await orderService.placeOneTimeOrder(
      uid,
      oneTimePayload(uid, { ...stored, isApproved: "approved" }),
    );
    expect(order.status).toBe("pending");
    expect(order.address.isApproved).toBe("pending");
    expect((await reload(order.id)).status).toBe("pending");
    expect((await getAddr(uid, a.id)).isApproved).toBe("pending");
  });

  it("G1 fixed: a stale pending snapshot for an approved address gives an in-progress order", async () => {
    const uid = await newUser("k2");
    const [a] = await addAddr(uid);
    const stalePending = await getAddr(uid, a.id);
    await approve(uid, a.id);

    const order = await orderService.placeOneTimeOrder(uid, oneTimePayload(uid, stalePending));
    expect(order.status).toBe("in-progress");
    expect(order.address.isApproved).toBe("approved");
    expect((await reload(order.id)).status).toBe("in-progress");
  });

  it("G2 fixed: an item price of 1 is refused with 409 PRICE_CHANGED and nothing is saved", async () => {
    const uid = await newUser("k3");
    const [a] = await addAddr(uid);
    const refused = await failure(
      orderService.placeOneTimeOrder(uid, oneTimePayload(uid, await getAddr(uid, a.id), 1, 1)),
    );
    expect(refused?.statusCode).toBe(409);
    expect(refused?.code).toBe("PRICE_CHANGED");
    expect(await orderService.listAllOrdersForUser(uid)).toEqual([]);
  });

  // ---- known gaps: these pass on today's (wrong) behaviour so a later fix flips them ----

  it("KNOWN GAP G3: the same payload twice gives two orders", async () => {
    const uid = await newUser("k4");
    const [a] = await addAddr(uid);
    const payload = oneTimePayload(uid, await getAddr(uid, a.id));
    const one = await orderService.placeOneTimeOrder(uid, payload);
    const two = await orderService.placeOneTimeOrder(uid, payload);
    expect(one.id).not.toBe(two.id);
    expect(await orderService.listAllOrdersForUser(uid)).toHaveLength(2);
  });

  it("G4 fixed (plan v6, D24): a skip after paid is refused with 409 ORDER_PAID and the payment stays as it was", async () => {
    const { uid, order } = await approvedSubscription("k5");
    await paymentService.updatePaymentStatus({
      orderId: order.id,
      userId: uid,
      paymentId: order.paymentId,
      undo: false,
    });
    const refused = await failure(
      orderService.skipDeliverySlot({
        orderId: order.id,
        requesterUid: uid,
        requesterRole: "user",
        routineType: "morning",
        selectedDate: day(1),
      }),
    );
    expect(refused?.statusCode).toBe(409);
    expect(refused?.code).toBe("ORDER_PAID");

    const payment = (await paymentRepository.getById(order.paymentId))!;
    expect(payment.success).toBe(true);
    expect(payment.amount).toBe(30 * SUB_DAYS);
    expect((await reload(order.id)).deliveryStatus![day(1)].morning?.status).toBe("pending");
  });

  it("KNOWN GAP G10: cancelling a cancelled order succeeds again", async () => {
    const { uid, order } = await approvedSubscription("k6");
    const params = { orderId: order.id, requesterUid: uid, requesterRole: "user" as const };
    const first = await orderService.cancelOrderCompletely(params);
    const second = await orderService.cancelOrderCompletely(params);
    expect(first.status).toBe("cancelled");
    expect(second.status).toBe("cancelled");
    expect(second.cancelledAt).not.toBeNull();
  });
});
