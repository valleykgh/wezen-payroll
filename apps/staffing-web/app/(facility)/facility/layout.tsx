'use client';
import {usePathname} from 'next/navigation';
import { FacilityShell } from '@/components/facility/facility-shell';
import { RouteGuard } from '@/components/shared/route-guard';

export default function FacilityLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname=usePathname();
  if(pathname==='/facility/login') return <>{children}</>;
  return (
    <RouteGuard mode="facility">
      <FacilityShell>{children}</FacilityShell>
    </RouteGuard>
  );
}
