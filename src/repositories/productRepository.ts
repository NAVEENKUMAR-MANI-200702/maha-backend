import { Document, Filter } from "mongodb";
import { Product } from "../models/domain";
import { collection } from "../config/mongodb";
import { one, many, clean } from "./mongoRepository";

export type ProductCategoryFilter = "all" | "subscription" | "dairy";

export interface ProductPageQuery {
  page: number;
  limit: number;
  category?: ProductCategoryFilter;
  search?: string;
}

export interface ProductPageResult {
  items: Product[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasMore: boolean;
  counts: {
    all: number;
    subscription: number;
    dairy: number;
  };
}

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const buildActiveFilter = (nowIso: string): Filter<Document> => ({
  $or: [
    { deletedAt: { $exists: false } },
    { deletedAt: null },
    { deletedAt: { $gt: nowIso } },
  ],
});

export const productRepository = {
  listAll: () => many<Product>("products", {}, { createdAt: 1, id: 1 }),
  async listPage(query: ProductPageQuery): Promise<ProductPageResult> {
    const col = await collection("products");
    const nowIso = new Date().toISOString();
    const activeFilter = buildActiveFilter(nowIso);
    const trimmedSearch = query.search?.trim() || "";
    const searchFilter: Filter<Document> | null = trimmedSearch
      ? {
          $or: [
            { name: { $regex: escapeRegex(trimmedSearch), $options: "i" } },
            {
              description: {
                $regex: escapeRegex(trimmedSearch),
                $options: "i",
              },
            },
            {
              highlightText: {
                $regex: escapeRegex(trimmedSearch),
                $options: "i",
              },
            },
          ],
        }
      : null;

    const categoryFilter: Filter<Document> | null =
      query.category === "subscription"
        ? { isRecurringOrder: true }
        : query.category === "dairy"
          ? { isRecurringOrder: { $ne: true } }
          : null;

    const clauses: Filter<Document>[] = [activeFilter];
    if (categoryFilter) clauses.push(categoryFilter);
    if (searchFilter) clauses.push(searchFilter);

    const filter: Filter<Document> =
      clauses.length === 1 ? clauses[0] : { $and: clauses };

    const safeLimit = Math.max(1, Math.min(100, Math.floor(query.limit)));
    const safePage = Math.max(1, Math.floor(query.page));
    const skip = (safePage - 1) * safeLimit;

    const [rows, total, allCount, subscriptionCount, dairyCount] =
      await Promise.all([
        col
          .find(filter)
          .sort({ createdAt: 1, id: 1 })
          .skip(skip)
          .limit(safeLimit)
          .toArray(),
        col.countDocuments(filter),
        col.countDocuments(activeFilter),
        col.countDocuments({ $and: [activeFilter, { isRecurringOrder: true }] }),
        col.countDocuments({
          $and: [activeFilter, { isRecurringOrder: { $ne: true } }],
        }),
      ]);

    const totalPages = Math.max(1, Math.ceil(total / safeLimit));

    return {
      items: rows.map((row) => clean<Product>(row)!),
      total,
      page: safePage,
      limit: safeLimit,
      totalPages,
      hasMore: skip + rows.length < total,
      counts: {
        all: allCount,
        subscription: subscriptionCount,
        dairy: dairyCount,
      },
    };
  },
  getById: (id: string) => one<Product>("products", { id }),
  getByIds: (ids: string[]) =>
    many<Product>("products", { id: { $in: [...new Set(ids)] } }, { id: 1 }),
  async create(product: Product) {
    await (await collection("products")).insertOne({ ...product });
    return product;
  },
  async update(id: string, updates: Partial<Product>) {
    const { id: ignoredId, createdAt: ignoredDate, ...rest } = updates;
    const patch = Object.fromEntries(
      Object.entries(rest).filter(([, value]) => value !== undefined),
    );
    if (!Object.keys(patch).length) return this.getById(id);
    return clean<Product>(
      await (
        await collection("products")
      ).findOneAndUpdate({ id }, { $set: patch }, { returnDocument: "after" }),
    );
  },
  async delete(id: string) {
    await (await collection("products")).deleteOne({ id });
  },
};
