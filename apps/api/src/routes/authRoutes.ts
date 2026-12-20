import {checkMicrosoftSession} from "../services/microsoftRuntime";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import bcrypt from "bcrypt";
import { prisma } from "../prisma";
import { signToken, setAuthCookie, clearAuthCookie } from "../auth";
import { requireAuth } from "../middleware/authMiddleware";
import {
  createOtpAuthUri,
  createQrDataUrl,
  decryptTotpSecret,
  encryptTotpSecret,
  findRecoveryCodeHash,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  signMfaChallenge,
  verifyMfaChallenge,
  verifyTotp,
} from "../mfa";

export const authRoutes = Router();

const ADMIN_ROLES = new Set(["SUPER_ADMIN", "PAYROLL_ADMIN", "HR_ADMIN"]);
const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: "Too many login attempts. Please wait and try again." },
});

type TurnstileResult = {
  success: boolean;
  hostname?: string;
  action?: string;
  "error-codes"?: string[];
};

async function verifyPayrollTurnstile(token: string, remoteIp?: string) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) throw new Error("TURNSTILE_SECRET_KEY is not configured");

  const body = new URLSearchParams({
    secret,
    response: token,
  });
  if (remoteIp) body.set("remoteip", remoteIp);

  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!response.ok) throw new Error(`Turnstile verification failed (${response.status})`);

  const result = await response.json() as TurnstileResult;
  return {
    ...result,
    success:
      result.success &&
      result.action === "payroll_login" &&
      result.hostname?.toLowerCase() === "payroll.wezenstaffing.com",
  };
}

async function notifyStaffingActivation(staffingProfessionalId: string | null | undefined) {
  if (!staffingProfessionalId) return;
  const secret = String(process.env.PAYROLL_INTEGRATION_SECRET || "");
  if (!secret) return;
  const base = String(process.env.STAFFING_API_URL || "https://api.wezenstaffing.com").replace(/\/+$/, "");
  const response = await fetch(`${base}/api/integrations/payroll/activated`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-integration-secret": secret },
    body: JSON.stringify({ staffingProfessionalId }),
  });
  if (!response.ok) throw new Error(`Staffing activation callback failed (${response.status})`);
}

/**
 * Employee self-signup:
 * - creates Employee
 * - creates User linked to Employee
 */
authRoutes.post("/register", async (req, res) => {
  const { email, password, legalName, preferredName } = req.body || {};
  if (!email || !password || !legalName) {
    return res.status(400).json({ error: "email, password, legalName are required" });
  }

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) return res.status(409).json({ error: "Email already in use" });

  const passwordHash = await bcrypt.hash(password, 10);

  const employee = await prisma.employee.create({
    data: { email, legalName, preferredName: preferredName ?? null, hourlyRateCents: 0, active: true },
  });

  const user = await prisma.user.create({
    data: {
      email,
      passwordHash,
      role: "EMPLOYEE",
      employeeId: employee.id,
      active: true,
    mustChangePassword: false,
    passwordUpdatedAt: new Date(),   
},
  });

  const token = signToken({ sub: user.id, role: user.role, employeeId: user.employeeId });
  setAuthCookie(res, token);

  res.json({
    token,
    user: { id: user.id, email: user.email, role: user.role, employeeId: user.employeeId },
    mustChangePassword: user.mustChangePassword,
  });
});

authRoutes.post("/change-password", requireAuth, async (req, res) => {
  try {
    const userId = req.user!.id;
    const { currentPassword, newPassword } = req.body || {};

    if (!newPassword || String(newPassword).length < 8) {
      return res.status(400).json({ error: "newPassword must be at least 8 characters" });
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: "User not found" });
    if (!user.active) return res.status(403).json({ error: "User is inactive" });

    if (!user.mustChangePassword) {
      if (!currentPassword) {
        return res.status(400).json({ error: "currentPassword required" });
      }

      const ok = await bcrypt.compare(currentPassword, user.passwordHash);
      if (!ok) return res.status(401).json({ error: "Invalid current password" });
    }

    const passwordHash = await bcrypt.hash(String(newPassword), 10);

    await prisma.user.update({
      where: { id: userId },
      data: {
        passwordHash,
        mustChangePassword: false,
        passwordUpdatedAt: new Date(),
      },
    });

    res.json({ ok: true });
  } catch (e) {
    console.error("POST /api/auth/change-password failed:", e);
    res.status(500).json({ error: "Failed to change password" });
  }
});

