'use client';

import { useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { FileViewer } from '@capacitor/file-viewer';
import { apiFetch, formatApiErrorText } from '@/lib/api-client';
import { getAuthToken, meRequest } from '@/lib/auth-client';
import { STAFFING_API_BASE_URL } from '@/lib/api-base';

type Agreement = {
  id: string; agreementType: string; status: string; sentAt?: string | null;
  signedAt?: string | null; roleSnapshot?: string | null; documentHash?: string | null;
  regularPayRateCents?: number | null; overtimePayRateCents?: number | null;
  doublePayRateCents?: number | null; consentText?: string | null; downloadAvailable?: boolean;
};
const rate = (cents?: number | null) => cents == null ? 'Not set' : `$${(cents / 100).toFixed(2)}/hr`;
const button = 'min-h-12 rounded-2xl bg-cyan-700 px-5 py-3 text-center font-bold text-white disabled:opacity-40';

export function WorkerAgreementsClient() {
  const [agreement, setAgreement] = useState<Agreement | null>(null);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [opening, setOpening] = useState(false);
  const [signing, setSigning] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [consent, setConsent] = useState(false);
  const [hasSignature, setHasSignature] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [preview, setPreview] = useState('');
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const drawing = useRef(false);
  const submitting = useRef(false);
  const previewRef = useRef('');

  async function load() {
    setLoading(true); setError('');
    try {
      const [user, result] = await Promise.all([meRequest(), apiFetch<{data: Agreement[]}>('/api/worker/agreements')]);
      setAgreement(result.data.find(item => item.agreementType === 'ICA') || null);
      setEmail(user.data.email);
      setName(current => current || `${user.data.firstName || ''} ${user.data.lastName || ''}`.trim());
      setNeedsRefresh(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load your agreement. Please refresh.');
      setNeedsRefresh(true);
    } finally { setLoading(false); }
  }

  useEffect(() => { void load(); return () => { if (previewRef.current) URL.revokeObjectURL(previewRef.current); }; }, []);
  useEffect(() => {
    setReviewed(false); setConsent(false); setHasSignature(false);
    drawing.current = false;
    canvas.current?.getContext('2d')?.clearRect(0, 0, 900, 360);
    if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    previewRef.current = ''; setPreview('');
  }, [agreement?.id, agreement?.documentHash, agreement?.status]);

  async function viewPdf(signed = false) {
    if (!agreement || opening) return;
    setOpening(true); setError('');
    try {
      const path = `/api/worker/agreements/${encodeURIComponent(agreement.id)}/${signed ? 'download' : `preview?version=${encodeURIComponent(agreement.documentHash || '')}`}`;
      const token = getAuthToken();
      const response = await fetch(`${STAFFING_API_BASE_URL}${path}`, { credentials: 'include', cache: 'no-store', headers: token ? {Authorization: `Bearer ${token}`} : {} });
      if (!response.ok) {
        if (response.status === 409) setNeedsRefresh(true);
        throw new Error(formatApiErrorText(await response.text(), 'The agreement could not be opened. Please try again.'));
      }
      const blob = await response.blob();
      if (Capacitor.isNativePlatform()) {
        const data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(',')[1]);
          reader.onerror = () => reject(new Error('Unable to read the agreement PDF.'));
          reader.readAsDataURL(blob);
        });
        const file = await Filesystem.writeFile({ directory: Directory.Cache,
          path: `wezen-ica-${signed ? 'signed' : 'review'}-${Date.now()}.pdf`, data, recursive: true });
        await FileViewer.openDocumentFromLocalPath({path: file.uri});
      } else {
        if (previewRef.current) URL.revokeObjectURL(previewRef.current);
        previewRef.current = URL.createObjectURL(blob); setPreview(previewRef.current);
      }
      if (!signed) setReviewed(true);
    } catch (e) { setError(e instanceof Error ? e.message : 'Unable to open the agreement.'); }
    finally { setOpening(false); }
  }

  function point(event: React.PointerEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return {x: (event.clientX - rect.left) * 900 / rect.width, y: (event.clientY - rect.top) * 360 / rect.height};
  }

  async function sign() {
    if (!agreement || !canvas.current || submitting.current || needsRefresh || !reviewed || !hasSignature || !consent || !agreement.documentHash || !agreement.consentText || name.trim().length < 2) return;
    submitting.current = true; setSigning(true); setError(''); setSuccess('');
    try {
      const result = await apiFetch<{data: Agreement}>('/api/worker/agreements/sign', {method: 'POST', body: JSON.stringify({
        agreementType: 'ICA', agreementId: agreement.id, expectedDocumentHash: agreement.documentHash,
        signerName: name.trim(), signerEmail: email, signatureDataUrl: canvas.current.toDataURL('image/png'), consentAccepted: true,
      })});
      setAgreement({...agreement, ...result.data});
      setSuccess('Your ICA is signed. Your signed copy is saved securely and will be emailed to you.');
      window.dispatchEvent(new CustomEvent('wezen-notifications-changed'));
    } catch (e) {
      // A lost response may follow a successful signature. Never retry a legal submission automatically.
      setNeedsRefresh(true);
      setError(`${e instanceof Error ? e.message : 'The signature could not be confirmed.'} Refresh agreement status before trying again.`);
    } finally { submitting.current = false; setSigning(false); }
  }

  const ready = agreement?.status === 'SENT';
  return <div className="grid gap-4">
    {error && <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</div>}
    {success && <div role="status" className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">{success}</div>}
    <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
      <div className="flex items-start justify-between gap-3"><h2 className="text-xl font-bold text-slate-950">Independent Contractor Agreement</h2>
        <button type="button" disabled={loading || signing || opening} onClick={() => void load()} className="min-h-11 shrink-0 text-sm font-bold text-cyan-700 disabled:opacity-40">Refresh status</button></div>
      {loading ? <p role="status" className="mt-4 text-slate-600">Loading your agreement…</p> : <>
        <p className={`mt-4 rounded-2xl p-4 font-semibold ${agreement?.status === 'SIGNED' ? 'bg-emerald-50 text-emerald-900' : 'bg-cyan-50 text-cyan-900'}`}>
          {agreement?.status === 'SIGNED' ? `Signed${agreement.signedAt ? ` on ${new Date(agreement.signedAt).toLocaleDateString()}` : ''}` : ready ? 'Ready for your review and signature' : 'Waiting for Wezen Staffing to issue your agreement.'}</p>
        {(ready || agreement?.status === 'SIGNED') && <>
          <h3 className="mt-5 font-bold text-slate-900">Your issued pay rates{agreement?.roleSnapshot ? ` · ${agreement.roleSnapshot}` : ''}</h3>
          <dl className="mt-3 grid gap-2 text-sm">{[['Regular', rate(agreement?.regularPayRateCents)], ['Overtime', rate(agreement?.overtimePayRateCents)], ['Double time', rate(agreement?.doublePayRateCents)]].map(([label, value]) =>
            <div key={label} className="flex justify-between rounded-xl bg-slate-50 px-4 py-3"><dt>{label}</dt><dd className="font-bold text-slate-950">{value}</dd></div>)}</dl>
        </>}
        {ready && <div className="mt-5 grid gap-3"><h3 className="font-bold text-slate-950">1. Review every page</h3>
          <p className="text-sm leading-6 text-slate-600">Open the full agreement, including your personal details and issued pay rates. Return here when you are ready to sign.</p>
          <button type="button" onClick={() => void viewPdf()} disabled={opening || signing || needsRefresh || !agreement?.documentHash} className={button}>{opening ? 'Opening agreement…' : reviewed ? 'Review full agreement again' : 'Review full agreement'}</button>
          {!agreement?.documentHash && <p className="text-sm text-amber-800">Agreement review is not available yet. Please refresh or contact Wezen Staffing.</p>}
        </div>}
        {agreement?.status === 'SIGNED' && agreement.downloadAvailable && <button type="button" onClick={() => void viewPdf(true)} disabled={opening} className={`mt-5 w-full ${button}`}>{opening ? 'Opening signed copy…' : 'View signed ICA PDF'}</button>}
      </>}
    </section>
    {preview && <section className="rounded-3xl bg-white p-3 ring-1 ring-slate-200"><iframe src={preview} title="Your full ICA PDF" className="h-[65vh] w-full rounded-xl" /><a href={preview} target="_blank" rel="noreferrer" className="block p-3 text-center font-bold text-cyan-700">Open PDF in a larger view</a></section>}
    {ready && !loading && <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
      <h3 className="text-lg font-bold text-slate-950">2. Sign your agreement</h3>
      {!reviewed && <p className="mt-3 text-sm text-slate-600">Open the full agreement above before signing.</p>}
      <label className="mt-4 block text-sm font-semibold text-slate-800" htmlFor="ica-name">Legal name</label>
      <input id="ica-name" value={name} maxLength={120} autoComplete="name" disabled={signing} onChange={e => setName(e.target.value)} className="mt-2 w-full rounded-xl border border-slate-300 p-3" />
      <p className="mt-2 break-all text-sm text-slate-500">Signing as {email}</p>
      <p id="signature-instructions" className="mt-5 text-sm font-semibold text-slate-800">Draw your signature with your finger or stylus</p>
      <canvas ref={canvas} width={900} height={360} aria-label="Draw your signature" aria-describedby="signature-instructions"
        onPointerDown={e => { if (signing || !reviewed) return; drawing.current = true; e.currentTarget.setPointerCapture(e.pointerId); const p = point(e); const context = e.currentTarget.getContext('2d'); context?.beginPath(); context?.moveTo(p.x, p.y); }}
        onPointerMove={e => { if (!drawing.current || signing) return; const p = point(e); const context = e.currentTarget.getContext('2d'); if (context) { context.lineWidth = 4; context.lineCap = 'round'; context.strokeStyle = '#0f172a'; context.lineTo(p.x,p.y); context.stroke(); setHasSignature(true); } }}
        onPointerUp={() => { drawing.current = false; }} onPointerCancel={() => { drawing.current = false; }} onLostPointerCapture={() => { drawing.current = false; }}
        className={`mt-2 h-40 w-full touch-none rounded-xl border-2 ${reviewed ? 'border-cyan-300 bg-white' : 'border-slate-200 bg-slate-50'}`} />
      <button type="button" disabled={signing} onClick={() => { drawing.current = false; canvas.current?.getContext('2d')?.clearRect(0,0,900,360); setHasSignature(false); }} className="min-h-11 text-sm font-bold text-cyan-700">Clear signature</button>
      <label className="mt-3 flex gap-3 text-sm leading-6 text-slate-700"><input type="checkbox" checked={consent} disabled={!reviewed || signing || !agreement?.consentText} onChange={e => setConsent(e.target.checked)} className="mt-1 h-5 w-5 shrink-0" />
        <span>{agreement?.consentText || 'Electronic signature consent is not available. Refresh your agreement before signing.'}</span></label>
      <button type="button" onClick={() => void sign()} disabled={signing || opening || !reviewed || !hasSignature || !consent || !agreement?.documentHash || !agreement?.consentText || name.trim().length < 2 || needsRefresh} className={`mt-5 w-full ${button}`}>{signing ? 'Saving your signature…' : 'Agree and sign ICA'}</button>
      {needsRefresh && <p className="mt-3 text-sm text-amber-800">Use Refresh status above before continuing.</p>}
    </section>}
  </div>;
}
