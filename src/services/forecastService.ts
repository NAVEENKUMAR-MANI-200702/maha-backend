import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import { DeliverySlot, Order, RouteAssignment } from "../models/domain";
import { orderRepository } from "../repositories/orderRepository";
import { routeRepository } from "../repositories/routeRepository";
import { oneTimeSlotOf, parseQuantityToMl } from "../utils/pricing";
import { detectProductUnit } from "../utils/routeLogistics";
import { businessToday, datesForRule } from "../utils/schedule";
import { addressForSlot } from "../utils/subscriptionChange";
import { resolveEffectiveRouteId } from "./routeService";

dayjs.extend(utc);

interface ProductForecastBucket {
  productId: string;
  productName: string;
  unit: "ml" | "g" | "unit";
  milkType: "cow" | "buffalo" | "other" | null;
  confirmedMorningQty: number;
  confirmedEveningQty: number;
  confirmedTotalQty: number;
  estimatedAdditionalQty: number;
  bufferQty: number;
  recommendedOrderQty: number;
}

function classifyMilkType(name: string, unit: "ml" | "g" | "unit"): "cow" | "buffalo" | "other" | null {
  if (unit !== "ml") return null;
  const lower = name.toLowerCase();
  if (lower.includes("cow")) return "cow";
  if (lower.includes("buffalo")) return "buffalo";
  return "other";
}

function oneTimeOrderDateIst(order: Order): string | null {
  const ts = order.activationDate ?? order.requestedStartDate;
  if (ts !== null && ts !== undefined && Number.isFinite(ts)) {
    return businessToday(new Date(ts));
  }
  return null;
}

function activeSlotsForOrder(order: Order): DeliverySlot[] {
  if (order.routineType === "morning") return ["morning"];
  if (order.routineType === "evening") return ["evening"];
  return ["morning", "evening"];
}

function recurringDatesInWindow(order: Order, winStart: string, winEnd: string): Set<string> {
  const out = new Set<string>();
  const actDate = order.activationDate ? businessToday(new Date(order.activationDate)) : null;
  const startBound = actDate && actDate > winStart ? actDate : winStart;
  const schedEnd = order.schedule?.endDate ?? null;
  const epochEnd = order.endDate ? businessToday(new Date(order.endDate)) : null;
  const orderEnd = schedEnd && epochEnd ? (schedEnd < epochEnd ? schedEnd : epochEnd) : (schedEnd ?? epochEnd);
  const endBound = orderEnd && orderEnd < winEnd ? orderEnd : winEnd;
  if (startBound > endBound) return out;

  if (order.schedule) {
    const res = datesForRule(
      {
        frequency: order.schedule.frequency,
        weekdays: order.schedule.weekdays,
      },
      startBound,
      endBound,
      order.schedule.patternStart ?? order.schedule.startDate,
    );
    if (res.ok) {
      for (const d of res.dates) out.add(d);
    }
    return out;
  }

  // Fallback for legacy recurring orders without structured schedule.
  const isAlternate = order.recurrenceType === "2days";
  const anchor = actDate ? dayjs.utc(actDate) : dayjs.utc(startBound);
  let cur = dayjs.utc(startBound);
  const stop = dayjs.utc(endBound);
  while (!cur.isAfter(stop)) {
    if (!isAlternate || Math.abs(cur.diff(anchor, "day")) % 2 === 0) {
      out.add(cur.format("YYYY-MM-DD"));
    }
    cur = cur.add(1, "day");
  }
  return out;
}

/**
 * Subscription-based demand forecasting with zero paid AI/ML services.
 * Strictly separates:
 *  - Confirmed scheduled demand (active/future recurring schedules + skips + overrides + one-time orders)
 *  - Statistical additional estimate (14-day trailing simple moving average)
 *  - Configurable buffer stock
 */
