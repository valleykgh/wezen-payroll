import ExcelJS from 'exceljs';
import crypto from 'crypto';
import {applyReferencedHolidays} from './holidayAllocation';
import {consolidatedPaymentRows} from './consolidatedPayments';
import {CUSTOMER_NAMES} from './customerWorkbookCustomers';

export const BILLING_RATES = { CNA: 3500, LVN: 5350, RN: 7000 } as const;
type Role = keyof typeof BILLING_RATES;
export type PunchDay = { date: string; punches: (number | null)[]; total: number; regular: number; overtime: number; double: number; holiday: number; bucketFormulas?: (string | null)[] };
export type Staff = { name: string; role: Role; sourceRows: number[]; sourceHours: number[]; days: PunchDay[]; quantities: number[]; lineCents: number[]; amountCents: number };
export type Customer = { id: string; name: string; staff: Staff[]; totals: Partial<Record<Role, number>> };
export type ImportWarning = { id:string; customerId:string; staff:string; sheet:string; row:number; date:string; punchHours:number; recordedHours:number; difference:number };
export type ImportResult = { skippedPaymentRows?:number[]; warnings?: ImportWarning[]; source: string; sourceHash: string; start: string; end: string; customers: Customer[]; skippedZeroRows: number };
const clean = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();
const key = (s: unknown) => clean(s).toLowerCase();
const customerNames = CUSTOMER_NAMES;
function customerKey(name: string): string {
  const matches = customerNames.filter(c => new RegExp('\\b' + c.replace(/ /g, '\\s+') + '\\b', 'i').test(name));
  if (matches.length !== 1) throw new Error(`Unknown or ambiguous customer in payroll: ${name}`);
  return matches[0];
}
function cached(cell: ExcelJS.Cell): any {
  const value: any = cell.value;
  if (value && typeof value === 'object' && ('formula' in value || 'sharedFormula' in value)) {
    if (cell.result === undefined || cell.result === null) throw new Error(`Missing calculated result in ${cell.worksheet.name}!${cell.address}. Recalculate and save the payroll in Excel first.`);
    return cell.result;
  }
  if (value && typeof value === 'object' && 'error' in value) throw new Error(`Excel error in ${cell.worksheet.name}!${cell.address}`);
  return value;
}
function numeric(cell: ExcelJS.Cell, blank = false): number {
  const value = cached(cell);
  if ((value === null || value === undefined || value === '') && blank) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`Invalid hours in ${cell.worksheet.name}!${cell.address}`);
  return value;
}
function dateValue(cell: ExcelJS.Cell): string {
  const v = cached(cell);
  if (!(v instanceof Date) || Number.isNaN(v.getTime())) throw new Error(`Invalid date in ${cell.worksheet.name}!${cell.address}`);
  return v.toISOString().slice(0, 10);
}
export function roundedQuantity(hours: number): number {
  if (!Number.isFinite(hours) || hours < 0) throw new Error('Invalid billable hours');
  return Math.floor(hours * 100 + 0.5 + 1e-8);
}
export function billingLineCents(quantityHundredths: number, rateCents: number): number {
  if (!Number.isSafeInteger(quantityHundredths) || quantityHundredths < 0 || !Number.isSafeInteger(rateCents) || rateCents < 0) throw new Error('Invalid billing quantity or rate');
  const product = quantityHundredths * rateCents;
  if (!Number.isSafeInteger(product)) throw new Error('Billing amount exceeds supported range');
  return Math.floor((product + 50) / 100);
}
function timeValue(cell: ExcelJS.Cell): number | null {
  const v = cached(cell);
  if (v == null || v === '') return null;
  if (v instanceof Date) return (v.getUTCHours() * 3600 + v.getUTCMinutes() * 60 + v.getUTCSeconds()) / 86400;
  if (typeof v === 'number' && v >= 0 && v < 1) return v;
  throw new Error(`Unsupported time punch in ${cell.worksheet.name}!${cell.address}`);
}

