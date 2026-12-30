export type UserRole = "user" | "admin" | "delivery-agent";
export type AuthProvider = "google" | "apple" | "phone";
export type OtpPurpose = "signup" | "verify_phone" | "forgot_password" | "link_phone";
export type AddressType = "Home" | "Work" | "Other";
export type AddressApprovalStatus = "pending" | "approved" | "declined";
export type RoutineType = "morning" | "evening" | "both";
export type DeliverySlot = "morning" | "evening";
export type BottleSizeKey = "500" | "750" | "1000";
export interface BottleCounts {
  "500": number;
  "750": number;
  "1000": number;
}
export interface SlotBottlePlan {
  bottles: BottleCounts;
  totalVolumeMl: number;
  totalBottles: number;
}
export interface DeliveryBottlePlan {
  morning: SlotBottlePlan;
  evening: SlotBottlePlan;
}
export type RecurrenceType = "none" | "custom" | `${number}days`;
export type OrderStatus = "pending" | "in-progress" | "delivered" | "cancelled";
export type PaymentType = "card" | "upi" | "cod" | "cash" | "bank" | "other";
export type SlotDeliveryStatus = "pending" | "not_activated" | "delivered" | "skipped";
export type DeliveryOutcome = SlotDeliveryStatus;

export interface DistancePricingRow {
  minKm: number | null;
  maxKm: number | null;
  price: number;
}

