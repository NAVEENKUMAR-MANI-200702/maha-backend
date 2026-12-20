export type UserRole = "user" | "admin" | "delivery-agent";
export type AddressType = "Home" | "Work" | "Other";
export type AddressApprovalStatus = "pending" | "approved" | "declined";
export type RoutineType = "morning" | "evening" | "both";
export type DeliverySlot = "morning" | "evening";
export type RecurrenceType = "none" | "custom" | `${number}days`;
export type OrderStatus = "pending" | "in-progress" | "delivered" | "cancelled";
export type PaymentType = "card" | "upi" | "cod";
export type SlotDeliveryStatus = "pending" | "not_activated" | "delivered" | "skipped";
export type DeliveryOutcome = SlotDeliveryStatus;

export interface DistancePricingRow {
  minKm: number | null;
  maxKm: number | null;
  price: number;
}

export interface QuantityPricing {
  maxDistanceKm?: number | null;
  // Both or neither. With both, the distance rule is used instead of the km ranges.
  basePrice?: number;
  highestPrice?: number;
  distancePricing: DistancePricingRow[];
}

export interface Product {
  id: string;
  name: string;
  mainImage: string;
  quantities: Record<string, QuantityPricing>;
  additionalImages?: string[];
  price: number;
  originalPrice: number;
  discount?: string;
  description: string;
  highlightText?: string;
  isRecurringOrder: boolean;
  isOutOfStock?: boolean;
  createdAt: string;
  updatedAt?: string | null;
  deletedAt?: string | null;
}

export interface Address {
  id: string;
  customName: string;
  contactName: string;
  phoneNumber: string;
  houseNumber: string;
  locality: string;
  landmark?: string;
  city: string;
  country: string;
  state: string;
  postalCode: string;
  latitude?: string;
  longitude?: string;
  addressType: AddressType;
  isDefault?: boolean;
  isApproved?: AddressApprovalStatus;
  createdAt?: string;
  updatedAt?: string | null;
}

export interface User {
  id: string;
  uid: string;
  name: string;
  email: string;
  notificationToken: string;
  role: UserRole;
  phoneNumber: string;
  photoURL: string;
  isBlocked: boolean;
  notificationsEnabled?: boolean;
  Version?: string;
  createdAt?: string;
  updatedAt?: string;
  addresses?: Address[];
}

export interface Payment {
  id: string;
  userId: string;
  amount: number;
  method: PaymentType;
  paidAt: string | null;
  success: boolean;
  createdAt?: string;
  // set when an unpaid payment is closed because its order was cancelled with nothing delivered
  cancelledAt?: string | null;
}

export interface OrderPricingSnapshot {
  distanceKm: number | null;
  quantityPrices: Record<string, number>;
  // Only sizes priced with the distance rule. Distance amount = price - basePrice.
  basePrices?: Record<string, number>;
  highestPriceKm?: number | null;
  center?: { latitude: number; longitude: number; name?: string };
}

export interface OrderItem {
  productId: string;
  quantityKey?: string;
  productName?: string;
  quantity: number | string;
  price: number;
  basePrice?: number;
  totalPrice: number;
  durationDays?: number;
}

export interface DeliveryStatusValue {
  status: SlotDeliveryStatus;
  quantity?: number;
  quantityChange?: {
    from: number;
    to: number;
    fromQuantityKey?: string;
    toQuantityKey?: string;
    fromUnitPrice?: number;
    toUnitPrice?: number;
    changedAt?: string;
    changedBy: string;
  };
  quantityKey?: string;
  unitPrice?: number;
  deliveredBy: string | null;
  deliveredAt: string | null;
  note: string | null;
  /** A delivery that was moved to another date keeps status "skipped" and points to the new date. */
  movedTo?: string;
  /** The delivery on the new date points back to the date it was moved from. */
  movedFrom?: string;
}

export type ScheduleFrequency = "daily" | "alternate" | "weekdays" | "custom";

export interface OrderSchedule {
  frequency: ScheduleFrequency;
  weekdays?: number[];
  startDate: string;
  endDate: string;
  /** Where an "alternate days" rhythm counts from, once a plan change has moved the rule's start. */
  patternStart?: string;
}

