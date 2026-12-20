import { AppShell } from '@/components/app/app-shell';
import { WorkerAgreementsClient } from '@/components/worker/worker-agreements-client';

export default function WorkerAgreementsPage() {
  return <AppShell role="worker" title="Agreements" subtitle="Review and sign your ICA securely in the app."><WorkerAgreementsClient /></AppShell>;
}
