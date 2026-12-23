import * as XLSX from 'xlsx';
import { readQuoteWorkbook, reviewSheet, importReviewIssues, type QuoteWorkbook, type ReviewSheet, type ReviewLine, PENDING_MODULE } from './quoteImportReview';
import { REVIEW_COLUMNS as QUOTE_COLUMNS } from './quoteImportReview';
import type { HeaderKey } from './tenderImport';
import { costEvidence, competitorCostRange, validateCostEvidence, EVIDENCE_KINDS, type CompetitorCostEvidence } from './competitorEvidence';
import { sumBomCostStrict } from './ai/contracts';
import {detectComparisonLayouts,readSheetComparison,type SheetComparison} from './competitorSheetComparison';

export interface CompetitorReviewLine extends ReviewLine { evidence: CompetitorCostEvidence }
export interface CompetitorReviewDraft {
  workbook: QuoteWorkbook; lines: CompetitorReviewLine[]; selectedSheets: string[];
  competitorId: number; projectId: number | null; skuCode: string; expectedBOM: string;
  revision: string; savedAt?: string; importedReviewId?: number;
  currency: string; taxMode: string; basisConfirmed: boolean; sheetsConfirmed: boolean;
  comparison?: SheetComparison;
}

type CompetitorHeaderKey = Exclude<HeaderKey, 'mainCategory' | 'subCategory' | 'manufacturer' | 'companyPart' | 'supplierPart' | 'unit'>;
const aliases: Record<CompetitorHeaderKey, string[]> = {
  name: ['竞品名称','竞品器件名称','器件名称','物料名称','名称','part_name','name'],
  model: ['竞品型号','器件型号','物料型号','型号','part_model','model','mpn'],
  specs: ['竞品规格','器件规格','规格','规格描述','参数','part_specs','specs','specification'],
  module: ['竞品模块','功能模块','模块','module_name','module'],
  quantity: ['竞品数量','数量','用量','quantity','qty'],
  unitPrice: ['竞品单价','竞品成本','单价','成本','unit_price','estimated_cost','cost'],
  lineTotal: ['竞品小计','小计','金额','line_total','total'],
  remark: ['竞品备注','备注','说明','remark'],
};
const REVIEW_COLUMNS = Object.fromEntries((Object.keys(aliases) as CompetitorHeaderKey[]).map(key => [key, QUOTE_COLUMNS[key]])) as Record<CompetitorHeaderKey, string>;
const normalized = (v: unknown) => String(v ?? '').trim().toLowerCase().replace(/[\s（()）]/g,'');

/** Exact aliases prevent our price/quantity columns from becoming competitor facts. */
export function competitorHeaders(rows: unknown[][]): ReviewSheet['mapping'] {
  let best: ReviewSheet['mapping'] = { row:0, map:{} }, score=0;
  rows.slice(0,15).forEach((row,index) => {
    const map: Partial<Record<HeaderKey,number>> = {};
    for (const key of Object.keys(aliases) as (keyof typeof aliases)[]) {
      for (const alias of aliases[key]) {
        const cols=row.map((v,i)=>normalized(v)===normalized(alias)?i:-1).filter(i=>i>=0);
        if(cols.length===1){map[key]=cols[0];break;}
        if(cols.length>1)break; // duplicate headers require manual mapping
      }
    }
    const weight=(map.name == null ? 0 : 10)+Object.keys(map).length;
    if(weight>score){best={row:index,map};score=weight;}
  });
  return best;
}

export async function readCompetitorWorkbook(file: File) {
  const book=await readQuoteWorkbook(file);
  book.sheets.forEach(sheet=>{sheet.mapping=competitorHeaders(sheet.rows);});
  return book;
}