/** An address the order used before an address change, with the price it had. */
export interface PreviousAddress {
  address: Address;
  replacedAt: string;
  price: number;
  basePrice?: number;
  pricingSnapshot?: OrderPricingSnapshot;
}

/** A new address that waits for an admin; the running order keeps its address and price until then. */
export interface PendingAddressChange {
  address: Address;
  price: number;
  basePrice?: number;
  /** Missing means the same map point as now: no new price. */
  pricingSnapshot?: OrderPricingSnapshot;
  requestedAt: string;
  requestedBy: string;
  requestedByRole: "customer" | "admin";
}

export interface Order {
  id: string;
  userId: string;
  orderItems: OrderItem[];
  totalPrice: number;
  deliveredQuantity?: number;
  deliveredPrice?: number;
  durationDays?: number;
  orderDate: string;
  completedAt?: string | null;
  cancelledAt?: string | null;
  updatedAt?: string | null;
  cancellationReason?: string | null;
  cancelledBy?: string | null;
  cancelledDates?: Record<string, { morning?: boolean; evening?: boolean }>;
  deliveredDates?: Record<string, { morning?: boolean; evening?: boolean }>;
  deliveryDates?: Record<string, { morning?: number; evening?: number }>;
  deliveryStatus?: Record<
    string,
    {
      morning?: DeliveryStatusValue;
      evening?: DeliveryStatusValue;
    }
  >;
  requestedStartDate?: number | null;
  activationDate: number | null;
  endDate?: number | null;
  status: OrderStatus;
  isRecurring: boolean;
  recurrenceType: RecurrenceType;
  quantity?: string;
  routineType?: RoutineType;
  assignedTo: string | null;
  deliveredBy: string | null;
  address: Address;
  paymentId: string;
  paymentDetails?: Omit<Payment, "paidAt"> & { paidAt?: string | null };
  pricingSnapshot?: OrderPricingSnapshot;
  schedule?: OrderSchedule;
  scheduleVersion?: number;
  /** Counts every save of the order. Missing means 0. Each save checks it, so two requests cannot overwrite each other. */
  revision?: number;
  previousAddresses?: PreviousAddress[];
  pendingAddressChange?: PendingAddressChange;
}

export type ChangeType =
  | "skip"
  | "restore"
  | "add"
  | "move"
  | "quantity"
  | "plan"
  | "address"
  | "address_requested"
  | "address_request_cancelled"
  | "address_declined"
  | "address_not_needed";

/** One line of an order's change history. Its key also marks the request id as used (double tap). */
export interface ChangeRecord {
  id: string;
  orderId: string;
  type: ChangeType;
  at: string;
  byUid: string;
  byRole: "customer" | "admin";
  byName?: string;
  removed: { date: string; slot: DeliverySlot }[];
  added: { date: string; slot: DeliverySlot }[];
  fromDate?: string;
  toDate?: string;
  planBefore?: string;
  planAfter?: string;
  addressBefore?: string;
  addressAfter?: string;
  priceBefore?: number;
  priceAfter?: number;
  totalBefore: number;
  totalAfter: number;
  /** Not in the plan's list: lets a replay answer with the same numbers. */
  deliveriesBefore?: number;
  deliveriesAfter?: number;
  /** Not in the plan's list: a short remark, for example a size that kept its old price. */
  note?: string;
}

export interface DeliveryScheduleEntry {
  orderId: string;
  userId: string;
  date: string;
  slot: DeliverySlot;
  slotStatus: SlotDeliveryStatus;
  quantity: number;
  addressIsApproved: AddressApprovalStatus;
  orderStatus: OrderStatus;
  updatedAt: string;
}

export interface NotificationItem {
  id: string;
  userId: string;
  title: string;
  body: string;
  type: string;
  orderId?: string;
  addressId?: string;
  orderIds?: string[];
  read: boolean;
  createdAt: string;
}

export interface HubLocation {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
  // From this distance on, the highest price applies. Not set: everyone pays the highest price.
  highestPriceKm?: number;
}
