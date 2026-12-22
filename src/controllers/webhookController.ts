import crypto from "node:crypto";
import { NextFunction, Request, Response } from "express";
import { getWhatsAppConfig } from "../config/ssmConfig";
import { OtpDeliveryStatus } from "../models/domain";
import { authRepository } from "../repositories/authRepository";
import { timingSafeHexEquals, timingSafeUtf8Equals } from "../utils/tokens";

const VALID_STATUSES = new Set<OtpDeliveryStatus>([
  "sent",
  "delivered",
  "read",
  "failed",
]);

interface MetaWebhookStatus {
  id?: unknown;
  status?: unknown;
  timestamp?: unknown;
  errors?: Array<{ code?: unknown; title?: unknown }>;
}

interface MetaWebhookPayload {
  object?: unknown;
  entry?: Array<{
    changes?: Array<{
      field?: unknown;
      value?: {
        statuses?: MetaWebhookStatus[];
      };
    }>;
  }>;
}

export const webhookController = {
  async verifyWhatsappWebhook(req: Request, res: Response, next: NextFunction) {
    try {
      const mode = typeof req.query["hub.mode"] === "string"
        ? req.query["hub.mode"]
        : "";
      const verifyToken =
        typeof req.query["hub.verify_token"] === "string"
          ? req.query["hub.verify_token"]
          : "";
      const challenge =
        typeof req.query["hub.challenge"] === "string"
          ? req.query["hub.challenge"]
          : "";

      if (mode !== "subscribe" || !challenge || !verifyToken) {
        res.status(403).json({
          error: { code: "WEBHOOK_FORBIDDEN", message: "Invalid webhook verification request" },
        });
        return;
      }

      const config = await getWhatsAppConfig();
      if (
        !config.webhookVerifyToken ||
        !timingSafeUtf8Equals(verifyToken, config.webhookVerifyToken)
      ) {
        res.status(403).json({
          error: { code: "WEBHOOK_FORBIDDEN", message: "Webhook verify token mismatch" },
        });
        return;
      }

      res.status(200).type("text/plain").send(challenge);
    } catch (error) {
      next(error);
    }
  },

  async handleWhatsappWebhook(req: Request, res: Response, next: NextFunction) {
    try {
      const signatureHeader = req.headers["x-hub-signature-256"];
      const signature =
        typeof signatureHeader === "string" ? signatureHeader.trim() : "";
      const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;

      if (!signature.startsWith("sha256=") || !Buffer.isBuffer(rawBody)) {
        res.status(403).json({
          error: { code: "INVALID_SIGNATURE", message: "Missing or invalid webhook signature" },
        });
        return;
      }

      const config = await getWhatsAppConfig();
      if (!config.appSecret) {
        res.status(503).json({
          error: { code: "WHATSAPP_MISCONFIGURED", message: "Webhook secret is not configured" },
        });
        return;
      }

      const receivedHex = signature.slice("sha256=".length).toLowerCase();
      const expectedHex = crypto
        .createHmac("sha256", config.appSecret)
        .update(rawBody)
        .digest("hex");

      if (!timingSafeHexEquals(receivedHex, expectedHex)) {
        res.status(403).json({
          error: { code: "INVALID_SIGNATURE", message: "Webhook signature mismatch" },
        });
        return;
      }

      const payload = (req.body ?? {}) as MetaWebhookPayload;
      if (payload.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) {
        res.status(200).json({ received: true, processed: 0 });
        return;
      }

      let processed = 0;
      for (const entry of payload.entry) {
        for (const change of entry?.changes ?? []) {
          const statuses = change?.value?.statuses;
          if (!Array.isArray(statuses)) continue;

          for (const item of statuses) {
            const messageId =
              typeof item?.id === "string" ? item.id.trim() : "";
            const rawStatus =
              typeof item?.status === "string" ? item.status.trim() : "";
            if (!messageId || !VALID_STATUSES.has(rawStatus as OtpDeliveryStatus)) {
              continue;
            }

            const status = rawStatus as OtpDeliveryStatus;
            const firstErr = Array.isArray(item.errors) ? item.errors[0] : undefined;
            const rawCode = firstErr?.code;
            const errorCode =
              rawCode !== undefined && rawCode !== null ? String(rawCode) : null;
            const errorTitle =
              typeof firstErr?.title === "string" ? firstErr.title : null;
            const tsSeconds = Number(item.timestamp);
            const updatedAt =
              Number.isFinite(tsSeconds) && tsSeconds > 0
                ? new Date(tsSeconds * 1000).toISOString()
                : new Date().toISOString();

            const result = await authRepository.updateDeliveryStatusByMessageId({
              messageId,
              status,
              errorCode,
              updatedAt,
            });
            console.info("[WhatsAppWebhook] Status event", {
              status,
              errorCode,
              errorTitle,
              matched: result.updated,
            });
            if (result.updated) {
              processed += 1;
            }
          }
        }
      }

      res.status(200).json({ received: true, processed });
    } catch (error) {
      next(error);
    }
  },
};
