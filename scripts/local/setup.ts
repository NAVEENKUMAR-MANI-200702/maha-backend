import { applyLocalEnv, assertLocalTarget, closeLocalDatabase } from "./localEnv";

applyLocalEnv();

async function main() {
  // src/ is loaded only after applyLocalEnv() has run.
  const { env } = await import("../../src/config/env");
  assertLocalTarget(process.env.MONGODB_URI, process.env.MONGODB_DB_NAME ?? "");

  const { initializeMongoSchema } = await import("../../src/models/mongoSchema");
  type Product = import("../../src/models/domain").Product;
  const { collection } = await import("../../src/config/mongodb");
  const { productRepository } = await import("../../src/repositories/productRepository");
  const { configRepository } = await import("../../src/repositories/configRepository");

  // Needs the local replica set (transactions). Creates the collections and indexes; safe to repeat.
  await initializeMongoSchema();

  const createdAt = "2026-01-01T00:00:00.000Z";
  const base = {
    price: 0,
    originalPrice: 0,
    createdAt,
    updatedAt: createdAt,
  };
  const products: Product[] = [
    {
      ...base,
      id: "local-milk",
      name: "Local Test Milk",
      mainImage: "https://example.com/local-milk.png",
      description: "LOCAL-ONLY sample milk subscription",
      isRecurringOrder: true,
      price: 30,
      originalPrice: 35,
      quantities: {
        // Base and highest price: the distance price rule. The km prices stay beside them (not used while both are set).
        "500 ml": {
          basePrice: 30,
          highestPrice: 33,
          distancePricing: [
            { minKm: 0, maxKm: 5, price: 30 },
            { minKm: 5, maxKm: null, price: 35 },
          ],
        },
        "750 ml": {
          basePrice: 45,
          highestPrice: 49,
          distancePricing: [
            { minKm: 0, maxKm: 5, price: 45 },
            { minKm: 5, maxKm: null, price: 49 },
          ],
        },
        "1 litre": {
          basePrice: 60,
          highestPrice: 65,
          distancePricing: [
            { minKm: 0, maxKm: 5, price: 58 },
            { minKm: 5, maxKm: null, price: 65 },
          ],
        },
      },
    },
    {
      ...base,
      id: "local-paneer",
      name: "Local Test Paneer",
      mainImage: "https://example.com/local-paneer.png",
      description: "LOCAL-ONLY sample paneer",
      isRecurringOrder: false,
      price: 90,
      originalPrice: 100,
      quantities: {
        "200 g": { distancePricing: [{ minKm: 0, maxKm: null, price: 90 }] },
      },
    },
    {
      ...base,
      id: "local-ghee",
      name: "Local Test Ghee",
      mainImage: "https://example.com/local-ghee.png",
      description: "LOCAL-ONLY sample ghee (out of stock)",
      isRecurringOrder: false,
      isOutOfStock: true,
      price: 350,
      originalPrice: 380,
      quantities: {
        "500 g": { distancePricing: [{ minKm: 0, maxKm: null, price: 350 }] },
      },
    },
    {
      ...base,
      id: "local-deleted",
      name: "Local Test Deleted",
      mainImage: "https://example.com/local-deleted.png",
      description: "LOCAL-ONLY sample deleted product, must never appear",
      isRecurringOrder: false,
      price: 10,
      originalPrice: 10,
      deletedAt: "2020-01-01T00:00:00.000Z",
      quantities: {
        "1 litre": { distancePricing: [{ minKm: 0, maxKm: null, price: 10 }] },
      },
    },
  ];

  for (const product of products) {
    // Safe to repeat: a product that is already there is replaced, not duplicated.
    await (await collection("products")).deleteOne({ id: product.id });
    await productRepository.create(product);
  }
  // Made-up hub point (Chennai centre), never the live value. A center you already set
  // (point, name, address, limit) is kept; only what is missing is filled in.
  const storedHub = await configRepository.getHubLocation();
  const hub = await configRepository.setHubLocation({
    latitude: 13.0827,
    longitude: 80.2707,
    highestPriceKm: 15,
    ...storedHub,
  });
  console.log(`Hub location is ${hub.latitude}, ${hub.longitude}, highest price from ${hub.highestPriceKm} km.`);
  console.log(
    `Local database ${process.env.MONGODB_DB_NAME} is ready with ${products.length} sample products (one is deleted and stays hidden).`,
  );
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(closeLocalDatabase);
