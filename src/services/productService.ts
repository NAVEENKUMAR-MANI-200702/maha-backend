import { randomUUID } from "node:crypto";
import { AppError } from "../middleware/errorHandler";
import { Product } from "../models/domain";
import {
  ProductPageQuery,
  ProductPageResult,
  productRepository,
} from "../repositories/productRepository";
import { mediaService } from "./mediaService";

export const productService = {
  async listProducts(): Promise<Product[]> {
    const products = await productRepository.listAll();
    const now = new Date();
    const active = products.filter(
      (product) => !product.deletedAt || new Date(product.deletedAt) > now,
    );
    return Promise.all(active.map((p) => mediaService.resolveProductImages(p)));
  },

  async listProductsPage(query: ProductPageQuery): Promise<ProductPageResult> {
    const result = await productRepository.listPage(query);
    return {
      ...result,
      items: await Promise.all(
        result.items.map((p) => mediaService.resolveProductImages(p)),
      ),
    };
  },

  async getProductById(productId: string): Promise<Product> {
    const product = await productRepository.getById(productId);
    if (!product) {
      throw new AppError("Product not found", 404, "PRODUCT_NOT_FOUND");
    }
    return mediaService.resolveProductImages(product);
  },

  async createProduct(
    input: Omit<Product, "id" | "createdAt" | "updatedAt">,
  ): Promise<Product> {
    const now = new Date().toISOString();
    const product: Product = {
      ...input,
      mainImage: mediaService.normalizeProductImageForStorage(input.mainImage),
      ...(input.additionalImages
        ? {
            additionalImages: input.additionalImages.map((img) =>
              mediaService.normalizeProductImageForStorage(img),
            ),
          }
        : {}),
      id: randomUUID(),
      createdAt: now,
      updatedAt: now,
    };
    const created = await productRepository.create(product);
    return mediaService.resolveProductImages(created);
  },

  async updateProduct(
    productId: string,
    updates: Partial<Product>,
  ): Promise<Product> {
    const normalized: Partial<Product> = { ...updates };
    if (normalized.mainImage !== undefined) {
      normalized.mainImage = mediaService.normalizeProductImageForStorage(
        normalized.mainImage,
      );
    }
    if (normalized.additionalImages !== undefined) {
      normalized.additionalImages = normalized.additionalImages.map((img) =>
        mediaService.normalizeProductImageForStorage(img),
      );
    }
    const updated = await productRepository.update(productId, {
      ...normalized,
      updatedAt: new Date().toISOString(),
    });
    if (!updated) {
      throw new AppError("Product not found", 404, "PRODUCT_NOT_FOUND");
    }
    return mediaService.resolveProductImages(updated);
  },

  async deleteProduct(productId: string): Promise<void> {
    await productRepository.delete(productId);
  },
};
