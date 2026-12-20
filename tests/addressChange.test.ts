import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configRepository } from "../src/repositories/configRepository";
import { Address, Order, Product } from "../src/models/domain";
import { configService } from "../src/services/configService";
import { buildOrderPricingSnapshot } from "../src/services/pricingService";
import { activateApprovedOrder } from "../src/utils/pricing";
import fakeCoverage from "./fixtures/fake-coverage.json";

// Address changes of a running subscription (plan v6, slice S3). In-memory table; the
// clock is pinned. This first part covers the helpers that were moved out of the order and
// address services; they must give the results they gave before.

const savedAddress = (extra: Partial<Address> = {}): Address =>
  ({
    id: "addr-1",
    customName: "Home",
    contactName: "Test",
    phoneNumber: "9000000000",
    houseNumber: "12",
    locality: "Behind test school",
    city: "Coimbatore",
    country: "India",
    state: "TN",
    postalCode: "641001",
    latitude: "10.988",
    longitude: "77.05",
    addressType: "Home",
    isDefault: true,
    isApproved: "approved",
    ...extra,
  }) as Address;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("buildOrderPricingSnapshot (moved out of placeRecurringOrder)", () => {
  const product = {
    id: "milk",
    name: "Milk",
    quantities: {
      "500 ml": { basePrice: 60, highestPrice: 65, maxDistanceKm: null, distancePricing: [] },
      "1 litre": { basePrice: 110, highestPrice: 120, maxDistanceKm: 4, distancePricing: [] },
    },
  } as unknown as Product;

  it("holds the distance, the price and base price of every available size, the limit and the centre", () => {
    const snapshot = buildOrderPricingSnapshot(product, 2.0015, {
      latitude: 10.97,
      longitude: 77.05,
      name: "Hub",
      highestPriceKm: 10,
    });
    expect(snapshot).toEqual({
      distanceKm: 2.0015,
      quantityPrices: { "500 ml": 61, "1 litre": 112 },
      basePrices: { "500 ml": 60, "1 litre": 110 },
      highestPriceKm: 10,
      center: { latitude: 10.97, longitude: 77.05, name: "Hub" },
    });
  });

  it("leaves out a size that is too far away, and the limit is null when the centre has none", () => {
    const snapshot = buildOrderPricingSnapshot(product, 5, { latitude: 10.97, longitude: 77.05 });
    expect(snapshot.quantityPrices).toEqual({ "500 ml": 65 });
    expect(snapshot.basePrices).toEqual({ "500 ml": 60 });
    expect(snapshot.highestPriceKm).toBeNull();
    expect(snapshot.center).toEqual({ latitude: 10.97, longitude: 77.05 });
  });
});

describe("activateApprovedOrder (moved out of the approval loop)", () => {
  const waitingOrder = (): Order =>
    ({
      id: "order-wait",
      userId: "user-1",
      orderItems: [{ productId: "milk", quantity: "500 ml", quantityKey: "500 ml", price: 61, totalPrice: 61 * 3 }],
      totalPrice: 183,
      orderDate: "2026-12-16T06:00:00.000Z",
      status: "pending",
      requestedStartDate: Date.parse("2026-12-19T00:00:00+05:30"),
      activationDate: null,
      isRecurring: true,
      recurrenceType: "custom",
      routineType: "morning",
      deliveryDates: { "2026-12-18": { morning: 500 }, "2026-12-19": { morning: 500 }, "2026-12-20": { morning: 500 } },
      deliveryStatus: {
        "2026-12-18": { morning: { status: "pending", quantity: 500, deliveredBy: "N/A", deliveredAt: null, note: "N/A" } },
        "2026-12-19": { morning: { status: "pending", quantity: 500, deliveredBy: "N/A", deliveredAt: null, note: "N/A" } },
        "2026-12-20": { morning: { status: "pending", quantity: 500, deliveredBy: "N/A", deliveredAt: null, note: "N/A" } },
      },
      assignedTo: null,
      deliveredBy: null,
      address: savedAddress({ isApproved: "pending", houseNumber: "old" }),
      paymentId: "pay-wait",
    }) as unknown as Order;

  it("starts the order: in progress, activation on the later of the wish and today (IST), rows reconciled, request date removed", () => {
    const now = new Date("2026-12-17T21:00:00Z"); // 18 Dec 02:30 IST, a UTC server is still on the 17th
    const { order, activationDate } = activateApprovedOrder(waitingOrder(), savedAddress({ houseNumber: "new" }), now);
    expect(activationDate).toBe(Date.parse("2026-12-19T00:00:00+05:30"));
    expect(order.status).toBe("in-progress");
    expect(order.activationDate).toBe(activationDate);
    expect(order).not.toHaveProperty("requestedStartDate");
    expect(order.updatedAt).toBe(now.toISOString());
    expect(order.deliveryStatus?.["2026-12-18"]?.morning?.status).toBe("not_activated");
    expect(order.deliveryStatus?.["2026-12-19"]?.morning?.status).toBe("pending");
  });

  it("without a wish, the activation is today's IST day", () => {
    const base = { ...waitingOrder(), requestedStartDate: null };
    const { activationDate } = activateApprovedOrder(base, savedAddress(), new Date("2026-12-17T21:00:00Z"));
    expect(activationDate).toBe(Date.parse("2026-12-18T00:00:00+05:30"));
  });

  it("copies the delivery fields of the saved address and marks it approved (F1), the order's own flags stay", () => {
    const { order } = activateApprovedOrder(
      waitingOrder(),
      savedAddress({ houseNumber: "new", landmark: "Near the temple", latitude: "10.99", longitude: "77.06", isDefault: false }),
      new Date("2026-12-17T04:30:00Z"),
    );
    expect(order.address).toMatchObject({
      id: "addr-1",
      houseNumber: "new",
      landmark: "Near the temple",
      latitude: "10.99",
      longitude: "77.06",
      isApproved: "approved",
      updatedAt: "2026-12-17T04:30:00.000Z",
    });
  });

  it("does not change the order it is given", () => {
    const input = waitingOrder();
    const copy = structuredClone(input);
    activateApprovedOrder(input, savedAddress(), new Date("2026-12-17T04:30:00Z"));
    expect(input).toEqual(copy);
  });
});

describe("configService.matchCoverageArea (moved from addressService)", () => {
  beforeEach(() => {
    vi.spyOn(configRepository, "getCoverage").mockResolvedValue(fakeCoverage);
  });

  it("returns the area of a point inside the coverage", async () => {
    const area = await configService.matchCoverageArea({ latitude: "10.98", longitude: "77.05" });
    expect(area).toMatchObject({ city: "Coimbatore", state: "Tamil Nadu", country: "India" });
  });

  it("a point outside is 422 ADDRESS_OUTSIDE_COVERAGE with the same text as before", async () => {
    await expect(configService.matchCoverageArea({ latitude: "12", longitude: "77.05" })).rejects.toMatchObject({
      statusCode: 422,
      code: "ADDRESS_OUTSIDE_COVERAGE",
      message:
        "Sorry! We currently deliver only within selected areas of Coimbatore. Please select a location inside the highlighted area.",
    });
  });

  it("no point is 400 ADDRESS_LOCATION_REQUIRED, and no coverage configured returns null", async () => {
    await expect(configService.matchCoverageArea({ latitude: "", longitude: "" })).rejects.toMatchObject({
      statusCode: 400,
      code: "ADDRESS_LOCATION_REQUIRED",
    });
    vi.spyOn(configRepository, "getCoverage").mockResolvedValue(null);
    expect(await configService.matchCoverageArea({ latitude: "12", longitude: "77" })).toBeNull();
  });
});
