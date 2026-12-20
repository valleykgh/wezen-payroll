import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import {parseCustomerPayroll,generateCustomerWorkbook,roundedQuantity,billingLineCents,validateInvoiceNumbers} from './customerWorkbookGenerator';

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

test('integer cent rounding handles half-cent lines and fractional hours',()=>{
 assert.equal(roundedQuantity(0.21666666666666323),22);
 assert.equal(billingLineCents(1,5250),53);
 assert.throws(()=>roundedQuantity(-1));
});
test('import preserves legitimate zero formula results and source hours',async()=>{
 const buffer=await fixture(),copy=Buffer.from(buffer);const p=await parseCustomerPayroll(buffer,'164 - 9.28.2026 to 10.4.2026.xlsx');
 assert.deepEqual(buffer,copy);assert.equal(p.customers[0].staff[0].sourceHours[1],13/60);
 assert.equal(p.customers[0].totals.CNA,29155);assert.equal(p.customers[0].staff[0].quantities[1],22);
});
test('missing cached result blocks rather than inventing zero hours',async()=>{
 await assert.rejects(parseCustomerPayroll(await fixture({cached:false}),'payroll.xlsx'),/Missing calculated result/);
});
test('incomplete punch and wrong rate block export',async()=>{
 await assert.rejects(parseCustomerPayroll(await fixture({missingPunch:true}),'payroll.xlsx'),/Incomplete clock pair/);
 await assert.rejects(parseCustomerPayroll(await fixture({rate:36}),'payroll.xlsx'),/billing rate or amount conflicts/);
});
test('unknown customer and inconsistent holiday billing block',async()=>{
 await assert.rejects(parseCustomerPayroll(await fixture({customer:'Unknown Center'}),'payroll.xlsx'),/Unknown or ambiguous customer/);
 await assert.rejects(parseCustomerPayroll(await fixture({holiday:1}),'payroll.xlsx'),/Hour buckets do not reconcile/);
});
test('existing invoice numbers are required and suffixes are preserved',async()=>{
 const p=await parseCustomerPayroll(await fixture(),'payroll.xlsx');assert.throws(()=>validateInvoiceNumbers(p.customers[0],{}));
 const out=await generateCustomerWorkbook(p,'Skyline',{CNA:'2395-A'});assert.match(out.filename,/^2395-A /);
 const w=new ExcelJS.Workbook();await w.xlsx.load(out.buffer as any);
 assert.equal(w.getWorksheet('Total Hours')!.getCell('J2').result,291.55);
 assert.equal(w.getWorksheet('QuickBooks Lines'),undefined);
 assert.equal(w.getWorksheet('Example Staff')!.getCell('N10').result,13/60);
 assert.equal(w.getWorksheet('Total Hours')!.columnCount,10);
 assert.equal(w.getWorksheet('Example Staff')!.columnCount,15);
 assert.equal(w.getWorksheet('Example Staff')!.rowCount,10);
 const text=w.worksheets.flatMap(sheet=>sheet.getSheetValues()).flat(2).map(String).join(' ');
 assert.doesNotMatch(text,/Source Hours|Source payroll|SHA-256|Billing quantities/);
 assert.match(w.getWorksheet('Total Hours')!.getCell('J2').formula,/ROUND\(F2,2\)/);
 assert.equal(w.getWorksheet('Total Hours')!.getCell('F2').result,8);
});
test('two designations cannot share an assigned invoice number',()=>{
 assert.throws(()=>validateInvoiceNumbers({id:'Skyline',name:'Skyline',staff:[],totals:{CNA:1,LVN:1}},{CNA:'2416',LVN:'2416'}),/own invoice number/);
});

test('holiday charge uses 1.5 times each confirmed designation rate',()=>{
 for(const rate of [3500,5350,7000])assert.equal(billingLineCents(800,rate*1.5),rate*12);
});

