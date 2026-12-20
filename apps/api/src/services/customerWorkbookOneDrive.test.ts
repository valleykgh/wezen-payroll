import test from 'node:test';import assert from 'node:assert/strict';
import {pushCustomerWorkbooks,listCustomerWorkbookDestinations,workbookBrowserUrl} from './customerWorkbookOneDrive';
async function scenario(options:{existing?:boolean;deleted?:boolean;lookupDenied?:boolean;race?:boolean;missingYear?:boolean;ambiguous?:boolean;corrupt?:boolean;readonly?:boolean;denied?:boolean;filename?:string},run:(calls:{method:string;url:string;body?:any}[],output:{customerId:string;filename:string;buffer:Buffer})=>Promise<void>){
 const previousFetch=globalThis.fetch,names=['MS_CLIENT_ID','MS_CLIENT_SECRET','MS_TENANT_ID','MS_ONEDRIVE_USER'],env=Object.fromEntries(names.map(n=>[n,process.env[n]]));for(const n of names)process.env[n]='test-value';
 const output={customerId:'Almaden',filename:options.filename||'2404 Wezen CNA.xlsx',buffer:Buffer.from('generated-workbook-bytes')},calls:{method:string;url:string;body?:any}[]=[];
 globalThis.fetch=(async(input:any,init:any={})=>{
  const url=String(input),method=init.method||'GET';calls.push({method,url,body:init.body});
  if(url.startsWith('https://login.microsoftonline.com/'))return Response.json({access_token:'h.'+Buffer.from(JSON.stringify({roles:[options.readonly?'Files.Read.All':'Files.ReadWrite.All']})).toString('base64url')+'.s'});
  if(url.includes('/root:/Customer?'))return Response.json({id:'customers',folder:{}});
  if(url.includes('/items/customers/children'))return Response.json({value:[{id:'customer',name:'Almaden Health Center',folder:{}},...(options.ambiguous?[{id:'archive',name:'Almaden Old',folder:{}}]:[])]});
  if(url.includes('/items/customer/children')){
   if(method==='POST'){const data=JSON.parse(init.body);assert.equal(data.name,'2026');assert.equal(data['@microsoft.graph.conflictBehavior'],'fail');return Response.json({id:'year',name:'2026',folder:{}},{status:201});}
   return Response.json({value:options.missingYear?[]:[{id:'year',name:'2026',folder:{}}]});
  }
  if(url.includes('/items/year/children'))return Response.json({value:options.existing?[{id:'existing',name:output.filename,file:{}}]:[]});
  if(url.includes('/items/year:/')&&!url.includes('/createUploadSession'))return options.lookupDenied?Response.json({error:{}},{status:403}):options.deleted?Response.json({error:{}},{status:404}):Response.json({id:'existing',name:output.filename,size:123,webUrl:'https://example.sharepoint.com/existing',parentReference:{id:'year'},lastModifiedDateTime:'2026-10-18T17:29:46Z'});
  if(url.includes('/createUploadSession')){const data=JSON.parse(init.body);assert.equal(data.item['@microsoft.graph.conflictBehavior'],'fail');if('name' in data.item)return Response.json({error:{code:'invalidRequest',message:'The request is malformed or incorrect.'}},{status:400});assert.equal(decodeURIComponent(new URL(url).pathname.split(':/')[1].split(':/')[0]),output.filename);if(options.denied)return Response.json({error:{}},{status:403});return Response.json({uploadUrl:'https://wezenstaffing-my.sharepoint.com/upload/test'});}
  if(url.includes('/upload/test')){assert.equal(init.headers.Authorization,undefined);assert.equal(init.headers['Content-Range'],`bytes 0-${output.buffer.length-1}/${output.buffer.length}`);if(options.race)return Response.json({error:{}},{status:409});return Response.json({id:'saved',name:output.filename,size:output.buffer.length,parentReference:{id:'year'}},{status:201});}
  if(url.includes('/items/saved/content'))return new Response(options.corrupt?Buffer.from('wrong-bytes'):output.buffer);
  throw new Error('Unexpected request '+url);
 }) as typeof fetch;
 try{await run(calls,output);}finally{globalThis.fetch=previousFetch;for(const n of names)if(env[n]===undefined)delete process.env[n];else process.env[n]=env[n];}
}
const graphWrites=(calls:{method:string;url:string}[])=>calls.filter(c=>c.method!=='GET'&&!c.url.startsWith('https://login.microsoftonline.com/'));
test('existing customer workbook is not overwritten',async()=>scenario({existing:true},async(calls,output)=>{const [r]=await pushCustomerWorkbooks([output],'2026');assert.equal(r.status,'failed');assert.match(r.error!,/confirms an existing file/);assert.equal(r.itemId,'existing');assert.equal(new URL(r.webUrl!).searchParams.get('web'),'1');assert.equal(new URL(r.webUrl!).searchParams.get('action'),'edit');assert.equal(graphWrites(calls).length,0);}));
test('file created during upload causes conflict instead of replacement',async()=>scenario({race:true},async(calls,output)=>{const [r]=await pushCustomerWorkbooks([output],'2026');assert.equal(r.status,'failed');assert.match(r.error!,/Nothing was overwritten/);assert.equal(graphWrites(calls).length,2);}));
test('missing year folder is created in the discovered customer folder',async()=>scenario({missingYear:true},async(calls,output)=>{const [r]=await pushCustomerWorkbooks([output],'2026');assert.equal(r.status,'saved');assert.equal(r.path,'Customer/Almaden Health Center/2026');assert.equal(graphWrites(calls).length,3);}));
test('ambiguous customer folders block the whole batch before writes',async()=>scenario({ambiguous:true},async(calls,output)=>{await assert.rejects(pushCustomerWorkbooks([output],'2026'),/unique OneDrive folder/);assert.equal(graphWrites(calls).length,0);}));
test('uploaded contents must match generated workbook bytes',async()=>scenario({corrupt:true},async(calls,output)=>{const [r]=await pushCustomerWorkbooks([output],'2026');assert.equal(r.status,'failed');assert.match(r.error!,/verification failed/);assert.equal(graphWrites(calls).length,2);}));
test('read-only connection is reported without uploading anything',async()=>scenario({readonly:true},async(calls)=>{const result=await listCustomerWorkbookDestinations(['Almaden'],'2026');assert.equal(result.writable,false);assert.equal(result.destinations[0].path,'Customer/Almaden Health Center/2026');assert.equal(graphWrites(calls).length,0);}));
test('Microsoft write denial is actionable and causes no retries',async()=>scenario({denied:true},async(calls,output)=>{const [r]=await pushCustomerWorkbooks([output],'2026');assert.equal(r.status,'failed');assert.match(r.error!,/Files.ReadWrite.All/);assert.equal(graphWrites(calls).length,1);}));

