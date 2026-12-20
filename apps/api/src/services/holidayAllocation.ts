import type ExcelJS from 'exceljs';
import type {PunchDay} from './customerWorkbookGenerator';

/** Follow explicit source holiday references; never infer holidays from a calendar. */
export function applyReferencedHolidays(detail:ExcelJS.Worksheet,summaryCell:ExcelJS.Cell,days:PunchDay[],holiday:number,firstRow:number,lastRow:number,summaryRow:number,totalColumn=12){
 const inferred=days.reduce((n,d)=>n+d.holiday,0),epsilon=1e-6;
 if(Math.abs(inferred-holiday)<=epsilon)return;
 const fail=()=>new Error(`Holiday hours for ${detail.name} do not reconcile: Hours!I${summaryRow} records ${holiday.toFixed(4)} hours, but daily rows contain ${inferred.toFixed(4)}. Check the linked holiday cell and regular/OT/DT totals, then recalculate and re-import the workbook.`);
 // This source layout moves regular/OT/DT into a separate holiday total cell.
 // Mixed or ambiguous allocations must be resolved in the source, not guessed.
 if(inferred>epsilon||holiday<=epsilon)throw fail();
 const reference=summaryCell.formula?.match(/^(?:'((?:[^']|'')+)'|([^!]+))!(\$?[A-Z]+\$?\d+)$/i);
 if(!reference||(reference[1]||reference[2]).replace(/''/g,"'")!==detail.name)throw fail();
 const holidayCell=detail.getCell(reference[3].replace(/\$/g,''));
 const expression=holidayCell.formula?.replace(/\s|\$/g,'');
 if(!expression||!/^[A-Z]{1,3}\d+(?:\+[A-Z]{1,3}\d+)*$/i.test(expression))throw fail();
 const refs=expression.toUpperCase().split('+');if(new Set(refs).size!==refs.length)throw fail();
 const selected=refs.map(ref=>{
  const match=ref.match(/^([A-Z]{1,3})(\d+)$/)!,row=Number(match[2]),index=detail.getColumn(match[1]).number-totalColumn-1;
  if(index<0||index>2)throw fail();
  if(row<firstRow||row>lastRow)throw fail();
  return {day:days[row-firstRow],index,value:[days[row-firstRow].regular,days[row-firstRow].overtime,days[row-firstRow].double][index]};
 });
 if(Math.abs(selected.reduce((n,x)=>n+x.value,0)-holiday)>epsilon)throw fail();
 const affected=new Set<PunchDay>();
 for(const {day,index,value}of selected){
  affected.add(day);
  day.holiday+=value;
  day[(['regular','overtime','double']as const)[index]]=0;

 }
 // Source daily formulas may refer to a regular bucket that was reclassified.
 // Retain all recorded remaining buckets instead of rebasing those dependencies.
 for(const day of affected)day.bucketFormulas=[day.regular,day.overtime,day.double].map(String);
}
