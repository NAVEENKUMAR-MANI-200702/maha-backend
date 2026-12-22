export type UserRole = "user" | "admin" | "delivery-agent";
export type AuthProvider = "google" | "apple" | "phone";
export type OtpPurpose = "signup" | "verify_phone" | "forgot_password" | "link_phone";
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
}

export type ScheduleFrequency = "daily" | "alternate" | "weekdays" | "custom";

export interface OrderSchedule {
  frequency: ScheduleFrequency;
  weekdays?: number[];
  startDate: string;
  endDate: string;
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
