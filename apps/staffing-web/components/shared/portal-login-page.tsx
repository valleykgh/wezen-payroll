'use client';
import {Suspense} from 'react';
import {useSearchParams} from 'next/navigation';
import {Navbar} from '@/components/shared/navbar';
import {Footer} from '@/components/shared/footer';
import {LoginForm} from '@/components/shared/login-form';
export function PortalLoginPage({portal}:{portal:'professional'|'facility'|'admin'}) {
 return <Suspense fallback={<main className="min-h-screen bg-slate-50" />}><PortalContent portal={portal}/></Suspense>;
}
function PortalContent({portal}:{portal:'professional'|'facility'|'admin'}) {
 const params=useSearchParams();const next=params.get('next')||(portal==='admin'?'/admin/workers':portal==='facility'?'/facility/dashboard':'/worker/dashboard');
 return <div className="min-h-screen bg-slate-50"><Navbar/><main className="mx-auto max-w-lg px-6 py-16"><LoginForm portal={portal} next={next}/></main><Footer/></div>;
}