test('holiday import preserves separate hours and exports 1.5x charges for CNA LVN RN',async()=>{
 for(const [role,rate]of Object.entries({CNA:35,LVN:53.5,RN:70})){
  const source=new ExcelJS.Workbook();await source.xlsx.load(await fixture() as any);
  const s=source.getWorksheet('Hours')!,d=source.getWorksheet('Example Staff')!;
  s.getCell('B13').value=role;s.getCell('E13').value={formula:"'Example Staff'!L10",result:8};s.getCell('F13').value=0;s.getCell('G13').value=0;s.getCell('H13').value=0;s.getCell('I13').value=8;s.getCell('O13').value=rate*12;
  d.getCell('D3').value=8/24;d.getCell('L3').value={formula:'8',result:8};for(const col of ['M','N','O'])d.getCell(col+'3').value={formula:'0',result:0};d.getCell('L10').value={formula:'SUM(L3:L9)',result:8};
  const parsed=await parseCustomerPayroll(Buffer.from(await source.xlsx.writeBuffer()),'holiday.xlsx');
  assert.deepEqual(parsed.customers[0].staff[0].sourceHours,[0,0,0,8]);assert.equal(parsed.customers[0].totals[role],rate*1200);
  const out=await generateCustomerWorkbook(parsed,'Skyline',{[role]:'2500'});const wb=new ExcelJS.Workbook();await wb.xlsx.load(out.buffer as any);
  assert.equal(wb.getWorksheet('Total Hours')!.getCell('D2').result,8);
  assert.equal(wb.getWorksheet('Total Hours')!.getCell('I2').result,rate*12);
  assert.equal(wb.getWorksheet('Example Staff')!.getCell('M12').result,8);
  assert.match(wb.getWorksheet('Example Staff')!.pageSetup.printArea!,/O12/);
  assert.equal(wb.getWorksheet('Example Staff')!.columnCount,15);
 }
});

test('staff exports retain live day and hours formulas with readable columns',async()=>{
 const parsed=await parseCustomerPayroll(await fixture(),'payroll.xlsx');
 const out=await generateCustomerWorkbook(parsed,'Skyline',{CNA:'2500'});const wb=new ExcelJS.Workbook();await wb.xlsx.load(out.buffer as any);
 const detail=wb.getWorksheet('Example Staff')!;
 assert.equal(detail.getCell('B3').formula,'TEXT(A3,"dddd")');assert.equal(detail.getCell('L3').formula,'K3*24');
 assert.match(detail.getCell('K3').formula!,/MOD\(D3-C3,1\)/);
 for(const col of ['M','N','O'])assert.ok(detail.getCell(col+'3').formula);
 assert.equal(detail.getCell('K3').numFmt,'[h]:mm');assert.ok(detail.getColumn('B').width!>=16);
 for(let col=3;col<=10;col++)assert.ok(detail.getColumn(col).width!>=14);

 assert.equal(detail.getCell('L3').result,parsed.customers[0].staff[0].days[0].total);
});

test('independent payroll sections retain separate daily overtime thresholds and rebased formulas',async()=>{
 const source=new ExcelJS.Workbook();await source.xlsx.load(await fixture() as any);const h=source.getWorksheet('Hours')!,d=source.getWorksheet('Example Staff')!;
 for(let r=3;r<=9;r++){
  const values=['M','N','O'].map(col=>d.getCell(col+r).result as number);
  ['IF(L'+r+'>8,8,L'+r+')','IF(L'+r+'-M'+r+'>4,4,L'+r+'-M'+r+')','L'+r+'-M'+r+'-N'+r].forEach((formula,i)=>{d.getCell(['M','N','O'][i]+r).value={formula,result:values[i]};});
  for(let c=1;c<=15;c++){const v=d.getCell(r,c).value;d.getCell(r+12,c).value=v&&typeof v==='object'&&'formula'in v?{formula:String(v.formula).replace(/([LMNO])(\d+)/g,(_all,col,n)=>col+(Number(n)+12)),result:d.getCell(r,c).result??0}:v;}
 }
 const hours=d.getCell('L10').result as number;d.getCell('L22').value={formula:'SUM(L15:L21)',result:hours};d.getCell('O22').value={formula:'SUM(O15:O21)',result:0};
 for(let c=1;c<=15;c++)h.getCell(14,c).value=h.getCell(13,c).value;
 h.getCell('E14').value={formula:"'Example Staff'!L22",result:hours};h.getCell('H14').value={formula:"'Example Staff'!O22",result:0};
 const parsed=await parseCustomerPayroll(Buffer.from(await source.xlsx.writeBuffer()),'multiple-sections.xlsx');
 assert.equal(parsed.customers[0].staff[0].days.filter(day=>day.date==='2026-09-28').length,2);
 const out=await generateCustomerWorkbook(parsed,'Skyline',{CNA:'2500'});const wb=new ExcelJS.Workbook();await wb.xlsx.load(out.buffer as any);const result=wb.getWorksheet('Example Staff')!;
 assert.equal(result.getCell('M3').formula,'IF(L3>8,8,L3)');assert.equal(result.getCell('M4').formula,'IF(L4>8,8,L4)');assert.equal(result.getCell('M11').result,16);
});

