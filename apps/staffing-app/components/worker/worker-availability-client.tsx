'use client';

import { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/lib/api-client';

type ShiftType = 'AM' | 'PM' | 'NOC';
type Selection = Record<string, ShiftType[]>;
type AvailabilityRow = { id: string; date: string; shiftType: ShiftType };
const types: ShiftType[] = ['AM', 'PM', 'NOC'];
const labels = { AM: 'Day · AM', PM: 'Evening · PM', NOC: 'Night · NOC' };
function localDate(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function monthDays(month: string) {
  const [year, m] = month.split('-').map(Number);
  return Array.from({ length: new Date(year, m, 0).getDate() }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
}
function dateLabel(date: string) {
  return new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
}

export function WorkerAvailabilityClient() {
  const today = localDate(new Date());
  const [month, setMonth] = useState(today.slice(0, 7));
  const [selected, setSelected] = useState<Selection>({});
  const [activeDay, setActiveDay] = useState(today);
  const [bulkTypes, setBulkTypes] = useState<ShiftType[]>(['AM']);
  const [pattern, setPattern] = useState('all');
  const [mode, setMode] = useState<'month' | 'day'>('month');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const days = useMemo(() => monthDays(month), [month]);
  const offset = new Date(`${days[0]}T12:00:00`).getDay();
  const locked = loading || saving || loadError;

  useEffect(() => {
    let current = true;
    setLoading(true);
    setLoadError(false);
    setError('');
    setMessage('');
    apiFetch<{ data: AvailabilityRow[] }>(`/api/worker/availability?startDate=${days[0]}&endDate=${days[days.length - 1]}`)
      .then((res) => {
        if (!current) return;
        const next: Selection = {};
        for (const item of res.data || []) {
          const date = item.date.slice(0, 10);
          if (!days.includes(date) || !types.includes(item.shiftType)) continue;
          next[date] = Array.from(new Set([...(next[date] || []), item.shiftType]));
        }
        setSelected(next);
        setDirty(false);
      })
      .catch((err) => {
        if (!current) return;
        setLoadError(true);
        setError(err instanceof Error ? err.message : 'Could not load availability. Please try again.');
      })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [days, reload]);

  useEffect(() => {
    if (!dirty) return;
    function warn(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = ''; }
    function warnNavigation(event: MouseEvent) {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest('a') : null;
      if (!link || link.target === '_blank' || link.href === window.location.href) return;
      if (!window.confirm('Leave without saving your availability?')) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
    window.addEventListener('beforeunload', warn);
    document.addEventListener('click', warnNavigation, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('click', warnNavigation, true);
    };
  }, [dirty]);

  function changeMonth(value: string) {
    if (!/^\d{4}-\d{2}$/.test(value) || value === month) return;
    if (dirty && !window.confirm('Discard your unsaved availability changes?')) return;
    setMonth(value);
    setActiveDay(value === today.slice(0, 7) ? today : `${value}-01`);
    setDirty(false);
  }
  function update(next: Selection) {
    setSelected(next);
    setDirty(true);
    setMessage('');
    setError('');
  }
  function toggle(date: string, type: ShiftType) {
    const current = selected[date] || [];
    const next = { ...selected, [date]: current.includes(type) ? current.filter((t) => t !== type) : [...current, type] };
    if (!next[date].length) delete next[date];
    update(next);
  }
  function applyMonth() {
    const next = { ...selected };
    for (const date of days) {
      if (date < today) continue;
      const weekday = new Date(`${date}T12:00:00`).getDay();
      if (pattern === 'weekdays' && (weekday === 0 || weekday === 6)) continue;
      if (pattern === 'weekends' && weekday !== 0 && weekday !== 6) continue;
      next[date] = Array.from(new Set([...(next[date] || []), ...bulkTypes]));
    }
    update(next);
    setMessage('Added to your calendar. Adjust individual days below, then save.');
  }
  async function save() {
    if (locked || !dirty) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      await apiFetch('/api/worker/availability', {
        method: 'PUT',
        body: JSON.stringify({ startDate: days[0], endDate: days[days.length - 1], items: Object.entries(selected).map(([date, shiftTypes]) => ({ date, shiftTypes })) }),
      });
      setDirty(false);
      setMessage('Availability saved. Facilities can now see your available dates.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save availability. Your changes are still here.');
    } finally { setSaving(false); }
  }
  const count = days.filter((date) => date >= today && selected[date]?.length).length;
  const dayTypes = selected[activeDay] || [];
  const dayLocked = locked || activeDay < today;

  return (
    <div className="grid gap-4">
      <div className="rounded-3xl bg-cyan-700 p-5 text-white">
        <h2 className="text-xl font-bold">When can you work?</h2>
        <p className="mt-2 text-sm">Set your month in a few taps, or choose each day. Availability does not book a shift.</p>
      </div>
      {error && <div role="alert" className="rounded-2xl border border-rose-300 bg-rose-50 p-4 text-sm text-rose-900">{error}{loadError && <button type="button" onClick={() => setReload((n) => n + 1)} className="ml-3 underline">Try again</button>}</div>}
      {message && <p role="status" className="rounded-2xl border border-emerald-300 bg-emerald-50 p-4 text-sm text-emerald-900">{message}</p>}
      <div className="rounded-3xl bg-white p-4 ring-1 ring-slate-200">
        <label className="block text-sm font-bold text-slate-900">Month
          <input aria-label="Availability month" type="month" value={month} onChange={(e) => changeMonth(e.target.value)} disabled={saving} className="mt-2 w-full rounded-xl border border-slate-300 p-3" />
        </label>
        <div className="mt-4 grid grid-cols-2 gap-2">
          {(['month', 'day'] as const).map((value) => <button key={value} type="button" aria-pressed={mode === value} onClick={() => setMode(value)} className={`min-h-11 rounded-xl px-3 py-3 text-sm font-bold ${mode === value ? 'bg-cyan-700 text-white' : 'bg-slate-100 text-slate-700'}`}>{value === 'month' ? 'Plan my month' : 'Day by day'}</button>)}
        </div>
        {mode === 'month' && <fieldset disabled={locked} className="mt-4 grid gap-3">
          <legend className="text-sm font-bold text-slate-900">Choose shifts to add</legend>
          <div className="grid grid-cols-3 gap-2">{types.map((type) => <button key={type} type="button" aria-pressed={bulkTypes.includes(type)} onClick={() => setBulkTypes((current) => current.includes(type) ? current.filter((t) => t !== type) : [...current, type])} className={`min-h-11 rounded-xl px-2 py-3 text-xs font-bold ${bulkTypes.includes(type) ? 'bg-cyan-700 text-white' : 'border border-slate-300 text-slate-700'}`}>{labels[type]}</button>)}</div>
          <label className="text-sm font-semibold text-slate-900">Repeat on
            <select value={pattern} onChange={(e) => setPattern(e.target.value)} className="mt-2 w-full rounded-xl border border-slate-300 p-3"><option value="all">Every day this month</option><option value="weekdays">Weekdays · Mon–Fri</option><option value="weekends">Weekends · Sat–Sun</option></select>
          </label>
          <button type="button" disabled={locked || !bulkTypes.length || days[days.length - 1] < today} onClick={applyMonth} className="min-h-11 rounded-xl bg-slate-950 p-3 text-sm font-bold text-white disabled:opacity-50">Add to month</button>
          <p className="text-xs text-slate-600">Adds upcoming dates only. Existing selections stay selected.</p>
        </fieldset>}
      </div>
      <section aria-label="Availability calendar" aria-busy={loading} className="rounded-3xl bg-white p-3 ring-1 ring-slate-200">
        <p className="mb-3 px-1 text-sm font-semibold text-slate-700">{loading ? 'Loading availability…' : 'Tap a date to adjust its shifts.'}</p>
        <div className="grid grid-cols-7 gap-1">
          {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((day) => <span key={day} className="py-2 text-center text-xs font-bold text-slate-500">{day}</span>)}
          {Array.from({ length: offset }, (_, i) => <span key={`blank-${i}`} />)}
          {days.map((date) => <button key={date} type="button" disabled={locked} aria-pressed={date === activeDay} aria-label={`${dateLabel(date)}: ${(selected[date] || []).join(', ') || 'not available'}`} onClick={() => setActiveDay(date)} className={`min-h-14 rounded-lg border p-1 text-center text-sm font-bold ${date === activeDay ? 'border-cyan-800 ring-2 ring-cyan-700' : 'border-transparent'} ${selected[date]?.length ? 'bg-cyan-100 text-cyan-950' : 'bg-slate-50 text-slate-700'} ${date < today ? 'opacity-50' : ''}`}>
            {Number(date.slice(-2))}<span className="mt-1 block min-h-3 text-[8px] leading-tight">{(selected[date] || []).join(' ')}</span>
          </button>)}
        </div>
        <fieldset disabled={dayLocked} className="mt-5 border-t border-slate-200 pt-4">
          <legend className="px-1 text-sm font-bold text-slate-950">{dateLabel(activeDay)}</legend>
          <div className="grid grid-cols-3 gap-2">{types.map((type) => <button key={type} type="button" aria-pressed={dayTypes.includes(type)} onClick={() => toggle(activeDay, type)} className={`min-h-12 rounded-xl p-2 text-xs font-bold ${dayTypes.includes(type) ? 'bg-cyan-700 text-white' : 'border border-slate-300 text-slate-700'}`}>{labels[type]}</button>)}</div>
          <button type="button" disabled={dayLocked || !dayTypes.length} onClick={() => { const next = { ...selected }; delete next[activeDay]; update(next); }} className="mt-3 min-h-11 w-full rounded-xl bg-slate-100 p-3 text-sm font-semibold text-slate-700 disabled:opacity-50">Not available this day</button>
        </fieldset>
        {activeDay < today && <p className="mt-2 text-xs text-slate-500">Past dates are shown for reference.</p>}
      </section>
      <div className="sticky bottom-24 z-10 rounded-2xl border border-cyan-200 bg-white p-4 shadow-lg">
        <p className="mb-2 text-sm font-semibold text-slate-700">{count} upcoming day{count === 1 ? '' : 's'} available · {dirty ? 'Unsaved changes' : 'Up to date'}</p>
        <button type="button" disabled={locked || !dirty} onClick={save} className="min-h-12 w-full rounded-xl bg-cyan-700 p-3 font-bold text-white disabled:opacity-50">{saving ? 'Saving…' : 'Save availability'}</button>
      </div>
    </div>
  );
}
