export type AppRole = 'worker' | 'facility' | 'admin';

// Notification payloads are untrusted; keep navigation inside the current role.
export function notificationRoute(role: AppRole, data?: Record<string, unknown>, text = '') {
  const nested = data?.data && typeof data.data === 'object' ? data.data as Record<string, unknown> : {};
  const value = (key: string) => String(data?.[key] || nested[key] || '').trim();
  const direct = value('url') || value('path') || value('deepLink') || value('route');
  if (direct.startsWith(`/app/${role}/`) && !/[\\\r\n]/.test(direct)) {
    const parsed = new URL(direct, 'https://app.local');
    if (parsed.origin === 'https://app.local' && parsed.pathname.startsWith(`/app/${role}/`) && !/%(?:2f|5c|2e)/i.test(parsed.pathname)) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  }
  const shiftId = value('shiftId') || text.match(/\/facility\/(?:applicants\?shiftId=|shifts\/)([^\s]+)/)?.[1] || '';
  if (role === 'worker') {
    if (/\bICA\b|agreement/i.test(text)) return '/app/worker/agreements/index.html';
    if (/AI availability|AI Shift Requests|confirm.*availability/i.test(text)) return '/app/worker/ai-shift-requests/index.html';
    const invitationId = value('invitationId');
    if (invitationId) return `/app/worker/shifts/index.html?invitationId=${encodeURIComponent(invitationId)}`;
    if (shiftId) return `/app/worker/shifts/index.html?shiftId=${encodeURIComponent(shiftId)}`;
    if (/shift|invit/i.test(text)) return '/app/worker/shifts/index.html';
    return '/app/worker/notifications/index.html';
  }
  if (role === 'facility') {
    const requestId = value('requestId');
    if (requestId) return `/app/facility/applicant-detail/index.html?requestId=${encodeURIComponent(requestId)}`;
    if (shiftId) return `/app/facility/shift-detail/index.html?shiftId=${encodeURIComponent(shiftId)}`;
    return '/app/facility/notifications/index.html';
  }
  return '/app/admin/notifications/index.html';
}
