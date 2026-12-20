import Image from 'next/image';
import Link from 'next/link';

export function AppLogo() {
  return (
    <Link href="/" className="flex items-center gap-3">
      <Image
        src="/logo.svg"
        alt="Wezen Staffing"
        width={260}
        height={72}
        className="h-12 w-40 object-contain sm:h-16 sm:w-auto"
        priority
      />

      <div className="hidden leading-tight sm:block">
        <div className="text-base font-semibold text-slate-950">
          Wezen Staffing
        </div>
        <div className="text-xs text-slate-500">
          Healthcare staffing marketplace
        </div>
      </div>
    </Link>
  );
}