export interface QuantityPricing {
  defaultPrice?: number;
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

export interface AddressPriceOverride {
  productId: string;
  quantityKey: string;
  price: number;
}

export type DeclineReasonCode =
  | "outside_zone"
  | "incomplete_address"
  | "duplicate_request"
  | "unreachable_location"
  | "other";

export interface GeoPoint {
  type: "Point";
  coordinates: [number, number]; // [lng, lat]
}

export type RouteSlotScope = "both" | "morning" | "evening";
export type RouteLoadStatus = "underload" | "balanced" | "near_full" | "over_capacity";
export type DeliveryGroupType =
  | "apartment"
  | "gated_community"
  | "residential_block"
  | "villa"
  | "street"
  | "office"
  | "farm"
  | "other";
export type DispatchStatus =
  | "draft"
  | "preparing"
  | "ready"
  | "dispatched"
  | "in_progress"
  | "completed"
  | "reconciled";
export type AlertSeverity = "info" | "warning" | "critical";
export type AlertStatus = "open" | "acknowledged" | "resolved";

export interface RouteWorkloadWeights {
  stops: number;
  duration: number;
  volumeWeight: number;
  distance: number;
  customers: number;
  defaultStopServiceMin: number;
  defaultAvgSpeedKmh: number;
}

export const DEFAULT_WORKLOAD_WEIGHTS: RouteWorkloadWeights = {
  stops: 30,
  duration: 25,
  volumeWeight: 20,
  distance: 15,
  customers: 10,
  defaultStopServiceMin: 1.5,
  defaultAvgSpeedKmh: 18,
};

export interface RouteCapacityLimits {
  targetCapacity: number;
  maxPhysicalStops?: number;
  maxMilkLitres?: number;
  maxWeightKg?: number;
  maxDurationMin?: number;
  maxDistanceKm?: number;
}

export interface RouteBoundary {
  type: "Polygon";
  coordinates: [number, number][][];
}

export interface Route {
  id: string;
  code: string;
  name: string;
  color: string;
  slotScope: RouteSlotScope;
  targetCapacity: number;
  maxPhysicalStops?: number;
  maxMilkLitres?: number;
  maxWeightKg?: number;
  maxDurationMin?: number;
  maxDistanceKm?: number;
  assignedAgentId: string | null;
  backupAgentId?: string | null;
  areaLabels: string[];
  boundary?: RouteBoundary | null;
  vehicleLabel?: string | null;
  returnToHub?: boolean;
  sortOrder: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryGroup {
  id: string;
  name: string;
  type: DeliveryGroupType;
  locality: string;
  postalCode?: string | null;
  latitude?: string | null;
  longitude?: string | null;
  geoPoint?: GeoPoint | null;
  deliveryInstructions?: string | null;
  estimatedServiceTimeMin: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RouteAssignment {
  id: string;
  userId: string;
  addressId: string;
  routeId: string;
  routeCode?: string;
  slotScope: RouteSlotScope;
  effectiveFrom: string; // YYYY-MM-DD IST inclusive
  effectiveTo: string | null; // YYYY-MM-DD IST inclusive, null = open-ended
  stopOrder?: number | null;
  stopLocked?: boolean;
  status: "active" | "scheduled" | "ended" | "cancelled";
  assignedBy: string;
  assignedByName?: string;
  changeReason?: string | null;
  requestId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DispatchPackingItem {
  productId: string;
  productName: string;
  unit: "ml" | "g" | "unit";
  totalQuantity: number;
  packetCount: number;
  bySize: { quantityKey: string; count: number }[];
}

export interface DailyDispatchAmendment {
  id: string;
  at: string;
  byUid: string;
  byName: string;
  note: string;
  orderId?: string;
}

export interface DailyDispatch {
  id: string;
  date: string; // YYYY-MM-DD IST
  slot: DeliverySlot;
  routeId: string;
  routeCode: string;
  routeName: string;
  assignedAgentId: string | null;
  assignedAgentName: string | null;
  backupAgentId: string | null;
  scheduledStops: number;
  scheduledCustomerCount: number;
  orderIds: string[];
  packingSummary: DispatchPackingItem[];
  status: DispatchStatus;
  preparedAt?: string | null;
  dispatchedAt?: string | null;
  completedAt?: string | null;
  reconciledAt?: string | null;
  amendments?: DailyDispatchAmendment[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface OperationalAlert {
  id: string;
  type: string;
  severity: AlertSeverity;
  status: AlertStatus;
  title: string;
  body: string;
  dedupeKey?: string;
  routeId?: string | null;
  addressId?: string | null;
  orderId?: string | null;
  readByUids?: string[];
  acknowledgedBy?: string | null;
  acknowledgedAt?: string | null;
  resolvedBy?: string | null;
  resolvedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AddressApprovalHistoryEntry {
  status: AddressApprovalStatus;
  at: string;
  by: string;
  pricing?: Address["deliveryPricing"];
  reasonCode?: DeclineReasonCode | null;
  note?: string | null;
  routeId?: string | null;
  routeCode?: string | null;
}

export interface Address {
  subscriptionUseVersion?: number;
  locationKey?: string;
  deliveryPricing?: {
    distanceKm: number;
    center: HubLocation;
    approvedPrices?: AddressPriceOverride[];
    litrePrices?: { productId: string; price: number }[];
    overrides?: AddressPriceOverride[];
  };
  defaultDeliveryAgentId?: string | null;
  routeId?: string | null;
  eveningRouteId?: string | null;
  deliveryGroupId?: string | null;
  blockNumber?: string | null;
  floorNumber?: string | null;
  doorNumber?: string | null;
  stopOrder?: number | null;
  stopLocked?: boolean;
  routeAssignedAt?: string | null;
  routeEffectiveFrom?: string | null;
  geoPoint?: GeoPoint | null;
  declineReasonCode?: DeclineReasonCode | null;
  declineNote?: string | null;
  approvalHistory?: AddressApprovalHistoryEntry[];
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

export interface UserAddressProfile {
  houseNumber: string;
  street: string;
  locality: string;
  city: string;
  district: string;
  state: string;
  postalCode: string;
  country: string;
}

export interface User {
  /** Internal mapping for a Google identity linked to a canonical customer. */
  linkedToUid?: string;
  id: string;
  uid: string;
  name: string;
  fullName?: string;
  email: string;
  notificationToken: string;
  role: UserRole;
  phoneNumber: string;
  phoneVerified?: boolean;
  phoneVerifiedAt?: string | null;
  authProviders?: AuthProvider[];
  passwordHash?: string | null;
  hasPassword?: boolean;
  photoURL: string;
  profileImage?: string;
  profileImageKey?: string | null;
  address?: UserAddressProfile | null;
  profileCompleted?: boolean;
  isBlocked: boolean;
  notificationsEnabled?: boolean;
  Version?: string;
  createdAt?: string;
  updatedAt?: string;
  addresses?: Address[];
}

export type PublicUser = Omit<User, "passwordHash" | "profileImageKey" | "linkedToUid">;

export function needsPhonePassword(user: PublicUser): boolean {
  return user.role === "user" && user.phoneVerified === true &&
    (user.uid.startsWith("phone_") ||
      (user.authProviders?.includes("phone") === true &&
       !user.authProviders.some(provider => provider === "google" || provider === "apple"))) &&
    user.hasPassword !== true;
}

export interface PhoneIndexRecord {
  phoneNumber: string;
  uid: string;
  verified: boolean;
  createdAt: string;
  updatedAt: string;
}

export type OtpDeliveryChannel = "whatsapp" | "test-fixed";
export type OtpDeliveryStatus =
  | "accepted"
  | "sent"
  | "delivered"
  | "read"
  | "failed";

export interface OtpChallengeRecord {
  targetUid?: string;
  challengeId?: string;
  purpose: OtpPurpose;
  phoneNumber: string;
  uid?: string | null;
  salt: string;
  otpHash: string;
  expiresAt: number;
  ttl: number;
  attempts: number;
  maxAttempts: number;
  resendCount: number;
  lastSentAt: number;
  cooldownUntil: number;
  consumedAt?: string | null;
  channel?: OtpDeliveryChannel;
  messageId?: string | null;
  deliveryStatus?: OtpDeliveryStatus;
  deliveryErrorCode?: string | null;
  deliveryUpdatedAt?: string | null;
  createdAt?: string;
}

export interface WhatsappMessageStatusRecord {
  messageId: string;
  purpose: OtpPurpose;
  phoneNumber: string;
  challengeId: string;
  status: OtpDeliveryStatus;
  errorCode?: string | null;
  ttl: number;
  updatedAt: string;
}

export interface OtpProofRecord {
  purpose: OtpPurpose;
  phoneNumber: string;
  uid?: string | null;
  expiresAt: number;
  ttl: number;
  consumedAt?: string | null;
}

export interface RefreshSessionRecord {
  uid: string;
  tokenHash: string;
  expiresAt: number;
  ttl: number;
  revokedAt?: string | null;
  createdAt: string;
}

export function sanitizeUser(user: User): PublicUser {
  const { passwordHash, profileImageKey: _internalKey, linkedToUid: _linkedUid, ...rest } = user;
  const fullName = rest.fullName ?? rest.name ?? "";
  const profileImage = rest.profileImage ?? rest.photoURL ?? "";
  return {
    ...rest,
    name: rest.name || fullName,
    fullName,
    photoURL: rest.photoURL || profileImage,
    profileImage,
    phoneNumber: rest.phoneNumber ?? "",
    phoneVerified: rest.phoneVerified === true,
    profileCompleted: rest.profileCompleted === true,
    hasPassword: typeof passwordHash === "string" && passwordHash.length > 0,
    authProviders:
      Array.isArray(rest.authProviders) && rest.authProviders.length > 0
        ? rest.authProviders
        : [],
    address: rest.address ?? null,
  };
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
  referenceNote?: string | null;
  markedPaidBy?: string | null;
  markedPaidAt?: string | null;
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
  deliveryAddress?: Address;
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
  bottles?: BottleCounts;
  totalBottles?: number;
  deliveredBy: string | null;
  deliveredAt: string | null;
  note: string | null;
  /** Optional one-day delivery agent override for this slot. */
  deliveryAgentId?: string | null;
  deliveryAgentName?: string | null;
  /** Internal immutable snapshot captured on delivery/dispatch close. */
  routeId?: string | null;
  routeCode?: string | null;
  dispatchId?: string | null;
  deliveredByUid?: string | null;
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
  /** Only set when the order has a separate evening address: the deliveries this address was for. */
  slot?: DeliverySlot;
  replacedAt: string;
  price: number;
  basePrice?: number;
  pricingSnapshot?: OrderPricingSnapshot;
}

/** A new address that waits for an admin; the running order keeps its address and price until then. */
export interface PendingAddressChange {
  address: Address;
  /** Set when the request replaces only the separate evening address. */
  slot?: "evening";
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
  /** Size of the evening deliveries. Only set when it differs from the order's size (the morning). */
  eveningQuantityKey?: string;
  bottlePlan?: DeliveryBottlePlan;
  routineType?: RoutineType;
  assignedTo: string | null;
  deliveredBy: string | null;
  address: Address;
  paymentId: string;
  paymentDetails?: Omit<Payment, "paidAt"> & { paidAt?: string | null };
  pricingSnapshot?: OrderPricingSnapshot;
  eveningAddress?: Address;
  eveningPricingSnapshot?: OrderPricingSnapshot;
  pricingAcceptanceRequired?: boolean;
  billingFromDeliveries?: boolean;
  billingClosedAt?: string;
  billingMethod?: Payment['method'];
  schedule?: OrderSchedule;
  scheduleVersion?: number;
  /** Counts every save of the order. Missing means 0. Each save checks it, so two requests cannot overwrite each other. */
  revision?: number;
  previousAddresses?: PreviousAddress[];
  pendingAddressChange?: PendingAddressChange;
}

/**
 * Why a subscription is on hold. Worked out when a customer's orders are read, never stored:
 * the address copy in the order stays "pending" until the customer accepts the price.
 */
export interface OrderHold {
  /** Address not approved yet, price to accept, address declined, or no delivery day left. */
  state: "waiting" | "accept" | "declined" | "ended";
  /** The declined address. */
  addressId?: string;
}
export type OrderWithHold = Order & { hold?: OrderHold };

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

export type AuditEntityType =
  | "address"
  | "order"
  | "delivery"
  | "payment"
  | "product"
  | "user"
  | "config"
  | "route"
  | "delivery_group"
  | "dispatch"
  | "alert"
  | "attendance"
  | "inventory"
  | "packaging"
  | "vehicle"
  | "supplier"
  | "procurement"
  | "expense";

export type VehicleType = "bike" | "scooter" | "ev" | "van" | "tempo" | "other";

export interface Vehicle {
  id: string;
  label: string;
  registrationNumber?: string | null;
  type: VehicleType;
  maxMilkLitres: number;
  maxWeightKg: number;
  maxCrates: number;
  maxStops: number;
  assignedRouteId?: string | null;
  assignedAgentId?: string | null;
  notes?: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Supplier {
  id: string;
  name: string;
  phoneNumber?: string | null;
  defaultDailyCommitmentLitres: number;
  productTypes: string[];
  notes?: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export type ProcurementStatus = "draft" | "ordered" | "received" | "cancelled";

export interface ProcurementOrder {
  id: string;
  supplierId: string;
  supplierName: string;
  date: string; // YYYY-MM-DD IST
  productName: string;
  unit: "ml" | "g" | "unit";
  confirmedQty: number;
  estimatedQty: number;
  bufferQty: number;
  orderedQty: number;
  status: ProcurementStatus;
  note?: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type RouteExpenseCategory =
  | "fuel"
  | "maintenance"
  | "agent_payout"
  | "packaging"
  | "other";

export interface RouteExpense {
  id: string;
  routeId: string;
  routeCode: string;
  date: string; // YYYY-MM-DD IST
  category: RouteExpenseCategory;
  amountInr: number;
  note?: string | null;
  recordedBy: string;
  recordedByName: string;
  createdAt: string;
}

export type AgentAvailabilityStatus =
  | "available"
  | "absent"
  | "on_leave"
  | "assigned"
  | "unavailable";

export interface AgentAvailabilityRecord {
  id: string;
  agentId: string;
  date: string; // YYYY-MM-DD IST
  slot: DeliverySlot;
  status: AgentAvailabilityStatus;
  note?: string | null;
  updatedBy: string;
  updatedAt: string;
}

export interface ReconciliationItem {
  productId: string;
  productName: string;
  unit: "ml" | "g" | "unit";
  scheduledQty: number;
  loadedQty: number;
  bufferQty: number;
  deliveredQty: number;
  returnedQty: number;
  damagedQty: number;
  spillageQty: number;
  adjustmentQty: number;
  adjustmentReason?: string | null;
  variance: number; // (loadedQty + bufferQty) - (delivered + returned + damaged + spillage + adjustment)
}

export interface InventoryReconciliation {
  id: string;
  date: string;
  slot: DeliverySlot;
  routeId: string;
  routeCode: string;
  routeName: string;
  agentId: string | null;
  items: ReconciliationItem[];
  status: "draft" | "submitted" | "approved";
  submittedBy?: string | null;
  approvedBy?: string | null;
  approvedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PackagingItemType = "glass_bottle" | "crate";
export type PackagingDirection = "issued" | "collected" | "damaged" | "lost" | "adjustment";

export interface PackagingTransaction {
  id: string;
  date: string; // YYYY-MM-DD IST
  routeId?: string | null;
  userId?: string | null;
  addressId?: string | null;
  agentId?: string | null;
  itemType: PackagingItemType;
  direction: PackagingDirection;
  quantity: number;
  reason?: string | null;
  actorUid: string;
  actorName: string;
  createdAt: string;
}

export interface AdminAuditLog {
  id: string;
  action: string;
  entityType: AuditEntityType;
  entityId: string;
  actorUid: string;
  actorName: string;
  summary: string;
  meta?: Record<string, unknown>;
  createdAt: string;
}

/** Strips internal logistics fields before returning addresses to customer role="user". */
export function stripInternalAddressFields<T extends Partial<Address>>(address: T): T {
  const {
    routeId: _routeId,
    eveningRouteId: _eveningRouteId,
    deliveryGroupId: _deliveryGroupId,
    stopOrder: _stopOrder,
    stopLocked: _stopLocked,
    routeAssignedAt: _routeAssignedAt,
    routeEffectiveFrom: _routeEffectiveFrom,
    defaultDeliveryAgentId: _defaultAgent,
    geoPoint: _geoPoint,
    ...publicFields
  } = address;
  if (Array.isArray(publicFields.approvalHistory)) {
    publicFields.approvalHistory = publicFields.approvalHistory.map(
      ({ routeId: _rId, routeCode: _rCode, ...entry }) => entry,
    );
  }
  return publicFields as T;
}
