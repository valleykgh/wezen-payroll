'use client';

import { FormEvent, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { meRequest } from '@/lib/auth-client';

type ShiftType = 'AM' | 'PM' | 'NOC';
type CoverageRequest = {
  id: string;
  requestText: string | null;
  status: string;
  shiftDate: string;
  shiftType: ShiftType;
  clinicianRole: 'CNA' | 'LVN' | 'RN';
  workersNeeded: number;
  createdAt: string;
};

const shiftTimes: Record<ShiftType, string> = {
  AM: '7:00 AM–3:30 PM',
  PM: '3:00 PM–11:30 PM',
  NOC: '11:00 PM–7:30 AM',
};

const quickPrompts = [
  'Find me 2 CNAs for AM shift today',
  'I need 1 LVN for PM shift today',
  'Find 1 RN for NOC shift tomorrow',
];

const statusCopy: Record<string, { label: string; detail: string; color: string }> = {
  SEARCHING: { label: 'Searching', detail: 'Checking availability now.', color: 'bg-cyan-50 text-cyan-800 ring-cyan-200' },
  WAITING_WORKER: { label: 'Waiting for replies', detail: 'Qualified professionals have been notified.', color: 'bg-amber-50 text-amber-900 ring-amber-200' },
  ADMIN_REVIEW: { label: 'Under review', detail: 'Our staffing team is reviewing the available candidates.', color: 'bg-violet-50 text-violet-900 ring-violet-200' },
  APPROVED: { label: 'Candidate available', detail: 'A candidate confirmed availability. Check your alerts for details.', color: 'bg-emerald-50 text-emerald-900 ring-emerald-200' },
  SEARCH_FAILED: { label: 'Needs attention', detail: 'The search could not be completed. Our staffing team has been notified.', color: 'bg-rose-50 text-rose-900 ring-rose-200' },
};

function dateLabel(value: string) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(new Date(`${value.slice(0, 10)}T12:00:00.000Z`));
}

