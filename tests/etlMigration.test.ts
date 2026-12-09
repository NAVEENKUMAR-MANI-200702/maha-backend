import { describe, expect, it } from "vitest";
import {
  buildDynamoRequestsFromSnapshotData,
  normalizeTimestamps,
} from "../scripts/migrate-firebase-to-dynamo";
import { Order, Product, User } from "../src/models/domain";

describe("ETL Firestore -> DynamoDB helpers", () => {
  it("recursively converts Firestore Timestamp-like values to ISO-8601 strings", () => {
    const fakeTimestamp = (iso: string) => ({
      toDate: () => new Date(iso),
    });

    const raw = {
      orderDate: fakeTimestamp("2026-12-01T08:00:00.000Z"),
      completedAt: null,
      address: {
        id: "addr-1",
        updatedAt: { _seconds: 1796112000, _nanoseconds: 0 },
      },
      deliveryStatus: {
        "2026-12-02": {
          morning: {
            status: "delivered",
            deliveredAt: fakeTimestamp("2026-12-02T02:00:00.000Z"),
            quantityChange: {
              from: 500,
              to: 1000,
              changedAt: fakeTimestamp("2026-12-01T18:00:00.000Z"),
              changedBy: "u1",
            },
          },
        },
      },
    };

    const normalized = normalizeTimestamps(raw) as any;
    expect(normalized.orderDate).toBe("2026-12-01T08:00:00.000Z");
    expect(normalized.completedAt).toBeNull();
    expect(typeof normalized.address.updatedAt).toBe("string");
    expect(normalized.deliveryStatus["2026-12-02"].morning.deliveredAt).toBe(
      "2026-12-02T02:00:00.000Z",
    );
    expect(
      normalized.deliveryStatus["2026-12-02"].morning.quantityChange.changedAt,
    ).toBe("2026-12-01T18:00:00.000Z");
  });

  it("maps entities and generates schedule adjacency items idempotently", () => {
    const product: Product = {
      id: "prod-1",
      name: "Fresh Cow Milk",
      mainImage: "https://example.com/milk.png",
      quantities: {},
      price: 50,
      originalPrice: 60,
      description: "Pure milk",
      isRecurringOrder: true,
      createdAt: "2026-12-01T00:00:00.000Z",
    };

    const user: User = {
      id: "u1",
      uid: "u1",
      name: "Ravi",
      email: "ravi@example.com",
      notificationToken: "",
      role: "user",
      phoneNumber: "9999999999",
      photoURL: "",
      isBlocked: false,
      createdAt: "2026-12-01T00:00:00.000Z",
    };

    const order: Order = {
      id: "ord-1",
      userId: "u1",
      orderItems: [
        {
          productId: "prod-1",
          quantity: "500 ml",
          price: 50,
          totalPrice: 100,
        },
      ],
      totalPrice: 100,
      orderDate: "2026-12-01T08:00:00.000Z",
      activationDate: 1796169600000,
      status: "in-progress",
      isRecurring: true,
      recurrenceType: "2days",
      routineType: "morning",
      assignedTo: null,
      deliveredBy: null,
      address: {
        id: "addr-1",
        customName: "Home",
        contactName: "Ravi",
        phoneNumber: "9999999999",
        houseNumber: "12",
        locality: "Main",
        city: "Chennai",
        country: "India",
        state: "TN",
        postalCode: "600001",
        addressType: "Home",
        isApproved: "approved",
      },
      paymentId: "pay-1",
      deliveryDates: {
        "2026-12-02": { morning: 500 },
        "2026-12-03": { morning: 500 },
      },
      deliveryStatus: {
        "2026-12-02": {
          morning: {
            status: "delivered",
            quantity: 500,
            deliveredBy: "agent-1",
            deliveredAt: "2026-12-02T07:00:00.000Z",
            note: "Delivered",
          },
        },
        "2026-12-03": {
          morning: {
            status: "pending",
            quantity: 500,
            deliveredBy: "N/A",
            deliveredAt: null,
            note: "N/A",
          },
        },
      },
    };

    const requests = buildDynamoRequestsFromSnapshotData({
      products: [product],
      users: [user],
      addressesByUser: { u1: [order.address] },
      notificationsByUser: {},
      orders: [order],
      payments: [
        {
          id: "pay-1",
          userId: "u1",
          amount: 100,
          method: "cod",
          paidAt: null,
          success: false,
          createdAt: "2026-12-01T08:00:00.000Z",
        },
      ],
      hubLocation: { latitude: 11.078, longitude: 77.037 },
    });

    // 1 product + 1 user + 1 address + 1 order + 2 schedule entries + 1 payment + 1 hubLocation = 8 items
    expect(requests).toHaveLength(8);
  });
});
