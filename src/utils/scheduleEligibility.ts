import { AddressApprovalStatus, OrderStatus, SlotDeliveryStatus } from "../models/domain";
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
