import { AppShell } from '@/components/app/app-shell';
import { WorkerCoverageRequestsClient } from '@/components/worker/worker-coverage-requests-client';

export default function WorkerAiShiftRequestsPage() {
  return (
    <AppShell role="worker" title="AI Shift Requests" subtitle="Confirm whether you are available for a facility request.">
      <WorkerCoverageRequestsClient />
    </AppShell>
  );
}
