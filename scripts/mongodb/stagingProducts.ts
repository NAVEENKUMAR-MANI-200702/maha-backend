import type { Product } from "../../src/models/domain";

const DEFAULT_MAX_DISTANCE_KM = 25;

const withFlatPrice = (price: number) => ({
  maxDistanceKm: DEFAULT_MAX_DISTANCE_KM,
  distancePricing: [
    { minKm: 0, maxKm: 10, price },
    { minKm: 10, maxKm: DEFAULT_MAX_DISTANCE_KM, price: price + 5 },
  ],
});

/** Sample catalog copied from the app fallback for staging. Prices are for testing. */
export const STAGING_PRODUCTS: Omit<Product, "createdAt" | "updatedAt">[] = [
  // Subscription-based milk products (Morning / Evening / Both daily plans)
  {
    id: "sample-normal-cow-milk",
    name: "Normal Cow Milk",
    mainImage: "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcTsL6HpgSMcQdo0FoGRL9xetqpZgJJMo20VADSS5D6WjePJ9LcSfQ3jTRydRpHFOFhDuMXVuAx385aaGoRm-4WSiuWU5E6GwSYQh8R-T5s&s=10",
    additionalImages: [],
    description:
      "Fresh, farm-sourced cow milk delivered every morning or evening at your doorstep.",
    highlightText: "Daily Fresh",
    price: 56,
    originalPrice: 60,
    isRecurringOrder: true,
    isOutOfStock: false,
    quantities: {
      "500 ml": withFlatPrice(28),
      "1 L": withFlatPrice(56),
    },
  },
  {
    id: "sample-a1-cow-milk",
    name: "A1 Cow Milk",
    mainImage: "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcTsL6HpgSMcQdo0FoGRL9xetqpZgJJMo20VADSS5D6WjePJ9LcSfQ3jTRydRpHFOFhDuMXVuAx385aaGoRm-4WSiuWU5E6GwSYQh8R-T5s&s=10",
    additionalImages: [],
    description:
      "Pure and creamy A1 cow milk, hygienically chilled and delivered daily for your family.",
    highlightText: "Popular",
    price: 62,
    originalPrice: 68,
    isRecurringOrder: true,
    isOutOfStock: false,
    quantities: {
      "500 ml": withFlatPrice(31),
      "1 L": withFlatPrice(62),
    },
  },
  {
    id: "sample-a2-cow-milk",
    name: "A2 Cow Milk",
    mainImage: "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcTsL6HpgSMcQdo0FoGRL9xetqpZgJJMo20VADSS5D6WjePJ9LcSfQ3jTRydRpHFOFhDuMXVuAx385aaGoRm-4WSiuWU5E6GwSYQh8R-T5s&s=10",
    additionalImages: [],
    description:
      "Natural A2 protein milk from desi cows, gentle on digestion and rich in nutrients.",
    highlightText: "Best Seller",
    price: 78,
    originalPrice: 85,
    isRecurringOrder: true,
    isOutOfStock: false,
    quantities: {
      "500 ml": withFlatPrice(39),
      "1 L": withFlatPrice(78),
    },
  },
  {
    id: "sample-buffalo-milk",
    name: "Buffalo Milk",
    mainImage: "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcTsL6HpgSMcQdo0FoGRL9xetqpZgJJMo20VADSS5D6WjePJ9LcSfQ3jTRydRpHFOFhDuMXVuAx385aaGoRm-4WSiuWU5E6GwSYQh8R-T5s&s=10",
    additionalImages: [],
    description:
      "Thick, rich buffalo milk ideal for tea, coffee, homemade curd, and traditional sweets.",
    highlightText: "Full Cream",
    price: 72,
    originalPrice: 78,
    isRecurringOrder: true,
    isOutOfStock: false,
    quantities: {
      "500 ml": withFlatPrice(36),
      "1 L": withFlatPrice(72),
    },
  },

  // Daily one-time products (Add to cart & checkout)
  {
    id: "sample-desi-ghee",
    name: "Pure Desi Ghee",
    mainImage: "",
    additionalImages: [],
    description:
      "Traditional bilona-churned aromatic desi cow ghee made in small batches.",
    highlightText: "Homemade",
    price: 380,
    originalPrice: 420,
    isRecurringOrder: false,
    isOutOfStock: false,
    quantities: {
      "250 ml": withFlatPrice(380),
      "500 ml": withFlatPrice(740),
      "1 L": withFlatPrice(1420),
    },
  },
  {
    id: "sample-fresh-paneer",
    name: "Fresh Paneer",
    mainImage: "",
    additionalImages: [],
    description:
      "Soft, malai-rich fresh paneer prepared daily with zero preservatives.",
    highlightText: "Soft & Fresh",
    price: 110,
    originalPrice: 125,
    isRecurringOrder: false,
    isOutOfStock: false,
    quantities: {
      "200 g": withFlatPrice(110),
      "500 g": withFlatPrice(260),
    },
  },
  {
    id: "sample-fresh-curd",
    name: "Fresh Curd",
    mainImage: "",
    additionalImages: [],
    description:
      "Thick and naturally set farm curd with balanced taste and live probiotics.",
    highlightText: "Thick Set",
    price: 45,
    originalPrice: 50,
    isRecurringOrder: false,
    isOutOfStock: false,
    quantities: {
      "500 g": withFlatPrice(45),
      "1 kg": withFlatPrice(85),
    },
  },
  {
    id: "sample-buttermilk",
    name: "Spiced Buttermilk",
    mainImage: "",
    additionalImages: [],
    description:
      "Refreshing churned buttermilk lightly spiced with ginger, curry leaves, and jeera.",
    highlightText: "Refreshing",
    price: 25,
    originalPrice: 30,
    isRecurringOrder: false,
    isOutOfStock: false,
    quantities: {
      "250 ml": withFlatPrice(25),
      "500 ml": withFlatPrice(45),
    },
  },
];
