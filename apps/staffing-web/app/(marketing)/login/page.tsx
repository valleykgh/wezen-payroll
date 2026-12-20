import Link from 'next/link';
import {redirect} from 'next/navigation';
import {Navbar} from '@/components/shared/navbar';
import {Footer} from '@/components/shared/footer';
export default async function Page({searchParams}:{searchParams:Promise<{next?:string}>}) {
 const {next}=await searchParams;
 if(next){const target=next.startsWith('/admin')?'/admin/login':next.startsWith('/facility')?'/facility/login':'/professional/login';redirect(`${target}?next=${encodeURIComponent(next)}`);}
 return <div className="min-h-screen bg-slate-50"><Navbar/><main className="mx-auto max-w-3xl px-6 py-16"><h1 className="text-4xl font-bold text-slate-950">Choose your login</h1><div className="mt-8 grid gap-6 sm:grid-cols-2"><Link href="/professional/login" className="rounded-2xl bg-white p-8 text-xl font-semibold shadow-sm">Login for Professionals</Link><Link href="/facility/login" className="rounded-2xl bg-white p-8 text-xl font-semibold shadow-sm">Login for Facilities</Link></div></main><Footer/></div>;
}
