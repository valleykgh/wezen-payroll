'use client';
import {useEffect,useRef,useState} from 'react';
import {apiBase} from '../../lib/api';

type Customer={id:string;name:string;staffCount:number;totals:Record<string,number>;staff:{name:string;role:string;sourceHours:number[];quantities:number[];amountCents:number}[]};
type Folder={id:string;name:string};
type DriveListing={current:Folder;folders:Folder[];files:{id:string;name:string;size:number}[]};
type PushResult={customerId:string;status:'saved'|'failed';path:string;filename:string;webUrl?:string;error?:string};
type Destinations={destinations:{customerId:string;path:string;createYearFolder:boolean}[];writable:boolean|null};
type ImportWarning={id:string;customerId:string;staff:string;sheet:string;row:number;date:string;punchHours:number;recordedHours:number;difference:number};
type Preview={warnings?:ImportWarning[];sessionId:string;expiresAt:string;source:string;periodStart:string;periodEnd:string;skippedZeroRows:number;customers:Customer[]};
const money=(c:number)=>(c/100).toLocaleString('en-US',{style:'currency',currency:'USD'});
export default function CustomerWorkbooksPage(){
 const [acceptedWarningIds,setAcceptedWarningIds]=useState<string[]>([]);
 const uploadInput=useRef<HTMLInputElement>(null);
 const [file,setFile]=useState<File|null>(null),[preview,setPreview]=useState<Preview|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState('');
 const [numbers,setNumbers]=useState<Record<string,Record<string,string>>>({}),[reviews,setReviews]=useState<Record<string,boolean>>({});
 const [completed,setCompleted]=useState<Record<string,boolean>>({});
 const [drive,setDrive]=useState<DriveListing|null>(null),[trail,setTrail]=useState<Folder[]>([]),[pickerOpen,setPickerOpen]=useState(false);
 const [destinations,setDestinations]=useState<Destinations|null>(null),[destinationError,setDestinationError]=useState(''),[pushResults,setPushResults]=useState<PushResult[]>([]);
 useEffect(()=>{setDestinations(null);setDestinationError('');if(!preview)return;const controller=new AbortController();
  fetch(`${apiBase()}/api/admin/customer-workbooks/onedrive/destinations?sessionId=${encodeURIComponent(preview.sessionId)}`,{credentials:'include',signal:controller.signal}).then(async response=>{const result=await response.json();if(!response.ok)throw new Error(result.error||'Could not find customer folders');setDestinations(result);}).catch(e=>{if(e.name!=='AbortError')setDestinationError(e.message);});return ()=>controller.abort();
 },[preview]);
 const reset=()=>{setAcceptedWarningIds([]);setPreview(null);setNumbers({});setReviews({});setCompleted({});setPushResults([]);setError('');};
 async function browse(folder?:Folder,parents:Folder[]=[]){
  setPickerOpen(true);setBusy('browse');setError('');
  try{
   const response=await fetch(`${apiBase()}/api/admin/customer-workbooks/onedrive/folder${folder?'?folderId='+encodeURIComponent(folder.id):''}`,{credentials:'include'});
   const result=await response.json();if(!response.ok)throw new Error(result.error||'Could not open OneDrive');setDrive(result);setTrail(parents);
  }catch(e:unknown){setError(e instanceof Error?e.message:'Could not open OneDrive');}finally{setBusy('');}
 }
 async function selectDriveFile(itemId:string){
  reset();setBusy('scan');
  try{
   const response=await fetch(`${apiBase()}/api/admin/customer-workbooks/onedrive/preview`,{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({itemId})});
   const result=await response.json();if(!response.ok)throw new Error(result.error||'Import failed');setPreview(result);setPickerOpen(false);setFile(null);
  }catch(e:unknown){setError(e instanceof Error?e.message:'Import failed');}finally{setBusy('');}
 }
 async function scan(){
  if(!file)return;reset();setBusy('scan');
  try{const body=new FormData();body.append('file',file);
   const response=await fetch(`${apiBase()}/api/admin/customer-workbooks/preview`,{method:'POST',body,credentials:'include'});
   const result=await response.json();if(!response.ok)throw new Error(result.error||'Import failed');setPreview(result);
  }catch(e:unknown){setError(e instanceof Error?e.message:'Import failed');}finally{setBusy('');}
 }
 async function download(customer:Customer){
  if(!preview)return;setBusy(customer.id);setError('');
  try{
   const response=await fetch(`${apiBase()}/api/admin/customer-workbooks/export`,{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({sessionId:preview.sessionId,customerId:customer.id,invoiceNumbers:numbers[customer.id]||{},acceptedWarningIds,reviewed:reviews[customer.id]===true})});
   if(!response.ok){const result=await response.json();throw new Error(result.error||'Export failed');}
   const cd=response.headers.get('Content-Disposition')||'';const match=cd.match(/filename\*=UTF-8''([^;]+)/i);
   const roles=Object.keys(customer.totals);
   const pretty=(date:string)=>new Date(date+'T00:00:00Z').toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
   const fallback=`${roles.map(r=>numbers[customer.id][r]).join(', ')} Wezen ${roles.join(' and ')} ${pretty(preview.periodStart)} to ${pretty(preview.periodEnd)} - ${customer.id}.xlsx`;
   const url=URL.createObjectURL(await response.blob()),a=document.createElement('a');a.href=url;a.download=match?decodeURIComponent(match[1]):fallback;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);setCompleted(p=>({...p,[customer.id]:true}));
  }catch(e:unknown){setError(e instanceof Error?e.message:'Export failed');}finally{setBusy('');}
 }
 async function pushAll(){
  if(!preview)return;setBusy('push');setError('');
  try{
   const response=await fetch(`${apiBase()}/api/admin/customer-workbooks/onedrive/push`,{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({sessionId:preview.sessionId,invoiceNumbers:numbers,reviews,acceptedWarningIds})});
   const result=await response.json();if(!response.ok)throw new Error(result.error||'Could not push workbooks');setPushResults(result.results);
  }catch(e:unknown){setError(e instanceof Error?e.message:'Could not push workbooks');}finally{setBusy('');}
 }
 const warningsAccepted=(customerId:string)=>(preview?.warnings||[]).filter(w=>w.customerId===customerId).every(w=>acceptedWarningIds.includes(w.id));
 const allReviewed=!!preview&&preview.customers.every(c=>warningsAccepted(c.id)&&reviews[c.id]&&Object.keys(c.totals).every(role=>/^\d{3,}(?:-[A-Z]\d*)?$/.test(numbers[c.id]?.[role]||'')));
 return <main className="mx-auto max-w-6xl space-y-6 p-6">
  <header><h1 className="text-3xl font-bold">Customer Invoice Excel</h1><p className="mt-2 text-slate-600">Upload your completed manual payroll workbook to prepare customer billing sheets. Your website payroll records and calculations stay unchanged.</p></header>
  <section className="rounded-2xl border bg-white p-6 space-y-4"><h2 className="text-xl font-semibold">Import completed payroll</h2>
   <p className="text-sm text-slate-600">Choose a workbook from OneDrive → Payroll → Payroll Files, then open its year folder. (.xlsx, maximum 10 MB).</p>
   <div className="flex flex-wrap items-center gap-3">
    <input ref={uploadInput} type="file" accept=".xlsx" disabled={!!busy} className="hidden" aria-label="Payroll workbook" onChange={e=>{reset();setFile(e.target.files?.[0]||null);}} />
    <button type="button" disabled={!!busy} onClick={()=>browse()} className="rounded-lg bg-blue-700 px-5 py-3 font-semibold text-white shadow-sm hover:bg-blue-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:opacity-50">Upload Payroll Workbook</button>
    <button type="button" disabled={!!busy} onClick={()=>uploadInput.current?.click()} className="rounded-lg border border-slate-300 px-4 py-3 text-sm hover:bg-slate-50 disabled:opacity-50">Upload from this computer instead</button>
    <span className="break-all text-sm text-slate-600" aria-live="polite">{file?file.name:preview?.source||"No workbook selected"}</span>
   </div>
   {file&&<button type="button" disabled={!file||!!busy} onClick={scan} className="rounded-lg bg-slate-900 text-white px-5 py-3 disabled:opacity-50">{busy==='scan'?'Reading payroll…':'Preview customer workbooks'}</button>}
   {pickerOpen&&<div className="rounded-xl border border-blue-200 bg-blue-50 p-4 space-y-3" aria-label="OneDrive payroll workbook picker">
    <div className="flex items-center justify-between gap-3"><h3 className="font-semibold">Select payroll workbook from OneDrive</h3><button type="button" disabled={!!busy} onClick={()=>setPickerOpen(false)} className="rounded border px-3 py-1">Close</button></div>
    <nav aria-label="Payroll folders" className="flex flex-wrap items-center gap-2 text-sm"><span>Payroll</span><span>→</span>{trail.map((folder,i)=><span key={folder.id}><button type="button" disabled={!!busy} onClick={()=>browse(folder,trail.slice(0,i))} className="underline text-blue-800">{folder.name}</button> → </span>)}<strong>{drive?.current.name||'Payroll Files'}</strong></nav>
    {busy==='browse'?<p role="status">Loading OneDrive folders…</p>:drive&&<>
     <div className="flex flex-wrap gap-2">{drive.folders.map(folder=><button type="button" key={folder.id} disabled={!!busy} onClick={()=>browse(folder,[...trail,drive.current])} className="rounded-lg border border-blue-300 bg-white px-4 py-3 font-medium hover:bg-blue-100">📁 {folder.name}</button>)}</div>
     <ul className="divide-y divide-blue-100">{drive.files.map(f=><li key={f.id} className="flex flex-wrap items-center justify-between gap-3 py-3"><span className="break-all text-sm">{f.name}</span><button type="button" disabled={!!busy||f.size>10*1024*1024} onClick={()=>selectDriveFile(f.id)} className="rounded-lg bg-blue-700 px-4 py-2 text-white disabled:opacity-50">{busy==='scan'?'Reading…':'Select workbook'}</button></li>)}</ul>
     {!drive.files.length&&<p className="text-sm text-slate-600">{drive.folders.length?'Open a year folder to see payroll workbooks.':'No .xlsx payroll workbooks in this folder.'}</p>}
    </>}
   </div>}
   <p className="text-sm text-slate-600">Billing rates: CNA $35, LVN $53.50, RN $70. OT ×1.5; DT ×2; holiday ×1.5. Quantities round per employee/category to two decimals and each charge rounds to cents, matching QuickBooks.</p>
  </section>
  {error&&<p role="alert" className="rounded-lg bg-red-50 p-4 text-red-800">{error}</p>}
  {preview&&<><p className="rounded-lg bg-blue-50 p-4">{preview.source}: {preview.periodStart} through {preview.periodEnd}. {preview.customers.length} customers. {preview.skippedZeroRows} zero-hour source rows excluded. Upload session expires in 15 minutes.</p>
   {!!preview.warnings?.length&&<section role="alert" className="rounded-xl border border-amber-400 bg-amber-50 p-5 space-y-4">
    <h2 className="text-xl font-semibold">Recorded hours need your review</h2>
    <p>Clock punches and recorded payroll hours differ. A clock change or approved manual adjustment may explain this. We have not changed your payroll. Accept each difference to use the recorded hours for customer billing, or fix the source workbook and import it again.</p>
    {preview.warnings.map(w=><div key={w.id} className="rounded border border-amber-300 bg-white p-4 space-y-2">
     <h3 className="font-semibold">{w.staff} · {w.customerId} · {w.date}</h3>
     <p>{w.sheet}, row {w.row}: clock punches {w.punchHours.toFixed(4)} hours; recorded {w.recordedHours.toFixed(4)} hours; difference {w.difference>0?'+':''}{w.difference.toFixed(4)} hours.</p>
     <label className="block"><input type="checkbox" checked={acceptedWarningIds.includes(w.id)} disabled={!!busy} onChange={e=>{setAcceptedWarningIds(ids=>e.target.checked?[...ids,w.id]:ids.filter(id=>id!==w.id));setReviews(p=>({...p,[w.customerId]:false}));}} /> Ignore this discrepancy and proceed using the recorded hours for this entry.</label>
    </div>)}
    <button type="button" disabled={!!busy} onClick={()=>{reset();setFile(null);setPickerOpen(false);}} className="rounded-lg border border-amber-700 px-4 py-2 font-semibold">Fix workbook and import again</button>
   </section>}
   <section className="rounded-xl border border-blue-200 bg-blue-50 p-5 space-y-3">
    <h2 className="text-xl font-semibold">Save all customer workbooks to OneDrive</h2>
    <p className="text-sm text-slate-700">Review each customer and enter the assigned QuickBooks invoice numbers below, then push the whole batch to its customer folders. Existing files are never overwritten.</p>
    {destinationError&&<p role="alert" className="text-red-800">{destinationError}</p>}
    {destinations?<ul className="text-sm space-y-1">{destinations.destinations.map(d=><li key={d.customerId}>{d.path}{d.createYearFolder?' (year folder will be created)':''}</li>)}</ul>:!destinationError&&<p role="status" className="text-sm">Finding customer folders…</p>}
    {destinations?.writable===false&&<p role="alert" className="text-red-800">The website Microsoft connection currently has read-only access. An administrator must authorize OneDrive file-write permission before using Push to OneDrive.</p>}
    <button type="button" disabled={!!busy||!allReviewed||!destinations||destinations.writable===false||pushResults.length===preview.customers.length&&pushResults.every(r=>r.status==='saved')} onClick={pushAll} className="rounded-lg bg-blue-700 px-5 py-3 font-semibold text-white hover:bg-blue-800 disabled:opacity-50">{busy==='push'?'Pushing to OneDrive…':'Push to OneDrive'}</button>
    {!allReviewed&&<p className="text-sm text-slate-600">Enter invoice numbers and check the review box for every customer to enable this button.</p>}
    {!!pushResults.length&&<ul className="space-y-2" aria-live="polite">{pushResults.map(r=><li key={r.customerId} className={r.status==='saved'?'text-green-800':'text-red-800'}>{r.status==='saved'?'Saved':'Needs attention'}: {r.path}/{r.filename}{r.error?` — ${r.error}`:''}{r.webUrl&&<a href={r.webUrl} target="_blank" rel="noopener noreferrer" className="ml-2 underline">Open in OneDrive</a>}</li>)}</ul>}
   </section>

  {preview.customers.map(c=><section key={c.id} className="rounded-2xl border bg-white p-6 space-y-4"><h2 className="text-xl font-semibold">{c.name}</h2><p>{c.staffCount} staff/customer records · Total {money(Object.values(c.totals).reduce((a,b)=>a+b,0))}</p>
   <div className="grid gap-4 sm:grid-cols-3">{Object.entries(c.totals).map(([role,total])=><label key={role}>{role} · {money(total)}<span className="block text-sm text-slate-600">Existing QuickBooks invoice number</span><input value={numbers[c.id]?.[role]||''} disabled={!!busy||pushResults.some(r=>r.customerId===c.id&&r.status==='saved')} onChange={e=>{setNumbers(p=>({...p,[c.id]:{...p[c.id],[role]:e.target.value.trim().toUpperCase()}}));setReviews(p=>({...p,[c.id]:false}));setCompleted(p=>({...p,[c.id]:false}));}} placeholder="Use your assigned number" className="mt-1 w-full rounded border px-3 py-2" /></label>)}</div>
   <details><summary className="cursor-pointer font-medium">Review staff and billing quantities</summary><div className="overflow-auto"><table className="mt-3 w-full text-left text-sm"><thead><tr>{['Staff','Title','Source Reg / OT / DT / Holiday','Billing Reg / OT / DT / Holiday','Amount'].map(t=><th key={t} className="p-2 border-b">{t}</th>)}</tr></thead><tbody>{c.staff.map((s,i)=><tr key={i}><td className="p-2">{s.name}</td><td>{s.role}</td><td>{s.sourceHours.map(h=>h.toFixed(4)).join(' / ')}</td><td>{s.quantities.map(h=>h.toFixed(2)).join(' / ')}</td><td>{money(s.amountCents)}</td></tr>)}</tbody></table></div></details>
   <label className="block"><input type="checkbox" checked={reviews[c.id]||false} disabled={!!busy} onChange={e=>setReviews(p=>({...p,[c.id]:e.target.checked}))} /> I reviewed this customer’s totals and entered its assigned QuickBooks invoice numbers.</label>
   <button disabled={!!busy||!warningsAccepted(c.id)||!reviews[c.id]||Object.keys(c.totals).some(r=>!/^\d{3,}(?:-[A-Z]\d*)?$/.test(numbers[c.id]?.[r]||''))} onClick={()=>download(c)} className="rounded-lg bg-slate-900 px-5 py-3 text-white disabled:opacity-50">{busy===c.id?'Generating…':'Download customer Excel'}</button>
   {completed[c.id]&&<p role="status" className="text-green-800">Workbook generated. Save it alongside this customer’s QuickBooks PDFs in OneDrive.</p>}
  </section>)}</>}
 </main>;
}