test('SharePoint accepts upload session without redundant name and preserves invoice filename',async()=>scenario({filename:'2417, 2418 Wezen CNA and LVN Oct 5, 2026 to Oct 11, 2026 - Driftwood.xlsx'},async(calls,output)=>{const [r]=await pushCustomerWorkbooks([output],'2026');assert.equal(r.status,'saved');assert.equal(r.filename,output.filename);const session=calls.find(c=>c.url.includes('/createUploadSession'))!;assert.deepEqual(JSON.parse(session.body),{item:{'@microsoft.graph.conflictBehavior':'fail'}});}));

test('stale listing of deleted file does not block a new upload',async()=>scenario({existing:true,deleted:true},async(calls,output)=>{const [r]=await pushCustomerWorkbooks([output],'2026');assert.equal(r.status,'saved');assert.ok(calls.some(c=>c.url.includes('/items/year:/')&&!c.url.includes('/createUploadSession')));assert.equal(graphWrites(calls).length,2);}));

test('failed direct lookup cannot be mistaken for deletion',async()=>scenario({existing:true,lookupDenied:true},async(calls,output)=>{const [r]=await pushCustomerWorkbooks([output],'2026');assert.equal(r.status,'failed');assert.match(r.error!,/Could not verify/);assert.equal(graphWrites(calls).length,0);}));

test('workbook links explicitly open Excel in browser and never a download',()=>{const url=new URL(workbookBrowserUrl('https://example.sharepoint.com/Doc.aspx?sourcedoc=abc&action=default&download=1')!);assert.equal(url.searchParams.get('web'),'1');assert.equal(url.searchParams.get('action'),'edit');assert.equal(url.searchParams.has('download'),false);assert.equal(workbookBrowserUrl('https://evil.example/file'),undefined);});

test('Creekside resolves its actual existing customer/year folder without writes',async()=>{
 const before=globalThis.fetch,names=['MS_CLIENT_ID','MS_CLIENT_SECRET','MS_TENANT_ID','MS_ONEDRIVE_USER'];
 const prior=Object.fromEntries(names.map(n=>[n,process.env[n]]));for(const n of names)process.env[n]='test-value';
 globalThis.fetch=(async(input:any,init:any={})=>{
  const url=String(input);
  if(url.startsWith('https://login.microsoftonline.com/'))return Response.json({access_token:'h.'+Buffer.from(JSON.stringify({roles:['Files.ReadWrite.All']})).toString('base64url')+'.s'});
  assert.equal(init.method||'GET','GET');
  if(url.includes('/root:/Customer?'))return Response.json({id:'customers',folder:{}});
  if(url.includes('/items/customers/children'))return Response.json({value:[{id:'creek',name:'Creekside Healthcare Center',folder:{}}]});
  if(url.includes('/items/creek/children'))return Response.json({value:[{id:'creek-2026',name:'2026',folder:{}}]});
  throw new Error('Unexpected request');
 })as typeof fetch;
 try{const r=await listCustomerWorkbookDestinations(['Creekside'],'2026');assert.equal(r.destinations[0].path,'Customer/Creekside Healthcare Center/2026');assert.equal(r.destinations[0].createYearFolder,false);}
 finally{globalThis.fetch=before;for(const n of names)if(prior[n]===undefined)delete process.env[n];else process.env[n]=prior[n];}
});
