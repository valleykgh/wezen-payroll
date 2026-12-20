import type ExcelJS from 'exceljs';

/** Exclude explicitly deducted prior payments only when their work is covered by a final billing row. */
export function consolidatedPaymentRows(summary:ExcelJS.Worksheet,sectionPunches:(row:number)=>string[],numberValue:(cell:ExcelJS.Cell)=>number):number[]{
 const rows:number[]=[];
 const identity=(row:number)=>[1,2,3].map(c=>summary.getCell(row,c).text.trim().toLowerCase()).join('|');
 for(let row=13;row<=summary.rowCount;row++){
  if(!summary.getCell(row,1).text||summary.getCell(row,15).value!=null||summary.getCell(row,11).value==null)continue;
  if(numberValue(summary.getCell(row,11))<=0)continue;
  const candidates:number[]=[];
  for(let later=row+1;later<=summary.rowCount;later++){
   if(identity(later)!==identity(row)||summary.getCell(later,15).value==null)continue;
   const formula=summary.getCell(later,14).formula?.replace(/\s|\$/g,'')||'';
   if(new RegExp('-K'+row+'(?![0-9])','i').test(formula))candidates.push(later);
  }
  if(candidates.length!==1)continue;
  const original=sectionPunches(row),consolidated=new Set(sectionPunches(candidates[0]));
  if(!original.length||original.some(p=>!consolidated.has(p)))throw new Error(`Prior payment at Hours row ${row} is deducted in row ${candidates[0]}, but its time punches are not fully included in that billing row. Review those source rows before importing.`);
  rows.push(row);
 }
 return rows;
}
