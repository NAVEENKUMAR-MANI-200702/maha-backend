import { Router } from "express";
import authRoutes from "./authRoutes";
import configRoutes from "./configRoutes";
import deliveryRoutes from "./deliveryRoutes";
import notificationRoutes from "./notificationRoutes";
import orderRoutes from "./orderRoutes";
import paymentRoutes from "./paymentRoutes";
import productRoutes from "./productRoutes";
import userRoutes from "./userRoutes";
import webhookRoutes from "./webhookRoutes";

const router = Router();

router.use("/auth", authRoutes);
router.use("/users", userRoutes);
router.use("/products", productRoutes);
router.use("/orders", orderRoutes);
router.use("/deliveries", deliveryRoutes);
router.use("/payments", paymentRoutes);
router.use("/notifications", notificationRoutes);
router.use("/config", configRoutes);
router.use("/webhooks", webhookRoutes);

export default router;
