import { NextFunction, Request, Response } from "express";
import { ProductCategoryFilter } from "../repositories/productRepository";
import { auditLogService } from "../services/auditLogService";
import { mediaService } from "../services/mediaService";
import { productService } from "../services/productService";

const parseCategory = (value: unknown): ProductCategoryFilter => {
  if (value === "subscription" || value === "dairy") return value;
  return "all";
};

export const productController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const hasPaginationQuery =
        req.query.page !== undefined ||
        req.query.limit !== undefined ||
        req.query.category !== undefined ||
        req.query.search !== undefined;

      if (hasPaginationQuery) {
        const page = req.query.page ? Number(req.query.page) : 1;
        const limit = req.query.limit ? Number(req.query.limit) : 10;
        const category = parseCategory(req.query.category);
        const search =
          typeof req.query.search === "string" ? req.query.search : undefined;

        const result = await productService.listProductsPage({
          page: Number.isFinite(page) && page > 0 ? page : 1,
          limit: Number.isFinite(limit) && limit > 0 ? limit : 10,
          category,
          search,
        });
        res.json({ data: result });
        return;
      }

      const products = await productService.listProducts();
      res.json({ data: products });
    } catch (error) {
      next(error);
    }
  },

  async getById(req: Request, res: Response, next: NextFunction) {
    try {
      const product = await productService.getProductById(String(req.params.productId));
      res.json({ data: product });
    } catch (error) {
      next(error);
    }
  },

  async uploadImage(req: Request, res: Response, next: NextFunction) {
    try {
      const uploaded = await mediaService.uploadProductImage(req.body.imageDataUri);
      void auditLogService.record({
        action: "product.image_upload",
        entityType: "product",
        entityId: uploaded.key,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Uploaded product image (${uploaded.key})`,
      });
      res.status(201).json({ data: uploaded });
    } catch (error) {
      next(error);
    }
  },

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const product = await productService.createProduct(req.body);
      void auditLogService.record({
        action: "product.create",
        entityType: "product",
        entityId: product.id,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Created product "${product.name}"`,
        meta: { isRecurringOrder: product.isRecurringOrder, price: product.price },
      });
      res.status(201).json({ data: product });
    } catch (error) {
      next(error);
    }
  },

  async update(req: Request, res: Response, next: NextFunction) {
    try {
      const product = await productService.updateProduct(
        String(req.params.productId),
        req.body,
      );
      void auditLogService.record({
        action: "product.update",
        entityType: "product",
        entityId: product.id,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Updated product "${product.name}"`,
        meta: { fields: Object.keys(req.body ?? {}) },
      });
      res.json({ data: product });
    } catch (error) {
      next(error);
    }
  },

  async remove(req: Request, res: Response, next: NextFunction) {
    try {
      const productId = String(req.params.productId);
      await productService.deleteProduct(productId);
      void auditLogService.record({
        action: "product.delete",
        entityType: "product",
        entityId: productId,
        actorUid: req.auth!.uid,
        actorName: req.auth!.user?.name || req.auth!.email || req.auth!.uid,
        summary: `Deleted product ${productId}`,
      });
      res.json({ data: { deleted: true } });
    } catch (error) {
      next(error);
    }
  },
};
