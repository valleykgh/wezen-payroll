import {CUSTOMER_NAMES} from './customerWorkbookCustomers';
import crypto from 'crypto';
import {getOneDriveAccessToken} from './oneDrivePayrollSync';
const GRAPH='https://graph.microsoft.com/v1.0';
const error=(message:string,status=400)=>Object.assign(new Error(message),{status});
const owner=()=>encodeURIComponent(String(process.env.MS_ONEDRIVE_USER||'').trim());
const base=()=>`${GRAPH}/users/${owner()}/drive`;
export function workbookBrowserUrl(value:unknown):string|undefined{
 if(typeof value!=='string')return undefined;
 try{const url=new URL(value);if(url.protocol!=='https:'||!url.hostname.endsWith('.sharepoint.com'))return undefined;
 url.searchParams.set('web','1');url.searchParams.set('action','edit');url.searchParams.delete('download');return url.toString();}catch{return undefined;}
}
async function request(url:string,token:string,init:RequestInit={}){
 const target=new URL(url);if(target.origin!=='https://graph.microsoft.com')throw error('Invalid Microsoft Graph continuation',502);
 const response=await fetch(url,{...init,headers:{Authorization:`Bearer ${token}`,'Cache-Control':'no-cache',...init.headers},signal:AbortSignal.timeout(45000)});
 if(!response.ok){if(response.status===403)throw error('The website Microsoft connection needs OneDrive file-write access. An administrator must authorize Files.ReadWrite.All before pushing workbooks.',403);if(response.status===409)throw error('A file with this name already exists. Nothing was overwritten.',409);throw error(`OneDrive request failed (${response.status}). Try again after checking the destination.`,502);}
 return response.json() as Promise<any>;
}
async function children(id:string,token:string){
 let url=`${base()}/items/${encodeURIComponent(id)}/children?$select=id,name,folder,file,size,webUrl,parentReference,lastModifiedDateTime`,out:any[]=[];
 while(url){const page=await request(url,token);out.push(...(page.value||[]));url=page['@odata.nextLink']||'';if(out.length>10000)throw error('OneDrive folder is too large to browse',400);}
 return out;
}
export type Destination={customerId:string;path:string;parentId:string;folderId:string|null;year:string};
export type WorkbookUpload={customerId:string;filename:string;buffer:Buffer};
export type PushResult={customerId:string;status:'saved'|'failed';path:string;filename:string;itemId?:string;webUrl?:string;error?:string};
async function destinations(customerIds:string[],year:string,token:string):Promise<Destination[]>{
 if(!/^(19|20)\d{2}$/.test(year))throw error('Invalid invoice year');
 const root=await request(`${base()}/root:/Customer?$select=id,name,folder`,token);
 if(!root.folder)throw error('Customer must be a OneDrive folder');
 const folders=(await children(root.id,token)).filter(x=>x.folder);
 const out:Destination[]=[];
 for(const id of customerIds){
  if(!CUSTOMER_NAMES.includes(id))throw error('Unknown customer');
  const pattern=new RegExp('\\b'+id.replace(/ /g,'\\s+')+'\\b','i');
  const matches=folders.filter(f=>pattern.test(String(f.name)));
  if(matches.length!==1)throw error(`Cannot identify one unique OneDrive folder for ${id}. Check Customer folders.`);
  const customer=matches[0],years=(await children(customer.id,token)).filter(x=>x.folder&&x.name===year);
  if(years.length>1)throw error(`Multiple ${year} folders found for ${id}`);
  out.push({customerId:id,path:`Customer/${customer.name}/${year}`,parentId:customer.id,folderId:years[0]?.id||null,year});
 }
 return out;
}
export async function listCustomerWorkbookDestinations(customerIds:string[],year:string){
 const token=await getOneDriveAccessToken();const folders=await destinations(customerIds,year,token);
 let writable:boolean|null=null;
 try{const claims=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString());writable=Array.isArray(claims.roles)?claims.roles.some((r:string)=>['Files.ReadWrite.All','Sites.ReadWrite.All','Sites.Selected'].includes(r)):null;}catch{}
 return {destinations:folders.map(({customerId,path,folderId})=>({customerId,path,createYearFolder:!folderId})),writable};
}
export async function pushCustomerWorkbooks(workbooks:WorkbookUpload[],year:string):Promise<PushResult[]>{
 const token=await getOneDriveAccessToken();
 // Resolve every customer before creating anything, so ambiguous mapping cannot partly route a batch.
 const targets=await destinations(workbooks.map(x=>x.customerId),year,token),results:PushResult[]=[];
 for(const output of workbooks){
  const target=targets.find(x=>x.customerId===output.customerId)!;
  try{
   if(!output.buffer.length||output.buffer.length>10*1024*1024||!/^\d.*\.xlsx$/i.test(output.filename)||/[\\/]/.test(output.filename))throw error('Invalid customer workbook');
   if(!target.folderId){
    try{const folder=await request(`${base()}/items/${encodeURIComponent(target.parentId)}/children`,token,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:year,folder:{},'@microsoft.graph.conflictBehavior':'fail'})});target.folderId=folder.id;}
    catch(e:any){if(e.status!==409)throw e;const existing=(await children(target.parentId,token)).find(x=>x.folder&&x.name===year);if(!existing)throw e;target.folderId=existing.id;}
   }
   // Folder listings can briefly retain deleted entries. Confirm the exact path before blocking.
   const candidate=(await children(target.folderId!,token)).find(x=>String(x.name).toLowerCase()===output.filename.toLowerCase());
   if(candidate){
    const lookup=await fetch(`${base()}/items/${encodeURIComponent(target.folderId!)}:/${encodeURIComponent(output.filename)}?$select=id,name,size,webUrl,parentReference,lastModifiedDateTime`,{headers:{Authorization:`Bearer ${token}`,'Cache-Control':'no-cache'},signal:AbortSignal.timeout(45000)});
    if(lookup.ok){
     const existing:any=await lookup.json();
     if(!existing.id||existing.parentReference?.id!==target.folderId)throw error('The existing file location could not be verified. Nothing was overwritten.',502);
     results.push({customerId:output.customerId,status:'failed',path:target.path,filename:output.filename,itemId:String(existing.id),webUrl:workbookBrowserUrl(existing.webUrl),error:`OneDrive confirms an existing file (${existing.size} bytes${existing.lastModifiedDateTime?`, modified ${existing.lastModifiedDateTime}`:''}) in this exact folder. Open the existing file below to check it. Nothing was overwritten.`});
     continue;
    }
    if(lookup.status!==404)throw error(`Could not verify whether the destination was deleted (${lookup.status}). Nothing was overwritten.`,502);
   }
   const upload=await request(`${base()}/items/${encodeURIComponent(target.folderId!)}:/${encodeURIComponent(output.filename)}:/createUploadSession`,token,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({item:{'@microsoft.graph.conflictBehavior':'fail'}})});
   const uploadUrl=new URL(upload.uploadUrl);
   if(uploadUrl.protocol!=='https:'||!(uploadUrl.hostname.endsWith('.sharepoint.com')||uploadUrl.hostname.endsWith('.1drv.com')))throw error('Unexpected OneDrive upload location',502);
   const response=await fetch(uploadUrl,{method:'PUT',headers:{'Content-Type':'application/octet-stream','Content-Range':`bytes 0-${output.buffer.length-1}/${output.buffer.length}`},body:new Uint8Array(output.buffer),signal:AbortSignal.timeout(90000)});
   if(response.status===409)throw error('A file with this name already exists. Nothing was overwritten.',409);
   if(response.status===403)throw error('Microsoft denied the file upload. Check OneDrive file-write permission.',403);
   if(response.status!==200&&response.status!==201)throw error(`Upload did not confirm completion (${response.status}). Check the destination before retrying.`,502);
   const saved:any=await response.json();
   if(!saved.id||saved.name!==output.filename||saved.size!==output.buffer.length||saved.parentReference?.id!==target.folderId)throw error('Upload result could not be verified. Check the destination before retrying.',502);
   const verification=await fetch(`${base()}/items/${encodeURIComponent(saved.id)}/content`,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(45000)});
   if(!verification.ok)throw error('File was uploaded but its contents could not be verified. Check the destination before retrying.',502);
   const actual=Buffer.from(await verification.arrayBuffer());
   if(crypto.createHash('sha256').update(actual).digest('hex')!==crypto.createHash('sha256').update(output.buffer).digest('hex'))throw error('Uploaded file verification failed. Check the destination before retrying.',502);
   results.push({customerId:output.customerId,status:'saved',path:target.path,filename:output.filename,itemId:String(saved.id),webUrl:workbookBrowserUrl(saved.webUrl)});
  }catch(e:any){results.push({customerId:output.customerId,status:'failed',path:target.path,filename:output.filename,error:e.name==='TimeoutError'?'OneDrive did not confirm the upload. Check the destination before retrying.':e.message||'Could not save workbook'});}
 }
 return results;
}