export function competitorReviewRows(sheet: ReviewSheet, fileName: string): CompetitorReviewLine[] {
  if(sheet.mapping.map.name == null)return [];
  return reviewSheet(sheet).map(line=>{const original=line.original;
    const get=(names:string[])=>{const col=sheet.rows[sheet.mapping.row].findIndex(v=>names.some(n=>normalized(n)===normalized(v)));return col<0?'':original[col];};
    const numeric=(v:unknown)=>v==null || v===''?null:Number(v);
    const suppliedKind=String(get(['资料类型','成本资料类型','evidence_kind']) || '');
    const kind=(Object.keys(EVIDENCE_KINDS).find(k=>k===suppliedKind || EVIDENCE_KINDS[k as keyof typeof EVIDENCE_KINDS]===suppliedKind) || '') as CompetitorCostEvidence['kind'] | '';
    const min=numeric(get(['成本下界','竞品单价下界'])),max=numeric(get(['成本上界','竞品单价上界']));
    return { ...line,
    // Preserve explicit teardown modules; rule guesses remain pending until a human acts.
    module_name:line.suggested || !line.module_name ? PENDING_MODULE : line.module_name,
    suggested:false, module_origin:line.suggested || !line.module_name ? '待研发' : '原表',
    evidence:{kind:kind || (line.unit_price == null && min==null && max==null ? 'unknown' : 'estimate'),min:kind==='unknown'?null:min ?? line.unit_price ?? null,max:kind==='unknown'?null:max ?? line.unit_price ?? null,date:String(get(['依据日期','成本日期']) || ''),source:String(get(['资料来源','成本来源']) || `${fileName} / ${sheet.name} 第${line.source_row}行`),assumption:String(get(['估算假设','成本假设']) || '')},
  };});
}

export function competitorReviewIssues(lines: CompetitorReviewLine[], sheets: ReviewSheet[]) {
  const all=importReviewIssues(lines,sheets);
  for(const line of lines.filter(l=>l.included)){
    const issues=(all.get(line.review_id) || []).filter(i=>!['价格待补','待研发补充模块（不影响原价格）'].includes(i));
    if(line.module_name===PENDING_MODULE)issues.push('模块待研发');
    if(line.evidence.kind==='unknown')issues.push('成本未知');
    else try{validateCostEvidence(line.evidence);}catch(e){issues.push(String((e as Error).message));}
    all.set(line.review_id,issues);
  }
  return all;
}

export function competitorBOMFingerprint(rows: any[]) { return JSON.stringify([...rows].sort((a,b)=>a.id-b.id)); }

/** Reparse original bytes at the trust boundary; a model cannot supply fake source cells. */
export async function validateCompetitorDraft(draft: CompetitorReviewDraft) {
  const bytes=Uint8Array.from(atob(draft.workbook.base64),c=>c.charCodeAt(0));
  const book=await readCompetitorWorkbook(new File([bytes],draft.workbook.name));
  if(book.hash!==draft.workbook.hash)throw new Error('原文件校验失败，请重新上传');
  if(!draft.sheetsConfirmed)throw new Error('请确认本次工作表的范围，其余表仅保留原稿');
  if(!draft.basisConfirmed || draft.currency!=='CNY' || draft.taxMode!=='exclusive')throw new Error('请先核对单台用量及人民币未税口径；其他口径请转换后审核');
  if(draft.comparison){
    const comparison=readSheetComparison(book,draft.comparison.layouts);
    const issue=comparison.rows.find(row=>row.issues.length);
    if(issue)throw new Error(`${issue.sheet} 第 ${issue.row} 行：${issue.issues.join('；')}`);
    if(JSON.stringify(comparison)!==JSON.stringify(draft.comparison))throw new Error('对照内容与原表不一致，请重新读取原表区域');
    return {book,lines:[] as CompetitorReviewLine[],comparison};
  }
  if(new Set(draft.selectedSheets).size!==draft.selectedSheets.length || draft.selectedSheets.some(n=>!book.sheets.some(s=>s.name===n)))throw new Error('工作表范围无效');
  for(const sheet of book.sheets){
    if(!draft.selectedSheets.includes(sheet.name))continue;
    const mapping=draft.workbook.sheets.find(s=>s.name===sheet.name)?.mapping;
    if(!mapping || !Number.isSafeInteger(mapping.row) || mapping.row<0 || mapping.row>=sheet.rows.length)throw new Error('表头行无效');
    if(Object.keys(mapping.map).some(k=>!(k in REVIEW_COLUMNS)) || Object.values(mapping.map).some(c=>!Number.isSafeInteger(c) || c!<0 || c!>=100) || new Set(Object.values(mapping.map)).size!==Object.values(mapping.map).length)throw new Error('列映射无效或重复');
    sheet.mapping=mapping;
    for(const key of ['name','model','specs','quantity','unitPrice','lineTotal'] as HeaderKey[]){
      const header=String(sheet.rows[mapping.row][mapping.map[key] ?? -1] || '');
      if(/我方|我司|our[_\s-]/i.test(header))throw new Error('我方列不能作为竞品事实，请重新对应列');
    }
  }
  const included=draft.lines.filter(l=>l.included),seen=new Set<string>();
  if(!included.length)throw new Error('请选择要导入的器件行');
  for(const line of included){
    const sheet=book.sheets.find(s=>s.name===line.source_sheet);
    if(!sheet || !draft.selectedSheets.includes(line.source_sheet) || !Number.isSafeInteger(line.source_row) || line.source_row<=sheet.mapping.row+1 || line.source_row>sheet.rows.length || line.review_id!==`${line.source_sheet}:${line.source_row}` || seen.has(line.review_id))throw new Error('原表行标识无效或重复');
    seen.add(line.review_id);
    if(JSON.stringify(line.original)!==JSON.stringify(sheet.rows[line.source_row-1]))throw new Error('原表单元格被改动，请重新上传');
    if(!line.raw_name?.trim())throw new Error('器件名称必填');
    if(line.quantity!=null && (!Number.isFinite(line.quantity) || line.quantity<=0))throw new Error('数量须大于零；未知请留空');
    validateCostEvidence(line.evidence);
  }
  const issues=competitorReviewIssues(included,book.sheets);
  if(included.some(l=>(issues.get(l.review_id)?.length || 0)>0 && !l.acknowledged))throw new Error('请核对并确认疑点；未知成本和待研发模块可以保留');
  return {book,lines:included};
}

