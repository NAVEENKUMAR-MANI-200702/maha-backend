import {
  DeleteTableCommand,
  DynamoDBClient,
  ResourceNotFoundException,
} from "@aws-sdk/client-dynamodb";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { assertLocalTarget } from "../../scripts/local/localEnv";
import { createLocalTable } from "../../scripts/local/table";
import { env } from "../../src/config/env";
import { Product } from "../../src/models/domain";
import { configRepository } from "../../src/repositories/configRepository";
import { deliveryRepository } from "../../src/repositories/deliveryRepository";
import { orderRepository } from "../../src/repositories/orderRepository";
import { paymentRepository } from "../../src/repositories/paymentRepository";
import { productRepository } from "../../src/repositories/productRepository";
import { addressService } from "../../src/services/addressService";
import { deliveryService } from "../../src/services/deliveryService";
import { orderService } from "../../src/services/orderService";
import { userService } from "../../src/services/userService";
import { buildSchedule, businessToday } from "../../src/utils/schedule";
import dayjs from "dayjs";

// Own table (vitest runs the local files in parallel). Runs before src/ is imported.
vi.hoisted(() => {
  process.env.DYNAMODB_TABLE_NAME = "maha-localScheduleTestDb";
});

const client = new DynamoDBClient({ region: env.AWS_REGION, endpoint: process.env.DYNAMODB_ENDPOINT });

async function dropTable() {
  try {
    await client.send(new DeleteTableCommand({ TableName: (process.env.DYNAMODB_TABLE_NAME ?? "") }));
  } catch (error) {
    if (!(error instanceof ResourceNotFoundException)) throw error;
  }
}

const addressInput = {
  customName: "Home",
  contactName: "Test",
  phoneNumber: "9999999999",
  houseNumber: "1",
  locality: "Main Road",
  landmark: "Near park",
  city: "Chennai",
  country: "India",
  state: "TN",
  postalCode: "600001",
  latitude: "13.0827",
  longitude: "80.2707",
  addressType: "Home" as const,
};

describe("create-with-frequency on a real DynamoDB engine", () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");

  beforeAll(async () => {
    assertLocalTarget(process.env.DYNAMODB_ENDPOINT, (process.env.DYNAMODB_TABLE_NAME ?? ""));
    expect((process.env.DYNAMODB_TABLE_NAME ?? "")).toBe("maha-localScheduleTestDb");
    await dropTable();
    await createLocalTable(client, (process.env.DYNAMODB_TABLE_NAME ?? ""));
    await configRepository.setHubLocation({ latitude: 13.0827, longitude: 80.2707 });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const milk: Product = {
      id: "local-milk",
      name: "Local Test Milk",
      description: "LOCAL-ONLY",
      isRecurringOrder: true,
      price: 30,
      originalPrice: 35,
      createdAt,
      updatedAt: createdAt,
      mainImage: "https://example.com/p.png",
      quantities: {
        "500 ml": { distancePricing: [{ minKm: 0, maxKm: null, price: 30 }] },
      },
    } as Product;
    await productRepository.create(milk);
  });

  afterEach(() => {
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  afterAll(async () => {
    fetchSpy.mockRestore();
    await dropTable();
  });

  it("S1: selected weekdays create the maps, rows and payment from the same dates; approve; deliver one", async () => {
    const uid = "sched-user-1";
    await userService.bootstrapOrGetMe({
      uid,
      email: `${uid}@example.com`,
      name: "Sched User",
      phoneNumber: "",
      photoURL: "",
    });
    const user = await addressService.addAddress(uid, addressInput, true);
    const addressId = user!.addresses![0].id;

    // Every second weekday starting with tomorrow's, so at least tomorrow is scheduled in any month.
    const startDate = dayjs(businessToday()).add(1, "day").format("YYYY-MM-DD");
    const first = dayjs(startDate).day();
    const weekdays = [first, (first + 2) % 7, (first + 4) % 7];
    const schedule = { startDate, frequency: "weekdays" as const, weekdays };
    const built = buildSchedule(schedule, businessToday());
    if (!built.ok) throw new Error(built.error);
    const total = built.dates.length * 30;

    const address = (await userService.getMe(uid)).addresses!.find((a) => a.id === addressId)!;
    const order = await orderService.placeRecurringOrder(uid, {
      orderItems: [
        { productId: "local-milk", quantityKey: "500 ml", quantity: "500 ml", price: 30, totalPrice: total },
      ],
      pricingSnapshot: { distanceKm: 1, quantityPrices: { "500 ml": 30 } },
      totalPrice: total,
      recurrenceType: "custom" as never,
      quantity: "500 ml",
      routineType: "morning",
      activationDate: null,
      durationDays: 1,
      address,
      paymentDetails: { userId: uid, amount: total, method: "cod", success: false },
      schedule,
    });

    const stored = (await orderRepository.getById(order.id))!;
    expect(Object.keys(stored.deliveryDates ?? {}).sort()).toEqual(built.dates);
    expect(stored.schedule).toMatchObject({ frequency: "weekdays", startDate });
    expect(stored.scheduleVersion).toBe(0);
    expect(stored.status).toBe("pending");

    const rows = await deliveryRepository.listByOrderId(order.id);
    expect(rows.map((r) => `${r.date}|${r.slot}`).sort()).toEqual(built.dates.map((d) => `${d}|morning`));
    expect((await paymentRepository.getById(stored.paymentId))!.amount).toBe(stored.totalPrice);
    expect(stored.totalPrice).toBe(total);

    await addressService.reviewAddressApproval({
      userId: uid,
      addressId,
      isApproved: "approved",
      orderIds: [order.id],
    });
    expect((await orderRepository.getById(order.id))!.status).toBe("in-progress");

    const result = await deliveryService.updateDeliveryBatch({
      orderIds: [order.id],
      date: startDate,
      slot: "morning",
      outcome: "delivered",
      agentId: "agent-1",
      agentName: "Agent One",
    });
    expect(result.updatedIds).toEqual([order.id]);
    expect((await orderRepository.getById(order.id))!.deliveredPrice).toBe(30);
  });
});
