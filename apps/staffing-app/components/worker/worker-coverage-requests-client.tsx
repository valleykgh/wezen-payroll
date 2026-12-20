'use client';

import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';

type CoverageCheck = {
  id: string;
  status: 'PENDING' | 'ACCEPTED' | 'DECLINED';
  candidateName: string;
  sentAt: string;
  facilityName: string;
  role: 'CNA' | 'LVN' | 'RN';
  shiftType: 'AM' | 'PM' | 'NOC';
  shiftDate: string;
};

const shiftTimes = { AM: '7:00 AM–3:30 PM', PM: '3:00 PM–11:30 PM', NOC: '11:00 PM–7:30 AM' } as const;

function shiftDateLabel(value: string) {
  return new Date(`${value.slice(0, 10)}T12:00:00.000Z`).toLocaleDateString('en-US', {
    timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric',
  });
}

export function WorkerCoverageRequestsClient() {
  const [checks, setChecks] = useState<CoverageCheck[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [notice, setNotice] = useState('');

  async function load() {
    setLoading(true);
    try {
      const response = await apiFetch<{ data: CoverageCheck[] }>('/api/worker/coverage-checks');
      setChecks(response.data || []);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not load shift requests.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  async function respond(checkId: string, response: 'YES' | 'NO') {
    setBusyId(checkId);
    setNotice('');
    try {
      const result = await apiFetch<{ message: string }>(`/api/worker/coverage-checks/${checkId}/respond`, {
        method: 'POST',
        body: JSON.stringify({ response }),
      });
      setNotice(result.message);
      await load();
      window.dispatchEvent(new CustomEvent('wezen-notifications-changed'));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not save your response.');
    } finally {
      setBusyId('');
    }
  }

  return (
    <div className="grid gap-4">
      {notice ? <div role="status" className="rounded-3xl bg-cyan-50 p-4 text-sm font-bold leading-6 text-cyan-900 ring-1 ring-cyan-200">{notice}</div> : null}
      {loading ? <div className="rounded-3xl bg-white p-5 text-sm text-slate-600 ring-1 ring-slate-200">Loading requests…</div> : null}
      {!loading && checks.length === 0 ? <div className="rounded-3xl bg-white p-5 text-sm text-slate-600 ring-1 ring-slate-200">You do not have any AI shift requests yet.</div> : null}
      {checks.map((check) => (
        <article key={check.id} className={check.status === 'PENDING' ? 'rounded-3xl bg-white p-5 shadow-sm ring-2 ring-cyan-300' : 'rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200'}>
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-xs font-bold uppercase tracking-[0.16em] text-cyan-700">{check.facilityName}</div>
              <h2 className="mt-2 text-xl font-extrabold text-slate-950">{check.role} · {check.shiftType} shift</h2>
              <p className="mt-1 text-sm font-semibold text-slate-600">{shiftDateLabel(check.shiftDate)}</p>
              <p className="mt-1 text-sm font-semibold text-slate-600">{shiftTimes[check.shiftType]}</p>
            </div>
            <span className={check.status === 'PENDING' ? 'rounded-full bg-amber-50 px-3 py-1 text-xs font-extrabold text-amber-800' : check.status === 'ACCEPTED' ? 'rounded-full bg-emerald-50 px-3 py-1 text-xs font-extrabold text-emerald-800' : 'rounded-full bg-slate-100 px-3 py-1 text-xs font-extrabold text-slate-600'}>{check.status === 'PENDING' ? 'Reply needed' : check.status === 'ACCEPTED' ? 'Available' : 'Declined'}</span>
          </div>
          {check.status === 'PENDING' ? (
            <>
              <p className="mt-5 rounded-2xl bg-slate-50 p-4 text-sm leading-6 text-slate-700">Are you available, and may Wezen Staffing share your availability with this facility?</p>
              <div className="mt-4 grid grid-cols-2 gap-3">
                <button type="button" disabled={busyId === check.id} onClick={() => void respond(check.id, 'NO')} className="min-h-12 rounded-2xl bg-slate-100 px-4 py-3 font-extrabold text-slate-700 disabled:opacity-50">Not available</button>
                <button type="button" disabled={busyId === check.id} onClick={() => void respond(check.id, 'YES')} className="min-h-12 rounded-2xl bg-cyan-600 px-4 py-3 font-extrabold text-white disabled:opacity-50">I’m available</button>
              </div>
            </>
          ) : null}
        </article>
      ))}
    </div>
  );
}
