'use client';
import {useEffect,useRef,useState} from 'react';
import type {PublicClientApplication} from '@azure/msal-browser';
type Config={enabled:boolean;tenantId?:string;clientId?:string;redirectUri?:string};
const clients=new Map<string,Promise<PublicClientApplication>>();
const completions=new Map<string,Promise<any>>();
async function responseJson(response:Response){const data=await response.json();if(!response.ok)throw new Error(data.error||'Microsoft sign-in could not be completed.');return data;}
function client(config:Config){
 const key=config.clientId!;if(!clients.has(key))clients.set(key,(async()=>{const {PublicClientApplication}=await import('@azure/msal-browser');const pca=new PublicClientApplication({auth:{clientId:key,authority:`https://login.microsoftonline.com/${config.tenantId}`,redirectUri:config.redirectUri!},cache:{cacheLocation:'sessionStorage'}});await pca.initialize();return pca;})());return clients.get(key)!;
}
export function MicrosoftAdminSignIn({apiBase,returnTo,onLogin}:{apiBase:string;returnTo:string;onLogin:(data:any)=>void}){
 const [config,setConfig]=useState<Config|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');const loginRef=useRef(onLogin);loginRef.current=onLogin;
 useEffect(()=>{let active=true;(async()=>{
  try{const cfg:Config=await responseJson(await fetch(`${apiBase}/api/auth/microsoft/config`,{credentials:'include'}));if(!active)return;setConfig(cfg);if(!cfg.enabled)return;
   const pca=await client(cfg);if(!completions.has(apiBase))completions.set(apiBase,(async()=>{
    const result=await pca.handleRedirectPromise({navigateToLoginRequestUrl:false});if(!result)return null;
    try{return await responseJson(await fetch(`${apiBase}/api/auth/microsoft/complete`,{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({idToken:result.idToken})}));}
    finally{await pca.clearCache();}
   })());
   const data=await completions.get(apiBase);if(active&&data)loginRef.current(data);
  }catch(e){if(active)setError(e instanceof Error?e.message:'Microsoft sign-in failed.');}
 })();return ()=>{active=false;};},[apiBase]);
 async function signIn(){
  if(!config?.enabled)return;setBusy(true);setError('');
  try{const pca=await client(config);const result=await responseJson(await fetch(`${apiBase}/api/auth/microsoft/start`,{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({returnTo})}));await pca.loginRedirect({scopes:['openid','profile'],nonce:result.nonce,prompt:'select_account'});}
  catch(e){setError(e instanceof Error?e.message:'Microsoft sign-in failed.');setBusy(false);}
 }
 if(!config?.enabled&&!error)return null;
 return <div className="my-5 space-y-3"><button type="button" disabled={busy||!config?.enabled} onClick={signIn} className="w-full rounded-xl border border-slate-300 bg-white px-5 py-3 font-semibold text-slate-900 hover:bg-slate-50 disabled:opacity-60">{busy?'Opening Microsoft sign-in…':'Administrator sign-in with Microsoft'}</button><p className="text-sm text-slate-600">For approved Wezen administrators.</p>{error&&<p role="alert" className="text-sm text-red-700">{error}</p>}</div>;
}
