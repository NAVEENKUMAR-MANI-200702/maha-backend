import { NextFunction, Request, Response } from "express";
import { productService } from "../services/productService";

export const productController = {
  async list(_req: Request, res: Response, next: NextFunction) {
    try {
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

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const product = await productService.createProduct(req.body);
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
      res.json({ data: product });
    } catch (error) {
      next(error);
    }
  },

  async remove(req: Request, res: Response, next: NextFunction) {
    try {
      await productService.deleteProduct(String(req.params.productId));
      res.json({ data: { deleted: true } });
    } catch (error) {
      next(error);
    }
  },
};
