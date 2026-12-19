import { Router } from "express";
import { webhookController } from "../controllers/webhookController";

const router = Router();

router.get("/whatsapp", webhookController.verifyWhatsappWebhook);
router.post("/whatsapp", webhookController.handleWhatsappWebhook);

export default router;
