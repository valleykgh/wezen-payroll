const fieldLabels: Record<string, string> = {
  email: 'email address', password: 'password', firstName: 'first name', lastName: 'last name',
  phone: 'phone number', inviteCode: 'facility invite code', role: 'professional role',
  openShiftAlertRadiusMiles: 'alert radius', city: 'city', state: 'state', zipCode: 'ZIP code',
};
export function authErrorMessage(text: string): string {
  const fallback = 'Unable to complete your request. Please try again.';
  try {
    const data: unknown = JSON.parse(text);
    if (!data || typeof data !== 'object') return fallback;
    const body = data as Record<string, unknown>;
    if (typeof body.error === 'string' && body.error.trim()) return body.error;
    if (typeof body.message === 'string' && body.message.trim()) return body.message;
    if (!body.error || typeof body.error !== 'object') return fallback;
    const fields = (body.error as Record<string, unknown>).fieldErrors;
    if (!fields || typeof fields !== 'object') return fallback;
    const names = Object.keys(fields).filter((key) => Array.isArray((fields as Record<string, unknown>)[key]) && ((fields as Record<string, unknown>)[key] as unknown[]).length);
    if (names.includes('turnstileToken') || names.includes('formStartedAt')) {
      return 'Please create your account on the secure Wezen Staffing website, then return to the app to sign in.';
    }
    const labels = names.map((key) => fieldLabels[key]).filter(Boolean);
    return labels.length ? `Please check your ${labels.join(', ')} and try again.` : fallback;
  } catch { return fallback; }
}