test('staff and summary tables have continuous borders, legible titles and print layout',async()=>{
 const parsed=await parseCustomerPayroll(await fixture(),'payroll.xlsx');const out=await generateCustomerWorkbook(parsed,'Skyline',{CNA:'2500'});
 const wb=new ExcelJS.Workbook();await wb.xlsx.load(out.buffer as any);const detail=wb.getWorksheet('Example Staff')!,summary=wb.getWorksheet('Total Hours')!;
 for(const sheet of [detail,summary])for(let r=sheet===detail?2:1;r<=(sheet===detail?10:2);r++)for(let c=1;c<=(sheet===detail?15:10);c++)for(const edge of ['top','bottom','left','right']as const)assert.equal(sheet.getCell(r,c).border[edge]?.style,'thin');
 assert.equal(detail.getCell('A1').value,'Example Staff');assert.equal(detail.getCell('O1').master.address,'A1');
 assert.equal(detail.getCell('L3').formula,'K3*24');assert.equal(detail.getCell('L3').result,parsed.customers[0].staff[0].days[0].total);
 assert.equal(detail.pageSetup.orientation,'landscape');assert.equal(detail.pageSetup.fitToWidth,1);
});

test('punch discrepancy becomes a specific review warning and preserves recorded billing and formulas',async()=>{
 const source=new ExcelJS.Workbook();await source.xlsx.load(await fixture() as any);
 const hours=8+13/60;source.getWorksheet('Example Staff')!.getCell('D3').value=(hours-1)/24;
 const parsed=await parseCustomerPayroll(Buffer.from(await source.xlsx.writeBuffer()),'dst-payroll.xlsx');
 assert.equal(parsed.warnings?.length,1);
 const warning=parsed.warnings![0];assert.equal(warning.staff,'Example Staff');assert.equal(warning.row,3);
 assert.equal(warning.customerId,'Skyline');assert.ok(Math.abs(warning.difference-1)<1e-8);
 assert.equal(parsed.customers[0].totals.CNA,29155);
 const result=await generateCustomerWorkbook(parsed,'Skyline',{CNA:'2500'});
 const out=new ExcelJS.Workbook();await out.xlsx.load(result.buffer as any);
 const detail=out.getWorksheet('Example Staff')!;
 assert.match(detail.getCell('K3').formula,/\+\(1\/24\)$/);
 assert.ok(Math.abs((detail.getCell('L3').value as any).result-hours)<1e-8);
});

test('Creekside Healthcare Center is supported for import and export',async()=>{
 const parsed=await parseCustomerPayroll(await fixture({customer:'Creekside Healthcare Center'}),'payroll.xlsx');
 assert.equal(parsed.customers[0].id,'Creekside');
 const output=await generateCustomerWorkbook(parsed,'Creekside',{CNA:'2501'});
 assert.match(output.filename,/- Creekside\.xlsx$/);
});

test('explicit weekly holiday reclassification follows referenced regular and overtime cells',async()=>{
 const w=new ExcelJS.Workbook();await w.xlsx.load(await fixture() as any);
 const s=w.getWorksheet('Hours')!,d=w.getWorksheet('Example Staff')!,hours=8+13/60;
 d.getCell('M10').value={formula:'SUM(M3:M9)-M3',result:0};d.getCell('N10').value={formula:'SUM(N3:N9)-N3',result:0};
 d.getCell('M12').value={formula:'M3+N3',result:hours};
 s.getCell('F13').value={formula:"'Example Staff'!M10",result:0};s.getCell('G13').value={formula:"'Example Staff'!N10",result:0};
 s.getCell('I13').value={formula:"'Example Staff'!M12",result:hours};s.getCell('O13').value=hours*35*1.5;
 const parsed=await parseCustomerPayroll(Buffer.from(await w.xlsx.writeBuffer()),'holiday-reclassification.xlsx');
 const staff=parsed.customers[0].staff[0];assert.ok(Math.abs(staff.days[0].holiday-hours)<1e-8);
 assert.equal(staff.days[0].regular,0);assert.equal(staff.days[0].overtime,0);
 assert.ok(Math.abs(staff.sourceHours[3]-hours)<1e-8);assert.equal(staff.amountCents,43155);
 const out=await generateCustomerWorkbook(parsed,'Skyline',{CNA:'2501'});const generated=new ExcelJS.Workbook();await generated.xlsx.load(out.buffer as any);
 assert.equal(generated.getWorksheet('Example Staff')!.getCell('M3').formula,'0');
 assert.equal(generated.getWorksheet('Example Staff')!.getCell('N3').formula,'0');
});