export const forecastService = {
  async getDemandForecast(params: {
    days?: number;
    bufferPct?: number;
    routeId?: string;
  }) {
    const rawDays = params.days ?? 7;
    const horizonDays = [1, 7, 15, 30].includes(rawDays) ? rawDays : Math.max(1, Math.min(30, rawDays));
    const bufferPct = Math.max(0, Math.min(50, params.bufferPct ?? 5));

    const today = businessToday();
    const startDate = dayjs.utc(today).add(1, "day").format("YYYY-MM-DD");
    const endDate = dayjs.utc(startDate).add(horizonDays - 1, "day").format("YYYY-MM-DD");
    const histStart = dayjs.utc(today).subtract(13, "day").format("YYYY-MM-DD");

    const horizonDates: string[] = [];
    for (let i = 0; i < horizonDays; i++) {
      horizonDates.push(dayjs.utc(startDate).add(i, "day").format("YYYY-MM-DD"));
    }
    const horizonSet = new Set(horizonDates);

    const [orders, routes, approvedAddresses, assignments] = await Promise.all([
      orderRepository.listAll(),
      routeRepository.listRoutes(false),
      routeRepository.listApprovedAddresses(),
      routeRepository.listActiveAssignmentsForDate(startDate),
    ]);

    const routeById = new Map(routes.map((r) => [r.id, r]));
    const addrByKey = new Map(approvedAddresses.map((a) => [`${a.userId}:${a.id}`, a]));
    const assignmentsByAddr = new Map<string, RouteAssignment[]>();
    for (const a of assignments) {
      const list = assignmentsByAddr.get(a.addressId) ?? [];
      list.push(a);
      assignmentsByAddr.set(a.addressId, list);
    }

    const resolveOrderRouteId = (order: Order, date: string, slot: DeliverySlot): string | null => {
      const slotAddr = addressForSlot(order, date, slot);
      const stored = addrByKey.get(`${order.userId}:${slotAddr.id}`) ?? slotAddr;
      return resolveEffectiveRouteId(stored as any, assignmentsByAddr, date, slot);
    };

    const productMeta = new Map<string, { productId: string; productName: string; unit: "ml" | "g" | "unit" }>();
    const byProduct = new Map<string, ProductForecastBucket>();
    const byDate = new Map<
      string,
      {
        date: string;
        confirmedCowMilkMl: number;
        confirmedBuffaloMilkMl: number;
        confirmedOtherMilkMl: number;
        confirmedSolidsG: number;
        confirmedUnits: number;
        morningMilkMl: number;
        eveningMilkMl: number;
        estimatedAdditionalMilkMl: number;
      }
    >();
    const byRoute = new Map<
      string,
      {
        routeId: string;
        routeCode: string;
        routeName: string;
        confirmedCowMilkMl: number;
        confirmedBuffaloMilkMl: number;
        confirmedOtherMilkMl: number;
        confirmedSolidsG: number;
        confirmedUnits: number;
      }
    >();

    for (const d of horizonDates) {
      byDate.set(d, {
        date: d,
        confirmedCowMilkMl: 0,
        confirmedBuffaloMilkMl: 0,
        confirmedOtherMilkMl: 0,
        confirmedSolidsG: 0,
        confirmedUnits: 0,
        morningMilkMl: 0,
        eveningMilkMl: 0,
        estimatedAdditionalMilkMl: 0,
      });
    }

    const ensureBucket = (productId: string, productName: string, unit: "ml" | "g" | "unit") => {
      const key = `${productId}|${unit}`;
      productMeta.set(key, { productId, productName, unit });
      let b = byProduct.get(key);
      if (!b) {
        b = {
          productId,
          productName,
          unit,
          milkType: classifyMilkType(productName, unit),
          confirmedMorningQty: 0,
          confirmedEveningQty: 0,
          confirmedTotalQty: 0,
          estimatedAdditionalQty: 0,
          bufferQty: 0,
          recommendedOrderQty: 0,
        };
        byProduct.set(key, b);
      }
      return b;
    };

    const addConfirmed = (
      date: string,
      slot: DeliverySlot,
      routeId: string | null,
      productId: string,
      productName: string,
      unit: "ml" | "g" | "unit",
      qty: number,
    ) => {
      if (qty <= 0) return;
      if (params.routeId && routeId !== params.routeId) return;
      const bucket = ensureBucket(productId, productName, unit);
      if (slot === "morning") bucket.confirmedMorningQty += qty;
      else bucket.confirmedEveningQty += qty;
      bucket.confirmedTotalQty += qty;

      const day = byDate.get(date);
      if (day) {
        if (unit === "ml") {
          const mt = classifyMilkType(productName, unit);
          if (mt === "cow") day.confirmedCowMilkMl += qty;
          else if (mt === "buffalo") day.confirmedBuffaloMilkMl += qty;
          else day.confirmedOtherMilkMl += qty;
          if (slot === "morning") day.morningMilkMl += qty;
          else day.eveningMilkMl += qty;
        } else if (unit === "g") {
          day.confirmedSolidsG += qty;
        } else {
          day.confirmedUnits += qty;
        }
      }

      const rk = routeId ?? "__unassigned__";
      const route = routeId ? routeById.get(routeId) : null;
      let rb = byRoute.get(rk);
      if (!rb) {
        rb = {
          routeId: rk,
          routeCode: route?.code ?? "UNASSIGNED",
          routeName: route?.name ?? "Unassigned Homes",
          confirmedCowMilkMl: 0,
          confirmedBuffaloMilkMl: 0,
          confirmedOtherMilkMl: 0,
          confirmedSolidsG: 0,
          confirmedUnits: 0,
        };
        byRoute.set(rk, rb);
      }
      if (unit === "ml") {
        const mt = classifyMilkType(productName, unit);
        if (mt === "cow") rb.confirmedCowMilkMl += qty;
        else if (mt === "buffalo") rb.confirmedBuffaloMilkMl += qty;
        else rb.confirmedOtherMilkMl += qty;
      } else if (unit === "g") {
        rb.confirmedSolidsG += qty;
      } else {
        rb.confirmedUnits += qty;
      }
    };

    // 14-day trailing history buckets for simple moving average (one-time orders + post-schedule renewal estimate).
    const histOneTimeByProduct = new Map<string, number>();
    const histRecurringByProduct = new Map<string, number>();
    let recurringDaysObserved = 0;

    for (const order of orders) {
      if (order.status === "cancelled") continue;

      if (order.isRecurring) {
        const item = order.orderItems?.[0];
        if (!item) continue;
        const unit = detectProductUnit(item.quantity);
        const baseQty = unit === "unit" ? Number(item.quantity) || 1 : parseQuantityToMl(item.quantity);
        const slots = activeSlotsForOrder(order);

        // Future confirmed schedule (active/in-progress OR approved pending scheduled orders).
        const isEligibleConfirmed =
          order.status === "in-progress" ||
          (order.status === "pending" && (order.address?.isApproved ?? "pending") === "approved");

        if (isEligibleConfirmed) {
          const dates = recurringDatesInWindow(order, startDate, endDate);
          for (const date of dates) {
            if (!horizonSet.has(date)) continue;
            for (const slot of slots) {
              if (order.cancelledDates?.[date]?.[slot]) continue;
              const slotVal = order.deliveryStatus?.[date]?.[slot];
              if (slotVal?.status === "skipped") continue;
              const overrideQty =
                Number(slotVal?.quantity ?? 0) || Number(order.deliveryDates?.[date]?.[slot] ?? 0);
              const qty = overrideQty > 0 ? overrideQty : baseQty;
              const routeId = resolveOrderRouteId(order, date, slot);
              addConfirmed(date, slot, routeId, item.productId, item.productName ?? "Milk", unit, qty);
            }
          }
        }

        // Trailing 14-day recurring delivered/scheduled volume for renewal estimation after month-end.
        const key = `${item.productId}|${unit}`;
        productMeta.set(key, { productId: item.productId, productName: item.productName ?? "Milk", unit });
        for (const [d, slotMap] of Object.entries(order.deliveryStatus ?? {})) {
          if (d < histStart || d > today) continue;
          for (const slot of ["morning", "evening"] as DeliverySlot[]) {
            const sv = slotMap[slot];
            if (!sv || sv.status === "skipped" || sv.status === "not_activated") continue;
            const routeId = resolveOrderRouteId(order, d, slot);
            if (params.routeId && routeId !== params.routeId) continue;
            const qty = Number(sv.quantity ?? 0) || baseQty;
            histRecurringByProduct.set(key, (histRecurringByProduct.get(key) ?? 0) + qty);
            recurringDaysObserved = Math.max(recurringDaysObserved, 1);
          }
        }
      } else {
        // One-time Dairy order.
        const oDate = oneTimeOrderDateIst(order);
        if (!oDate) continue;
        // Older orders have no time of day: they go with the morning.
        const slot = oneTimeSlotOf(order) ?? "morning";
        if (order.deliveryStatus?.[oDate]?.[slot]?.status === "skipped") continue;
        const routeId = resolveOrderRouteId(order, oDate, slot);
        if (params.routeId && routeId !== params.routeId) continue;

        const isApproved = (order.address?.isApproved ?? "pending") === "approved";
        for (const item of order.orderItems ?? []) {
          const unit = detectProductUnit(item.quantity);
          const qty = unit === "unit" ? Number(item.quantity) || 1 : parseQuantityToMl(item.quantity);
          if (isApproved && horizonSet.has(oDate)) {
            addConfirmed(oDate, slot, routeId, item.productId, item.productName ?? "Dairy Item", unit, qty);
          }
          if (oDate >= histStart && oDate <= today) {
            const key = `${item.productId}|${unit}`;
            productMeta.set(key, { productId: item.productId, productName: item.productName ?? "Dairy Item", unit });
            histOneTimeByProduct.set(key, (histOneTimeByProduct.get(key) ?? 0) + qty);
          }
        }
      }
    }

    // Apply 14-day moving average strictly as `estimatedAdditionalQty` (never silently mixed into confirmed!).
    let totalEstAdditionalMilkMlPerDay = 0;
    for (const [key, meta] of productMeta) {
      const avgOneTimePerDay = (histOneTimeByProduct.get(key) ?? 0) / 14;
      const bucket = ensureBucket(meta.productId, meta.productName, meta.unit);

      // For recurring milk orders that may expire within a 15/30-day window, compute shortfall against 14-day avg.
      const avgRecurringPerDay = recurringDaysObserved > 0 ? (histRecurringByProduct.get(key) ?? 0) / 14 : 0;
      const expectedTotal = avgRecurringPerDay * horizonDays;
      const renewalGap = expectedTotal > bucket.confirmedTotalQty ? expectedTotal - bucket.confirmedTotalQty : 0;

      const estimatedTotal = Math.round(avgOneTimePerDay * horizonDays + renewalGap);
      bucket.estimatedAdditionalQty = estimatedTotal;
      bucket.bufferQty = Math.ceil((bucket.confirmedTotalQty + estimatedTotal) * (bufferPct / 100));
      bucket.recommendedOrderQty = bucket.confirmedTotalQty + estimatedTotal + bucket.bufferQty;

      if (meta.unit === "ml") {
        totalEstAdditionalMilkMlPerDay += estimatedTotal / horizonDays;
      }
    }

    const dailyTimeline = [...byDate.values()].map((d) => ({
      date: d.date,
      confirmedCowMilkLitres: Math.round((d.confirmedCowMilkMl / 1000) * 100) / 100,
      confirmedBuffaloMilkLitres: Math.round((d.confirmedBuffaloMilkMl / 1000) * 100) / 100,
      confirmedOtherMilkLitres: Math.round((d.confirmedOtherMilkMl / 1000) * 100) / 100,
      morningMilkLitres: Math.round((d.morningMilkMl / 1000) * 100) / 100,
      eveningMilkLitres: Math.round((d.eveningMilkMl / 1000) * 100) / 100,
      estimatedAdditionalMilkLitres: Math.round((totalEstAdditionalMilkMlPerDay / 1000) * 100) / 100,
      bufferMilkLitres:
        Math.round(
          (((d.confirmedCowMilkMl + d.confirmedBuffaloMilkMl + d.confirmedOtherMilkMl + totalEstAdditionalMilkMlPerDay) *
            (bufferPct / 100)) /
            1000) *
            100,
        ) / 100,
      confirmedSolidsKg: Math.round((d.confirmedSolidsG / 1000) * 100) / 100,
      confirmedUnits: d.confirmedUnits,
    }));

    const products = [...byProduct.values()].sort(
      (a, b) => a.unit.localeCompare(b.unit) || b.recommendedOrderQty - a.recommendedOrderQty,
    );

    const sumMilk = (milkType: "cow" | "buffalo" | "other") => {
      const matching = products.filter((p) => p.unit === "ml" && p.milkType === milkType);
      return {
        confirmedLitres: Math.round((matching.reduce((s, p) => s + p.confirmedTotalQty, 0) / 1000) * 100) / 100,
        estimatedLitres: Math.round((matching.reduce((s, p) => s + p.estimatedAdditionalQty, 0) / 1000) * 100) / 100,
        bufferLitres: Math.round((matching.reduce((s, p) => s + p.bufferQty, 0) / 1000) * 100) / 100,
        recommendedLitres: Math.round((matching.reduce((s, p) => s + p.recommendedOrderQty, 0) / 1000) * 100) / 100,
      };
    };

    return {
      generatedAt: new Date().toISOString(),
      startDate,
      endDate,
      horizonDays,
      bufferPct,
      routeId: params.routeId ?? null,
      methodNote:
        "Confirmed demand comes strictly from scheduled subscriptions, skips, overrides, and approved one-time orders. Additional demand is a separate 14-day trailing simple moving average estimate (zero paid AI/ML services).",
      totals: {
        cowMilk: sumMilk("cow"),
        buffaloMilk: sumMilk("buffalo"),
        otherMilk: sumMilk("other"),
        solidsKg: {
          confirmed: Math.round((products.filter((p) => p.unit === "g").reduce((s, p) => s + p.confirmedTotalQty, 0) / 1000) * 100) / 100,
          estimated: Math.round((products.filter((p) => p.unit === "g").reduce((s, p) => s + p.estimatedAdditionalQty, 0) / 1000) * 100) / 100,
          buffer: Math.round((products.filter((p) => p.unit === "g").reduce((s, p) => s + p.bufferQty, 0) / 1000) * 100) / 100,
        },
        units: {
          confirmed: products.filter((p) => p.unit === "unit").reduce((s, p) => s + p.confirmedTotalQty, 0),
          estimated: products.filter((p) => p.unit === "unit").reduce((s, p) => s + p.estimatedAdditionalQty, 0),
          buffer: products.filter((p) => p.unit === "unit").reduce((s, p) => s + p.bufferQty, 0),
        },
      },
      products,
      dailyTimeline,
      byRoute: [...byRoute.values()]
        .map((r) => ({
          routeId: r.routeId,
          routeCode: r.routeCode,
          routeName: r.routeName,
          confirmedCowMilkLitres: Math.round((r.confirmedCowMilkMl / 1000) * 100) / 100,
          confirmedBuffaloMilkLitres: Math.round((r.confirmedBuffaloMilkMl / 1000) * 100) / 100,
          confirmedOtherMilkLitres: Math.round((r.confirmedOtherMilkMl / 1000) * 100) / 100,
          confirmedSolidsKg: Math.round((r.confirmedSolidsG / 1000) * 100) / 100,
          confirmedUnits: r.confirmedUnits,
        }))
        .sort((a, b) => a.routeCode.localeCompare(b.routeCode)),
    };
  },
};
