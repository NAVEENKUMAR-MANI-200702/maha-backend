import { Product } from "../models/domain";
import { productKeys, stripDynamoKeys } from "../models/dynamoKeys";
import {
  batchGetAll,
  deleteItem,
  getItem,
  putItem,
  queryAll,
  updateItem,
} from "./baseRepository";

export const productRepository = {
  async listAll(): Promise<Product[]> {
    return queryAll<Product>({
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: {
        ":pk": "ENTITY#PRODUCT",
      },
    });
  },

  async getById(productId: string): Promise<Product | null> {
    return getItem<Product>({ PK: `PRODUCT#${productId}`, SK: "METADATA" });
  },

  async getByIds(productIds: string[]): Promise<Product[]> {
    const keys = productIds.map((id) => ({
      PK: `PRODUCT#${id}`,
      SK: "METADATA",
    }));
    return batchGetAll<Product>(keys);
  },

  async create(product: Product): Promise<Product> {
    await putItem({
      ...product,
      ...productKeys(product.id, product.createdAt),
    });
    return product;
  },

  async update(
    productId: string,
    updates: Partial<Product>,
  ): Promise<Product | null> {
    const expressionParts: string[] = [];
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};

    const cleanUpdates = Object.entries(updates).filter(
      ([key, value]) => key !== "id" && key !== "createdAt" && value !== undefined,
    );

    cleanUpdates.forEach(([key, value], index) => {
      const attrName = `#f${index}`;
      const attrVal = `:v${index}`;
      names[attrName] = key;
      values[attrVal] = value;
      expressionParts.push(`${attrName} = ${attrVal}`);
    });

    if (expressionParts.length === 0) {
      return this.getById(productId);
    }

    const updated = await updateItem({
      Key: { PK: `PRODUCT#${productId}`, SK: "METADATA" },
      UpdateExpression: `SET ${expressionParts.join(", ")}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ConditionExpression: "attribute_exists(PK)",
      ReturnValues: "ALL_NEW",
    });

    return updated ? stripDynamoKeys<Product>(updated) : null;
  },

  async delete(productId: string): Promise<void> {
    await deleteItem({ PK: `PRODUCT#${productId}`, SK: "METADATA" });
  },
};
