'use client';

import { useRef, useState } from 'react';
import { apiFetch } from '@/lib/api-client';

type ShiftType = 'AM' | 'PM' | 'NOC';
type Role = 'CNA' | 'LVN' | 'RN';
type Pool = 'RELATED' | 'WEZEN';
type Criteria = { startDate: string; endDate: string; role: Role; shiftTypes: ShiftType[]; q: string };
type Worker = {
  id: string; firstName?: string | null; lastName?: string | null; email: string; role: Role;
  city?: string | null; state?: string | null; hasWorkedHere: boolean; isApprovedHere: boolean;
  availabilities: Array<{ id: string; date: string; shiftType: ShiftType }>;
};
type SearchResponse = {
  data: Worker[];
  meta: { pool: Pool; canExpand: boolean; relatedWorkerCount: number; expansionDeclined: boolean };
};
type Result = SearchResponse & { criteria: Criteria };
const types: ShiftType[] = ['AM', 'PM', 'NOC'];
const labels = { AM: 'Day · AM', PM: 'Evening · PM', NOC: 'Night · NOC' };
function todayValue() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function formatDate(date: string) {
  return new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function FacilityAvailableWorkersClient() {
  const [startDate, setStartDate] = useState(todayValue);
  const [endDate, setEndDate] = useState('');
  const [role, setRole] = useState<Role>('CNA');
  const [selectedTypes, setSelectedTypes] = useState<ShiftType[]>(['AM']);
  const [q, setQ] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [workersNeeded, setWorkersNeeded] = useState(1);
  const [inviteMessage, setInviteMessage] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  function clearResults() {
    setResult(null);
    setSelectedIds([]);
    setError('');
    setMessage('');
  }
  function toggleType(type: ShiftType) {
    clearResults();
    setSelectedTypes((current) => current.includes(type) ? current.filter((item) => item !== type) : [...current, type]);
  }
  async function fetchWorkers(criteria: Criteria, pool: Pool) {
    const params = new URLSearchParams({ startDate: criteria.startDate, endDate: criteria.endDate, role: criteria.role, shiftTypes: criteria.shiftTypes.join(','), workerPool: pool });
    if (criteria.q) params.set('q', criteria.q);
    const response = await apiFetch<SearchResponse>(`/api/facility/available-workers?${params}`);
    // Do not display the unrestricted response from an older API deployment.
    if (!response.meta || !['RELATED', 'WEZEN'].includes(response.meta.pool)) {
      throw new Error('This feature needs the updated staffing API. Please contact Wezen.');
    }
    return { ...response, criteria };
  }
  async function search(pool: Pool = 'RELATED') {
    if (inFlight.current) return;
    const criteria = pool === 'WEZEN' && result
      ? result.criteria
      : { startDate, endDate: endDate || startDate, role, shiftTypes: selectedTypes, q: q.trim() };
    if (!criteria.startDate || criteria.endDate < criteria.startDate) { setError('Choose a valid start and end date.'); return; }
    if (!criteria.shiftTypes.length) { setError('Choose at least one shift.'); return; }
    inFlight.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    setSelectedIds([]);
    try {
      setResult(await fetchWorkers(criteria, pool));
    } catch (err) {
      setResult(null);
      setError(err instanceof Error ? err.message : 'Could not find available workers.');
    } finally { inFlight.current = false; setBusy(false); }
  }
  async function invite() {
    if (inFlight.current || !result || !selectedIds.length) return;
    if (!Number.isInteger(workersNeeded) || workersNeeded < 1) { setError('Enter a whole number of workers, at least 1.'); return; }
    const selectedWorkers = result.data.filter((worker) => worker.availabilities.some((slot) => selectedIds.includes(slot.id)));
    inFlight.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const response = await apiFetch<{ data: Array<{ shiftId: string }> }>('/api/facility/availability-invitations', {
        method: 'POST',
        body: JSON.stringify({ ...result.criteria, workerPool: result.meta.pool, professionalIds: selectedWorkers.map((worker) => worker.id), availabilityIds: selectedIds, workersNeeded, message: inviteMessage.trim() || undefined }),
      });
      setMessage(`Invitations sent. ${response.data.length} invite-only shift${response.data.length === 1 ? '' : 's'} created.`);
      setResult(null);
      setSelectedIds([]);
      setInviteMessage('');
    } catch (err) {
      setError(`${err instanceof Error ? err.message : 'Could not send invitations.'} Search again before retrying; some invitations may already exist.`);
      setResult(null);
      setSelectedIds([]);
    } finally { inFlight.current = false; setBusy(false); }
  }

  return (
    <div className="grid gap-4">
      <div className="rounded-3xl bg-cyan-700 p-5 text-white"><h2 className="text-xl font-bold">Your familiar workers first</h2><p className="mt-2 text-sm">Find available workers who have completed shifts here or been approved by your facility. If none are available, search other Wezen-approved workers.</p></div>
      <form onSubmit={(event) => { event.preventDefault(); void search(); }} className="rounded-3xl bg-white p-5 ring-1 ring-slate-200">
        <fieldset disabled={busy} className="grid gap-4">
          <label className="text-sm font-bold text-slate-900">Date needed<input type="date" required min={todayValue()} value={startDate} onChange={(event) => { clearResults(); setStartDate(event.target.value); }} className="mt-2 w-full rounded-xl border border-slate-300 p-3" /></label>
          <label className="text-sm font-semibold text-slate-700">Through (optional)<input type="date" min={startDate} value={endDate} onChange={(event) => { clearResults(); setEndDate(event.target.value); }} className="mt-2 w-full rounded-xl border border-slate-300 p-3" /></label>
          <label className="text-sm font-bold text-slate-900">Professional<select value={role} onChange={(event) => { clearResults(); setRole(event.target.value as Role); }} className="mt-2 w-full rounded-xl border border-slate-300 p-3"><option>CNA</option><option>LVN</option><option>RN</option></select></label>
          <fieldset><legend className="text-sm font-bold text-slate-900">Shifts needed</legend><div className="mt-2 grid grid-cols-3 gap-2">{types.map((type) => <button key={type} type="button" aria-pressed={selectedTypes.includes(type)} onClick={() => toggleType(type)} className={`min-h-12 rounded-xl p-2 text-xs font-bold ${selectedTypes.includes(type) ? 'bg-cyan-700 text-white' : 'border border-slate-300 text-slate-700'}`}>{labels[type]}</button>)}</div></fieldset>
          <label className="text-sm font-semibold text-slate-700">Name or email (optional)<input value={q} onChange={(event) => { clearResults(); setQ(event.target.value); }} className="mt-2 w-full rounded-xl border border-slate-300 p-3" /></label>
          <button type="submit" disabled={busy} className="min-h-12 rounded-xl bg-cyan-700 p-3 font-bold text-white disabled:opacity-50">{busy ? 'Working…' : 'Find familiar workers'}</button>
        </fieldset>
      </form>
      {error && <p role="alert" className="rounded-2xl border border-rose-300 bg-rose-50 p-4 text-sm text-rose-900">{error}</p>}
      {message && <p role="status" className="rounded-2xl border border-emerald-300 bg-emerald-50 p-4 text-sm font-semibold text-emerald-900">{message}</p>}
      {result && <section aria-label="Available worker results" className="grid gap-4">
        <div role="status" className={`rounded-2xl border p-4 text-sm ${result.meta.pool === 'WEZEN' ? 'border-amber-300 bg-amber-50 text-amber-950' : 'border-cyan-200 bg-cyan-50 text-cyan-950'}`}>
          <h3 className="font-bold">{result.meta.pool === 'WEZEN' ? 'Other Wezen-approved workers' : 'Workers familiar to your facility'}</h3>
          <p className="mt-1">{result.data.length} worker{result.data.length === 1 ? '' : 's'} available · {formatDate(result.criteria.startDate)}{result.criteria.endDate !== result.criteria.startDate ? ` – ${formatDate(result.criteria.endDate)}` : ''}</p>
          {result.meta.pool === 'WEZEN' && <p className="mt-2">Approved by Wezen. These workers have not completed shifts or been approved at your facility. An invitation does not approve them for a shift.</p>}
          {result.meta.expansionDeclined && <p className="mt-2">Familiar workers are now available, so they are shown first.</p>}
        </div>
        {result.data.length === 0 && <p className="rounded-2xl bg-white p-4 text-sm text-slate-700">{result.meta.pool === 'WEZEN' ? 'No other Wezen-approved workers match this search.' : result.meta.canExpand ? 'No familiar workers are available for these dates and shifts.' : 'No familiar workers match that name. Clear the name to see the available workers.'}</p>}
        {result.meta.pool === 'RELATED' && result.meta.canExpand && <button type="button" disabled={busy} onClick={() => search('WEZEN')} className="min-h-12 rounded-2xl border-2 border-amber-500 bg-amber-50 p-4 font-bold text-amber-950 disabled:opacity-50">Find other Wezen-approved workers</button>}
        {result.data.map((worker) => <article key={worker.id} className="rounded-3xl bg-white p-5 ring-1 ring-slate-200">
          <h3 className="text-lg font-bold text-slate-950">{[worker.firstName, worker.lastName].filter(Boolean).join(' ') || worker.email}</h3>
          <p className="mt-1 text-sm text-slate-600">{worker.role} · {[worker.city, worker.state].filter(Boolean).join(', ') || 'Location not listed'}</p>
          <div className="mt-3 flex flex-wrap gap-2">{worker.hasWorkedHere && <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-bold text-emerald-900">Completed shifts here</span>}{worker.isApprovedHere && <span className="rounded-full bg-cyan-100 px-3 py-1 text-xs font-bold text-cyan-900">Approved here</span>}{!worker.hasWorkedHere && !worker.isApprovedHere && <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-bold text-amber-900">Wezen-approved · New to your facility</span>}</div>
          <fieldset disabled={busy} className="mt-4 grid gap-2"><legend className="mb-2 text-sm font-semibold text-slate-700">Select available shifts to invite</legend>{worker.availabilities.map((slot) => <label key={slot.id} className={`flex min-h-12 items-center justify-between gap-3 rounded-xl border p-3 text-sm font-semibold ${selectedIds.includes(slot.id) ? 'border-cyan-500 bg-cyan-50 text-cyan-950' : 'border-slate-200 text-slate-700'}`}><span>{formatDate(slot.date)} · {labels[slot.shiftType]}</span><input type="checkbox" checked={selectedIds.includes(slot.id)} onChange={() => setSelectedIds((current) => current.includes(slot.id) ? current.filter((id) => id !== slot.id) : [...current, slot.id])} className="h-5 w-5" /></label>)}</fieldset>
        </article>)}
        {result.data.length > 0 && <fieldset disabled={busy} className="grid gap-3 rounded-3xl bg-white p-5 ring-1 ring-slate-200"><legend className="px-2 font-bold text-slate-900">Invite selected workers</legend><label className="text-sm font-semibold text-slate-700">Workers needed per shift<input type="number" min={1} step={1} value={workersNeeded} onChange={(event) => setWorkersNeeded(Number(event.target.value))} className="mt-2 w-full rounded-xl border border-slate-300 p-3" /></label><label className="text-sm font-semibold text-slate-700">Message (optional)<textarea value={inviteMessage} onChange={(event) => setInviteMessage(event.target.value)} className="mt-2 w-full rounded-xl border border-slate-300 p-3" /></label><button type="button" onClick={invite} disabled={busy || !selectedIds.length} className="min-h-12 rounded-xl bg-cyan-700 p-3 font-bold text-white disabled:opacity-50">{busy ? 'Sending…' : `Send invitations (${selectedIds.length})`}</button></fieldset>}
      </section>}
    </div>
  );
}
