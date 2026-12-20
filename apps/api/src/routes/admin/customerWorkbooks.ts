import express from 'express';
import multer from 'multer';
import crypto from 'crypto';
import { requireAuth, requireRole } from '../../middleware/authMiddleware';
import { parseCustomerPayroll, generateCustomerWorkbook, validateInvoiceNumbers, ImportResult } from '../../services/customerWorkbookGenerator';

import {listOneDrivePayrollFolder,downloadSelectedOneDrivePayrollFiles} from '../../services/oneDrivePayrollSync';

import {listCustomerWorkbookDestinations,pushCustomerWorkbooks,PushResult} from '../../services/customerWorkbookOneDrive';

const router=express.Router();
const sessions=new Map<string,{owner:string;expires:number;parsed:ImportResult;pushing?:boolean;saved?:Record<string,{signature:string;result:PushResult}>}>();
const TTL=15*60*1000;
const cleanup=()=>{for(const [id,s] of sessions)if(s.expires<=Date.now()&&!s.pushing)sessions.delete(id);};
const timer=setInterval(cleanup,60000);timer.unref();
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:10*1024*1024,files:1},fileFilter:(_req,file,cb)=>cb(null,/\.xlsx$/i.test(file.originalname))});
router.use('/customer-workbooks',requireAuth,requireRole('SUPER_ADMIN','PAYROLL_ADMIN'));
router.use('/customer-workbooks',(_req,res,next)=>{res.setHeader('Cache-Control','no-store, private');next();});
function requireWarningReview(parsed:ImportResult,customerId:string,acknowledged:unknown){
 const accepted=new Set(Array.isArray(acknowledged)?acknowledged.filter((id:unknown)=>typeof id==='string'):[]);
 if((parsed.warnings||[]).some(w=>w.customerId===customerId&&!accepted.has(w.id)))
  throw new Error(`Review and explicitly accept the recorded-hours warnings for ${customerId}, or fix and re-import the payroll workbook`);
}
async function previewWorkbook(req:any,res:any,buffer:Buffer,filename:string){
 if(buffer.length>10*1024*1024)throw new Error('Select a payroll workbook at most 10 MB');
 const owner=String((req as any).user.id);cleanup();
   for(const [id,s]of sessions)if(s.owner===owner){if(s.pushing)throw new Error('Wait for the current OneDrive push to finish before importing another workbook');sessions.delete(id);}
   if(sessions.size>=30)return res.status(503).json({error:'Import service is busy; try again shortly'});
   const parsed=await parseCustomerPayroll(buffer,filename);
   const id=crypto.randomUUID(),expires=Date.now()+TTL;sessions.set(id,{owner,expires,parsed});
   return res.json({sessionId:id,expiresAt:new Date(expires).toISOString(),source:parsed.source,periodStart:parsed.start,periodEnd:parsed.end,skippedZeroRows:parsed.skippedZeroRows,
    warnings:parsed.warnings||[],
    customers:parsed.customers.map(c=>({id:c.id,name:c.name,staffCount:c.staff.length,totals:c.totals,staff:c.staff.map(s=>({name:s.name,role:s.role,sourceHours:s.sourceHours,quantities:s.quantities.map(q=>q/100),amountCents:s.amountCents}))}))});
}
router.get('/customer-workbooks/onedrive/folder',async(req,res)=>{
 try{
  const folderId=req.query.folderId;
  if(folderId!==undefined&&(typeof folderId!=='string'||folderId.length>256))return res.status(400).json({error:'Invalid folder selection'});
  return res.json(await listOneDrivePayrollFolder(folderId as string|undefined));
 }catch(e:any){return res.status(e.status===403?403:502).json({error:e.status===403?e.message:'Could not open the OneDrive payroll folder. Try again shortly.'});}
});
router.post('/customer-workbooks/onedrive/preview',async(req,res)=>{
 try{
  const itemId=req.body.itemId;
  if(typeof itemId!=='string'||!itemId.trim()||itemId.length>256)return res.status(400).json({error:'Select one payroll workbook'});
  const [file]=await downloadSelectedOneDrivePayrollFiles([itemId]);
  return await previewWorkbook(req,res,file.buffer,file.originalname);
 }catch(e:any){return res.status(e.status===403?403:400).json({error:e.message||'Could not read the selected OneDrive workbook'});}
});
router.post('/customer-workbooks/preview',(req,res)=>{
 upload.single('file')(req,res,async(error:any)=>{
  if(error)return res.status(400).json({error:'Upload one .xlsx file, at most 10 MB'});
  try{
   if(!req.file)return res.status(400).json({error:'Select one .xlsx payroll workbook'});
   return await previewWorkbook(req,res,req.file.buffer,req.file.originalname);
  }catch(e:any){return res.status(400).json({error:e.message||'Could not read this payroll layout'});}
 });
});
router.get('/customer-workbooks/onedrive/destinations',async(req,res)=>{
 try{
  cleanup();const session=sessions.get(String(req.query.sessionId||''));
  if(!session||session.owner!==String((req as any).user.id))return res.status(410).json({error:'Import expired. Select the payroll again.'});
  return res.json(await listCustomerWorkbookDestinations(session.parsed.customers.map(c=>c.id),session.parsed.end.slice(0,4)));
 }catch(e:any){return res.status(e.status||502).json({error:e.message||'Could not find the customer folders'});}
});
router.post('/customer-workbooks/onedrive/push',async(req,res)=>{
 cleanup();const session=sessions.get(String(req.body.sessionId||''));
 if(!session||session.owner!==String((req as any).user.id))return res.status(410).json({error:'Import expired. Select the payroll again.'});
 if(session.pushing)return res.status(409).json({error:'This payroll is already being pushed. Wait for it to finish.'});
 try{
  const customers=session.parsed.customers;
  const signatures:Record<string,string>={};const assigned=new Set<string>();
  for(const c of customers){
   requireWarningReview(session.parsed,c.id,req.body.acceptedWarningIds);
   if(req.body.reviews?.[c.id]!==true)throw new Error(`Review ${c.id} before pushing this batch`);
   const numbers=req.body.invoiceNumbers?.[c.id];if(!numbers||typeof numbers!=='object'||Array.isArray(numbers))throw new Error(`Enter the assigned invoice numbers for ${c.id}`);
   validateInvoiceNumbers(c,numbers);
   for(const role of Object.keys(c.totals)){if(assigned.has(numbers[role]))throw new Error(`Invoice ${numbers[role]} is assigned more than once in this batch`);assigned.add(numbers[role]);}
   signatures[c.id]=JSON.stringify(Object.keys(c.totals).map(r=>[r,numbers[r]]));
   if(session.saved?.[c.id]&&session.saved[c.id].signature!==signatures[c.id])throw new Error(`${c.id} was already saved. Its assigned invoice numbers cannot change in this import.`);
  }
  session.pushing=true;session.expires=Date.now()+TTL;
  const pending=[];
  for(const c of customers)if(!session.saved?.[c.id])pending.push({customerId:c.id,...await generateCustomerWorkbook(session.parsed,c.id,req.body.invoiceNumbers[c.id])});
  const results=pending.length?await pushCustomerWorkbooks(pending,session.parsed.end.slice(0,4)):[];
  session.saved ||= {};
  for(const result of results)if(result.status==='saved')session.saved[result.customerId]={signature:signatures[result.customerId],result};
  const all=customers.map(c=>results.find(r=>r.customerId===c.id)||session.saved![c.id].result);
  return res.json({results:all});
 }catch(e:any){return res.status(e.status||400).json({error:e.message||'Could not push the customer workbooks'});}
 finally{session.pushing=false;}
});
router.post('/customer-workbooks/export',async(req,res)=>{
 try{
  cleanup();const session=sessions.get(String(req.body.sessionId||''));
  if(!session||session.owner!==String((req as any).user.id))return res.status(410).json({error:'Import expired. Upload the payroll again.'});
  if(req.body.reviewed!==true)return res.status(400).json({error:'Review this customer and the existing QuickBooks invoice numbers first'});
  const numbers=req.body.invoiceNumbers;if(!numbers||typeof numbers!=='object'||Array.isArray(numbers))return res.status(400).json({error:'Enter the existing QuickBooks number for each designation'});
  requireWarningReview(session.parsed,String(req.body.customerId||''),req.body.acceptedWarningIds);
  const output=await generateCustomerWorkbook(session.parsed,String(req.body.customerId||''),numbers);
  res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(output.filename)}`);
  return res.send(output.buffer);
 }catch(e:any){return res.status(400).json({error:e.message||'Workbook generation failed'});}
});
export default router;
