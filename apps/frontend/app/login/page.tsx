"use client";

import React, { Suspense, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import TurnstileWidget from "../components/TurnstileWidget";

function normalizeApiBase(v?: string) {
  const raw = String(v || "").trim();
  if (!raw) return "http://localhost:4000";
  return raw.replace(/\/+$/, "");
}

function LoginPageInner() {
  const router = useRouter();
  const sp = useSearchParams();

  const mode =
    (sp.get("mode") || "employee").toLowerCase() === "admin" ? "admin" : "employee";

  const API_BASE = useMemo(
    () => normalizeApiBase(process.env.NEXT_PUBLIC_API_URL),
    []
  );

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [mfa, setMfa] = useState<{
    challengeToken: string;
    setupRequired: boolean;
    qrDataUrl?: string;
    manualKey?: string;
  } | null>(null);
  const [code, setCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileResetKey, setTurnstileResetKey] = useState(0);

  function finishLogin(role: string) {
    const adminRole =
      role === "SUPER_ADMIN" ||
      role === "PAYROLL_ADMIN" ||
      role === "HR_ADMIN";
    if (adminRole) {
      router.push("/admin/time-entry");
    } else {
      router.push("/employee");
    }
    router.refresh();
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setLoading(true);

    try {
      if (!turnstileToken) {
        throw new Error("Please complete the Cloudflare security verification.");
      }
      const r = await fetch(`${API_BASE}/api/auth/web-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email, password, turnstileToken }),
      });

      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error || `Login failed (${r.status})`);
      if (j?.mfaRequired && j?.challengeToken) {
        setMfa({
          challengeToken: j.challengeToken,
          setupRequired: Boolean(j.setupRequired),
          qrDataUrl: j.setup?.qrDataUrl,
          manualKey: j.setup?.manualKey,
        });
        setPassword("");
        return;
      }
      if (!j?.user) throw new Error("Login response missing user");

      const role = String(j.user.role || "").toUpperCase();

      if (mode === "admin") {
        const isAdminRole =
          role === "SUPER_ADMIN" ||
          role === "PAYROLL_ADMIN" ||
          role === "HR_ADMIN";

        if (!isAdminRole) {
          throw new Error("This is the ADMIN login page. Please use an Admin account.");
        }

        finishLogin(role);
        return;
      }

      if (role !== "EMPLOYEE") {
        throw new Error("This is the EMPLOYEE login page. Please use an Employee account.");
      }

      finishLogin(role);
    } catch (e: any) {
      setErr(e?.message || "Login failed");
      setTurnstileToken("");
      setTurnstileResetKey((value) => value + 1);
    } finally {
      setLoading(false);
    }
  }

  async function onMfaSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!mfa) return;
    setErr(null);
    setLoading(true);
    try {
      const r = await fetch(`${API_BASE}/api/auth/mfa/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ challengeToken: mfa.challengeToken, code }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error || `Verification failed (${r.status})`);
      if (!j?.user?.role) throw new Error("Verification response missing user");
      if (Array.isArray(j.recoveryCodes) && j.recoveryCodes.length) {
        setRecoveryCodes(j.recoveryCodes);
        return;
      }
      finishLogin(String(j.user.role).toUpperCase());
    } catch (error: any) {
      setErr(error?.message || "Verification failed");
    } finally {
      setLoading(false);
    }
  }

  if (recoveryCodes.length) {
    return (
      <div style={{ maxWidth: 460, margin: "40px auto", padding: 24, border: "1px solid #dbe4ee", borderRadius: 20 }}>
        <h1 style={{ fontSize: 24, marginTop: 0 }}>Save your recovery codes</h1>
        <p>Store these one-time codes somewhere secure. They will not be shown again.</p>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, padding: 16, background: "#f5f7fa", borderRadius: 12, fontFamily: "monospace" }}>
          {recoveryCodes.map((recoveryCode) => <div key={recoveryCode}>{recoveryCode}</div>)}
        </div>
        <button onClick={() => finishLogin("SUPER_ADMIN")} style={{ width: "100%", marginTop: 18, padding: 12, borderRadius: 10, background: "#0891b2", color: "white", border: 0 }}>
          I saved these codes
        </button>
      </div>
    );
  }

  if (mfa) {
    return (
      <div style={{ maxWidth: 460, margin: "40px auto", padding: 24, border: "1px solid #dbe4ee", borderRadius: 20 }}>
        <h1 style={{ fontSize: 24, marginTop: 0 }}>
          {mfa.setupRequired ? "Set up two-factor authentication" : "Enter authenticator code"}
        </h1>
        {mfa.setupRequired ? (
          <>
            <p>Scan this QR code with Google Authenticator, Microsoft Authenticator, Authy, or another authenticator app.</p>
            {mfa.qrDataUrl ? <img src={mfa.qrDataUrl} alt="Authenticator setup QR code" style={{ display: "block", width: 240, height: 240, margin: "18px auto", border: "1px solid #ddd", borderRadius: 12 }} /> : null}
            <div style={{ fontFamily: "monospace", fontSize: 12, overflowWrap: "anywhere", textAlign: "center" }}>
              Manual key: {mfa.manualKey}
            </div>
          </>
        ) : (
          <p>Enter the current six-digit code from your authenticator app. A recovery code also works.</p>
        )}
        <form onSubmit={onMfaSubmit} style={{ display: "grid", gap: 10, marginTop: 18 }}>
          <input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="123456"
            required
            style={{ padding: 12, border: "1px solid #ccc", borderRadius: 8, fontSize: 18, textAlign: "center" }}
          />
          {err ? <div style={{ color: "crimson", fontSize: 13 }}>{err}</div> : null}
          <button disabled={loading} style={{ padding: 12, borderRadius: 10, border: 0, background: "#0891b2", color: "white" }}>
            {loading ? "Verifying..." : mfa.setupRequired ? "Verify and enable" : "Verify"}
          </button>
          <button type="button" onClick={() => { setMfa(null); setCode(""); setErr(null); }} style={{ padding: 8, border: 0, background: "transparent", textDecoration: "underline" }}>
            Back to login
          </button>
        </form>
      </div>
    );
  }

  return (
    <div style={{ maxWidth: 420, margin: "40px auto", padding: 16 }}>
      <div style={{ marginBottom: 12 }}>
        <h1 style={{ fontSize: 24, margin: 0 }}>
          {mode === "admin" ? "Admin Login" : "Employee Login"}
        </h1>
        <div style={{ fontSize: 12, opacity: 0.8, marginTop: 6 }}>
          API: <code>{API_BASE}</code>
        </div>
      </div>

      <form onSubmit={onSubmit} autoComplete="off" style={{ display: "grid", gap: 10 }}>
        <label style={{ display: "grid", gap: 6 }}>
          <span>Email</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            style={{ padding: 10, border: "1px solid #ccc", borderRadius: 8 }}
          />
        </label>

        <label style={{ display: "grid", gap: 6 }}>
          <span>Password</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            style={{ padding: 10, border: "1px solid #ccc", borderRadius: 8 }}
          />
        </label>

        <div style={{ display: "flex", justifyContent: "center" }}>
          <TurnstileWidget
            onVerify={setTurnstileToken}
            resetKey={turnstileResetKey}
          />
        </div>

        {err ? (
          <div style={{ color: "crimson", fontSize: 13, whiteSpace: "pre-wrap" }}>
            {err}
          </div>
        ) : null}

        <button
          disabled={loading || !turnstileToken}
          style={{
            padding: 12,
            borderRadius: 10,
            border: "1px solid #111",
            cursor: loading ? "not-allowed" : "pointer",
          }}
        >
          {loading ? "Signing in..." : "Sign in"}
        </button>
      </form>

      <div style={{ marginTop: 16, fontSize: 13 }}>
        {mode === "admin" ? (
          <a href="/employee/login">Go to Employee Login</a>
        ) : (
          <a href="/employee/login">Employee Login</a>
        )}
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div style={{ padding: 16 }}>Loading...</div>}>
      <LoginPageInner />
    </Suspense>
  );
}
