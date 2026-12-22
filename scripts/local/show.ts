import { applyLocalEnv, assertLocalTarget } from "./localEnv";

applyLocalEnv();

// Read-only: prints one local user's addresses, orders, payments and schedule rows.
// Usage: npm run local:show -- <email> [YYYY-MM-DD]

function dateOnly(value: number | null | undefined): string {
  if (value === null || value === undefined) return "-";
  const d = new Date(value);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function main() {
  const { env } = await import("../../src/config/env");
  assertLocalTarget(process.env.DYNAMODB_ENDPOINT, (process.env.DYNAMODB_TABLE_NAME ?? ""));
  const { userRepository } = await import("../../src/repositories/userRepository");
  const { orderRepository } = await import("../../src/repositories/orderRepository");
  const { paymentRepository } = await import("../../src/repositories/paymentRepository");
  const { deliveryRepository } = await import("../../src/repositories/deliveryRepository");
  const { configRepository } = await import("../../src/repositories/configRepository");

  const [email, dateArg] = process.argv.slice(2);
  if (!email) {
    console.error("Usage: npm run local:show -- <email> [YYYY-MM-DD]");
    process.exit(1);
  }

  const users = await userRepository.listAllUsers();
  const user = users.find((u) => u.email.toLowerCase() === email.toLowerCase());
  if (!user) {
    console.error(`No local user with email ${email}. Sign in once first.`);
    process.exit(1);
  }

  const hub = await configRepository.getHubLocation();
  console.log(
    `Hub location: ${hub ? `${hub.latitude}, ${hub.longitude}` : "not set (run local:setup)"}`,
  );
  console.log(`User: ${user.uid}  role=${user.role}`);

  const addresses = await userRepository.getAddresses(user.uid);
  console.log(`\nAddresses (${addresses.length}):`);
  for (const a of addresses) {
    console.log(
      `  ${a.id}  name=${a.customName}  landmark=${a.landmark ?? "-"}  isApproved=${a.isApproved}  isDefault=${a.isDefault ?? false}  lat=${a.latitude ?? "-"}  lng=${a.longitude ?? "-"}  updatedAt=${a.updatedAt ?? "-"}`,
    );
  }

  const orders = await orderRepository.listAllByUser(user.uid);
  orders.sort((x, y) => String(y.orderDate).localeCompare(String(x.orderDate)));
  console.log(`\nOrders (${orders.length}, newest first):`);
  for (const o of orders) {
    const payment = o.paymentId ? await paymentRepository.getById(o.paymentId) : null;
    console.log(
      `  ${o.id}  ${o.isRecurring ? "subscription" : "one-time"}  status=${o.status}  addressIsApproved=${o.address?.isApproved ?? "-"}  activationDate=${dateOnly(o.activationDate)}  requestedStartDate=${dateOnly(o.requestedStartDate)}  totalPrice=${o.totalPrice}  deliveredPrice=${o.deliveredPrice ?? "-"}`,
    );
    console.log(
      `    payment record: amount=${payment?.amount ?? "-"} success=${payment?.success ?? "-"} paidAt=${payment?.paidAt ?? "-"}`,
    );
    console.log(
      `    order.paymentDetails: amount=${o.paymentDetails?.amount ?? "-"} success=${o.paymentDetails?.success ?? "-"} paidAt=${o.paymentDetails?.paidAt ?? "-"}`,
    );
    if (o.isRecurring) {
      const days = Object.keys({ ...o.deliveryDates, ...o.deliveryStatus }).sort();
      for (const day of days) {
        const parts = (["morning", "evening"] as const)
          .map((slot) => {
            const s = o.deliveryStatus?.[day]?.[slot];
            const planned = o.deliveryDates?.[day]?.[slot];
            if (!s && planned === undefined) return null;
            return `${slot}: qty=${s?.quantity ?? planned} status=${s?.status ?? "-"} unit=${s?.unitPrice ?? "-"}${s?.deliveredBy ? ` by=${s.deliveredBy}` : ""}`;
          })
          .filter(Boolean);
        console.log(`      ${day}  ${parts.join("  |  ")}`);
      }
    }
  }

  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const date = dateArg ?? dateOnly(tomorrow.getTime());
  console.log(`\nSchedule rows for ${date}:`);
  for (const slot of ["morning", "evening"] as const) {
    const rows = (await deliveryRepository.listByDateAndSlot(date, slot)).filter(
      (row) => row.userId === user.uid,
    );
    console.log(`  ${slot}: ${rows.length === 0 ? "none" : ""}`);
    for (const r of rows) {
      console.log(
        `    order=${r.orderId} slotStatus=${r.slotStatus} addressIsApproved=${r.addressIsApproved} orderStatus=${r.orderStatus} qty=${r.quantity}`,
      );
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
