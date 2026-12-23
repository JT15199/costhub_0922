import type { BomRow } from './skuCalc';
import type { ReviewLine } from './quoteImportReview';

export function bomQuoteSource(row:BomRow,sku?:{id:number;source_batch_id?:number;sku_code?:string}) {
  let metadata:any={};try{metadata=JSON.parse(row.custom_data || '{}');}catch{/* Older/manual rows have no recorded location. */}
  if(!metadata || typeof metadata!=='object' || Array.isArray(metadata))metadata={};
  const changed=sku && (row._skuStatus==='added' || row._skuStatus==='replaced');
  const batchId=changed?sku.source_batch_id:metadata.quote_batch_id;
  return {batchId:Number.isSafeInteger(batchId)&&batchId>0?batchId:undefined,skuId:changed?sku.id:undefined,config:changed?sku.sku_code:undefined,
    sheet:changed?undefined:metadata.source_sheet,row:changed?undefined:metadata.source_row};
}

export function locateQuoteRows(review:any,current:BomRow,origin?:{sheet?:string;row?:number},config?:string) {
  const scopedConfig=review.skuTarget?.sourceConfig || config;
  const lines:ReviewLine[]=(Array.isArray(review.reviewedRows)?review.reviewedRows:[]).filter((line:ReviewLine)=>line.included!==false && (!scopedConfig || line.config===scopedConfig));
  if(origin?.sheet && Number.isSafeInteger(origin.row) && Number(origin.row)>0)return lines.filter(line=>line.source_sheet===origin.sheet && line.source_row===origin.row);
  const candidates=lines.filter(line=>line.raw_name===current.part_name && (line.raw_model || '')===(current.part_model || '') && (line.raw_specs || '')===(current.part_specs || ''));
  const exact=candidates.filter(line=>(line.module_name || '')===(current.module_name || '') && line.quantity===current.quantity && line.unit_price===current.part_cost);
  return exact.length?exact:candidates;
}

export function quoteSourceColumns(review:any,sheet:string) {
  const mapping=Array.isArray(review.mappings)?review.mappings.find((value:any)=>value.name===sheet)?.mapping:undefined;
  const columns=mapping?.map || {};
  return {mapping,highlight:new Set<number>(['name','quantity','unitPrice','lineTotal'].map(key=>columns[key]).filter(Number.isSafeInteger))};
}
