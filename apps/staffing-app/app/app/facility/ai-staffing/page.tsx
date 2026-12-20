import { AppShell } from '@/components/app/app-shell';
import { FacilityAiStaffingClient } from '@/components/facility/facility-ai-staffing-client';

export default function FacilityAiStaffingPage() {
  return (
    <AppShell role="facility" title="Find Staff with AI" subtitle="Describe the coverage you need in your own words.">
      <FacilityAiStaffingClient />
    </AppShell>
  );
}
