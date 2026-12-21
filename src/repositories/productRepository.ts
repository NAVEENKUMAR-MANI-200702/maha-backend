import { Product } from "../models/domain";
import { collection } from "../config/mongodb";
import { one, many, clean } from "./mongoRepository";
export const productRepository = {
    listAll: () => many<Product>("products", {}, { createdAt: 1, id: 1 }),
    getById: (id: string) => one<Product>("products", { id }),
    getByIds: (ids: string[]) => many<Product>("products", { id: { $in: [...new Set(ids)] } }, { id: 1 }),
    async create(product: Product) { await (await collection("products")).insertOne({ ...product }); return product; },
    async update(id: string, updates: Partial<Product>) {
        const { id: ignoredId, createdAt: ignoredDate, ...rest } = updates;
        const patch = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
        if (!Object.keys(patch).length)
            return this.getById(id);
        return clean<Product>(await (await collection("products")).findOneAndUpdate({ id }, { $set: patch }, { returnDocument: "after" }));
    },
    async delete(id: string) { await (await collection("products")).deleteOne({ id }); },
};
