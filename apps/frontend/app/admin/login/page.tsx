"use client";

import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { apiFetch } from "../../lib/api";
import { setSession, AuthedUser } from "../../lib/auth";
import {MicrosoftAdminSignIn} from "../../components/MicrosoftAdminSignIn";
import {apiBase} from "../../lib/api";
import BrandLogo from "../../components/BrandLogo";
import TurnstileWidget from "../../components/TurnstileWidget";

type LoginResp = {
  user?: AuthedUser;
  mustChangePassword?: boolean;
  mfaRequired?: boolean;
  setupRequired?: boolean;
  challengeToken?: string;
  setup?: {
    qrDataUrl: string;
    manualKey: string;
  };
  recoveryCodes?: string[];
  next?:string;
};

function AdminLoginInner() {
  const router = useRouter();
  const sp = useSearchParams();
  const next = sp.get("next") || "/admin";

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mfa, setMfa] = useState<{
    challengeToken: string;
    setupRequired: boolean;
    qrDataUrl?: string;
    manualKey?: string;
  } | null>(null);
  const [code, setCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [verifiedUser, setVerifiedUser] = useState<AuthedUser | null>(null);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileResetKey, setTurnstileResetKey] = useState(0);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);

    try {
      if (!turnstileToken) {
        throw new Error("Please complete the Cloudflare security verification.");
      }
      const data = await apiFetch<LoginResp>("/api/auth/web-login", {
        method: "POST",
        auth: false,
        body: JSON.stringify({ email, password, turnstileToken }),
      });

      if (data.mfaRequired && data.challengeToken) {
        setMfa({
          challengeToken: data.challengeToken,
          setupRequired: Boolean(data.setupRequired),
          qrDataUrl: data.setup?.qrDataUrl,
          manualKey: data.setup?.manualKey,
        });
        setPassword("");
        return;
      }

      if (!data.user) {
        throw new Error("Login response was incomplete.");
      }

      const role = String(data.user.role || "").toUpperCase();
      const isAdminRole =
        role === "SUPER_ADMIN" ||
        role === "PAYROLL_ADMIN" ||
        role === "HR_ADMIN";

      if (!isAdminRole) {
        throw new Error("This login is for admin users only.");
      }

      localStorage.removeItem("payroll_user");
      setSession(data.user);
      router.replace(data.next||next);
    } catch (e: any) {
      setErr(e?.message || "Login failed");
      setTurnstileToken("");
      setTurnstileResetKey((value) => value + 1);
    } finally {
      setBusy(false);
    }
  }

  async function onMfaSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!mfa) return;
    setErr(null);
    setBusy(true);

    try {
      const data = await apiFetch<LoginResp>("/api/auth/mfa/verify", {
        method: "POST",
        auth: false,
        body: JSON.stringify({
          challengeToken: mfa.challengeToken,
          code,
        }),
      });

      if (!data.user) {
        throw new Error("Verification response was incomplete.");
      }

      const role = String(data.user.role || "").toUpperCase();
      if (!["SUPER_ADMIN", "PAYROLL_ADMIN", "HR_ADMIN"].includes(role)) {
        throw new Error("This login is for admin users only.");
      }

      localStorage.removeItem("payroll_user");
      setSession(data.user);

      if (data.recoveryCodes?.length) {
        setVerifiedUser(data.user);
        setRecoveryCodes(data.recoveryCodes);
        return;
      }

      router.replace(data.next||next);
    } catch (error: any) {
      setErr(error?.message || "Verification failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <div className="mx-auto grid min-h-screen max-w-6xl gap-10 px-6 py-10 lg:grid-cols-[1fr_0.95fr] lg:items-center">
        <div>
          <BrandLogo />
          <a
            href="/"
            className="mt-8 inline-flex items-center text-sm font-medium text-slate-500 transition hover:text-slate-900"
          >
            ← Back to payroll home
          </a>

          <div className="mt-8 text-sm font-semibold uppercase tracking-[0.22em] text-cyan-700">
            Admin Portal
          </div>

          <h1 className="mt-4 text-5xl font-bold tracking-tight text-slate-950 sm:text-6xl">
            Secure payroll admin access
          </h1>

          <p className="mt-6 max-w-2xl text-lg leading-8 text-slate-600">
            Sign in to manage time entry, payroll operations, payment workflows,
            and administrative review for Wezen Staffing.
          </p>

          <div className="mt-10 grid gap-4 sm:grid-cols-2">
            <div className="rounded-[1.5rem] border border-slate-200 bg-white p-5 shadow-sm">
              <div className="text-sm font-semibold uppercase tracking-wide text-slate-500">
                Payroll Admin
              </div>
              <div className="mt-2 text-lg font-bold text-slate-950">
                Time entry + payroll control
              </div>
            </div>

            <div className="rounded-[1.5rem] border border-slate-200 bg-white p-5 shadow-sm">
              <div className="text-sm font-semibold uppercase tracking-wide text-slate-500">
                Secure Access
              </div>
              <div className="mt-2 text-lg font-bold text-slate-950">
                Protected admin environment
              </div>
            </div>
          </div>
        </div>

        <div className="rounded-[2rem] border border-slate-200 bg-white p-8 shadow-xl">
          <div className="text-2xl font-bold tracking-tight text-slate-950">
            {recoveryCodes.length
              ? "Save your recovery codes"
              : mfa?.setupRequired
                ? "Set up two-factor authentication"
                : mfa
                  ? "Authenticator verification"
                  : "Admin Login"}
          </div>
          <p className="mt-3 text-slate-600">
            {recoveryCodes.length
              ? "Store these one-time codes somewhere secure. They will not be shown again."
              : mfa?.setupRequired
                ? "Scan the QR code with Google Authenticator, Microsoft Authenticator, Authy, or another authenticator app."
                : mfa
                  ? "Enter the current six-digit code from your authenticator app. A recovery code also works."
                  : "Sign in with your payroll administrator account."}
          </p>

          {!mfa&&!recoveryCodes.length&&<MicrosoftAdminSignIn apiBase={apiBase()} returnTo={next} onLogin={data=>{if(data.mfaRequired&&data.challengeToken){setMfa({challengeToken:data.challengeToken,setupRequired:!!data.setupRequired,qrDataUrl:data.setup?.qrDataUrl,manualKey:data.setup?.manualKey});setPassword("");}else setErr("Microsoft sign-in response was incomplete.");}} />}
          {err ? (
            <div className="mt-6 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
              {err}
            </div>
          ) : null}

          {recoveryCodes.length && verifiedUser ? (
            <div className="mt-6">
              <div className="grid grid-cols-2 gap-2 rounded-2xl bg-slate-50 p-4 font-mono text-sm text-slate-800">
                {recoveryCodes.map((recoveryCode) => (
                  <div key={recoveryCode}>{recoveryCode}</div>
                ))}
              </div>
              <button
                type="button"
                onClick={() => router.replace(next)}
                className="mt-6 inline-flex w-full items-center justify-center rounded-full bg-slate-900 px-6 py-3 text-sm font-semibold text-white"
              >
                I saved these codes
              </button>
            </div>
          ) : mfa ? (
            <form onSubmit={onMfaSubmit} className="mt-6 grid gap-5">
              {mfa.setupRequired && mfa.qrDataUrl ? (
                <img
                  src={mfa.qrDataUrl}
                  alt="Authenticator setup QR code"
                  className="mx-auto h-60 w-60 rounded-2xl border border-slate-200"
                />
              ) : null}
              {mfa.setupRequired ? (
                <div className="break-all text-center font-mono text-xs text-slate-500">
                  Manual key: {mfa.manualKey}
                </div>
              ) : null}
              <label className="grid gap-2">
                <span className="text-sm font-medium text-slate-700">
                  Authentication code
                </span>
                <input
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="123456"
                  required
                  className="rounded-2xl border border-slate-300 bg-white px-4 py-3 text-center text-lg tracking-[0.25em] text-slate-900 outline-none transition focus:border-cyan-500 focus:ring-4 focus:ring-cyan-100"
                />
              </label>
              <button
                disabled={busy}
                className="inline-flex items-center justify-center rounded-full bg-slate-900 px-6 py-3 text-sm font-semibold text-white disabled:opacity-60"
              >
                {busy
                  ? "Verifying..."
                  : mfa.setupRequired
                    ? "Verify and enable"
                    : "Verify"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMfa(null);
                  setCode("");
                  setErr(null);
                }}
                className="text-sm text-slate-500 underline underline-offset-4"
              >
                Back to login
              </button>
            </form>
          ) : (
          <form onSubmit={onSubmit} autoComplete="off" className="mt-6 grid gap-5">
            <label className="grid gap-2">
              <span className="text-sm font-medium text-slate-700">Email</span>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="rounded-2xl border border-slate-300 bg-white px-4 py-3 text-slate-900 outline-none transition focus:border-cyan-500 focus:ring-4 focus:ring-cyan-100"
              />
            </label>

            <label className="grid gap-2">
              <span className="text-sm font-medium text-slate-700">Password</span>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                className="rounded-2xl border border-slate-300 bg-white px-4 py-3 text-slate-900 outline-none transition focus:border-cyan-500 focus:ring-4 focus:ring-cyan-100"
              />
            </label>

            <div className="flex justify-center">
              <TurnstileWidget
                onVerify={setTurnstileToken}
                resetKey={turnstileResetKey}
              />
            </div>

            <button
              disabled={busy || !turnstileToken}
              className="inline-flex items-center justify-center rounded-full bg-slate-900 px-6 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {busy ? "Signing in..." : "Sign In"}
            </button>

            <div className="text-sm text-slate-500">
              Employee?{" "}
              <a
                href="/employee/login"
                className="font-semibold text-cyan-700 underline underline-offset-4"
              >
                Go to Employee Login
              </a>
            </div>
          </form>
          )}
        </div>
      </div>
    </div>
  );
}

export default function AdminLoginPage() {
  return (
    <Suspense fallback={<div className="p-6 text-slate-600">Loading...</div>}>
      <AdminLoginInner />
    </Suspense>
  );
}