export function competitorComparison(ourRows: any[], theirRows: any[], mapping: Record<string,string>, basisConfirmed: boolean) {
  const modules=[...new Set(ourRows.map(r=>r.module_name || PENDING_MODULE))];
  const comparableModule=(r:any)=>mapping[r.module_name] || null;
  const knownOur=sumBomCostStrict(ourRows),theirTotal=competitorCostRange(theirRows);
  const rows=modules.map(module=>{
    const own=ourRows.filter(r=>(r.module_name || PENDING_MODULE)===module),their=theirRows.filter(r=>comparableModule(r)===module);
    const value=sumBomCostStrict(own),range=competitorCostRange(their);
    const cost=own.length && !value.missing.length ? value.total : null;
    const comparable=basisConfirmed && module!==PENDING_MODULE && cost!=null && range!=null;
    return {module,ourCost:cost,competitorMin:range?.min ?? null,competitorMax:range?.max ?? null,ourRows:own.length,competitorRows:their.length,weakEvidence:range?.weak ?? 0,deltaMin:comparable?cost!-range!.max:null,deltaMax:comparable?cost!-range!.min:null};
  });
  const unmapped=theirRows.filter(r=>!comparableModule(r) || !modules.includes(comparableModule(r)!));
  return {rows,ourTotal:ourRows.length && !knownOur.missing.length?knownOur.total:null,competitorRange:theirTotal,basisConfirmed,
    gaps:{ourMissing:knownOur.missing.length,competitorUnknown:theirRows.filter(r=>!competitorCostRange([r])).length,unmapped:unmapped.length},
    warning:'差额是相同核算口径下的成本对照，不等同可实现降本；模块功能/规格及估算依据仍须人工核对。'};
}

export function competitorModuleSheet(draft: CompetitorReviewDraft) {
  return [['原文件SHA256','工作表','原行','器件名称','型号','规格','模块'],...draft.lines.filter(l=>l.included).map(l=>[draft.workbook.hash,l.source_sheet,l.source_row,l.raw_name,l.raw_model || '',l.raw_specs || '',l.module_name===PENDING_MODULE?'':l.module_name])];
}

export function readCompetitorModules(rows: unknown[][], draft: CompetitorReviewDraft) {
  if(JSON.stringify(rows[0])!==JSON.stringify(competitorModuleSheet(draft)[0]))throw new Error('请使用导出的研发清单，保留表头和原稿标识');
  const assignments: {sheet:string;row:number;module:string}[]=[],seen=new Set<string>();
  for(const row of rows.slice(1)){
    if(!String(row[6] || '').trim())continue;
    const key=`${row[1]}:${row[2]}`,line=draft.lines.find(l=>l.review_id===key && l.included);
    if(row[0]!==draft.workbook.hash || !line || seen.has(key) || !Number.isSafeInteger(Number(row[2])) || line.raw_name!==row[3] || String(line.raw_model || '')!==String(row[4] || '') || String(line.raw_specs || '')!==String(row[5] || ''))throw new Error('研发清单与原文件、原行或器件身份不一致');
    seen.add(key);assignments.push({sheet:line.source_sheet,row:line.source_row,module:String(row[6]).trim()});
  }
  if(!assignments.length)throw new Error('没有已填写的模块');
  return assignments;
}