test('holiday allocations with out-of-section or duplicate references remain blocked',async()=>{
 for(const expression of ['M3+M3','M23','7.65']){
  const w=new ExcelJS.Workbook();await w.xlsx.load(await fixture() as any);const s=w.getWorksheet('Hours')!,d=w.getWorksheet('Example Staff')!,hours=8+13/60;
  s.getCell('F13').value=0;s.getCell('G13').value=0;s.getCell('I13').value={formula:"'Example Staff'!M12",result:hours};s.getCell('O13').value=hours*35*1.5;
  d.getCell('M12').value={formula:expression,result:hours};
  await assert.rejects(parseCustomerPayroll(Buffer.from(await w.xlsx.writeBuffer()),'bad-holiday.xlsx'),/Holiday hours.*do not reconcile/);
 }
});

test('partial holiday reclassification preserves remaining overtime after Excel recalculation',async()=>{
 const w=new ExcelJS.Workbook();await w.xlsx.load(await fixture() as any);const s=w.getWorksheet('Hours')!,d=w.getWorksheet('Example Staff')!,ot=13/60;
 s.getCell('F13').value=0;s.getCell('I13').value={formula:"'Example Staff'!M12",result:8};s.getCell('O13').value=(8+ot)*35*1.5;
 d.getCell('M12').value={formula:'M3',result:8};d.getCell('M10').value={formula:'SUM(M3:M9)-M3',result:0};
 const parsed=await parseCustomerPayroll(Buffer.from(await w.xlsx.writeBuffer()),'partial-holiday.xlsx');
 const out=await generateCustomerWorkbook(parsed,'Skyline',{CNA:'2501'});const result=new ExcelJS.Workbook();await result.xlsx.load(out.buffer as any);
 const n=result.getWorksheet('Example Staff')!.getCell('N3');assert.ok(Math.abs(Number(n.formula)-ot)<1e-8);
});

test('blank billing amounts identify the exact employee and source cell',async()=>{
 const w=new ExcelJS.Workbook();await w.xlsx.load(await fixture() as any);w.getWorksheet('Hours')!.getCell('O13').value=null;
 await assert.rejects(parseCustomerPayroll(Buffer.from(await w.xlsx.writeBuffer()),'blank-billing.xlsx'),/Missing customer billing amount at Hours!O13 for Example Staff/);
});

test('prior payments deducted by a consolidated billing row do not duplicate facility hours',async()=>{
 const w=new ExcelJS.Workbook();await w.xlsx.load(await fixture() as any);const s=w.getWorksheet('Hours');
 const original=JSON.parse(JSON.stringify(s!.getRow(13).values));
 for(const r of [14,15]){const copy=JSON.parse(JSON.stringify(original));delete copy[0];s!.getRow(r).values=copy;for(let c=1;c<=15;c++){const source=s!.getCell(13,c);if(source.type===ExcelJS.ValueType.Formula)s!.getCell(r,c).value={formula:source.formula,result:source.result??0};}}
 for(const r of [13,14]){s!.getCell('O'+r).value=null;s!.getCell('K'+r).value=100;}
 s!.getCell('N15').value={formula:'30*F15+45*G15-K13-K14',result:49.75};
 const parsed=await parseCustomerPayroll(Buffer.from(await w.xlsx.writeBuffer()),'prior-payments.xlsx');
 assert.deepEqual(parsed.skippedPaymentRows,[13,14]);assert.equal(parsed.customers[0].staff.length,1);
 assert.deepEqual(parsed.customers[0].staff[0].sourceRows,[15]);assert.equal(parsed.customers[0].totals.CNA,29155);
});

test('staff detail can be linked from a horizontally positioned week without using an older section',async()=>{
 const w=new ExcelJS.Workbook();await w.xlsx.load(await fixture() as any);const d=w.getWorksheet('Example Staff')!,s=w.getWorksheet('Hours')!;
 const shifted=(col:string)=>{let n=0;for(const c of col)n=n*26+c.charCodeAt(0)-64;return d.getColumn(n+20).letter;};
 const cells=[]as {row:number;col:number;value:any;format:string}[];
 for(let r=3;r<=10;r++)for(let c=1;c<=15;c++){
  const cell=d.getCell(r,c);let value:any=cell.value;
  if(value instanceof Date)value=new Date(value);
  else if(value&&typeof value==='object')value={formula:cell.formula?.replace(/([A-Z]+)(\d+)/g,(_all,col,row)=>shifted(col)+row),result:cell.result??0};
  cells.push({row:r,col:c+20,value,format:cell.numFmt});
 }
 for(const c of cells){d.getCell(c.row,c.col).value=c.value;d.getCell(c.row,c.col).numFmt=c.format;}
 s.getCell('E13').value={formula:"'Example Staff'!AF10",result:8+13/60};
 const parsed=await parseCustomerPayroll(Buffer.from(await w.xlsx.writeBuffer()),'horizontal.xlsx');
 assert.equal(parsed.customers[0].totals.CNA,29155);
});
