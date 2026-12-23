import * as XLSX from 'xlsx';
import { quoteNumber } from './tenderQuote';
import type { BomRow } from './skuCalc';

export const SKU_TABLE_FIELDS = ['part_name','part_model','part_specs','module_name','quantity','part_cost','main_category','sub_category'] as const;
export type SkuTableField = typeof SKU_TABLE_FIELDS[number];
export const SKU_TABLE_LABELS: Record<SkuTableField,string> = {part_name:'器件',part_model:'型号',part_specs:'规格',main_category:'大类',sub_category:'子类',module_name:'模块',quantity:'数量',part_cost:'单价'};

export function skuTableValue(field:SkuTableField, raw:string) {
  const text=raw.trim();
  if(field==='quantity' || field==='part_cost'){
    if(!text)return null;
    if(/^\$/.test(text))throw new Error('本表采用人民币未税口径，请先换算美元报价');
    const value=quoteNumber(text);
    if(value==null || (field==='quantity'?value<=0:value<0))throw new Error(`${SKU_TABLE_LABELS[field]}须为${field==='quantity'?'大于 0':'不小于 0'}的数字；未知请留空`);
    return value;
  }
  if(text.length>200)throw new Error(`${SKU_TABLE_LABELS[field]}不能超过 200 字`);
  return text;
}

// Only prepare a draft. Bounds/values are checked for the entire rectangle before any row changes.
export function pasteSkuTable(rows:BomRow[],visibleIds:string[],startId:string,field:SkuTableField,text:string) {
  if(text.length>4*1024*1024)throw new Error('粘贴内容过大，请通过完整 BOM 导入');
  const book=XLSX.read(text,{type:'string',raw:true,FS:'\t'});
  const matrix=XLSX.utils.sheet_to_json<unknown[]>(book.Sheets[book.SheetNames[0]],{header:1,raw:true,defval:'',blankrows:true});
  const start=visibleIds.indexOf(startId),column=SKU_TABLE_FIELDS.indexOf(field);
  if(start<0 || column<0 || !matrix.length)throw new Error('粘贴起点已变化，请重新选择单元格');
  if(matrix.length>10000 || start+matrix.length>visibleIds.length)throw new Error(`粘贴有 ${matrix.length} 行，当前位置仅余 ${visibleIds.length-start} 行；请缩小范围，新增器件请用新增或完整 BOM 导入`);
  if(matrix.some(line=>line.length>SKU_TABLE_FIELDS.length-column))throw new Error('粘贴列超出当前表格；请从对应列开始，只复制需要修改的字段');
  const byId=new Map(rows.map(row=>[row._editId,row])),patches=new Map<string,BomRow>(),issues:{id:string;field:SkuTableField;message:string}[]=[];
  matrix.forEach((line,index)=>{
    const id=visibleIds[start+index],row=byId.get(id);
    if(!row)throw new Error('编辑行已变化，请重新选择粘贴范围');
    const next={...row};
    line.forEach((value,offset)=>{
      const key=SKU_TABLE_FIELDS[column+offset];
      try{next[key]=skuTableValue(key,String(value ?? ''));if(key==='part_cost')next.price_state=next.part_cost==null?'unknown':'confirmed';}
      catch(error){issues.push({id,field:key,message:`第 ${start+index+1} 行 · ${SKU_TABLE_LABELS[key]}：${(error as Error).message}`});}
    });
    patches.set(id,next);
  });
  if(issues.length)throw Object.assign(new Error(`本次粘贴未应用：${issues.slice(0,4).map(issue=>issue.message).join('；')}${issues.length>4?`；另 ${issues.length-4} 处已标出`:''}`),{pasteIssues:issues});
  return {rows:rows.map(row=>patches.get(row._editId) || row),count:patches.size};
}