export function applyCompetitorModules(draft: CompetitorReviewDraft, assignments: {sheet:string;row:number;module:string}[]) {
  return draft.lines.map(line=>{
    const a=assignments.find(a=>a.sheet===line.source_sheet && a.row===line.source_row);
    return a && (!line.module_name || line.module_name===PENDING_MODULE) ? {...line,module_name:a.module,module_origin:'研发清单',acknowledged:false} : line;
  });
}

export function competitorRowFacts(rows: any[]) {
  return rows.map(r=>({id:r.id,name:r.part_name,model:r.part_model,specs:r.part_specs,module:r.module_name,moduleOrigin:r.module_origin,quantity:r.quantity,priceState:r.price_state,evidence:costEvidence(r.cost_evidence_json),source:r.source_review_id?{reviewId:r.source_review_id,sheet:r.source_sheet,row:r.source_row}:null}));
}

export { XLSX, REVIEW_COLUMNS, PENDING_MODULE };

export type CompetitorColumnSuggestion = {sheet:string;header_row:number;columns:Partial<Record<HeaderKey,number>>};
export type CompetitorReviewRequest = {competitorId?:number;projectId?:number;skuCode?:string;file?:File;draft?:CompetitorReviewDraft;resume?:boolean;tab?:string;suggestions?:{sheet:string;row:number;module?:string;note?:string}[];columnSuggestions?:CompetitorColumnSuggestion[];researchFile?:File};
export function validateCompetitorColumnSuggestions(book: QuoteWorkbook, suggestions: CompetitorColumnSuggestion[]) {
  if(suggestions.length>100 || new Set(suggestions.map(s=>s.sheet)).size!==suggestions.length)throw new Error('工作表列建议过多或重复');
  for(const s of suggestions){
    const sheet=book.sheets.find(w=>w.name===s.sheet),header=sheet?.rows[s.header_row-1];
    if(!header || !Number.isSafeInteger(s.header_row) || !s.columns || Object.keys(s.columns).some(k=>!(k in REVIEW_COLUMNS)) || Object.values(s.columns).some(c=>!Number.isSafeInteger(c) || c!<0 || c!>=header.length) || new Set(Object.values(s.columns)).size!==Object.values(s.columns).length)throw new Error('列建议须绑定真实工作表、表头行和唯一列坐标');
    if(Object.entries(s.columns).some(([key,col])=>key!=='remark' && /我方|我司|our[_\s-]/i.test(String(header[col!]))))throw new Error('我方列不能作为竞品事实');
  }
}
export function requestCompetitorReview(detail: CompetitorReviewRequest) {
  const current=(window as any).__costhub_competitor_review_draft;
  if((window as any).__costhub_competitor_review_busy || current && (!detail.resume || current.competitorId!==detail.competitorId))throw new Error('请先完成或关闭当前竞品审核');
  if(detail.draft)(window as any).__costhub_pending_competitor_draft=detail.draft;
  window.dispatchEvent(new CustomEvent('costhub-competitor-review-request',{detail}));
}

export async function prepareCompetitorDraft(file: File, competitorId: number, projectId: number | null) {
  const {getSetting}=await import('./db/settings');const {getCompetitorReviewDraft,getCompetitorBOMs}=await import('./db/competitors');
  const workbook=await readCompetitorWorkbook(file);
  for(const sheet of workbook.sheets){
    const stored=await getSetting(`competitor_columns:${JSON.stringify(sheet.rows[sheet.mapping.row])}`,'');
    if(stored){const map=JSON.parse(stored);if(Object.keys(map).every(k=>k in REVIEW_COLUMNS) && Object.values(map).every(c=>Number.isSafeInteger(c) && Number(c)>=0 && Number(c)<(sheet.rows[sheet.mapping.row]?.length || 0)))sheet.mapping.map=map;}
  }
  const old=await getCompetitorReviewDraft(competitorId);
  const draft: CompetitorReviewDraft={competitorId,projectId,skuCode:'',workbook,lines:workbook.sheets.flatMap(s=>competitorReviewRows(s,workbook.name)),selectedSheets:[],revision:old?.revision || '',expectedBOM:competitorBOMFingerprint(await getCompetitorBOMs(competitorId)),currency:'CNY',taxMode:'exclusive',basisConfirmed:false,sheetsConfirmed:false};
  const layouts=detectComparisonLayouts(workbook);
  if(layouts.length){draft.comparison=readSheetComparison(workbook,layouts);draft.selectedSheets=layouts.map(l=>l.sheet);}
  return draft;
}
