import { afterEach, describe, expect, it, vi } from "vitest";
import { Order } from "../src/models/domain";
import { userRepository } from "../src/repositories/userRepository";
import { notificationService } from "../src/services/notificationService";
import { sendChangeMessages } from "../src/services/subscriptionChangeService";

// Plan v6 S6 review fix: the customer push and the admin message start together, so the
// slowest one (not the sum) decides how long the change reply waits.

const order = { id: "order-1", userId: "user-1" } as Order;
const message = { title: "Delivery updated", body: "Skipped.", type: "delivery_skipped", persistInApp: false } as never;

afterEach(() => vi.restoreAllMocks());

describe("sendChangeMessages runs both sends at the same time", () => {
  it("starts the admin message while a slow customer push is still waiting", async () => {
    vi.spyOn(userRepository, "getProfileById").mockResolvedValue({ name: "Test User" } as never);
    let releaseCustomer!: () => void;
    const events: string[] = [];
    vi.spyOn(notificationService, "notifyUser").mockImplementation((() => {
      events.push("customer start");
      return new Promise<void>((resolve) => {
        releaseCustomer = () => {
          events.push("customer end");
          resolve();
        };
      });
    }) as never);
    vi.spyOn(notificationService, "notifyAdmins").mockImplementation((async () => {
      events.push("admin start");
      events.push("admin end");
    }) as never);

    const done = sendChangeMessages({ order, message });
    await vi.waitFor(() => expect(events).toContain("admin end"));
    expect(events).toEqual(["customer start", "admin start", "admin end"]);
    releaseCustomer();
    await done;
    expect(events[events.length - 1]).toBe("customer end");
  });

  it("a failing customer push does not stop the admin message, and the reverse", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(userRepository, "getProfileById").mockResolvedValue({ name: "Test User" } as never);
    const notifyUser = vi.spyOn(notificationService, "notifyUser").mockRejectedValue(new Error("push down"));
    const notifyAdmins = vi.spyOn(notificationService, "notifyAdmins").mockResolvedValue(undefined as never);
    await expect(sendChangeMessages({ order, message })).resolves.toBeUndefined();
    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);

    notifyUser.mockResolvedValue({ pushSent: true } as never);
    notifyAdmins.mockRejectedValue(new Error("admin push down"));
    await expect(sendChangeMessages({ order, message })).resolves.toBeUndefined();
    expect(notifyUser).toHaveBeenCalledTimes(2);
    expect(notifyAdmins).toHaveBeenCalledTimes(2);
  });
});
