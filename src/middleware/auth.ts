import { NextFunction, Request, Response } from "express";
import { verifyFirebaseIdToken } from "../config/firebaseAdmin";
import { User } from "../models/domain";
import { userRepository } from "../repositories/userRepository";
import {
  isBackendIssuedToken,
  verifyBackendAccessToken,
} from "../utils/tokens";
import { AppError } from "./errorHandler";

export interface AuthContext {
  uid: string;
  firebaseUid?: string;
  authProvider?: string;
  emailVerified?: boolean;
  email: string;
  name: string;
  phoneNumber: string;
  photoURL: string;
  user: User | null;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export async function authenticate(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new AppError(
        "Missing or invalid Authorization header",
        401,
        "UNAUTHORIZED",
      );
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      throw new AppError("Empty authentication token", 401, "UNAUTHORIZED");
    }

    if (isBackendIssuedToken(token)) {
      const payload = verifyBackendAccessToken(token);
      if (!payload) {
        throw new AppError(
          "Invalid or expired session token",
          401,
          "TOKEN_EXPIRED",
        );
      }

      const canonicalUid = await userRepository.resolveAccountUid(payload.sub);
      const user = await userRepository.getProfileById(canonicalUid);
      req.auth = {
        uid: canonicalUid,
        email: user?.email ?? "",
        name: user?.fullName || user?.name || "",
        phoneNumber: user?.phoneNumber ?? "",
        photoURL: user?.profileImage || user?.photoURL || "",
        user,
      };
      return next();
    }

    let decoded;
    try {
      decoded = await verifyFirebaseIdToken(token);
    } catch {
      throw new AppError(
        "Invalid or expired authentication token",
        401,
        "UNAUTHORIZED",
      );
    }

    const canonicalUid = await userRepository.resolveAccountUid(decoded.uid);
    const user = await userRepository.getProfileById(canonicalUid);

    req.auth = {
      uid: canonicalUid,
      firebaseUid: decoded.uid,
      authProvider: decoded.firebase?.sign_in_provider,
      emailVerified: decoded.email_verified === true,
      email: decoded.email ?? "",
      name: decoded.name ?? "",
      phoneNumber: decoded.phone_number ?? "",
      photoURL: decoded.picture ?? "",
      user,
    };

    next();
  } catch (error) {
    next(error);
  }
}