const loginHandler = async (req: any, res: any) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: "email and password required" });
  }

  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      id: true,
      email: true,
      passwordHash: true,
      role: true,
      employeeId: true,
      active: true,
      mustChangePassword: true,
      totpSecretEncrypted: true,
      totpEnabledAt: true,
      totpRecoveryCodesHash: true,
    },
  });

  if (!user) return res.status(401).json({ error: "Invalid credentials" });
  if (!user.active) return res.status(403).json({ error: "User is inactive" });

  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) return res.status(401).json({ error: "Invalid credentials" });

  if (ADMIN_ROLES.has(user.role)) {
    const setupRequired = !user.totpEnabledAt || !user.totpSecretEncrypted;
    let setup: { qrDataUrl: string; manualKey: string } | undefined;

    if (setupRequired) {
      const secret = generateTotpSecret();
      await prisma.user.update({
        where: { id: user.id },
        data: {
          totpSecretEncrypted: encryptTotpSecret(secret),
          totpEnabledAt: null,
          totpRecoveryCodesHash: [],
        },
      });
      const uri = createOtpAuthUri(user.email, secret);
      setup = {
        qrDataUrl: await createQrDataUrl(uri),
        manualKey: secret,
      };
    }

    return res.json({
      mfaRequired: true,
      setupRequired,
      challengeToken: signMfaChallenge({
        userId: user.id,
        role: user.role,
        setup: setupRequired,
      }),
      setup,
    });
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: new Date() },
  });

  const token = signToken({
    sub: user.id,
    role: user.role,
    employeeId: user.employeeId,
  });
  setAuthCookie(res, token);
  res.json({
    token,
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
      employeeId: user.employeeId,
    },
    mustChangePassword: user.mustChangePassword,
  });
};

authRoutes.post("/login", loginRateLimiter, loginHandler);

authRoutes.post("/web-login", loginRateLimiter, async (req, res) => {
  const turnstileToken = String(req.body?.turnstileToken || "").trim();
  if (!turnstileToken) {
    return res.status(400).json({ error: "Complete the Cloudflare security verification." });
  }

  try {
    const result = await verifyPayrollTurnstile(turnstileToken, req.ip);
    if (!result.success) {
      console.warn("PAYROLL WEB LOGIN BLOCKED turnstile", {
        ip: req.ip,
        hostname: result.hostname,
        action: result.action,
        errors: result["error-codes"],
      });
      return res.status(403).json({ error: "Security verification failed. Please try again." });
    }
    return loginHandler(req, res);
  } catch (error) {
    console.error("POST /api/auth/web-login verification failed:", error);
    return res.status(500).json({ error: "Security verification is temporarily unavailable." });
  }
});

authRoutes.post("/mfa/verify", loginRateLimiter, async (req, res) => {
  try {
    const challengeToken = String(req.body?.challengeToken || "");
    const code = String(req.body?.code || "").trim();
    const challenge = verifyMfaChallenge(challengeToken);

    if (!challenge || !ADMIN_ROLES.has(challenge.role)) {
      return res.status(401).json({ error: "The verification session expired. Please sign in again." });
    }

    const user = await prisma.user.findUnique({
      where: { id: challenge.userId },
      select: {
        id: true,
        email: true,
        role: true,
        employeeId: true,
        active: true,
        mustChangePassword: true,
        totpSecretEncrypted: true,
        totpRecoveryCodesHash: true,
      },
    });

    if (
      !user ||
      !user.active ||
      !ADMIN_ROLES.has(user.role) ||
      !user.totpSecretEncrypted
    ) {
      return res.status(401).json({ error: "The verification session is no longer valid." });
    }

    if(challenge.microsoftIdentityId&&!await checkMicrosoftSession(challenge.microsoftIdentityId,challenge.microsoftIdentityVersion||"",user.id))return res.status(403).json({error:"Permission denied. Contact your administrator."});
    const secret = decryptTotpSecret(user.totpSecretEncrypted);
    let recoveryCodes: string[] | undefined;

    if (challenge.setup) {
      if (!verifyTotp(secret, code)) {
        return res.status(401).json({ error: "That authenticator code is incorrect. Please try again." });
      }
      recoveryCodes = generateRecoveryCodes();
      await prisma.user.update({
        where: { id: user.id },
        data: {
          totpEnabledAt: new Date(),
          totpRecoveryCodesHash: recoveryCodes.map(hashRecoveryCode),
        },
      });
    } else {
      const validTotp = verifyTotp(secret, code);
      const usedRecoveryHash = validTotp
        ? null
        : findRecoveryCodeHash(user.totpRecoveryCodesHash, code);

      if (!validTotp && !usedRecoveryHash) {
        return res.status(401).json({ error: "That authenticator or recovery code is incorrect." });
      }

      if (usedRecoveryHash) {
        await prisma.user.update({
          where: { id: user.id },
          data: {
            totpRecoveryCodesHash: user.totpRecoveryCodesHash.filter(
              (hash) => hash !== usedRecoveryHash
            ),
          },
        });
      }
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    const token = signToken({
      sub: user.id,
      role: user.role,
      employeeId: user.employeeId,
      ...(challenge.microsoftIdentityId?{microsoftIdentityId:challenge.microsoftIdentityId,microsoftIdentityVersion:challenge.microsoftIdentityVersion}:{}),
    });
    setAuthCookie(res, token);

    return res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        employeeId: user.employeeId,
      },
      mustChangePassword: challenge.microsoftIdentityId?false:user.mustChangePassword,
      next:challenge.returnTo,
      recoveryCodes,
    });
  } catch (error) {
    console.error("POST /api/auth/mfa/verify failed:", error);
    return res.status(500).json({ error: "Failed to verify authenticator code." });
  }
});

