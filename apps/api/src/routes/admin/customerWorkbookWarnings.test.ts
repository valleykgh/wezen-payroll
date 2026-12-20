import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import ExcelJS from 'exceljs';
import router from './customerWorkbooks';
async function fixture(options:{cached?:boolean;missingPunch?:boolean;rate?:number;holiday?:number;role?:string;customer?:string}={}){
 const w=new ExcelJS.Workbook(),s=w.addWorksheet('Hours'),d=w.addWorksheet('Example Staff');
 s.getCell('B1').value=new Date('2026-09-28T00:00:00Z');s.getCell('B2').value=new Date('2026-10-04T00:00:00Z');
 ['Name','Title','Location','Rate','Hours','Regular','Overtime','Double Time','Holiday Hours'].forEach((h,i)=>s.getCell(12,i+1).value=h);
 const hours=8+13/60,ot=13/60;s.getCell('A13').value='Example Staff';s.getCell('B13').value=options.role||'CNA';s.getCell('C13').value=options.customer||'Skyline Healthcare Center';s.getCell('D13').value=30;
 s.getCell('E13').value=options.cached===false?{formula:"'Example Staff'!L10"}:{formula:"'Example Staff'!L10",result:hours};
 s.getCell('F13').value=8;s.getCell('G13').value=ot;s.getCell('H13').value={formula:"'Example Staff'!O10",result:0};s.getCell('I13').value=options.holiday||0;s.getCell('O13').value=(options.rate||35)*(8+1.5*ot);
 for(let r=3;r<=9;r++){
  d.getCell(`A${r}`).value=new Date(Date.UTC(2026,8,28+r-3));d.getCell(`A${r}`).numFmt='mm/dd/yyyy';
  for(const col of ['L','M','N','O'])d.getCell(`${col}${r}`).value={formula:'0',result:r===3?({L:hours,M:8,N:ot,O:0}as any)[col]:0};
 }
 d.getCell('C3').value=0;if(!options.missingPunch)d.getCell('D3').value=hours/24;
 d.getCell('L10').value={formula:'SUM(L3:L9)',result:hours};d.getCell('O10').value={formula:'SUM(O3:O9)',result:0};
 return Buffer.from(await w.xlsx.writeBuffer());
}


test('warnings require explicit owner acknowledgement for export and push',async()=>{
 process.env.JWT_SECRET=crypto.randomBytes(32).toString('hex');
 const app=express();app.use(express.json());app.use('/api/admin',router);
 const server=await new Promise<ReturnType<typeof app.listen>>(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
 const base=`http://127.0.0.1:${(server.address() as any).port}/api/admin/customer-workbooks`;
 const headers={Authorization:'Bearer '+jwt.sign({sub:'owner',role:'PAYROLL_ADMIN'},process.env.JWT_SECRET!)};
 try{
  const w=new ExcelJS.Workbook();await w.xlsx.load(await fixture() as any);w.getWorksheet('Example Staff')!.getCell('D3').value=(7+13/60)/24;
  const data=new FormData();data.append('file',new Blob([await w.xlsx.writeBuffer() as any]),'dst.xlsx');
  const preview=await fetch(base+'/preview',{method:'POST',headers,body:data});assert.equal(preview.status,200);
  const parsed:any=await preview.json();assert.equal(parsed.warnings.length,1);
  const post=(path:string,body:any)=>fetch(base+path,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const request={sessionId:parsed.sessionId,customerId:'Skyline',reviewed:true,invoiceNumbers:{CNA:'2500'}};
  const blocked=await post('/export',request);assert.equal(blocked.status,400);assert.match((await blocked.json() as any).error,/explicitly accept/);
  assert.equal((await post('/export',{...request,acceptedWarningIds:['invented']})).status,400);
  const push=await post('/onedrive/push',{sessionId:parsed.sessionId,reviews:{Skyline:true},invoiceNumbers:{Skyline:{CNA:'2500'}}});
  assert.equal(push.status,400);assert.match((await push.json() as any).error,/explicitly accept/);
  assert.equal((await post('/export',{...request,acceptedWarningIds:[parsed.warnings[0].id]})).status,200);
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
