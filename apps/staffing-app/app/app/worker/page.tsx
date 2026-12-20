import { AppShell } from '@/components/app/app-shell';
import { WorkerAvailabilityClient } from '@/components/worker/worker-availability-client';

export default function WorkerApp() {
  return <AppShell role="worker" title="My availability" subtitle="Plan your month or choose individual days."><WorkerAvailabilityClient /></AppShell>;
}
