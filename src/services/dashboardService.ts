import { orderRepository } from "../repositories/orderRepository";
import { paymentRepository } from "../repositories/paymentRepository";
import { productRepository } from "../repositories/productRepository";
import { userRepository } from "../repositories/userRepository";
import { businessToday } from "../utils/schedule";
import { alertService } from "./alertService";
import { auditLogService } from "./auditLogService";
import { deliveryService } from "./deliveryService";
import { routeService } from "./routeService";

function toIstMonth(iso: string | undefined | null): string {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  return businessToday(parsed).slice(0, 7);
}

export const dashboardService = {
  async getSummary(dateInput?: string) {
    const date = dateInput && /^\d{4}-\d{2}-\d{2}$/.test(dateInput)
      ? dateInput
      : businessToday();
    const monthKey = date.slice(0, 7);
    const nowIso = new Date().toISOString();

    const [
      morningStats,
      eveningStats,
      morningPacking,
      eveningPacking,
      pendingAddresses,
      allOrders,
      allProducts,
      allUsers,
      allPayments,
      recentAuditLogs,
      routesSummary,
      alertCounts,
    ] = await Promise.all([
      deliveryService.getDeliveryStats(date, "morning"),
      deliveryService.getDeliveryStats(date, "evening"),
      deliveryService.getPackingSummary(date, "morning"),
      deliveryService.getPackingSummary(date, "evening"),
      userRepository.listPendingAddresses(),
      orderRepository.listAll(),
      productRepository.listAll(),
      userRepository.listAllUsers(),
      paymentRepository.listAll(),
      auditLogService.listRecent(6),
      routeService.listRoutesSummary({ date }).catch(() => ({
        routes: [],
        unassignedApprovedCount: 0,
        invalidCoordinatesCount: 0,
      })),
      alertService.countOpen().catch(() => ({ total: 0, critical: 0 })),
    ]);

    const activeProducts = allProducts.filter(
      (p) => !p.deletedAt || p.deletedAt > nowIso,
    );
    const outOfStockProductsCount = activeProducts.filter(
      (p) => p.isOutOfStock === true,
    ).length;

    const pendingOrdersCount = allOrders.filter(
      (o) =>
        o.status === "pending" &&
        ((o.address?.isApproved ?? "pending") === "pending" ||
          o.pricingAcceptanceRequired === true),
    ).length;
    const pendingAddressChangesCount = allOrders.filter(
      (o) => Boolean(o.pendingAddressChange),
    ).length;
    const activeSubscriptionsCount = allOrders.filter(
      (o) => o.isRecurring && o.status === "in-progress",
    ).length;
    const oneTimePendingCount = allOrders.filter(
      (o) => !o.isRecurring && (o.status === "pending" || o.status === "in-progress"),
    ).length;

    const activePayments = allPayments.filter((p) => !p.cancelledAt);
    const unpaidPayments = activePayments.filter((p) => !p.success && p.amount > 0);
    const paidThisMonth = activePayments.filter(
      (p) => p.success && toIstMonth(p.paidAt ?? p.createdAt) === monthKey,
    );

    const unpaidAmount = Math.round(
      unpaidPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0) * 100,
    ) / 100;
    const paidThisMonthAmount = Math.round(
      paidThisMonth.reduce((sum, p) => sum + (Number(p.amount) || 0), 0) * 100,
    ) / 100;

    return {
      date,
      month: monthKey,
      morning: morningStats,
      evening: eveningStats,
      packing: {
        morning: morningPacking.byProduct,
        evening: eveningPacking.byProduct,
      },
      approvals: {
        pendingAddressesCount: pendingAddresses.length,
        pendingOrdersCount,
        pendingAddressChangesCount,
        totalPendingActions:
          pendingAddresses.length + pendingAddressChangesCount,
      },
      subscriptions: {
        activeCount: activeSubscriptionsCount,
        oneTimePendingCount,
      },
      catalog: {
        totalProductsCount: activeProducts.length,
        outOfStockProductsCount,
      },
      people: {
        totalCustomersCount: allUsers.filter((u) => u.role === "user").length,
        totalAgentsCount: allUsers.filter((u) => u.role === "delivery-agent").length,
        blockedUsersCount: allUsers.filter((u) => u.isBlocked).length,
      },
      revenue: {
        unpaidAmount,
        unpaidCount: unpaidPayments.length,
        paidThisMonthAmount,
        paidThisMonthCount: paidThisMonth.length,
      },
      routes: {
        totalActive: routesSummary.routes.length,
        overCapacityCount: routesSummary.routes.filter((r) => r.workload.loadStatus === "over_capacity").length,
        unassignedApprovedCount: routesSummary.unassignedApprovedCount,
        invalidCoordinatesCount: routesSummary.invalidCoordinatesCount,
      },
      alerts: {
        totalOpen: alertCounts.total,
        criticalCount: alertCounts.critical,
      },
      recentAuditLogs,
    };
  },
};
