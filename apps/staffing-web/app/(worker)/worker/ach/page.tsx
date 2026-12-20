'use client';

import { useEffect, useState } from 'react';
import { apiFetch, formatApiErrorText } from '@/lib/api-client';
import { STAFFING_API_BASE_URL } from '@/lib/api-base';

const AUTHORIZATION_TEXT = "I authorize Wezen Staffing to use the banking and Zelle contact information provided above to set up and submit payments owed to me through Wezen Staffing's bank ACH portal or Zelle process. I understand that Wezen Staffing does not initiate payments through this website, and that I may revoke or update this authorization by contacting Wezen Staffing.";

type Enrollment = {
  status: string;
  bankName?: string | null;
  accountType?: string | null;
  accountLast4?: string | null;
  routingLast4?: string | null;
  requestedAt?: string | null;
  submittedAt?: string | null;
  verifiedAt?: string | null;
  rejectionReason?: string | null;
};

export default function AchEnrollmentPage() {
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [message, setMessage] = useState('Loading direct deposit status...');
  const [legalName, setLegalName] = useState('');
  const [bankName, setBankName] = useState('');
  const [accountType, setAccountType] = useState<'CHECKING' | 'SAVINGS'>('CHECKING');
  const [routingNumber, setRoutingNumber] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [confirmAccountNumber, setConfirmAccountNumber] = useState('');
  const [zelleContact, setZelleContact] = useState('');
  const [signatureName, setSignatureName] = useState('');
  const [supportingDocument, setSupportingDocument] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const result = await apiFetch<{ data: Enrollment }>('/api/worker/ach-enrollment');
      setEnrollment(result.data);
      setMessage('');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Failed to load ACH status');
    }
  }

  useEffect(() => { load(); }, []);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      const form = new FormData();
      form.set('legalName', legalName);
      form.set('bankName', bankName);
      form.set('accountType', accountType);
      form.set('routingNumber', routingNumber);
      form.set('accountNumber', accountNumber);
      form.set('confirmAccountNumber', confirmAccountNumber);
      form.set('zelleContact', zelleContact);
      form.set('signatureName', signatureName);
      form.set('authorizationText', AUTHORIZATION_TEXT);
      if (supportingDocument) form.set('supportingDocument', supportingDocument);
      const response = await fetch(`${STAFFING_API_BASE_URL}/api/worker/ach-enrollment`, { method: 'POST', credentials: 'include', body: form });
      const text = await response.text();
      if (!response.ok) throw new Error(formatApiErrorText(text, 'Failed to submit payment information'));
      setMessage('Your ACH and Zelle payment information was submitted securely for payroll review.');
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Failed to submit payment information');
    } finally {
      setBusy(false);
    }
  }

  const canSubmit = enrollment && ['REQUESTED', 'REJECTED', 'UPDATE_REQUESTED'].includes(enrollment.status);

  return (
    <div className="space-y-8">
      <div className="page-gradient rounded-[2rem] p-6">
        <div className="text-sm font-semibold uppercase tracking-[0.2em] text-cyan-700">Direct Deposit</div>
        <h1 className="mt-2 text-3xl font-bold text-slate-950">ACH Direct Deposit Authorization</h1>
        <p className="mt-2 max-w-3xl text-slate-600">Securely provide your ACH and Zelle payment information to Wezen Staffing payroll. Do not email payment information or supporting documents.</p>
      </div>

      {message ? <div className="rounded-2xl border border-cyan-200 bg-cyan-50 px-4 py-3 text-sm text-cyan-900">{message}</div> : null}

      {enrollment && !canSubmit ? (
        <section className="rounded-[1.75rem] border border-slate-200 bg-white p-6 shadow-sm">
          <div className="text-sm font-semibold uppercase tracking-[0.2em] text-cyan-700">Enrollment status</div>
          <h2 className="mt-2 text-2xl font-bold text-slate-950">{enrollment.status.replaceAll('_', ' ')}</h2>
          {enrollment.bankName ? <p className="mt-3 text-sm text-slate-600">Saved account: {enrollment.bankName} ••••{enrollment.accountLast4}</p> : null}
          {enrollment.rejectionReason ? <p className="mt-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-900">Payroll note: {enrollment.rejectionReason}</p> : null}
        </section>
      ) : null}

      {canSubmit ? (
        <form onSubmit={submit} className="rounded-[1.75rem] border border-slate-200 bg-white p-6 shadow-sm">
          <div className="grid gap-5 md:grid-cols-2">
            <label className="text-sm font-semibold text-slate-800">Account holder legal name<input required value={legalName} onChange={(e) => setLegalName(e.target.value)} className="mt-2 w-full rounded-xl border border-slate-300 px-4 py-3 font-normal" /></label>
            <label className="text-sm font-semibold text-slate-800">Bank name<input required value={bankName} onChange={(e) => setBankName(e.target.value)} className="mt-2 w-full rounded-xl border border-slate-300 px-4 py-3 font-normal" /></label>
            <label className="text-sm font-semibold text-slate-800">Account type<select value={accountType} onChange={(e) => setAccountType(e.target.value as 'CHECKING' | 'SAVINGS')} className="mt-2 w-full rounded-xl border border-slate-300 bg-white px-4 py-3 font-normal"><option value="CHECKING">Checking</option><option value="SAVINGS">Savings</option></select></label>
            <label className="text-sm font-semibold text-slate-800">ABA routing number<input required inputMode="numeric" pattern="[0-9]{9}" value={routingNumber} onChange={(e) => setRoutingNumber(e.target.value)} className="mt-2 w-full rounded-xl border border-slate-300 px-4 py-3 font-normal" /></label>
            <label className="text-sm font-semibold text-slate-800">Bank account number<input required inputMode="numeric" value={accountNumber} onChange={(e) => setAccountNumber(e.target.value)} className="mt-2 w-full rounded-xl border border-slate-300 px-4 py-3 font-normal" /></label>
            <label className="text-sm font-semibold text-slate-800">Confirm bank account number<input required inputMode="numeric" value={confirmAccountNumber} onChange={(e) => setConfirmAccountNumber(e.target.value)} className="mt-2 w-full rounded-xl border border-slate-300 px-4 py-3 font-normal" /></label>
            <label className="text-sm font-semibold text-slate-800 md:col-span-2">Zelle mobile number or email address (optional)<input type="text" autoComplete="email tel" value={zelleContact} onChange={(e) => setZelleContact(e.target.value)} placeholder="Mobile number or email address" className="mt-2 w-full rounded-xl border border-slate-300 px-4 py-3 font-normal" /><span className="mt-1 block text-xs font-normal text-slate-500">Provide this if you would like to receive payments through Zelle.</span></label>
            <label className="text-sm font-semibold text-slate-800 md:col-span-2">Voided check or account snapshot (required)<input required type="file" accept="application/pdf,image/jpeg,image/png" onChange={(e) => setSupportingDocument(e.target.files?.[0] || null)} className="mt-2 block w-full rounded-xl border border-slate-300 px-4 py-3 font-normal" /><span className="mt-1 block text-xs font-normal text-slate-500">Upload a voided check or a clear PDF/JPG/PNG showing both your account number and routing number.</span></label>
          </div>

          <div className="mt-6 rounded-2xl border border-cyan-200 bg-cyan-50 p-4 text-sm leading-6 text-slate-700">{AUTHORIZATION_TEXT}</div>
          <label className="mt-5 block text-sm font-semibold text-slate-800">Electronic signature — type your full legal name<input required value={signatureName} onChange={(e) => setSignatureName(e.target.value)} className="mt-2 w-full rounded-xl border border-slate-300 px-4 py-3 font-normal" /></label>
          <button disabled={busy} className="mt-6 inline-flex rounded-full bg-cyan-700 px-5 py-3 text-sm font-semibold text-white disabled:opacity-60">{busy ? 'Submitting securely…' : 'Submit ACH Authorization'}</button>
        </form>
      ) : null}
    </div>
  );
}
