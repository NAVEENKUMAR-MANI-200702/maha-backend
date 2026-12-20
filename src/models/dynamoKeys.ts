import {
  AddressApprovalStatus,
  DeliverySlot,
  OrderStatus,
  SlotDeliveryStatus,
  UserRole,
} from "./domain";

export const ENTITY_TYPES = {
  USER: "USER",
  ADDRESS: "ADDRESS",
  NOTIFICATION: "NOTIFICATION",
  PRODUCT: "PRODUCT",
  ORDER: "ORDER",
  ORDER_CHANGE: "ORDER_CHANGE",
  DELIVERY_SLOT: "DELIVERY_SLOT",
  PAYMENT: "PAYMENT",
  LOCATION_CONFIG: "LOCATION_CONFIG",
  COVERAGE_CONFIG: "COVERAGE_CONFIG",
} as const;

export const userKeys = (uid: string, role: UserRole, createdAt: string) => ({
  PK: `USER#${uid}`,
  SK: "PROFILE",
  GSI1PK: "ENTITY#USER",
  GSI1SK: `${createdAt}#${uid}`,
  GSI2PK: `ROLE#${role}`,
  GSI2SK: `USER#${uid}`,
  entityType: ENTITY_TYPES.USER,
});

// addressKey: only PK + SK, for use as a DynamoDB Key (Get/Update/Delete).
// addressKeys: key plus entityType, for the stored Item (Put).
export const addressKey = (uid: string, addressId: string) => ({
  PK: `USER#${uid}`,
  SK: `ADDRESS#${addressId}`,
});

export const addressKeys = (uid: string, addressId: string) => ({
  ...addressKey(uid, addressId),
  entityType: ENTITY_TYPES.ADDRESS,
});

export const notificationKeys = (
  uid: string,
  createdAt: string,
  notifId: string,
) => ({
  PK: `USER#${uid}`,
  SK: `NOTIF#${createdAt}#${notifId}`,
  entityType: ENTITY_TYPES.NOTIFICATION,
});

export const productKeys = (productId: string, createdAt: string) => ({
  PK: `PRODUCT#${productId}`,
  SK: "METADATA",
  GSI1PK: "ENTITY#PRODUCT",
  GSI1SK: `${createdAt}#${productId}`,
  entityType: ENTITY_TYPES.PRODUCT,
});

export const orderKeys = (
  orderId: string,
  userId: string,
  status: OrderStatus,
  orderDate: string,
) => ({
  PK: `ORDER#${orderId}`,
  SK: "METADATA",
  GSI1PK: `USER_ORDERS#${userId}`,
  GSI1SK: `${orderDate}#${orderId}`,
  GSI2PK: `ORDER_STATUS#${status}`,
  GSI2SK: `${orderDate}#${orderId}`,
  GSI3PK: "ENTITY#ORDER",
  GSI3SK: `${orderDate}#${orderId}`,
  entityType: ENTITY_TYPES.ORDER,
});

// A change record lives under its order but has no index keys, so order lists
// (which read METADATA records through GSI1-GSI3) never return it.
export const CHANGE_SK_PREFIX = "CHANGE#";

export const changeKey = (orderId: string, requestId: string) => ({
  PK: `ORDER#${orderId}`,
  SK: `${CHANGE_SK_PREFIX}${requestId}`,
});

export const changeKeys = (orderId: string, requestId: string) => ({
  ...changeKey(orderId, requestId),
  entityType: ENTITY_TYPES.ORDER_CHANGE,
});

export const scheduleKeys = (
  date: string,
  slot: DeliverySlot,
  orderId: string,
  slotStatus: SlotDeliveryStatus,
) => ({
  PK: `SCHEDULE#${date}#${slot}`,
  SK: `ORDER#${orderId}`,
  GSI1PK: `SCHEDULE_STATUS#${date}#${slot}#${slotStatus}`,
  GSI1SK: `ORDER#${orderId}`,
  GSI2PK: `ORDER_SCHEDULES#${orderId}`,
  GSI2SK: `${date}#${slot}`,
  entityType: ENTITY_TYPES.DELIVERY_SLOT,
});

export const paymentKeys = (
  paymentId: string,
  userId: string,
  createdAt: string,
) => ({
  PK: `PAYMENT#${paymentId}`,
  SK: "METADATA",
  GSI1PK: `USER_PAYMENTS#${userId}`,
  GSI1SK: `${createdAt}#${paymentId}`,
  GSI3PK: "ENTITY#PAYMENT",
  GSI3SK: `${createdAt}#${paymentId}`,
  entityType: ENTITY_TYPES.PAYMENT,
});

export const locationConfigKeys = () => ({
  PK: "CONFIG#LOCATION",
  SK: "GLOBAL",
  entityType: ENTITY_TYPES.LOCATION_CONFIG,
});

export const coverageConfigKeys = () => ({
  PK: "CONFIG#COVERAGE",
  SK: "GLOBAL",
  entityType: ENTITY_TYPES.COVERAGE_CONFIG,
});

const INTERNAL_KEYS = new Set([
  "PK",
  "SK",
  "GSI1PK",
  "GSI1SK",
  "GSI2PK",
  "GSI2SK",
  "GSI3PK",
  "GSI3SK",
  "entityType",
]);

export function stripDynamoKeys<T>(item: Record<string, unknown>): T {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item)) {
    if (!INTERNAL_KEYS.has(key)) {
      clean[key] = value;
    }
  }
  return clean as T;
}

export function isEligibleScheduleRecord(record: {
  addressIsApproved?: AddressApprovalStatus;
  orderStatus?: OrderStatus;
  slotStatus?: SlotDeliveryStatus;
}) {
  return (
    record.addressIsApproved === "approved" &&
    record.orderStatus !== "cancelled" &&
    record.orderStatus !== "pending"
  );
}
