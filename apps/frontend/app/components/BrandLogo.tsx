import Image from "next/image";
import Link from "next/link";

export default function BrandLogo({ compact = false }: { compact?: boolean }) {
  return (
    <Link href="/" className="inline-flex items-center gap-3" aria-label="Wezen Payroll home">
      <Image
        src="/logo.svg"
        alt="Wezen Staffing"
        width={260}
        height={72}
        className={compact ? "h-12 w-auto object-contain" : "h-16 w-auto object-contain"}
        priority
      />
      <div className="leading-tight">
        <div className="text-base font-bold text-slate-950">Wezen Payroll</div>
        <div className="text-xs text-slate-500">Secure payroll portal</div>
      </div>
    </Link>
  );
}
