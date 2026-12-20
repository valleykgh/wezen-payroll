import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import router from './customerWorkbooks';

test('authenticated import/export is owner-scoped and does not use payroll database records',{skip:!process.env.WEZEN_PAYROLL_FIXTURE},async()=>{
 const original=process.env.JWT_SECRET;process.env.JWT_SECRET=crypto.randomBytes(32).toString('hex');
 const app=express();app.use(express.json());app.use('/api/admin',router);
 const server=await new Promise<ReturnType<typeof app.listen>>(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
 const address=server.address() as any,url=`http://127.0.0.1:${address.port}/api/admin/customer-workbooks`;
 const auth=(id:string,role='PAYROLL_ADMIN')=>({Authorization:'Bearer '+jwt.sign({sub:id,role},process.env.JWT_SECRET!)});
 try{
  assert.equal((await fetch(url+'/preview',{method:'POST'})).status,401);
  assert.equal((await fetch(url+'/preview',{method:'POST',headers:auth('employee','EMPLOYEE')})).status,403);
  const file=await fs.readFile(process.env.WEZEN_PAYROLL_FIXTURE!);
  const body=new FormData();body.append('file',new Blob([file]),'164 - 9.28.2026 to 10.4.2026.xlsx');
  const preview=await fetch(url+'/preview',{method:'POST',headers:auth('owner'),body});assert.equal(preview.status,200);
  const result:any=await preview.json();assert.equal(result.customers.length,7);
  assert.equal((await fetch(url+'/onedrive/folder')).status,401);
  assert.equal((await fetch(url+'/onedrive/folder',{headers:auth('employee','EMPLOYEE')})).status,403);
  const originalFetch=globalThis.fetch;
  const envNames=['MS_CLIENT_ID','MS_CLIENT_SECRET','MS_TENANT_ID','MS_ONEDRIVE_USER','PAYROLL_ONEDRIVE_FOLDER','PAYROLL_ONEDRIVE_BROWSER_FOLDER'];
  const priorEnv=Object.fromEntries(envNames.map(n=>[n,process.env[n]]));
  for(const n of envNames)process.env[n]='test-value';process.env.PAYROLL_ONEDRIVE_FOLDER='Payroll/Payroll Files/2026';delete process.env.PAYROLL_ONEDRIVE_BROWSER_FOLDER;
  const rootItem={id:'root',name:'Payroll Files',folder:{},parentReference:{id:'drive-root'}};
  const yearItem={id:'year',name:'2026',folder:{},parentReference:{id:'root'}};
  const fileItem={id:'workbook',name:'164.xlsx',file:{},size:file.length,parentReference:{id:'year'}};
  globalThis.fetch=(async(input:any,init:any)=>{
   const target=String(input);
   if(target.startsWith('http://127.0.0.1:'))return originalFetch(input,init);
   if(target.startsWith('https://login.microsoftonline.com/'))return Response.json({access_token:'fake-token'});
   assert.ok(target.startsWith('https://graph.microsoft.com/v1.0/'));
   if(target.includes('/root:/')){assert.ok(target.includes('/Payroll/Payroll%20Files?'));return Response.json(rootItem);}
   if(target.includes('/items/root/children'))return Response.json({value:[yearItem]});
   if(target.includes('/items/year/children'))return Response.json({value:[fileItem]});
   if(target.includes('/items/workbook/content'))return new Response(file);
   if(target.includes('/items/workbook?'))return Response.json(fileItem);
   if(target.includes('/items/year?'))return Response.json(yearItem);
   if(target.includes('/items/outside?'))return Response.json({id:'outside',name:'Other',folder:{},parentReference:{}});
   throw new Error('Unexpected Graph request '+target);
  }) as typeof fetch;
  try{
   const rootResponse=await fetch(url+'/onedrive/folder',{headers:auth('owner')});assert.equal(rootResponse.status,200);assert.equal((await rootResponse.json() as any).folders[0].name,'2026');
   const yearResponse=await fetch(url+'/onedrive/folder?folderId=year',{headers:auth('owner')});assert.equal(yearResponse.status,200);assert.equal((await yearResponse.json() as any).files[0].name,'164.xlsx');
   assert.equal((await fetch(url+'/onedrive/folder?folderId=outside',{headers:auth('owner')})).status,403);
   const selected=await fetch(url+'/onedrive/preview',{method:'POST',headers:{...auth('owner'),'Content-Type':'application/json'},body:JSON.stringify({itemId:'workbook'})});
   assert.equal(selected.status,200);const imported:any=await selected.json();assert.equal(imported.customers.length,7);assert.equal(imported.customers.find((c:any)=>c.id==='Skyline').totals.RN,115675);
   result.sessionId=imported.sessionId;
  }finally{globalThis.fetch=originalFetch;for(const n of envNames)if(priorEnv[n]===undefined)delete process.env[n];else process.env[n]=priorEnv[n];}
  const request={sessionId:result.sessionId,customerId:'Skyline',reviewed:true,invoiceNumbers:{CNA:'2412',LVN:'2413',RN:'2414'}};
  const post=(id:string,data:any)=>fetch(url+'/export',{method:'POST',headers:{...auth(id),'Content-Type':'application/json'},body:JSON.stringify(data)});
  assert.equal((await post('other',request)).status,410);
  assert.equal((await post('owner',{...request,reviewed:false})).status,400);
  assert.equal((await post('owner',{...request,invoiceNumbers:{}})).status,400);
  const download=await post('owner',request);assert.equal(download.status,200);assert.match(download.headers.get('content-disposition')!,/2412/);
  const w=new ExcelJS.Workbook();await w.xlsx.load(Buffer.from(await download.arrayBuffer()) as any);
  const total=w.getWorksheet('Total Hours')!;assert.equal(total.getCell('J37').value===undefined,false);
  const invoiceTotals=new Map<string,number>();total.eachRow(row=>{const label=String(row.getCell(9).value||'');if(['CNA','LVN','RN'].includes(label))invoiceTotals.set(label,row.getCell(10).result as number);});
  assert.equal(invoiceTotals.get('CNA'),29299.76);assert.equal(invoiceTotals.get('LVN'),11415.05);assert.equal(invoiceTotals.get('RN'),1156.75);
  const push=(data:any,id='owner')=>fetch(url+'/onedrive/push',{method:'POST',headers:{...auth(id),'Content-Type':'application/json'},body:JSON.stringify(data)});
  const batchNumbers:Record<string,Record<string,string>>={};let nextNumber=2404;
  for(const c of result.customers)batchNumbers[c.id]=Object.fromEntries(Object.keys(c.totals).map(role=>[role,String(nextNumber++)]));
  const batch={sessionId:result.sessionId,invoiceNumbers:batchNumbers,reviews:Object.fromEntries(result.customers.map((c:any)=>[c.id,true]))};
  assert.equal((await push(batch,'other')).status,410);
  assert.equal((await push({...batch,reviews:{}})).status,400);
  const before=globalThis.fetch,prior=Object.fromEntries(envNames.map(n=>[n,process.env[n]]));
  for(const n of envNames)process.env[n]='test-value';
  const uploads=new Map<string,{name:string;buffer?:Buffer}>();let writes=0;
  const folderName=(id:string)=>id==='Almaden'?'Almaden Health Center':id+' Healthcare Center';
  globalThis.fetch=(async(input:any,init:any)=>{
   const target=String(input);
   if(target.startsWith('http://127.0.0.1:'))return before(input,init);
   if(target.startsWith('https://login.microsoftonline.com/'))return Response.json({access_token:'header.'+Buffer.from(JSON.stringify({roles:['Files.ReadWrite.All']})).toString('base64url')+'.signature'});
   if(target.includes('/root:/Customer?'))return Response.json({id:'customers',folder:{}});
   if(target.includes('/items/customers/children'))return Response.json({value:result.customers.map((c:any)=>({id:'customer-'+c.id,name:folderName(c.id),folder:{}}))});
   if(target.includes('/items/customer-')&&target.includes('/children')){const id=decodeURIComponent(target.split('/items/customer-')[1].split('/children')[0]);return Response.json({value:[{id:'year-'+id,name:'2026',folder:{}}]});}
   if(target.includes('/items/year-')&&target.includes('/children'))return Response.json({value:[]});
   if(target.includes('/createUploadSession')){
    const id=decodeURIComponent(target.split('/items/year-')[1].split(':/')[0]);const data=JSON.parse(init.body);assert.equal(data.item['@microsoft.graph.conflictBehavior'],'fail');assert.equal(data.item.name,undefined);uploads.set(id,{name:decodeURIComponent(new URL(target).pathname.split(':/')[1].split(':/')[0])});writes++;
    return Response.json({uploadUrl:'https://wezenstaffing-my.sharepoint.com/upload/'+encodeURIComponent(id)});
   }
   if(target.startsWith('https://wezenstaffing-my.sharepoint.com/upload/')){
    assert.equal(init.headers.Authorization,undefined);const id=decodeURIComponent(target.split('/upload/')[1]);const item=uploads.get(id)!;item.buffer=Buffer.from(init.body);writes++;
    return Response.json({id:'saved-'+id,name:item.name,size:item.buffer.length,parentReference:{id:'year-'+id},webUrl:'https://wezenstaffing-my.sharepoint.com/file/'+encodeURIComponent(id)},{status:201});
   }
   if(target.includes('/items/saved-')&&target.endsWith('/content')){const id=decodeURIComponent(target.split('/items/saved-')[1].split('/content')[0]);return new Response(uploads.get(id)!.buffer);}
   throw new Error('Unexpected Graph request '+target);
  }) as typeof fetch;
  try{
   const destinations=await fetch(url+'/onedrive/destinations?sessionId='+result.sessionId,{headers:auth('owner')});assert.equal(destinations.status,200);const paths:any=await destinations.json();assert.equal(paths.writable,true);assert.equal(paths.destinations[0].path,'Customer/Almaden Health Center/2026');
   const pushed=await push(batch);assert.equal(pushed.status,200);const saved:any=await pushed.json();assert.equal(saved.results.length,7);assert.ok(saved.results.every((r:any)=>r.status==='saved'));assert.equal(writes,14);
   const repeated=await push(batch);assert.equal(repeated.status,200);assert.equal(writes,14,'repeat click must not upload any saved file again');
   const changed=JSON.parse(JSON.stringify(batch));changed.invoiceNumbers.Almaden.CNA='9999';assert.equal((await push(changed)).status,400);assert.equal(writes,14);
  }finally{globalThis.fetch=before;for(const n of envNames)if(prior[n]===undefined)delete process.env[n];else process.env[n]=prior[n];}

 }finally{server.close();if(original===undefined)delete process.env.JWT_SECRET;else process.env.JWT_SECRET=original;}
});
