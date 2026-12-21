import { MongoError, MongoServerError } from "mongodb";
import { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { env } from "../config/env";

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(
    message: string,
    statusCode = 500,
    code = "INTERNAL_ERROR",
    details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
) {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    });
  }

  if (err instanceof ZodError) {
    return res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid request payload",
        details: err.flatten(),
      },
    });
  }

  if (err instanceof MongoError) {
    const duplicate = err instanceof MongoServerError && err.code === 11000;
    return res.status(duplicate ? 409 : 503).json({ error: {
      code: duplicate ? "DUPLICATE_RECORD" : "DATABASE_UNAVAILABLE",
      message: duplicate ? "This record already exists." : "Database is temporarily unavailable. Please try again.",
    } });
  }
  console.error("Unhandled backend error:", { name: err instanceof Error ? err.name : "unknown" });
  const message =
    env.NODE_ENV === "production"
      ? "An unexpected server error occurred"
      : err instanceof Error
        ? err.message
        : "Unknown error";

  return res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message,
    },
  });
}
