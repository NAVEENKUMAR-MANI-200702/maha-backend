import { NextFunction, Request, Response } from "express";
import { AppError } from "../middleware/errorHandler";
import { authService } from "../services/authService";

function getClientIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.ip || "unknown";
}

function googleIdentity(req: Request) {
  if (req.auth?.authProvider !== "google.com" || !req.auth.firebaseUid || !req.auth.emailVerified) {
    throw new AppError("Sign in with Google again before linking this account.", 403, "GOOGLE_IDENTITY_REQUIRED");
  }
  return req.auth.firebaseUid;
}

export const authController = {
  async checkPhone(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.checkPhoneAvailability(
        req.body.phoneNumber,
        req.body.countryCode,
      );
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async signupSendOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.signupSendOtp(
        req.body.phoneNumber,
        req.body.countryCode,
        getClientIp(req),
      );
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async whatsappSendOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.whatsappSignupSendOtp(
        req.body.phoneNumber,
        req.body.countryCode,
        getClientIp(req),
      );
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async whatsappResendOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.whatsappSignupSendOtp(
        req.body.phoneNumber,
        req.body.countryCode,
        getClientIp(req),
      );
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async whatsappVerifyOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.whatsappSignupVerifyOtp({
        phoneNumber: req.body.phoneNumber,
        countryCode: req.body.countryCode,
        otp: req.body.otp,
        challengeId: req.body.challengeId,
        clientIp: getClientIp(req),
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async whatsappChallengeStatus(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const result = await authService.getWhatsappChallengeStatus({
        challengeId: String(req.params.challengeId),
        phoneNumber: String(req.query.phoneNumber),
        countryCode:
          typeof req.query.countryCode === "string"
            ? req.query.countryCode
            : "+91",
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async signupVerifyOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.signupVerifyOtp(
        req.body.phoneNumber,
        req.body.countryCode,
        req.body.otp,
        getClientIp(req),
        req.body.challengeId,
      );
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async signupComplete(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.signupComplete(req.body);
      res.status(201).json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async loginWithPhone(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.loginWithPhone({
        ...req.body,
        clientIp: getClientIp(req),
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async forgotPasswordSendOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.forgotPasswordSendOtp(
        req.body.phoneNumber,
        req.body.countryCode,
        getClientIp(req),
      );
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async forgotPasswordVerifyOtp(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const result = await authService.forgotPasswordVerifyOtp(
        req.body.phoneNumber,
        req.body.countryCode,
        req.body.otp,
        getClientIp(req),
      );
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async resetPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.resetPassword(req.body);
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async verifyPhoneSendOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.verifyPhoneSendOtp({
        uid: req.auth!.uid,
        phoneNumber: req.body.phoneNumber,
        countryCode: req.body.countryCode,
        clientIp: getClientIp(req),
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async verifyPhoneConfirm(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await authService.verifyPhoneConfirm({
        uid: req.auth!.uid,
        phoneNumber: req.body.phoneNumber,
        countryCode: req.body.countryCode,
        otp: req.body.otp,
        password: req.body.password,
        confirmPassword: req.body.confirmPassword,
        clientIp: getClientIp(req),
      });
      res.json({ data: user });
    } catch (error) {
      next(error);
    }
  },

  async setPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await authService.setPasswordForVerifiedUser({
        uid: req.auth!.uid,
        password: req.body.password,
        confirmPassword: req.body.confirmPassword,
      });
      res.json({ data: user });
    } catch (error) {
      next(error);
    }
  },

  async sendLinkPhoneOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.sendLinkPhoneOtp({
        googleUid: googleIdentity(req),
        currentUid: req.auth!.uid,
        phoneNumber: req.body.phoneNumber,
        countryCode: req.body.countryCode,
        password: req.body.password,
        clientIp: getClientIp(req),
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async linkPhoneAccount(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.linkExistingPhoneAccount({
        googleUid: googleIdentity(req),
        googleEmail: req.auth!.email,
        challengeId: req.body.challengeId,
        clientIp: getClientIp(req),
        currentUid: req.auth!.uid,
        phoneNumber: req.body.phoneNumber,
        countryCode: req.body.countryCode,
        otp: req.body.otp,
        password: req.body.password,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async refreshSession(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.refreshSession(req.body.refreshToken);
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  },

  async logoutSession(req: Request, res: Response, next: NextFunction) {
    try {
      await authService.logoutSession(req.auth!.uid, req.body?.refreshToken);
      res.json({ data: { loggedOut: true } });
    } catch (error) {
      next(error);
    }
  },
};
