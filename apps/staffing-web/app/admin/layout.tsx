'use client';
import {usePathname} from 'next/navigation';
import { RouteGuard } from '@/components/shared/route-guard';
import { AdminShell } from '@/components/admin/admin-shell';

export default function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname=usePathname();
  if(pathname==='/admin/login') return <>{children}</>;
  return (
    <RouteGuard mode="admin">
      <AdminShell>{children}</AdminShell>
    </RouteGuard>
  );
}
