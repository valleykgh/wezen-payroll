'use client';

import Link from 'next/link';
import { AppShell } from '@/components/app/app-shell';
import { FacilityShiftsClient } from '@/components/facility/facility-shifts-client';
import { FacilityAlertsCard } from '@/components/facility/facility-alerts-card';

export default function FacilityApp() {
  return (
    <AppShell role="facility" title="Staffing overview" subtitle="Find available workers, post shifts, and review requests.">
      <div className="grid gap-4">
        <FacilityAlertsCard />

        <Link
          href="/app/facility/ai-staffing/index.html"
          className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-cyan-700 via-cyan-600 to-teal-500 p-6 text-white shadow-lg shadow-cyan-900/10"
        >
          <div className="absolute -right-8 -top-10 h-32 w-32 rounded-full bg-white/10" />
          <div className="relative">
            <div className="inline-flex rounded-full bg-white/15 px-3 py-1 text-xs font-bold uppercase tracking-[0.16em]">
              AI Shift Assistant
            </div>
            <div className="mt-4 text-2xl font-extrabold">Find Staff with AI</div>
            <p className="mt-2 max-w-sm text-sm font-medium leading-6 text-cyan-50">
              Tell us who you need. We’ll check availability and notify qualified professionals.
            </p>
            <div className="mt-5 inline-flex rounded-2xl bg-white px-4 py-3 text-sm font-extrabold text-cyan-800">
              Start a staffing request →
            </div>
          </div>
        </Link>

        <Link href="/app/facility/availability/index.html" className="rounded-3xl bg-white p-5 ring-1 ring-cyan-200">
          <div className="text-lg font-bold text-slate-950">Find available workers</div>
          <p className="mt-1 text-sm text-slate-600">See who is available for the dates and shifts you need.</p>
        </Link>
        <div className="grid grid-cols-2 gap-3">
          <Link href="/app/facility/post-shift/index.html" className="rounded-3xl bg-cyan-600 p-5 text-center text-sm font-bold text-white">
            Post Shift
          </Link>
          <Link href="/app/facility/applicants/index.html" className="rounded-3xl bg-white p-5 text-center text-sm font-bold text-slate-900 ring-1 ring-slate-200">
            Review Applicants
          </Link>
        </div>

        <FacilityShiftsClient />
      </div>
    </AppShell>
  );
}