export async function parseCustomerPayroll(buffer: Buffer, filename: string): Promise<ImportResult> {
  if (!/\.xlsx$/i.test(filename) || buffer.length > 10 * 1024 * 1024) throw new Error('Upload one .xlsx payroll file, at most 10 MB');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);
  const summary = wb.getWorksheet('Hours');
  if (!summary) throw new Error('Payroll must have an Hours summary sheet');
  if (summary.rowCount > 1500 || wb.worksheets.length > 400) throw new Error('Payroll workbook exceeds supported size');
  const start = dateValue(summary.getCell('B1')), end = dateValue(summary.getCell('B2'));
  if (new Date(start).getUTCDay() !== 1 || new Date(end).getUTCDay() !== 0 || (Date.parse(end) - Date.parse(start)) / 86400000 !== 6) throw new Error('Payroll must cover exactly Monday through Sunday');
  for (const [address, expected] of [['A12', /name/i], ['B12', /title/i], ['C12', /location/i], ['E12', /hours/i], ['F12', /regular/i], ['G12', /overtime/i], ['H12', /double/i]] as const) {
    if (!expected.test(summary.getCell(address).text)) throw new Error(`Unsupported payroll layout at Hours!${address}`);
  }
  const sectionPunches=(summaryRow:number):string[]=>{
    const reference=summary.getCell(`E${summaryRow}`).formula?.match(/^(?:'((?:[^']|'')+)'|([^!]+))!([A-Z]{1,3})(\d+)$/);
    if(!reference)throw new Error(`Missing staff detail link at Hours row ${summaryRow}`);
    const detail=wb.getWorksheet((reference[1]||reference[2]).replace(/''/g,"'"));
    const totalCol=detail?.getColumn(reference[3]).number||0;
    const range=detail?.getCell(`${reference[3]}${reference[4]}`).formula?.match(new RegExp('^SUM\\('+reference[3]+'(\\d+):'+reference[3]+'(\\d+)\\)$','i'));
    if(!detail||!range||totalCol<12)throw new Error(`Unsupported staff detail at Hours row ${summaryRow}`);
    const punches:string[]=[];
    for(let row=Number(range[1]);row<=Number(range[2]);row++){
      const date=dateValue(detail.getCell(row,totalCol-11));
      if(date<start||date>end)throw new Error(`Prior payment section is outside this payroll week at Hours row ${summaryRow}`);
      for(let col=totalCol-9;col<=totalCol-3;col+=2){const inside=timeValue(detail.getCell(row,col)),outside=timeValue(detail.getCell(row,col+1));
        if((inside===null)!==(outside===null))throw new Error(`Incomplete clock pair in ${detail.name} row ${row}`);
        if(inside!==null)punches.push(`${date}:${Math.round(inside*86400)}:${Math.round(outside!*86400)}`);
      }
    }
    return punches;
  };
  const skippedPaymentRows=consolidatedPaymentRows(summary,sectionPunches,c=>numeric(c));
  const priorPayments=new Set(skippedPaymentRows);
  const customers = new Map<string, Customer>();
  const warnings: ImportWarning[] = [];
  let skippedZeroRows = 0;
  const seenReferences = new Set<string>();
  for (let r = 13; r <= summary.rowCount; r++) {
    const row = summary.getRow(r); const role = clean(row.getCell(2).text).toUpperCase() as Role;
    if (!role || !clean(row.getCell(1).text)) continue;
    if(priorPayments.has(r))continue;
    if (!(role in BILLING_RATES)) {
      if (['E','F','G','H'].some(c => summary.getCell(`${c}${r}`).value != null)) throw new Error(`Unsupported designation at Hours row ${r}`);
      continue;
    }
    const total = numeric(row.getCell(5));
    const buckets = [6,7,8].map(c => numeric(row.getCell(c), true));
    const holiday = numeric(row.getCell(9), true);
    if (total === 0 && buckets.every(x => x === 0) && holiday === 0) { skippedZeroRows++; continue; }
    if (Math.abs(total - holiday - buckets.reduce((a,b) => a+b,0)) > 1e-6) throw new Error(`Hour buckets do not reconcile for ${clean(row.getCell(1).text)} at Hours row ${r}: total ${total.toFixed(4)}, regular ${buckets[0].toFixed(4)}, overtime ${buckets[1].toFixed(4)}, double time ${buckets[2].toFixed(4)}, holiday ${holiday.toFixed(4)}. Difference ${(total-holiday-buckets.reduce((a,b)=>a+b,0)).toFixed(4)} hours. Correct the source category totals and import again.`);
    if(row.getCell(15).value===null||row.getCell(15).value===undefined)throw new Error(`Missing customer billing amount at Hours!O${r} for ${clean(row.getCell(1).text)}. Complete that source cell, recalculate and save the payroll workbook, then import again.`);
    const recordedBill = numeric(row.getCell(15));
    const expectedBill = buckets.reduce((n,h,i)=>n+h*(BILLING_RATES[role]/100)*[1,1.5,2][i],0)+holiday*(BILLING_RATES[role]/100)*1.5;
    if(Math.abs(recordedBill-expectedBill)>0.011)throw new Error(`Payroll billing rate or amount conflicts with the confirmed ${role} rate at Hours row ${r}`);
    const location = clean(row.getCell(3).text), id = customerKey(location), name = clean(row.getCell(1).text);
    const reference = row.getCell(5).formula?.match(/^(?:'((?:[^']|'')+)'|([^!]+))!([A-Z]{1,3})(\d+)$/);
    if (!reference) throw new Error(`Hours!E${r} must link directly to a staff-sheet total`);
    const sheetName = (reference[1] || reference[2]).replace(/''/g,"'"); const totalRow = Number(reference[4]);
    const refKey = `${key(sheetName)}:${reference[3]}${totalRow}`;
    if (seenReferences.has(refKey)) throw new Error(`Duplicate payroll section referenced at Hours row ${r}`);
    seenReferences.add(refKey);
    const detail = wb.getWorksheet(sheetName);
    if (!detail || totalRow < 10) throw new Error(`Missing staff detail at Hours row ${r}`);
    const totalCol=detail.getColumn(reference[3]).number;
    if(totalCol<12)throw new Error(`Unsupported staff detail columns at Hours row ${r}`);
    const sum = detail.getCell(`${reference[3]}${totalRow}`).formula?.match(new RegExp('^SUM\\('+reference[3]+'(\\d+):'+reference[3]+'(\\d+)\\)$','i'));
    if (!sum || Number(sum[2])-Number(sum[1]) < 6 || Number(sum[2])-Number(sum[1]) > 20) throw new Error(`Staff section ${sheetName}!L${totalRow} must total a supported weekly detail range`);
    if (Math.abs(numeric(detail.getCell(`${reference[3]}${totalRow}`)) - total) > 1e-6) throw new Error(`Staff total mismatch at Hours row ${r}`);
    const days: PunchDay[] = [];
    for (let dr = Number(sum[1]); dr <= Number(sum[2]); dr++) {
      const date = dateValue(detail.getCell(dr,totalCol-11));
      if (date < start || date > end) throw new Error(`Active staff section has dates outside this payroll week: Hours row ${r}`);
      const punches = Array.from({length:8}, (_,i) => timeValue(detail.getCell(dr,i+totalCol-9)));
      for (let i=0;i<8;i+=2) if ((punches[i] === null) !== (punches[i+1] === null)) throw new Error(`Incomplete clock pair in ${sheetName} row ${dr}`);
      const sourceColumns=Array.from({length:4},(_,i)=>detail.getColumn(totalCol+i).letter);
      const values = sourceColumns.map(c => numeric(detail.getCell(`${c}${dr}`), true));
      // Validation only: export keeps the payroll's recorded buckets; no payroll recalculation.
      const punchHours = [0,2,4,6].reduce((n,i) => n + (punches[i] === null ? 0 : ((punches[i+1]! - punches[i]! + 1) % 1)*24),0);
      const holidayHours=values[0]-values.slice(1).reduce((a,b)=>a+b,0);
      if (holidayHours < -1e-6) throw new Error(`Recorded hour buckets exceed total hours in ${sheetName} row ${dr}`);
      if (Math.abs(punchHours-values[0]) > 1e-6) warnings.push({
        id:`${r}:${sheetName}:${dr}`,customerId:id,staff:name,sheet:sheetName,row:dr,date,
        punchHours,recordedHours:values[0],difference:values[0]-punchHours
      });
      // Preserve local daily bucket formulas, including explicit holiday overrides.
      const bucketFormulas=sourceColumns.slice(1).map(col=>{
        const formula=detail.getCell(`${col}${dr}`).formula;
        if(!formula||!/^[A-Z0-9_+*/()., <>=!$%-]+$/i.test(formula))return null;
        let safe=true;
        const translated=formula.replace(/(\$?[A-Z]{1,3})(\$?)(\d+)/g,(_all,c,_anchor,n)=>{
          const index=sourceColumns.indexOf(c.replace('$',''));
          if(index<0||Number(n)!==dr)safe=false;
          return (index<0?c:['L','M','N','O'][index])+'{row}';
        });
        return safe?translated:null;
      });
      days.push({date,punches,total:values[0],regular:values[1],overtime:values[2],double:values[3],holiday:Math.max(0,holidayHours),bucketFormulas});
    }
    if(new Set(days.map(d=>d.date)).size!==7)throw new Error(`Staff section must cover all seven dates at Hours row ${r}`);
    applyReferencedHolidays(detail,row.getCell(9),days,holiday,Number(sum[1]),Number(sum[2]),r,totalCol);
    for (let i=0;i<3;i++) if (Math.abs(days.reduce((n,d)=>n+[d.regular,d.overtime,d.double][i],0)-buckets[i]) > 1e-6) throw new Error(`Daily buckets disagree with Hours row ${r}`);
    let customer = customers.get(id);
    if (!customer) { customer={id,name:location,staff:[],totals:{}}; customers.set(id,customer); }
    let staff = customer.staff.find(s => key(s.name) === key(name) && s.role === role);
    if (!staff) {staff={name,role,sourceRows:[],sourceHours:[0,0,0,0],days:[],quantities:[],lineCents:[],amountCents:0};customer.staff.push(staff);}
    staff.sourceRows.push(r); staff.sourceHours=staff.sourceHours.map((v,i)=>v+[...buckets,holiday][i]);staff.days.push(...days);
  }
  for (const customer of customers.values()) {
    customer.staff.sort((a,b)=>['CNA','LVN','RN'].indexOf(a.role)-['CNA','LVN','RN'].indexOf(b.role)||a.name.localeCompare(b.name));
    for (const s of customer.staff) {
      const grouped=new Map<string,PunchDay[]>();
      for(const day of s.days){const list=grouped.get(day.date)||[];list.push(day);grouped.set(day.date,list);}
      s.days=[];
      for(const [date,list]of [...grouped].sort((a,b)=>a[0].localeCompare(b[0]))){
        const active=list.filter(d=>d.total>0||d.punches.some(p=>p!==null));
        if(!active.length){s.days.push({...list[0]});continue;}
        // Original payroll sections have independent daily OT/DT thresholds.
        // Keep their rows separate rather than changing the allocation on recalculation.
        if(active.length>1){s.days.push(...active.map(d=>({...d})));continue;}
        const combined: PunchDay={date,punches:[],total:0,regular:0,overtime:0,double:0,holiday:0};
        const pairs=active.flatMap(d=>[0,2,4,6].filter(i=>d.punches[i]!==null).map(i=>[d.punches[i],d.punches[i+1]]));
        // Keep additional rows when multiple shifts need more than four pairs.
        // Never truncate punches or recompute the original daily buckets.
        if(pairs.length>4){s.days.push(...active.map(d=>({...d})));continue;}
        combined.bucketFormulas=active[0].bucketFormulas;
        combined.punches=pairs.flat();while(combined.punches.length<8)combined.punches.push(null);
        for(const day of active)for(const k of ['total','regular','overtime','double','holiday']as const)combined[k]+=day[k];
        s.days.push(combined);
      }
      s.quantities=s.sourceHours.map(roundedQuantity);
      const base=BILLING_RATES[s.role];s.lineCents=s.quantities.map((q,i)=>billingLineCents(q,base*[1,1.5,2,1.5][i]));
      s.amountCents=s.lineCents.reduce((a,b)=>a+b,0);customer.totals[s.role]=(customer.totals[s.role]||0)+s.amountCents;
    }
  }
  if (!customers.size) throw new Error('No non-zero customer work found');
  return {skippedPaymentRows,warnings,source:filename,sourceHash:crypto.createHash('sha256').update(buffer).digest('hex'),start,end,customers:[...customers.values()].sort((a,b)=>a.id.localeCompare(b.id)),skippedZeroRows};
}

