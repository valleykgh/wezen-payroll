'use client';

import {MicrosoftAdminSignIn} from './MicrosoftAdminSignIn';
import {STAFFING_API_BASE_URL} from '@/lib/api-base';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { loginRequest, verifyMfaRequest } from '@/lib/auth-client';
import { FormField } from '@/components/ui/form-field';
import { TextInput } from '@/components/ui/text-input';
import { TurnstileWidget } from '@/components/shared/turnstile-widget';

type LoginFormProps = {
  next?: string;
  portal?: 'professional' | 'facility' | 'admin';
};

export function LoginForm({ next = '', portal = 'professional' }: LoginFormProps) {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [mfa, setMfa] = useState<{
    challengeToken: string;
    setupRequired: boolean;
    qrDataUrl?: string;
    manualKey?: string;
  } | null>(null);
  const [code, setCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [verifiedRole, setVerifiedRole] = useState<string | null>(null);
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileResetKey, setTurnstileResetKey] = useState(0);

  function finishLogin(role: string,returnTo?:string) {
    const params = new URLSearchParams(window.location.search);
    const requestedNextRaw = returnTo||params.get('next') || next;
    const requestedNext = requestedNextRaw.trim();
    const requestedNextLower = requestedNext.toLowerCase();

    let target = '/';
    if (role === 'INTERNAL_ADMIN') {
      target =
        requestedNext && requestedNextLower.startsWith('/admin/')
          ? requestedNext
          : '/admin/workers';
    } else if (['FACILITY_ADMIN', 'FACILITY_STAFF'].includes(role)) {
      target =
        requestedNext && requestedNextLower.startsWith('/facility/')
          ? requestedNext
          : '/facility/dashboard';
    } else if (role === 'PROFESSIONAL') {
      target =
        requestedNext && requestedNextLower.startsWith('/worker/')
          ? requestedNext
          : '/worker/dashboard';
    }
    window.location.assign(target);
  }

async function handleSubmit(e: React.FormEvent) {
  e.preventDefault();
  setSubmitting(true);
  setMessage('');

  try {
    if (!turnstileToken) {
      throw new Error('Please complete the Cloudflare security verification.');
    }
    const result = await loginRequest(email, password, turnstileToken, portal);
    if (result.mfaRequired && result.challengeToken) {
      setMfa({
        challengeToken: result.challengeToken,
        setupRequired: Boolean(result.setupRequired),
        qrDataUrl: result.setup?.qrDataUrl,
        manualKey: result.setup?.manualKey,
      });
      setPassword('');
      return;
    }
    const role = result?.data?.role;
    if (!role) throw new Error('Login response was incomplete.');
    finishLogin(role);
    return;
  } catch (error) {
    setMessage(error instanceof Error ? error.message : 'Login failed');
    setTurnstileToken('');
    setTurnstileResetKey((value) => value + 1);
  } finally {
    setSubmitting(false);
  }
}

  async function handleMfaSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!mfa) return;
    setSubmitting(true);
    setMessage('');
    try {
      const result = await verifyMfaRequest(mfa.challengeToken, code);
      const role = result.data?.role;
      if (!role) throw new Error('Verification response was incomplete.');
      if (result.recoveryCodes?.length) {
        setRecoveryCodes(result.recoveryCodes);
        setVerifiedRole(role);
        return;
      }
      finishLogin(role,(result as any).next);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Verification failed');
    } finally {
      setSubmitting(false);
    }
  }

  if (recoveryCodes.length && verifiedRole) {
    return (
      <div className="rounded-[2rem] border border-slate-200 bg-white p-8 shadow-sm">
        <h2 className="text-2xl font-bold text-slate-950">Save your recovery codes</h2>
        <p className="mt-3 text-sm text-slate-600">
          Store these one-time codes somewhere secure. They will not be shown again.
        </p>
        <div className="mt-5 grid grid-cols-2 gap-2 rounded-2xl bg-slate-50 p-4 font-mono text-sm">
          {recoveryCodes.map((recoveryCode) => (
            <div key={recoveryCode}>{recoveryCode}</div>
          ))}
        </div>
        <button
          type="button"
          onClick={() => finishLogin(verifiedRole)}
          className="mt-6 w-full rounded-full bg-cyan-600 px-6 py-3 text-sm font-semibold text-white"
        >
          I saved these codes
        </button>
      </div>
    );
  }

  if (mfa) {
    return (
      <form onSubmit={handleMfaSubmit} className="rounded-[2rem] border border-slate-200 bg-white p-8 shadow-sm">
        <h2 className="text-2xl font-bold text-slate-950">
          {mfa.setupRequired ? 'Set up two-factor authentication' : 'Enter authenticator code'}
        </h2>
        {mfa.setupRequired ? (
          <>
            <p className="mt-3 text-sm text-slate-600">
              Scan this QR code with Google Authenticator, Microsoft Authenticator, Authy, or another authenticator app.
            </p>
            {mfa.qrDataUrl ? (
              <img src={mfa.qrDataUrl} alt="Authenticator setup QR code" className="mx-auto mt-5 h-60 w-60 rounded-xl border border-slate-200" />
            ) : null}
            <p className="mt-3 break-all text-center font-mono text-xs text-slate-500">
              Manual key: {mfa.manualKey}
            </p>
          </>
        ) : (
          <p className="mt-3 text-sm text-slate-600">
            Open your authenticator app and enter the current six-digit code. A recovery code also works.
          </p>
        )}
        {message ? <div className="mt-5 rounded-2xl bg-rose-50 p-3 text-sm text-rose-700">{message}</div> : null}
        <FormField label="Authentication code" htmlFor="mfa-code">
          <TextInput
            id="mfa-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="123456"
            required
          />
        </FormField>
        <button type="submit" disabled={submitting} className="mt-6 w-full rounded-full bg-cyan-600 px-6 py-3 text-sm font-semibold text-white disabled:opacity-60">
          {submitting ? 'Verifying...' : mfa.setupRequired ? 'Verify and enable' : 'Verify'}
        </button>
        <button type="button" onClick={() => { setMfa(null); setCode(''); setMessage(''); }} className="mt-3 w-full text-sm text-slate-600 underline">
          Back to login
        </button>
      </form>
    );
  }
  return (
    <form
      onSubmit={handleSubmit}
      className="rounded-[2rem] border border-slate-200 bg-white p-8 shadow-sm"
    >
      <div className="text-2xl font-bold tracking-tight text-slate-950">
        {portal === 'admin' ? 'Admin login' : portal === 'facility' ? 'Login for Facilities' : 'Login for Professionals'}
      </div>
      {portal === 'admin'&&<MicrosoftAdminSignIn apiBase={STAFFING_API_BASE_URL} returnTo={next} onLogin={data=>{if(data.mfaRequired&&data.challengeToken){setMfa({challengeToken:data.challengeToken,setupRequired:!!data.setupRequired,qrDataUrl:data.setup?.qrDataUrl,manualKey:data.setup?.manualKey});setPassword('');}else setMessage('Microsoft sign-in response was incomplete.');}} />}
      <p className="mt-3 text-slate-600">
        {portal === 'admin' ? 'Sign in with your approved administrator account.' : portal === 'facility' ? 'Sign in with your facility administrator or staff account.' : 'Sign in with your professional account.'}
      </p>

      {message ? (
        <div className="mt-6 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {message}
        </div>
      ) : null}

      <div className="mt-6 space-y-4">
        <FormField label="Email" htmlFor="email">
          <TextInput
            id="email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
            required
          />
        </FormField>

        <FormField label="Password" htmlFor="password">
          <TextInput
            id="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter password"
            required
          />
        </FormField>
      </div>

      <div className="mt-4 text-right">
        <a
          href="/forgot-password"
          className="text-sm font-medium text-cyan-700 underline underline-offset-4"
        >
          Forgot password?
        </a>
      </div>

      <div className="mt-6 flex justify-center">
        <TurnstileWidget
          action="login"
          onVerify={setTurnstileToken}
          resetKey={turnstileResetKey}
        />
      </div>

      <div className="mt-6">
        <button
          type="submit"
          disabled={submitting || !turnstileToken}
          className="w-full rounded-full bg-cyan-600 px-6 py-3 text-sm font-semibold text-white shadow-sm transition hover:-translate-y-0.5 hover:bg-cyan-700 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {submitting ? 'Signing in...' : 'Sign In'}
        </button>
      </div>

      <div className="mt-6 rounded-2xl bg-slate-50 px-4 py-4 text-sm text-slate-600">
        Use your Wezen Staffing account to access staffing workflows. Payroll access is managed separately through the payroll portal.
      </div>
    </form>
  );
}
