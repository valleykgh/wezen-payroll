'use client';

import Link from 'next/link';
import { useRef, useState } from 'react';
import { apiFetch } from '@/lib/api-client';

type ShiftType = 'AM' | 'PM' | 'NOC';
type Payload = { facilityId: string; role: string; shiftType: ShiftType; date: string; workersNeeded: number; specialInstructions: string; visibility: 'PUBLIC' };
const shiftTypes: ShiftType[] = ['AM', 'PM', 'NOC'];
const labels = { AM: 'Day · AM', PM: 'Evening · PM', NOC: 'Night · NOC' };
function todayValue() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
export function PostShiftForm() {
  const [role, setRole] = useState('CNA');
  const [types, setTypes] = useState<ShiftType[]>(['AM']);
  const [date, setDate] = useState(todayValue);
  const [endDate, setEndDate] = useState('');
  const [workers, setWorkers] = useState(1);
  const [instructions, setInstructions] = useState('');
  const [busy, setBusy] = useState(false);
  const [posted, setPosted] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [partial, setPartial] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const batch = useRef<Payload[]>([]);
  const completed = useRef(0);
  const inFlight = useRef(false);
  const today = todayValue();
  const dates = getDateRange(date, endDate || date);
  const count = dates.length * types.length;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (inFlight.current || uncertain || posted) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      if (!partial) {
        if (!dates.length || date < today) throw new Error('Choose today or a future date, with the end on or after the start.');
        if (!types.length) throw new Error('Choose at least one shift.');
        if (!Number.isInteger(workers) || workers < 1) throw new Error('Enter a whole number of workers, at least 1.');
        const me = await apiFetch<{ data: { facilityId?: string | null } }>('/api/auth/me');
        if (!me.data.facilityId) throw new Error('Your account is not linked to a facility.');
        batch.current = dates.flatMap((day) => types.map((shiftType) => ({ facilityId: me.data.facilityId!, role, shiftType, date: day, workersNeeded: workers, specialInstructions: instructions.trim(), visibility: 'PUBLIC' as const })));
        completed.current = 0;
      }
      setProgress({ done: completed.current, total: batch.current.length });
      while (completed.current < batch.current.length) {
        try {
          await apiFetch('/api/shifts', { method: 'POST', body: JSON.stringify(batch.current[completed.current]) });
        } catch (err) {
          // A timeout can occur after the server created a shift. Do not retry it blindly.
          setPartial(true);
          setUncertain(true);
          throw err;
        }
        completed.current += 1;
        setProgress({ done: completed.current, total: batch.current.length });
      }
      setMessage(`${completed.current} shift${completed.current === 1 ? '' : 's'} posted successfully.`);
      setPartial(false);
      setPosted(true);
      batch.current = [];
      completed.current = 0;
      setInstructions('');
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Could not post shifts.';
      setError(`${completed.current ? `${completed.current} of ${batch.current.length} shifts confirmed posted. ` : ''}${detail}`);
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-4 rounded-3xl bg-white p-5 ring-1 ring-slate-200">
      <div><h2 className="text-xl font-bold text-slate-950">Post a shift</h2><p className="mt-1 text-sm text-slate-600">Choose who you need and when. Shift times use your facility defaults.</p></div>
      {message && <p role="status" className="rounded-2xl border border-emerald-300 bg-emerald-50 p-4 font-semibold text-emerald-900">{message} <Link href="/app/facility/shifts/index.html" className="underline">View posted shifts</Link></p>}
      {error && <div role="alert" className="rounded-2xl border border-rose-300 bg-rose-50 p-4 text-sm text-rose-900"><p>{error}</p>{uncertain && <p className="mt-2">The last post may have reached the server. <Link href="/app/facility/shifts/index.html" className="font-bold underline">Review posted shifts</Link> before posting again.</p>}</div>}
      <fieldset disabled={busy || partial || posted} className="grid gap-4 disabled:opacity-60">
        <label className="text-sm font-bold text-slate-900">1. Professional needed<select value={role} onChange={(e) => setRole(e.target.value)} className="mt-2 w-full rounded-xl border border-slate-300 p-3"><option>CNA</option><option>LVN</option><option>RN</option></select></label>
        <fieldset><legend className="text-sm font-bold text-slate-900">2. Shift</legend><div className="mt-2 grid grid-cols-3 gap-2">{shiftTypes.map((type) => <button key={type} type="button" aria-pressed={types.includes(type)} onClick={() => setTypes((current) => current.includes(type) ? current.filter((t) => t !== type) : [...current, type])} className={`min-h-12 rounded-xl p-2 text-xs font-bold ${types.includes(type) ? 'bg-cyan-700 text-white' : 'border border-slate-300 text-slate-700'}`}>{labels[type]}</button>)}</div></fieldset>
        <div className="grid gap-3"><label className="text-sm font-bold text-slate-900">3. Date<input type="date" value={date} min={today} required onChange={(e) => setDate(e.target.value)} className="mt-2 w-full rounded-xl border border-slate-300 p-3" /></label><label className="text-sm font-semibold text-slate-700">Repeat through (optional)<input type="date" value={endDate} min={date || today} onChange={(e) => setEndDate(e.target.value)} className="mt-2 w-full rounded-xl border border-slate-300 p-3" /></label></div>
        <label className="text-sm font-bold text-slate-900">4. Workers needed per shift<input type="number" min={1} step={1} required value={workers} onChange={(e) => setWorkers(Number(e.target.value))} className="mt-2 w-full rounded-xl border border-slate-300 p-3" /></label>
        <label className="text-sm font-semibold text-slate-700">Instructions (optional)<textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} className="mt-2 min-h-24 w-full rounded-xl border border-slate-300 p-3" /></label>
      </fieldset>
      <div className="rounded-2xl bg-cyan-50 p-4 text-sm text-cyan-950"><p className="font-bold">{count} shift{count === 1 ? '' : 's'} · {workers || 0} worker{workers === 1 ? '' : 's'} per shift</p><p className="mt-1">Nearby shift alerts follow each worker’s saved preferences.</p></div>
      {busy && <p role="status" className="text-sm font-semibold text-cyan-800">Posting… {progress.done} of {progress.total} confirmed. Keep this screen open.</p>}
      {posted ? <button type="button" onClick={() => { setPosted(false); setMessage(''); setDate(''); setEndDate(''); }} className="min-h-12 rounded-xl bg-cyan-700 p-3 font-bold text-white">Post another shift</button> : <button type="submit" disabled={busy || uncertain || !count} className="min-h-12 rounded-xl bg-cyan-700 p-3 font-bold text-white disabled:opacity-50">{busy ? 'Posting…' : `Post ${count === 1 ? 'shift' : `${count} shifts`}`}</button>}
      <Link href="/app/facility/availability/index.html" className="rounded-xl border border-slate-300 p-3 text-center text-sm font-semibold text-slate-700">Prefer to invite workers? See availability</Link>
    </form>
  );
}

function getDateRange(start: string, end: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return [];
  const first = new Date(`${start}T12:00:00Z`);
  const last = new Date(`${end}T12:00:00Z`);
  if (!Number.isFinite(first.getTime()) || !Number.isFinite(last.getTime()) || last < first) return [];
  const result: string[] = [];
  for (const day = new Date(first); day <= last; day.setUTCDate(day.getUTCDate() + 1)) {
    if (result.length >= 366) return [];
    result.push(day.toISOString().slice(0, 10));
  }
  return result;
}