export function validateInvoiceNumbers(customer: Customer, numbers: Record<string,string>): void {
  const roles=Object.keys(customer.totals);
  for(const role of roles) if(!/^\d{3,}(?:-[A-Z]\d*)?$/.test(numbers[role]||'')) throw new Error(`Enter the existing QuickBooks invoice number for ${role}`);
  if(new Set(roles.map(r=>numbers[r])).size!==roles.length)throw new Error('Each designation must have its own invoice number');
}
function sheetName(name: string, used: Set<string>): string {
  const base=name.replace(/[\[\]:*?/\\]/g,' ').replace(/^'+|'+$/g,'').slice(0,31)||'Staff';let out=base,i=1;
  while(used.has(out.toLowerCase()))out=base.slice(0,26)+' '+i++;
  used.add(out.toLowerCase());return out;
}
const customerLayout = {"summary":{"widths":[23.28515625,21.28515625,8.42578125,19.7109375,17.85546875,20.42578125,10.42578125,8.85546875,9.140625,18.42578125],"header":[{"font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{"bottom":{"style":"thin","color":{"theme":4,"tint":0.3999755851924192}}},"fill":{"type":"pattern","pattern":"none"},"alignment":{"wrapText":true}},{"font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{"bottom":{"style":"thin","color":{"theme":4,"tint":0.3999755851924192}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{"bottom":{"style":"thin","color":{"theme":4,"tint":0.3999755851924192}}},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{"bottom":{"style":"thin","color":{"theme":4,"tint":0.3999755851924192}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{"bottom":{"style":"thin","color":{"theme":4,"tint":0.3999755851924192}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{"bottom":{"style":"thin","color":{"theme":4,"tint":0.3999755851924192}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{"bottom":{"style":"thin","color":{"theme":4,"tint":0.3999755851924192}}},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"_(* #,##0.00_);_(* (#,##0.00);_(* \"-\"??_);_(@_)","font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{"bottom":{"style":"thin","color":{"theme":4,"tint":0.3999755851924192}}},"fill":{"type":"pattern","pattern":"none"}}],"body":[{"font":{"size":11,"color":{"argb":"FF000000"},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{},{"numFmt":"_(\"$\"* #,##0.00_);_(\"$\"* (#,##0.00);_(\"$\"* \"-\"??_);_(@_)","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"left"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"_(\"$\"* #,##0.00_);_(\"$\"* (#,##0.00);_(\"$\"* \"-\"??_);_(@_)","font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"_(* #,##0.00_);_(* (#,##0.00);_(* \"-\"??_);_(@_)","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}}],"footer":[{"font":{"size":11,"color":{"argb":"FF000000"},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{},{"numFmt":"_(\"$\"* #,##0.00_);_(\"$\"* (#,##0.00);_(\"$\"* \"-\"??_);_(@_)","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"left"}},{"numFmt":"0.00","font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"_(\"$\"* #,##0.00_);_(\"$\"* (#,##0.00);_(\"$\"* \"-\"??_);_(@_)","font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"_(* #,##0.00_);_(* (#,##0.00);_(* \"-\"??_);_(@_)","font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}}],"roleFooter":[{},{},{},{},{},{"numFmt":"_(* #,##0.00_);_(* (#,##0.00);_(* \"-\"??_);_(@_)","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{},{},{},{"numFmt":"_(* #,##0.00_);_(* (#,##0.00);_(* \"-\"??_);_(@_)","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}}],"height":45.75},"detail":{"widths":[16,8.43,8.43,8.43,8.43,8.43,8.43,8.43,8.43,8.43,8.43,8.43,8.43,8.43,8.43],"title":[{"font":{"size":11,"color":{"argb":"FF000000"},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{},{},{},{},{},{},{},{},{},{},{},{},{},{}],"header":[{"font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"bold":true,"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{"left":{"style":"thin","color":{"argb":"FF000000"}},"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"font":{"bold":true,"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{"left":{"style":"thin","color":{"argb":"FF000000"}},"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"font":{"bold":true,"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{"left":{"style":"thin","color":{"argb":"FF000000"}},"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"font":{"bold":true,"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{"left":{"style":"thin","color":{"argb":"FF000000"}},"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"font":{"bold":true,"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{"left":{"style":"thin","color":{"argb":"FF000000"}},"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"font":{"bold":true,"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{"left":{"style":"thin","color":{"argb":"FF000000"}},"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"font":{"bold":true,"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{"left":{"style":"thin","color":{"argb":"FF000000"}},"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"font":{"bold":true,"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{"left":{"style":"thin","color":{"argb":"FF000000"}},"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"font":{"bold":true,"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{"left":{"style":"thin","color":{"argb":"FF000000"}},"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"font":{"bold":true,"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"left":{"style":"thin","color":{"argb":"FF000000"}},"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"bold":true,"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{"left":{"style":"thin","color":{"argb":"FF000000"}},"right":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"indexed":64}}},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"font":{"bold":true,"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{"left":{"style":"thin","color":{"argb":"FF000000"}},"right":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"indexed":64}}},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"font":{"bold":true,"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}}],"body":[{"numFmt":"mm-dd-yy","font":{"size":11,"color":{"argb":"FF000000"},"name":"Calibri","family":2},"border":{"right":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"size":11,"color":{"argb":"FF000000"},"name":"Calibri","family":2},"border":{"left":{"style":"thin","color":{"argb":"FF000000"}},"right":{"style":"thin","color":{"indexed":64}},"top":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"[$-409]h:mm AM/PM","font":{"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"numFmt":"[$-409]h:mm AM/PM","font":{"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"numFmt":"[$-409]h:mm AM/PM","font":{"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"numFmt":"[$-409]h:mm AM/PM","font":{"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"numFmt":"[$-409]h:mm AM/PM","font":{"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"numFmt":"[$-409]h:mm AM/PM","font":{"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"numFmt":"[$-409]h:mm AM/PM","font":{"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"numFmt":"[$-409]h:mm AM/PM","font":{"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{},"fill":{"type":"pattern","pattern":"none"},"alignment":{"horizontal":"center","vertical":"middle"}},{"numFmt":"h:mm","font":{"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{},"fill":{"type":"pattern","pattern":"none"},"alignment":{"vertical":"middle"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2,"scheme":"minor"},"border":{},"fill":{"type":"pattern","pattern":"none"}}],"total":[{"numFmt":"d-mmm","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"top":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"d-mmm","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"top":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"top":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"top":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"top":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"top":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"top":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"top":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"top":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"top":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"h:mm","font":{"bold":true,"size":12,"color":{"theme":1},"name":"Calibri","family":2},"border":{"right":{"style":"thin","color":{"indexed":64}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"indexed":64}}},"fill":{"type":"pattern","pattern":"none"},"alignment":{"vertical":"middle"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}},{"numFmt":"0.00","font":{"size":11,"color":{"theme":1},"name":"Calibri","family":2},"border":{"right":{"style":"thin","color":{"argb":"FF000000"}},"top":{"style":"thin","color":{"argb":"FF000000"}},"bottom":{"style":"thin","color":{"argb":"FF000000"}}},"fill":{"type":"pattern","pattern":"none"}}],"height":15.75}} as any;
function applyRowStyle(sheet:ExcelJS.Worksheet,row:number,styles:any[]){
 styles.forEach((value,i)=>{sheet.getCell(row,i+1).style=JSON.parse(JSON.stringify(value));});
}
// Customer-facing tables use one complete, consistent border instead of copied
// fragments from a single template row (which boxed only the Day column).
function tableStyle(sheet:ExcelJS.Worksheet,first:number,last:number,columns:number){
 for(let r=first;r<=last;r++)for(let c=1;c<=columns;c++){
  const cell=sheet.getCell(r,c),edge={style:'thin' as const,color:{argb:'FF000000'}};
  cell.border={top:{...edge},bottom:{...edge},left:{...edge},right:{...edge}};
  cell.font={name:'Calibri',size:11,bold:r===first};
  cell.alignment={...cell.alignment,vertical:'middle'};
 }
}
export async function generateCustomerWorkbook(parsed: ImportResult, customerId: string, numbers: Record<string,string>): Promise<{buffer: Buffer; filename: string}> {
 const customer=parsed.customers.find(c=>c.id===customerId);if(!customer)throw new Error('Select an imported customer');
 validateInvoiceNumbers(customer,numbers);
 const wb=new ExcelJS.Workbook();wb.creator='Wezen Staffing';wb.calcProperties.fullCalcOnLoad=true;
 const total=wb.addWorksheet('Total Hours'),used=new Set(['total hours']);
 const shortDate=(value:string)=>{const [y,m,d]=value.split('-').map(Number);return `${m}/${d}/${y}`;};
 total.addRow([`Names- ${customer.name}`,`Dates ${shortDate(parsed.start)}-${shortDate(parsed.end)}_TITLES`,'Rate to be Billed','HOLIDAY HOUR','Total Hours','Regular',' Overtime (9 to 12 hr)','Double Time','Holiday Pay',' Amount to be billed']);
 applyRowStyle(total,1,customerLayout.summary.header);total.getRow(1).eachCell(cell=>{cell.alignment={...cell.alignment,wrapText:true};});total.getRow(1).height=Math.max(customerLayout.summary.height,52);
 [30,28,15,16,16,16,18,16,16,22].forEach((width,i)=>total.getColumn(i+1).width=width);
 const rowGroups: Partial<Record<Role,number[]>>={};
 for(const staff of customer.staff){
  const name=sheetName(staff.name,used),detail=wb.addWorksheet(name);
  detail.addRow([staff.name]);detail.addRow(['Date','Day','Clock in','Clock out','Clock in','Clock out','Clock in','Clock out','Clock in','Clock out','Total Hours','Calculated','Regular','Overtime','Double Time']);
  applyRowStyle(detail,1,customerLayout.detail.title);applyRowStyle(detail,2,customerLayout.detail.header);
  detail.getRow(2).height=32;
  detail.getRow(2).eachCell(cell=>{cell.alignment={...cell.alignment,wrapText:true,horizontal:'center',vertical:'middle'};});
  detail.getRow(1).height=25;
  [14,16,14,14,14,14,14,14,14,14,16,16,14,16,17].forEach((width,i)=>detail.getColumn(i+1).width=width);
  const holidayTerms:string[]=[];
  for(const day of staff.days){
   const date=new Date(day.date+'T00:00:00Z'),r=detail.rowCount+1;
   const elapsed=[['D','C'],['F','E'],['H','G'],['J','I']].map(([out,inside])=>`MOD(${out}${r}-${inside}${r},1)`).join('+');
   const punchHours=[0,2,4,6].reduce((n,i)=>n+(day.punches[i]===null?0:((day.punches[i+1]!-day.punches[i]!+1)%1)*24),0);
   const adjustment=Math.round((day.total-punchHours)*1e10)/1e10;
   // Keep explicit recorded adjustments on recalculation (including DST), without changing punches.
   const adjustedElapsed=adjustment?`(${elapsed})+(${adjustment}/24)`:elapsed;
   const weekday=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][date.getUTCDay()];
   const baseHours=day.total-day.holiday;
   const normal=[Math.min(baseHours,8),Math.min(Math.max(baseHours-8,0),4),Math.max(baseHours-12,0)];
   const hours=day.holiday>0?(Math.abs(day.holiday-day.total)<1e-6?'0':`MAX(0,L${r}-${day.holiday})`):`L${r}`;
   const defaults=[`IF(${hours}>8,8,${hours})`,`IF(${hours}-M${r}>4,4,${hours}-M${r})`,`${hours}-M${r}-N${r}`];
   const recorded=[day.regular,day.overtime,day.double];
   const buckets=recorded.map((result,i)=>({formula:day.bucketFormulas?.[i]?.replace(/\{row\}/g,String(r))||(Math.abs(result-normal[i])<1e-6?defaults[i]:String(result)),result}));
   const row=detail.addRow([date,{formula:`TEXT(A${r},"dddd")`,result:weekday},...day.punches,
    {formula:adjustedElapsed,result:day.total/24},{formula:`K${r}*24`,result:day.total},...buckets]);
   applyRowStyle(detail,row.number,customerLayout.detail.body);
   row.height=21;
   row.eachCell({includeEmpty:true},(cell,col)=>{cell.alignment={...cell.alignment,vertical:'middle',horizontal:col===2?'left':col>=3&&col<=10?'center':'right'};});
   row.getCell(1).numFmt='mm/dd/yyyy';row.getCell(11).numFmt='[h]:mm';
   for(let col=3;col<=10;col++)row.getCell(col).numFmt='h:mm AM/PM';
   for(let col=12;col<=15;col++)row.getCell(col).numFmt='0.00';
   if(day.holiday>0)holidayTerms.push(Math.abs(day.holiday-day.total)<1e-6?`L${r}`:`MIN(${day.holiday},L${r})`);
  }
  const lastDay=detail.rowCount;
  const totals=detail.addRow([null,null,null,null,null,null,null,null,null,null,'Total',
   {formula:`SUM(L3:L${lastDay})`,result:staff.sourceHours.reduce((a,b)=>a+b,0)},
   ...['M','N','O'].map((col,i)=>({formula:`SUM(${col}3:${col}${lastDay})`,result:staff.sourceHours[i]}))]);
  applyRowStyle(detail,totals.number,customerLayout.detail.total);
  tableStyle(detail,2,totals.number,15);
  detail.mergeCells('A1:O1');
  detail.getCell('A1').font={name:'Calibri',size:12,bold:true};
  detail.getCell('A1').alignment={horizontal:'left',vertical:'middle'};
  totals.eachCell({includeEmpty:true},(cell,col)=>{if(col>=11)cell.font={name:'Calibri',size:11,bold:true};});
  detail.pageSetup={orientation:'landscape',paperSize:9,fitToPage:true,fitToWidth:1,fitToHeight:0,printArea:`A1:O${staff.sourceHours[3]>0?totals.number+2:totals.number}`};
  // Holiday hours use the existing extra total cell rather than a new daily column.
  const holidayRow=totals.number+2;
  if(staff.sourceHours[3]>0){detail.getCell(holidayRow,11).value='Holiday Hours';detail.getCell(holidayRow,13).value={formula:holidayTerms.join('+'),result:staff.sourceHours[3]};detail.getCell(holidayRow,13).numFmt='0.00';}
  const r=total.rowCount+1,ref="'"+name.replace(/'/g,"''")+"'";
  const f=(col:string,result:number)=>({formula:`${ref}!${col}${totals.number}`,result});
  total.addRow([staff.name,staff.role,BILLING_RATES[staff.role]/100,
   staff.sourceHours[3]>0?{formula:`${ref}!M${holidayRow}`,result:staff.sourceHours[3]}:null,
   f('L',staff.sourceHours.reduce((a,b)=>a+b,0)),f('M',staff.sourceHours[0]),f('N',staff.sourceHours[1]),f('O',staff.sourceHours[2]),
   {formula:`IF(D${r}="",0,ROUND(C${r}*1.5*ROUND(D${r},2)+0.00000001,2))`,result:staff.lineCents[3]/100},
   {formula:`ROUND(C${r}*ROUND(F${r},2)+0.00000001,2)+ROUND(C${r}*1.5*ROUND(G${r},2)+0.00000001,2)+ROUND(C${r}*2*ROUND(H${r},2)+0.00000001,2)+I${r}`,result:staff.amountCents/100}]);
  applyRowStyle(total,r,customerLayout.summary.body);(rowGroups[staff.role] ||= []).push(r);
 }
 const grandTotal=Object.values(customer.totals).reduce((a,b)=>a+b,0)/100;
 const footer=total.addRow([null,null,null,null,null,null,null,null,'TOTAL',{formula:`SUM(J2:J${customer.staff.length+1})`,result:grandTotal}]);applyRowStyle(total,footer.number,customerLayout.summary.footer);
 const roleRows:number[]=[];
 for(const role of ['CNA','RN','LVN'] as Role[]){if(!rowGroups[role])continue;
  const row=total.addRow([null,null,null,null,null,null,null,null,role,{formula:`SUM(${rowGroups[role]!.map(r=>'J'+r).join(',')})`,result:customer.totals[role]!/100}]);applyRowStyle(total,row.number,customerLayout.summary.roleFooter);roleRows.push(row.number);
 }
 total.addRow(['Total']);
 const final=total.addRow([null,null,null,null,null,null,null,null,'total',{formula:`SUM(${roleRows.map(r=>'J'+r).join(',')})`,result:grandTotal}]);applyRowStyle(total,final.number,customerLayout.summary.footer);
  tableStyle(total,1,customer.staff.length+1,10);
  total.pageSetup={orientation:'landscape',paperSize:9,fitToPage:true,fitToWidth:1,fitToHeight:0,printArea:`A1:J${final.number}`};
  const pretty=(d:string)=>new Date(d+'T00:00:00Z').toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
  const roles=Object.keys(customer.totals) as Role[];const filename=`${roles.map(r=>numbers[r]).join(', ')} Wezen ${roles.join(' and ')} ${pretty(parsed.start)} to ${pretty(parsed.end)} - ${customer.id}.xlsx`;
  return {buffer:Buffer.from(await wb.xlsx.writeBuffer()),filename};
}
