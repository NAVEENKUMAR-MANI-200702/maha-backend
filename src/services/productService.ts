import { randomUUID } from "node:crypto";
import { AppError } from "../middleware/errorHandler";
import { Product } from "../models/domain";
import {
  ProductPageQuery,
  ProductPageResult,
  productRepository,
} from "../repositories/productRepository";

export const productService = {
  async listProducts(): Promise<Product[]> {
    const products = await productRepository.listAll();
    const now = new Date();
    return products.filter(
      (product) => !product.deletedAt || new Date(product.deletedAt) > now,
    );
  },

  async listProductsPage(query: ProductPageQuery): Promise<ProductPageResult> {
    return productRepository.listPage(query);
  },

  async getProductById(productId: string): Promise<Product> {
    const product = await productRepository.getById(productId);
    if (!product) {
      throw new AppError("Product not found", 404, "PRODUCT_NOT_FOUND");
    }
    return product;
  },

  async createProduct(
    input: Omit<Product, "id" | "createdAt" | "updatedAt">,
  ): Promise<Product> {
    const now = new Date().toISOString();
    const product: Product = {
      ...input,
      id: randomUUID(),
      createdAt: now,
      updatedAt: now,
    };
    return productRepository.create(product);
  },

  async updateProduct(
    productId: string,
    updates: Partial<Product>,
  ): Promise<Product> {
    const updated = await productRepository.update(productId, {
      ...updates,
      updatedAt: new Date().toISOString(),
    });
    if (!updated) {
      throw new AppError("Product not found", 404, "PRODUCT_NOT_FOUND");
    }
    return updated;
  },

  async deleteProduct(productId: string): Promise<void> {
    await productRepository.delete(productId);
  },
};