export function FacilityAiStaffingClient() {
  const [facilityName, setFacilityName] = useState('your facility');
  const [message, setMessage] = useState('');
  const [requests, setRequests] = useState<CoverageRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [assistantMessage, setAssistantMessage] = useState('Tell me what coverage you need, and I’ll help find available staff.');
  const [error, setError] = useState('');

  const today = useMemo(() => new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  }).format(new Date()), []);

  async function loadRequests(quiet = false) {
    if (!quiet) setLoading(true);
    try {
      const response = await apiFetch<{ data: CoverageRequest[] }>('/api/facility/coverage-assistant');
      setRequests(response.data || []);
    } catch (requestError) {
      if (!quiet) setError(requestError instanceof Error ? requestError.message : 'Could not load staffing requests.');
    } finally {
      if (!quiet) setLoading(false);
    }
  }

  useEffect(() => {
    meRequest().then((response) => {
      if (response.data.facilityName) setFacilityName(response.data.facilityName);
    }).catch(() => undefined);
    void loadRequests();
    const interval = window.setInterval(() => void loadRequests(true), 15000);
    return () => window.clearInterval(interval);
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const request = message.trim();
    if (!request || sending) return;

    setSending(true);
    setError('');
    setAssistantMessage('Let me find qualified, available professionals for you…');
    try {
      const response = await apiFetch<{ data: { role: string; shiftType: ShiftType; workersNeeded: number; date: string } }>(
        '/api/facility/coverage-assistant',
        { method: 'POST', body: JSON.stringify({ message: request }) },
      );
      setMessage('');
      setAssistantMessage(
        `I’m looking for ${response.data.workersNeeded} ${response.data.role}${response.data.workersNeeded === 1 ? '' : 's'} for the ${response.data.shiftType} shift (${shiftTimes[response.data.shiftType]}) on ${dateLabel(response.data.date)}. I’ll update this request as people respond.`,
      );
      await loadRequests(true);
    } catch (requestError) {
      const detail = requestError instanceof Error ? requestError.message : 'I could not start that search.';
      setError(detail);
      setAssistantMessage('I need a little more information before I can start. Include the role, AM/PM/NOC shift, and day.');
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="grid gap-5">
      <section className="overflow-hidden rounded-3xl bg-gradient-to-br from-slate-950 to-cyan-950 text-white shadow-lg">
        <div className="p-5">
          <div className="flex items-center gap-3">
            <div className="grid h-11 w-11 place-items-center rounded-2xl bg-cyan-400 text-xl text-cyan-950" aria-hidden="true">✦</div>
            <div>
              <div className="font-extrabold">Wezen AI Shift Assistant</div>
              <div className="text-xs text-cyan-100">{facilityName} · Today is {today}</div>
            </div>
          </div>
          <div className="mt-5 rounded-2xl bg-white/10 p-4 text-sm font-medium leading-6 text-cyan-50">{assistantMessage}</div>
          <div className="mt-4 grid grid-cols-3 gap-2 text-center text-[11px] font-bold text-cyan-50">
            {(Object.keys(shiftTimes) as ShiftType[]).map((shift) => (
              <div key={shift} className="rounded-2xl bg-white/10 px-2 py-3">
                <div className="text-sm text-white">{shift}</div>
                <div className="mt-1 leading-4">{shiftTimes[shift]}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <form onSubmit={submit}>
          <label htmlFor="staffing-request" className="text-sm font-extrabold text-slate-950">What coverage do you need?</label>
          <textarea
            id="staffing-request"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            rows={4}
            maxLength={500}
            placeholder="Example: Find me 2 CNAs for AM shift today"
            className="mt-3 w-full resize-none rounded-2xl border border-slate-300 px-4 py-4 text-base font-semibold text-slate-950 outline-none transition focus:border-cyan-600 focus:ring-4 focus:ring-cyan-100"
          />
          <div className="mt-3 flex gap-2 overflow-x-auto pb-1">
            {quickPrompts.map((prompt) => (
              <button key={prompt} type="button" onClick={() => setMessage(prompt)} className="shrink-0 rounded-full bg-slate-100 px-3 py-2 text-xs font-bold text-slate-700">{prompt}</button>
            ))}
          </div>
          {error ? <div role="alert" className="mt-3 rounded-2xl bg-rose-50 p-3 text-sm font-bold text-rose-800 ring-1 ring-rose-200">{error}</div> : null}
          <button type="submit" disabled={sending || message.trim().length < 3} className="mt-4 min-h-12 w-full rounded-2xl bg-cyan-600 px-4 py-3 font-extrabold text-white disabled:opacity-50">
            {sending ? 'Finding available staff…' : 'Find Staff'}
          </button>
          <p className="mt-3 text-center text-xs leading-5 text-slate-500">No one is booked automatically. You’ll receive an update after a professional confirms availability.</p>
        </form>
      </section>

      <section>
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-extrabold text-slate-950">Recent AI requests</h2>
          <button type="button" onClick={() => void loadRequests()} className="rounded-full px-3 py-2 text-xs font-bold text-cyan-700">Refresh</button>
        </div>
        <div className="mt-3 grid gap-3">
          {loading ? <div className="rounded-3xl bg-white p-5 text-sm text-slate-600 ring-1 ring-slate-200">Loading requests…</div> : null}
          {!loading && requests.length === 0 ? <div className="rounded-3xl bg-white p-5 text-sm text-slate-600 ring-1 ring-slate-200">Your staffing requests will appear here.</div> : null}
          {requests.map((request) => {
            const status = statusCopy[request.status] || { label: request.status.replaceAll('_', ' '), detail: 'Our team is reviewing this request.', color: 'bg-slate-50 text-slate-800 ring-slate-200' };
            return (
              <article key={request.id} className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="text-lg font-extrabold text-slate-950">{request.workersNeeded} {request.clinicianRole}{request.workersNeeded === 1 ? '' : 's'} · {request.shiftType}</div>
                    <div className="mt-1 text-sm font-semibold text-slate-600">{dateLabel(request.shiftDate)} · {shiftTimes[request.shiftType]}</div>
                  </div>
                  <span className={`shrink-0 rounded-full px-3 py-1.5 text-[11px] font-extrabold ring-1 ${status.color}`}>{status.label}</span>
                </div>
                <p className="mt-4 text-sm leading-6 text-slate-600">{status.detail}</p>
                {request.requestText ? <p className="mt-3 rounded-2xl bg-slate-50 p-3 text-xs italic leading-5 text-slate-500">“{request.requestText}”</p> : null}
              </article>
            );
          })}
        </div>
      </section>
    </div>
  );
}
