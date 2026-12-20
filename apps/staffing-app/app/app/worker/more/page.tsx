import Link from 'next/link';
import { AppShell } from '@/components/app/app-shell';
import { WorkerNotificationSettingsClient } from '@/components/worker/worker-notification-settings-client';

const links = [
  { label: 'AI Shift Requests', href: '/app/worker/ai-shift-requests/index.html', helper: 'Respond to facilities asking if you are available.' },
  { label: 'Agreements', href: '/app/worker/agreements/index.html', helper: 'Review and sign your ICA; view your signed copy.' },
  { label: 'Availability', href: '/app/worker/availability/index.html', helper: 'Set AM / PM / NOC availability.' },
  { label: 'Documents', href: '/app/worker/documents/index.html', helper: 'Upload and review compliance documents.' },
  { label: 'Profile', href: '/app/worker/profile/index.html', helper: 'Manage profile and shift alert settings.' },
];

export default function WorkerMorePage() {
  return (
    <AppShell role="worker" title="Account" subtitle="Shift alert preferences, documents, and profile.">
      <div className="grid gap-3">
        <WorkerNotificationSettingsClient />
        {links.map((item) => (
          <Link key={item.href} href={item.href} className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
            <div className="text-lg font-extrabold text-slate-950">{item.label}</div>
            <div className="mt-1 text-sm font-semibold text-slate-600">{item.helper}</div>
          </Link>
        ))}
      </div>
    </AppShell>
  );
}
