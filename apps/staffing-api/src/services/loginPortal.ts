export function permitsLoginPortal(portal: string | undefined, role: string): boolean {
  if (!portal) return true; // Preserve existing API clients.
  if (portal === 'admin') return role === 'INTERNAL_ADMIN';
  if (portal === 'professional') return role === 'PROFESSIONAL';
  if (portal === 'facility') return ['FACILITY_ADMIN', 'FACILITY_STAFF'].includes(role);
  return false;
}
