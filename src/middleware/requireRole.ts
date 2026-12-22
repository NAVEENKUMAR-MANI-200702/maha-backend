import { NextFunction, Request, Response } from "express";
import { needsPhonePassword, UserRole } from "../models/domain";
import { AppError } from "./errorHandler";

export function requireUserProfile(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  if (!req.auth) {
    return next(new AppError("Authentication required", 401, "UNAUTHORIZED"));
  }
  if (!req.auth.user) {
    return next(new AppError("User profile not found", 404, "USER_NOT_FOUND"));
  }
  return next();
}

export function requireCompletedCustomer(req: Request, _res: Response, next: NextFunction) {
  const user = req.auth?.user;
  if (!user || (user.role === "user" && (
    !user.phoneNumber || !user.phoneVerified || !user.profileCompleted || needsPhonePassword(user)
  ))) {
    return next(new AppError("Complete your profile before ordering.", 403, "PROFILE_INCOMPLETE"));
  }
  return next();
}

export function requireNotBlocked(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  if (req.auth?.user?.isBlocked) {
    return next(
      new AppError(
        "Your account has been blocked. Please contact admin.",
        403,
        "USER_BLOCKED",
      ),
    );
  }
  return next();
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) {
      return next(new AppError("Authentication required", 401, "UNAUTHORIZED"));
    }
    if (!req.auth.user) {
      return next(new AppError("User profile not found", 403, "FORBIDDEN"));
    }
    if (!allowedRoles.includes(req.auth.user.role)) {
      return next(new AppError("Insufficient permissions", 403, "FORBIDDEN"));
    }
    return next();
  };
}

export function requireSelfOrAdmin(paramName = "userId") {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) {
      return next(new AppError("Authentication required", 401, "UNAUTHORIZED"));
    }
    const targetUserId = req.params[paramName];
    const isAdmin = req.auth.user?.role === "admin";
    if (!isAdmin && req.auth.uid !== targetUserId) {
      return next(new AppError("Insufficient permissions", 403, "FORBIDDEN"));
    }
    return next();
  };
}
