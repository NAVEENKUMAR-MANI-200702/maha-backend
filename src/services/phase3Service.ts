import { randomUUID } from "node:crypto";
import dayjs from "dayjs";
import { collection } from "../config/mongodb";
import { AppError } from "../middleware/errorHandler";
import {
  DailyDispatch,
  Order,
  ProcurementOrder,
  ProcurementStatus,
  RouteExpense,
  RouteExpenseCategory,
  Supplier,
  Vehicle,
  VehicleType,
} from "../models/domain";
import { phase3Repository } from "../repositories/phase3Repository";
import { routeRepository } from "../repositories/routeRepository";
import { businessToday } from "../utils/schedule";
import { forecastService } from "./forecastService";
import { routeService } from "./routeService";

export const phase3Service = {
  /* ---------- Vehicles & Carrying Capacity ---------- */
  async listVehiclesWithUtilization() {
    const [vehicles, routeSummary] = await Promise.all([
      phase3Repository.listVehicles(),
      routeService.listRoutesSummary({}),
    ]);
    const routeById = new Map(routeSummary.routes.map((r) => [r.id, r]));

    return vehicles.map((v) => {
      const route = v.assignedRouteId ? routeById.get(v.assignedRouteId) ?? null : null;
      const peakMilk = route
        ? Math.max(route.scheduledToday.milkLitresMorning, route.scheduledToday.milkLitresEvening)
        : 0;
      const stops = route?.physicalStopCount ?? 0;
      return {
        ...v,
        assignedRoute: route
          ? { id: route.id, code: route.code, name: route.name, peakMilkLitres: peakMilk, physicalStops: stops }
          : null,
        utilization: {
          milkPct: v.maxMilkLitres > 0 ? Math.round((peakMilk / v.maxMilkLitres) * 1000) / 10 : 0,
          stopsPct: v.maxStops > 0 ? Math.round((stops / v.maxStops) * 1000) / 10 : 0,
          overMilkCap: v.maxMilkLitres > 0 && peakMilk > v.maxMilkLitres,
          overStopCap: v.maxStops > 0 && stops > v.maxStops,
        },
      };
    });
  },

  async createVehicle(input: {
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
  }) {
    const label = input.label.trim();
    const dup = await phase3Repository.getVehicleByLabel(label);
    if (dup) throw new AppError(`Vehicle "${label}" already exists.`, 409, "DUPLICATE_VEHICLE");
    if (input.assignedRouteId) {
      const route = await routeRepository.getRouteById(input.assignedRouteId);
      if (!route) throw new AppError("Assigned route not found.", 404, "ROUTE_NOT_FOUND");
    }
    const now = new Date().toISOString();
    const vehicle: Vehicle = {
      id: randomUUID(),
      label,
      registrationNumber: input.registrationNumber?.trim() || null,
      type: input.type,
      maxMilkLitres: input.maxMilkLitres,
      maxWeightKg: input.maxWeightKg,
      maxCrates: input.maxCrates,
      maxStops: input.maxStops,
      assignedRouteId: input.assignedRouteId ?? null,
      assignedAgentId: input.assignedAgentId ?? null,
      notes: input.notes?.trim() || null,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    return phase3Repository.saveVehicle(vehicle);
  },

  async updateVehicle(
    id: string,
    patch: Partial<Omit<Vehicle, "id" | "createdAt" | "updatedAt">>,
  ) {
    const existing = await phase3Repository.getVehicleById(id);
    if (!existing) throw new AppError("Vehicle not found.", 404, "VEHICLE_NOT_FOUND");
    if (patch.label && patch.label.trim() !== existing.label) {
      const dup = await phase3Repository.getVehicleByLabel(patch.label.trim());
      if (dup && dup.id !== id) throw new AppError(`Vehicle "${patch.label}" already exists.`, 409, "DUPLICATE_VEHICLE");
    }
    if (patch.assignedRouteId) {
      const route = await routeRepository.getRouteById(patch.assignedRouteId);
      if (!route) throw new AppError("Assigned route not found.", 404, "ROUTE_NOT_FOUND");
    }
    const updated: Vehicle = {
      ...existing,
      ...patch,
      label: patch.label ? patch.label.trim() : existing.label,
      updatedAt: new Date().toISOString(),
    };
    return phase3Repository.saveVehicle(updated);
  },

  async deleteVehicle(id: string) {
    const ok = await phase3Repository.deleteVehicle(id);
    if (!ok) throw new AppError("Vehicle not found.", 404, "VEHICLE_NOT_FOUND");
    return { deleted: true, id };
  },

  /* ---------- Suppliers & Procurement ---------- */
  listSuppliers: () => phase3Repository.listSuppliers(),

  async createSupplier(input: {
    name: string;
    phoneNumber?: string | null;
    defaultDailyCommitmentLitres: number;
    productTypes: string[];
    notes?: string | null;
  }) {
    const now = new Date().toISOString();
    const supplier: Supplier = {
      id: randomUUID(),
      name: input.name.trim(),
      phoneNumber: input.phoneNumber?.trim() || null,
      defaultDailyCommitmentLitres: input.defaultDailyCommitmentLitres,
      productTypes: input.productTypes.map((p) => p.trim()).filter(Boolean),
      notes: input.notes?.trim() || null,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    return phase3Repository.saveSupplier(supplier);
  },

  async updateSupplier(id: string, patch: Partial<Omit<Supplier, "id" | "createdAt" | "updatedAt">>) {
    const existing = await phase3Repository.getSupplierById(id);
    if (!existing) throw new AppError("Supplier not found.", 404, "SUPPLIER_NOT_FOUND");
    return phase3Repository.saveSupplier({
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    });
  },

  listProcurementOrders: (params: { from?: string; to?: string; supplierId?: string }) =>
    phase3Repository.listProcurementOrders(params),

  async createProcurementOrder(input: {
    supplierId: string;
    date: string;
    productName: string;
    unit: "ml" | "g" | "unit";
    confirmedQty: number;
    estimatedQty: number;
    bufferQty: number;
    orderedQty: number;
    note?: string | null;
    actorUid: string;
  }) {
    const supplier = await phase3Repository.getSupplierById(input.supplierId);
    if (!supplier) throw new AppError("Supplier not found.", 404, "SUPPLIER_NOT_FOUND");
    const now = new Date().toISOString();
    const po: ProcurementOrder = {
      id: randomUUID(),
      supplierId: supplier.id,
      supplierName: supplier.name,
      date: input.date,
      productName: input.productName.trim(),
      unit: input.unit,
      confirmedQty: input.confirmedQty,
      estimatedQty: input.estimatedQty,
      bufferQty: input.bufferQty,
      orderedQty: input.orderedQty,
      status: "draft",
      note: input.note?.trim() || null,
      createdBy: input.actorUid,
      createdAt: now,
      updatedAt: now,
    };
    return phase3Repository.saveProcurementOrder(po);
  },

  async createDraftsFromForecast(params: {
    supplierId: string;
    bufferPct?: number;
    actorUid: string;
  }) {
    const supplier = await phase3Repository.getSupplierById(params.supplierId);
    if (!supplier) throw new AppError("Supplier not found.", 404, "SUPPLIER_NOT_FOUND");
    const forecast = await forecastService.getDemandForecast({
      days: 1,
      bufferPct: params.bufferPct ?? 5,
    });
    const created: ProcurementOrder[] = [];
    for (const p of forecast.products) {
      if (p.recommendedOrderQty <= 0) continue;
      const po = await this.createProcurementOrder({
        supplierId: supplier.id,
        date: forecast.startDate,
        productName: p.productName,
        unit: p.unit,
        confirmedQty: p.confirmedTotalQty,
        estimatedQty: p.estimatedAdditionalQty,
        bufferQty: p.bufferQty,
        orderedQty: p.recommendedOrderQty,
        note: `Auto-drafted from tomorrow's forecast (${forecast.bufferPct}% buffer).`,
        actorUid: params.actorUid,
      });
      created.push(po);
    }
    return { date: forecast.startDate, createdCount: created.length, orders: created };
  },

  async updateProcurementStatus(id: string, status: ProcurementStatus, note?: string | null) {
    const existing = await phase3Repository.getProcurementOrderById(id);
    if (!existing) throw new AppError("Procurement order not found.", 404, "PROCUREMENT_NOT_FOUND");
    return phase3Repository.saveProcurementOrder({
      ...existing,
      status,
      ...(note !== undefined ? { note: note?.trim() || null } : {}),
      updatedAt: new Date().toISOString(),
    });
  },

  /* ---------- Route Expenses & Strict Recorded-Only Financials ---------- */
  listExpenses: (params: { from?: string; to?: string; routeId?: string }) =>
    phase3Repository.listExpenses(params),

  async addExpense(input: {
    routeId: string;
    date: string;
    category: RouteExpenseCategory;
    amountInr: number;
    note?: string | null;
    actorUid: string;
    actorName: string;
  }) {
    const route = await routeRepository.getRouteById(input.routeId);
    if (!route) throw new AppError("Route not found.", 404, "ROUTE_NOT_FOUND");
    const expense: RouteExpense = {
      id: randomUUID(),
      routeId: route.id,
      routeCode: route.code,
      date: input.date,
      category: input.category,
      amountInr: Math.round(input.amountInr * 100) / 100,
      note: input.note?.trim() || null,
      recordedBy: input.actorUid,
      recordedByName: input.actorName,
      createdAt: new Date().toISOString(),
    };
    return phase3Repository.insertExpense(expense);
  },

  async deleteExpense(id: string) {
    const ok = await phase3Repository.deleteExpense(id);
    if (!ok) throw new AppError("Expense entry not found.", 404, "EXPENSE_NOT_FOUND");
    return { deleted: true, id };
  },

  /**
   * Computes route financial performance ONLY from actually recorded data:
   * - Revenue from delivered orders referenced inside frozen `dailyDispatches.orderIds`
   * - Expenses from entries explicitly logged in `routeExpenses`
   * Never fabricates fuel cost, payout, or profit numbers when missing (`null` returned instead).
   */
  async getFinancialPerformance(params: { from?: string; to?: string }) {
    const to = params.to && /^\d{4}-\d{2}-\d{2}$/.test(params.to) ? params.to : businessToday();
    const from =
      params.from && /^\d{4}-\d{2}-\d{2}$/.test(params.from)
        ? params.from
        : dayjs(to).subtract(29, "day").format("YYYY-MM-DD");

    const [dispatches, expenses] = await Promise.all([
      (await collection<DailyDispatch>("dailyDispatches"))
        .find({ date: { $gte: from, $lte: to } })
        .toArray(),
      phase3Repository.listExpenses({ from, to }),
    ]);

    const allOrderIds = [...new Set(dispatches.flatMap((d) => d.orderIds ?? []))];
    const orderById = new Map<string, Order>();
    if (allOrderIds.length > 0) {
      const orderCol = await collection<Order>("orders");
      const found = await orderCol
        .find({ id: { $in: allOrderIds } })
        .project({ id: 1, deliveredPrice: 1, totalPrice: 1, status: 1, deliveryStatus: 1, billingFromDeliveries: 1 })
        .toArray();
      for (const o of found) orderById.set(o.id, o as Order);
    }

    const byRoute = new Map<
      string,
      {
        routeId: string;
        routeCode: string;
        routeName: string;
        deliveriesCount: number;
        milkLitres: number;
        revenueInr: number;
        hasRevenueData: boolean;
        recordedExpensesInr: number;
        expenseCount: number;
        byCategory: Record<RouteExpenseCategory, number>;
      }
    >();

    const emptyCats = (): Record<RouteExpenseCategory, number> => ({
      fuel: 0,
      maintenance: 0,
      agent_payout: 0,
      packaging: 0,
      other: 0,
    });

    for (const d of dispatches) {
      const entry = byRoute.get(d.routeId) ?? {
        routeId: d.routeId,
        routeCode: d.routeCode,
        routeName: d.routeName,
        deliveriesCount: 0,
        milkLitres: 0,
        revenueInr: 0,
        hasRevenueData: false,
        recordedExpensesInr: 0,
        expenseCount: 0,
        byCategory: emptyCats(),
      };
      entry.deliveriesCount += d.scheduledCustomerCount ?? 0;
      for (const p of d.packingSummary ?? []) {
        if (p.unit === "ml") entry.milkLitres += p.totalQuantity / 1000;
      }
      // Sum actual delivered slot value for this dispatch's date/slot where recorded.
      for (const oid of d.orderIds ?? []) {
        const o = orderById.get(oid);
        if (!o) continue;
        const sv = o.deliveryStatus?.[d.date]?.[d.slot];
        if (sv?.status === "delivered" && typeof sv.unitPrice === "number") {
          entry.revenueInr += sv.unitPrice;
          entry.hasRevenueData = true;
        } else if (o.status === "delivered" && typeof o.deliveredPrice === "number" && o.deliveredPrice > 0) {
          entry.revenueInr += o.deliveredPrice;
          entry.hasRevenueData = true;
        }
      }
      byRoute.set(d.routeId, entry);
    }

    for (const ex of expenses) {
      const entry = byRoute.get(ex.routeId) ?? {
        routeId: ex.routeId,
        routeCode: ex.routeCode,
        routeName: ex.routeCode,
        deliveriesCount: 0,
        milkLitres: 0,
        revenueInr: 0,
        hasRevenueData: false,
        recordedExpensesInr: 0,
        expenseCount: 0,
        byCategory: emptyCats(),
      };
      entry.recordedExpensesInr += ex.amountInr;
      entry.expenseCount += 1;
      entry.byCategory[ex.category] += ex.amountInr;
      byRoute.set(ex.routeId, entry);
    }

    const routes = [...byRoute.values()].map((r) => {
      const hasExpenseData = r.expenseCount > 0;
      const milkLitres = Math.round(r.milkLitres * 100) / 100;
      const revenueInr = Math.round(r.revenueInr * 100) / 100;
      const recordedExpensesInr = Math.round(r.recordedExpensesInr * 100) / 100;
      return {
        routeId: r.routeId,
        routeCode: r.routeCode,
        routeName: r.routeName,
        deliveriesCount: r.deliveriesCount,
        milkLitres,
        revenueInr: r.hasRevenueData ? revenueInr : null,
        recordedExpensesInr: hasExpenseData ? recordedExpensesInr : null,
        hasExpenseData,
        hasRevenueData: r.hasRevenueData,
        costPerDelivery: hasExpenseData && r.deliveriesCount > 0 ? Math.round((recordedExpensesInr / r.deliveriesCount) * 100) / 100 : null,
        costPerLitre: hasExpenseData && milkLitres > 0 ? Math.round((recordedExpensesInr / milkLitres) * 100) / 100 : null,
        netMarginInr: hasExpenseData && r.hasRevenueData ? Math.round((revenueInr - recordedExpensesInr) * 100) / 100 : null,
        byCategory: r.byCategory,
      };
    });

    const totalRevenue = routes.some((r) => r.hasRevenueData)
      ? Math.round(routes.reduce((s, r) => s + (r.revenueInr ?? 0), 0) * 100) / 100
      : null;
    const totalExpenses = routes.some((r) => r.hasExpenseData)
      ? Math.round(routes.reduce((s, r) => s + (r.recordedExpensesInr ?? 0), 0) * 100) / 100
      : null;

    return {
      from,
      to,
      dataPolicyNote:
        "Strict recorded-data policy: missing fuel, payout, or cost data is shown as null / 'Not recorded' — never estimated or invented.",
      totals: {
        revenueInr: totalRevenue,
        recordedExpensesInr: totalExpenses,
        netMarginInr:
          totalRevenue !== null && totalExpenses !== null
            ? Math.round((totalRevenue - totalExpenses) * 100) / 100
            : null,
        expenseEntriesCount: expenses.length,
      },
      routes: routes.sort((a, b) => a.routeCode.localeCompare(b.routeCode)),
      expenses,
    };
  },
};