authRoutes.get("/invite", async (req, res) => {
  const token = String(req.query.token || "");
  const invite = await prisma.invite.findUnique({
    where: { token },
    select: { expiresAt: true, usedAt: true, employee: { select: { legalName: true, email: true, addressLine1: true, addressLine2: true, city: true, state: true, zip: true } } },
  });
  if (!invite || invite.usedAt || invite.expiresAt < new Date()) return res.status(400).json({ error: "Invalid or expired invite" });
  return res.json({ employee: invite.employee, expiresAt: invite.expiresAt });
});

authRoutes.post("/accept-invite", async (req, res) => {
  try {
    const { token, password, addressLine1, addressLine2, city, state, zip, ssnLast4 } = req.body || {};
    if (!token || !password || String(password).length < 8) return res.status(400).json({ error: "token and password of at least 8 characters are required" });
    if (!String(addressLine1 || "").trim() || !String(city || "").trim() || !/^[A-Za-z]{2}$/.test(String(state || "").trim()) || !/^\d{5}(-\d{4})?$/.test(String(zip || "").trim())) {
      return res.status(400).json({ error: "Complete payroll address is required" });
    }
    if (!/^\d{4}$/.test(String(ssnLast4 || ""))) return res.status(400).json({ error: "Last four SSN digits are required" });

    const invite = await prisma.invite.findUnique({
      where: { token: String(token) },
      select: {
        id: true,
        employeeId: true,
        email: true,
        expiresAt: true,
        usedAt: true,
        employee: { select: { id: true, email: true, externalMappings: { where: { externalSystem: "WEZEN_STAFFING", active: true }, select: { staffingProfessionalId: true }, take: 1 } } },
      },
    });

    if (!invite) return res.status(400).json({ error: "Invalid invite token" });
    if (invite.usedAt) return res.status(400).json({ error: "Invite already used" });
    if (new Date(invite.expiresAt).getTime() < Date.now()) return res.status(400).json({ error: "Invite expired" });

    // Prefer invite.email if present, else employee.email
    const email = invite.email ?? invite.employee?.email;
    if (!email) return res.status(400).json({ error: "Invite missing employee email" });

    const employeeId = invite.employee?.id ?? invite.employeeId;
    if (!employeeId) return res.status(404).json({ error: "Employee not found" });

    const passwordHash = await bcrypt.hash(password, 10);

    await prisma.employee.update({
      where: { id: employeeId },
      data: {
        addressLine1: String(addressLine1).trim(), addressLine2: String(addressLine2 || "").trim() || null,
        city: String(city).trim(), state: String(state).trim().toUpperCase(), zip: String(zip).trim(), ssnLast4: String(ssnLast4),
      },
    });

    // Create user if missing; otherwise set password

    const user = await prisma.user.upsert({
  where: { email },
  update: {
    passwordHash,
    employeeId,
    role: "EMPLOYEE",
    active: true,
    mustChangePassword: false,
    passwordUpdatedAt: new Date(),
  },
  create: {
    email,
    passwordHash,
    role: "EMPLOYEE",
    employeeId,
    active: true,
    mustChangePassword: false,
    passwordUpdatedAt: new Date(),
  },
  select: {
    id: true,
    email: true,
    role: true,
    employeeId: true,
    mustChangePassword: true,
  },
});   

    await prisma.invite.update({
      where: { id: invite.id },
      data: { usedAt: new Date() },
    });

    try {
      await notifyStaffingActivation(invite.employee?.externalMappings[0]?.staffingProfessionalId);
    } catch (callbackError) {
      console.error("Payroll activation staffing callback failed:", callbackError);
    }

    const jwt = signToken({ sub: user.id, role: user.role, employeeId: user.employeeId });
    setAuthCookie(res, jwt);
    res.json({ user });
  } catch (e) {
    console.error("POST /api/auth/accept-invite failed:", e);
    res.status(500).json({ error: "Failed to accept invite" });
  }
});

authRoutes.get("/me", requireAuth, async (req, res) => {
  try {
    const userId = req.user!.id;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        role: true,
        employeeId: true,
        active: true,
        mustChangePassword: true,
      },
    });

    if (!user) {
      clearAuthCookie(res);
      return res.status(404).json({ error: "User not found" });
    }

    if (!user.active) {
      clearAuthCookie(res);
      return res.status(403).json({ error: "User is inactive" });
    }

    res.json({
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        employeeId: user.employeeId,
      },
      mustChangePassword: user.mustChangePassword,
    });
  } catch (e) {
    console.error("GET /api/auth/me failed:", e);
    res.status(500).json({ error: "Failed to fetch current user" });
  }
});

authRoutes.post("/logout", async (_req, res) => {
  clearAuthCookie(res);
  res.json({ ok: true });
});
