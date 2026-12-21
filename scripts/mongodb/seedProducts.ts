import { env } from "../../src/config/env";
import { collection, closeDatabase } from "../../src/config/mongodb";
import { STAGING_PRODUCTS } from "./stagingProducts";

async function main() {
  if (env.NODE_ENV === "production" || !/stag/i.test(env.MONGODB_DB_NAME)) {
    throw new Error("This sample catalog can only be seeded into a staging database.");
  }
  console.log("Staging catalog", {
    products: STAGING_PRODUCTS.length,
    subscriptions: STAGING_PRODUCTS.filter(product => product.isRecurringOrder).length,
    daily: STAGING_PRODUCTS.filter(product => !product.isRecurringOrder).length,
  });
  if (!process.argv.includes("--apply")) {
    console.log("Dry run. Add --apply to insert missing products. Existing products are preserved.");
    return;
  }
  try {
    const now = new Date().toISOString();
    const products = await collection("products");
    const result = await products.bulkWrite(STAGING_PRODUCTS.map(product => ({
      updateOne: {
        filter: { id: product.id },
        update: { $setOnInsert: { ...product, createdAt: now, updatedAt: now } },
        upsert: true,
      },
    })));
    const seeded = await products.find({ id: { $in: STAGING_PRODUCTS.map(product => product.id) } }).toArray();
    if (seeded.length !== STAGING_PRODUCTS.length) throw new Error("Catalog verification failed.");
    console.log("Staging products ready", { inserted: result.upsertedCount, existing: result.matchedCount, total: seeded.length });
  } finally {
    await closeDatabase();
  }
}

void main().catch(() => {
  console.error("Product seeding failed. Check the staging configuration and database permissions.");
  process.exitCode = 1;
});
