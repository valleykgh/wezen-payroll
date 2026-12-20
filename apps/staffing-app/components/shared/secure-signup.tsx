type SignupKind = 'professional' | 'facility';

export function SecureSignup({ kind }: { kind: SignupKind }) {
  const professional = kind === 'professional';
  const title = professional ? 'Create your professional account' : 'Activate your facility account';
  const url = professional
    ? 'https://wezenstaffing.com/signup/professional'
    : 'https://wezenstaffing.com/signup/facility';

  return (
    <section className="grid gap-5 rounded-3xl border border-slate-200 bg-white p-6 text-slate-950 shadow-sm">
      <div>
        <h2 className="text-xl font-bold">{title}</h2>
        <p className="mt-3 text-sm leading-6 text-slate-600">Complete secure account setup on the Wezen Staffing website, then return to this app to sign in.</p>
      </div>
      <ol className="grid gap-3 text-sm leading-6 text-slate-700">
        <li><span className="font-bold text-cyan-800">1. Create your account.</span> Enter your details and complete the website’s security verification.{!professional && ' Have your Wezen facility invite code ready.'}</li>
        <li><span className="font-bold text-cyan-800">2. Return to the app.</span> Sign in below with the same email and password.</li>
      </ol>
      <a href={url} target="_blank" rel="noopener noreferrer" className="flex min-h-12 items-center justify-center rounded-2xl bg-cyan-700 px-4 py-4 text-center text-sm font-bold text-white">{professional ? 'Create professional account' : 'Activate facility account'} ↗</a>
      <p className="-mt-3 text-center text-xs text-slate-500">Opens wezenstaffing.com in your browser</p>
      <a href="/login/index.html" className="flex min-h-12 items-center justify-center rounded-2xl border border-slate-300 px-4 py-4 text-center text-sm font-bold text-slate-800">I have an account — Sign in</a>
    </section>
  );
}
