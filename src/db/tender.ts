import { formatMoney } from '../formatMoney';
// 招标工作台数据访问层：报价原文、轮次、规格基线和过程事件均只保存在本机 SQLite。
import { getDb, getRawDb, isDataLocked, localNow, sha256, logDataChange } from './core';
import { quoteNumber, resolveQuotePrice, quoteTermsIssues, quoteTermsKey, quoteTermsLabel, type QuotePriceState, type QuoteTerms } from '../tenderQuote';
import { priceDate } from '../priceDate';
import { PENDING_MODULE, planQuoteSkus, planSkuBom, skuDiffChanges, reviewSkuBom, replaceSkuModules, skuBomFacts, skuBomMismatchError, reviewedLines, skuImportFingerprint, quoteBaseMatches, validateQuoteSheetChoices, importReviewIssues, reviewIssueRows, applySkuSourceCorrections, type SkuSourceCorrection, type ReviewLine, type QuoteSheetChoice } from '../quoteImportReview';
import { calcSkuCost, effectiveSkuBom, type BomRow } from '../skuCalc';
import {inferredLayer} from './architecture';
import { captureBomOperation, recordBomOperation } from './bomOperations';
import { makeTenderCanonicalKey, materialText, tenderUnit, strongMaterialKey, strongMaterialAgreement, materialSpecConflicts, materialSignature, tenderMaterialBasis, tenderAlignmentResolver, type TenderMaterial, type TenderAlignment, type TenderAlignmentKind } from '../tenderAlignment';
import { boardModuleSuggestions, reviewSheet, type ReviewSheet } from '../quoteImportReview';

export type MatchRelation = 'exact' | 'equivalent' | 'reference' | 'incomparable' | 'unmatched';

export interface TenderQuoteLineInput {
  source_row: number;
  config?:string;
  raw_name: string;
  raw_model?: string;
  raw_specs?: string;
  module_name?: string;
  quantity?: number | null;
  unit_price?: number | null;
  line_total?: number | null;
  price_state?: QuotePriceState;
  remark?: string;
  raw_json?: string;
  canonical_key?: string;
  main_category?: string;
  sub_category?: string;
  source_sheet?: string;
  manufacturer?: string;
  company_part?: string;
  supplier_part?: string;
  unit?: string;
}

export interface ImportTenderQuoteInput extends Partial<QuoteTerms> {
  project_id: number;
  supplier_name: string;
  source_file_name: string;
  source_file_hash: string;
  quoted_at?: string;
  stage?: string;
  total_amount?: number;
  currency?: string;
  tax_mode?: string;
  pricing_mode?: string;
  round_id?: number;
  lines: TenderQuoteLineInput[];
  review?: { confirmed: boolean; quantityBasisConfirmed: boolean; workbookBase64: string;
    originalSheets: unknown[]; reviewedRows: unknown[]; mappings: unknown; quotedDate: string;
    machineTotal: number | null; differenceNote: string; applyBOM: boolean; expectedBOMFingerprint: string;
    baseConfig?:string; configurationsComplete?:boolean; sheetChoices?:QuoteSheetChoice[]; sheetRelationshipsConfirmed?:boolean;
    expectedSkuFingerprint?:string; updateExistingSkus?:boolean;
    quoteKind?:'exploratory'|'bid'; configPrices?:Record<string,number>;
    skuTarget?: { skuId?:number; code:string; name:string; sourceConfig:string; replaceModules?:string[]; expectedFingerprint:string; completeConfirmed:boolean } };
}

export interface TenderOffer {
  quoteLineId: number;
  batchId: number;
  supplierName: string;
  unitPrice: number | null;
  lineTotal: number | null;
  quantity: number;
  priceState: QuotePriceState;
  comparisonIssues: string[];
  terms: QuoteTerms;
  relationType: MatchRelation;
  confidence: number;
  roundNo: number;
  quotedAt: string;
  sourceFileName: string;
  rawModel: string;
  rawSpecs: string;
  remark: string;
  duplicateCount?: number;
  sourceOffers?: TenderOffer[];
  material?: TenderMaterial;
}

export interface TenderMatrixRow {
  key: string;
  moduleName: string;
  materialName: string;
  model: string;
  specs: string;
  quantity: number;
  conditionSummary: string;
  offers: Record<string, TenderOffer>;
  comparableLow?: { unitPrice: number; lineTotal: number; supplierName: string; quoteLineId: number };
  opportunity: number;
  alignment?: { id?: string; kind: TenderAlignmentKind; note: string };
}

export interface QuoteBatch extends QuoteTerms {
  id: number;
  projectId: number;
  roundId: number;
  roundNo: number;
  roundName: string;
  supplierName: string;
  batchNo: number;
  sourceFileName: string;
  sourceFileHash: string;
  quotedAt: string;
  status: string;
  currency: string;
  taxMode: string;
  pricingMode: string;
  totalAmount: number | null;
  priceComplete?: boolean;
  createdAt: string;
  reviewSummary?: { machineTotal:number|null; detailTotal:number|null; differenceNote:string; applyBOM:boolean; quotedDate:string; baseConfig?:string; scope?:'modules'|'sku'|'project' };
}

export interface TenderOverview {
  currentSpec?: { id: number; versionNo: number; fingerprint: string; changedFields: string[]; createdAt: string; spec: Record<string, string> };
  currentRound?: { id: number; roundNo: number; name: string; stage: string; specBaselineId: number; createdAt: string };
  batches: QuoteBatch[];
  summary: {
    supplierCount: number;
    lineCount: number;
    comparableCount: number;
    referenceCount: number;
    unmatchedCount: number;
    comparableCoverage: number;
    theoreticalLow: number | null;
    bestFullQuote: number | null;
    opportunity: number | null;
  };
  rounds: Array<{ id: number; roundNo: number; name: string; stage: string; specBaselineId: number; batchCount: number; supplierCount: number; lineCount: number; totalAmount: number; diff?: { added: number; removed: number; priceChanged: number; quantityChanged: number; specChanged: number } }>;
  events: Array<{ id: number; eventType: string; summary: string; detail: string; actor: string; createdAt: string }>;
}

export interface NegotiationItemInput {
  quoteLineId?: number;
  moduleName?: string;
  materialName: string;
  specs?: string;
  benchmarkSupplier?: string;
  benchmarkPrice?: number;
  targetSupplier?: string;
  targetPrice?: number;
  currentPrice?: number;
  measureId?: number;
  note?: string;
}

export interface NegotiationItem extends NegotiationItemInput {
  id: number;
  projectId: number;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface TenderDecisionInput {
  selectedSupplier?: string;
  finalQuote?: number | null;
  status?: 'draft' | 'selected' | 'cancelled';
  rationale?: string;
  reviewSummary?: string;
  decidedAt?: string;
}

export interface TenderDecision extends TenderDecisionInput { id: number; projectId: number; createdAt: string; updatedAt: string; }

function text(value: unknown): string { return String(value ?? '').trim(); }
function jsonObject(value: unknown, fallback: any = {}) {
  try { return JSON.parse(text(value) || JSON.stringify(fallback)); } catch { return fallback; }
}
function numberValue(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
export { makeTenderCanonicalKey } from '../tenderAlignment';
function projectSpec(project: any): Record<string, string> {
  return {
    code: text(project?.code), name: text(project?.name), tier: text(project?.tier), category: text(project?.category), specs: text(project?.specs),
    ...(project?.category === '显示器' ? { screen_size: text(project?.screen_size), resolution: text(project?.resolution), refresh_rate: text(project?.refresh_rate), panel_type: text(project?.panel_type) } : {}),
  };
}
function fingerprintSpec(spec: Record<string, string>): string {
  // 规格指纹只用于本地幂等和版本判断，不作为安全哈希或对外标识。
  let hash = 2166136261;
  for (const ch of JSON.stringify(spec)) { hash ^= ch.charCodeAt(0); hash = Math.imul(hash, 16777619); }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

async function ensureSpecBaseline(d: any, projectId: number, stage: string) {
  const projectRows = await d.select('SELECT * FROM projects WHERE id=?', [projectId]);
  const project = projectRows[0] || {};
  let spec = projectSpec(project);
  // 报价基线优先读取品类规格值；旧项目没有新字段时继续使用兼容列。
  try {
    const profile = await import('./architecture').then(module => module.getProjectSpecProfile(projectId, project.category || '显示器'));
    if (profile.length) spec = { ...spec, ...Object.fromEntries(profile.map(field => [field.field_key, text(field.value_text)])) };
  } catch { /* 旧库/开发环境没有规格扩展时回退到旧字段 */ }
  const fingerprint = fingerprintSpec(spec);
  const latest = (await d.select('SELECT * FROM project_spec_baselines WHERE project_id=? ORDER BY id DESC LIMIT 1', [projectId]))[0] as any;
  if (latest?.fingerprint === fingerprint) return latest;
  const previousSpec = latest ? jsonObject(latest.spec_json, {}) : {};
  const changedFields = Object.keys(spec).filter(key => text(previousSpec[key]) !== text(spec[key]));
  const versionNo = numberValue(latest?.version_no, 0) + 1;
  const result = await d.execute(
    'INSERT INTO project_spec_baselines (project_id, version_no, fingerprint, spec_json, changed_fields_json, source_type) VALUES (?,?,?,?,?,?)',
    [projectId, versionNo, fingerprint, JSON.stringify(spec), JSON.stringify(changedFields), stage ? `quote_import:${stage}` : 'quote_import']
  );
  await recordTenderEventWithDb(d, projectId, 'spec_baseline_created', `规格基线 v${versionNo} 已冻结`, JSON.stringify({ changedFields, fingerprint }));
  return { id: result.lastInsertId, project_id: projectId, version_no: versionNo, fingerprint, spec_json: JSON.stringify(spec), changed_fields_json: JSON.stringify(changedFields), created_at: localNow() };
}

async function ensureRound(d: any, projectId: number, baseline: any, stage: string, roundId = 0) {
  if (roundId > 0) {
    const selected = (await d.select('SELECT * FROM tender_rounds WHERE id=? AND project_id=?', [roundId, projectId]))[0] as any;
    if (selected) return selected;
  }
  const latest = (await d.select('SELECT * FROM tender_rounds WHERE project_id=? ORDER BY id DESC LIMIT 1', [projectId]))[0] as any;
  if (latest && latest.spec_baseline_id === baseline.id && latest.stage === stage) return latest;
  const roundNo = numberValue(latest?.round_no, 0) + 1;
  const name = stage || '摸底报价';
  const result = await d.execute(
    'INSERT INTO tender_rounds (project_id, round_no, name, stage, spec_baseline_id) VALUES (?,?,?,?,?)',
    [projectId, roundNo, name, stage || '摸底报价', baseline.id]
  );
  await recordTenderEventWithDb(d, projectId, 'tender_round_created', `已创建第${roundNo}轮${name}`, JSON.stringify({ roundNo, stage, specBaselineId: baseline.id }));
  return { id: result.lastInsertId, project_id: projectId, round_no: roundNo, name, stage: stage || '摸底报价', spec_baseline_id: baseline.id, created_at: localNow() };
}

async function recordTenderEventWithDb(d: any, projectId: number, eventType: string, summary: string, detail = '') {
  const result = await d.execute('INSERT INTO project_process_events (project_id, event_type, summary, detail) VALUES (?,?,?,?)', [projectId, eventType, summary, detail]);
  return result.lastInsertId as number;
}
async function writeQuoteSkuDiffs(d:any,skuId:number,diffs:ReturnType<typeof planQuoteSkus>[number]['diffs']) {
  for(const diff of diffs)await d.execute('INSERT INTO sku_diffs (sku_id,diff_type,module_name,part_name,part_model,new_model,quantity,unit_cost,remark,new_specs,main_category,sub_category) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',[skuId,diff.diff_type,diff.module_name,diff.part_name,diff.part_model,diff.new_model,diff.quantity,diff.unit_cost,diff.remark,diff.new_specs,diff.main_category,diff.sub_category ?? null]);
}

export async function recordTenderEvent(projectId: number, eventType: string, summary: string, detail = '') {
  return recordTenderEventWithDb(await getDb(), projectId, eventType, summary, detail);
}

export async function getSkuBomBasis(projectId:number, skuId?:number, completeReplacement=false) {
  // 先完成既有成本层初始化，避免首次读取的指纹在规格基线初始化时变化。
  const {ensureArchitectureData}=await import('./architecture');await ensureArchitectureData();
  const {getProjectBOMs,getSkus,getSkuDiffs}=await import('./projects');
  const base=await getProjectBOMs(projectId),skus=await getSkus(projectId);
  const sku=skuId==null?undefined:skus.find(s=>s.id===skuId);
  if(skuId!=null && !sku)throw new Error('SKU 不属于该父项目，请重新选择');
  const diffs=sku?await getSkuDiffs(sku.id):[];
  const issues=sku?.bom_state==='planned'?[]:calcSkuCost(base,diffs,0).issues;
  if(issues.length && !completeReplacement)throw new Error(`SKU 原差异与基础 BOM 不匹配：${issues.join('；')}。请导入完整 SKU BOM 重新审核，不能沿用不完整 BOM 增删或替换模块`);
  // 完整替换仅读取原指纹；失效差异不投影为可编辑的部分 BOM。
  return {base,skus,sku,diffs,boms:issues.length?[]:effectiveSkuBom(base,diffs,sku),expectedBOM:bomImportFingerprint(base),expectedSku:sku?skuImportFingerprint([sku],{[sku.id]:diffs}):'new'};
}
export interface SaveSkuBomInput {
  projectId:number; skuId?:number; code:string; name:string; boms:BomRow[];
  expectedBOM:string; expectedSku:string; sourceProjectId?:number; expectedSourceBOM?:string;
  fromSku?:{id:number;fingerprint:string};
  sourceCorrections?:SkuSourceCorrection[];
  source?:{kind:string;batchId?:number;file?:string;hash?:string;modules?:string[];quoteDate?:string;supplier?:string;review?:unknown};
}
/** The shared editor saves the base as one operation; other configurations keep their full BOM. */
export async function saveBaseBomSnapshot(input:{projectId:number;boms:any[];expectedBOM:string}) {
  if(isDataLocked())throw new Error('请先登录后保存 BOM');
  if(!Number.isSafeInteger(input.projectId)||input.projectId<=0||!Array.isArray(input.boms)||input.boms.length>10000)throw new Error('项目或 BOM 范围无效，最多 10000 行');
  const {getProjectBOMs,getSkus,getAllSkuDiffs,recordProjectCostSnapshot}=await import('./projects');
  const {invoke}=await import('@tauri-apps/api/core');
  await invoke('create_database_backup',{description:`基础配置 BOM 保存前 · 项目 #${input.projectId}`});
  const d=await getDb();await d.execute('BEGIN IMMEDIATE');
  try{
    const before=await captureBomOperation(input.projectId),base=await getProjectBOMs(input.projectId);
    if(bomImportFingerprint(base)!==input.expectedBOM)throw new Error('基础 BOM 已变化，编辑稿已保留，请重新核对后保存');
    const ids=new Set<number>(),byId=new Map(base.map(row=>[row.id,row]));
    for(const [index,row] of input.boms.entries()){
      if(!row || typeof row.part_name!=='string'||!row.part_name.trim()||row.quantity!=null&&(typeof row.quantity!=='number'||!Number.isFinite(row.quantity)||row.quantity<=0)||row.part_cost!=null&&(typeof row.part_cost!=='number'||!Number.isFinite(row.part_cost)||row.part_cost<0))throw new Error(`基础配置第 ${index+1} 行：请核对名称、单台用量和非负单价；未知保留空值`);
      if(row.id!=null && row.id!==0){if(!Number.isSafeInteger(row.id)||!byId.has(row.id)||ids.has(row.id))throw new Error(`基础配置第 ${index+1} 行的原行标识失效或重复，请重新读取`);ids.add(row.id);}
      for(const field of ['part_name','part_model','part_specs','module_name','main_category','sub_category'])if(row[field]!=null&&(typeof row[field]!=='string'||row[field].length>200))throw new Error(`基础配置第 ${index+1} 行的${field}无效`);
      if(row.price_state!=null&&!['confirmed','unknown','invalid'].includes(row.price_state))throw new Error(`基础配置第 ${index+1} 行价格状态无效`);
    }
    const skus=await getSkus(input.projectId),diffs=await getAllSkuDiffs(skus.map(s=>s.id));
    const preserved=skus.filter(s=>s.bom_state!=='planned').map(sku=>{
      const check=calcSkuCost(base,diffs[sku.id] || [],0);if(check.issues.length)throw new Error(`配置 ${sku.sku_code} 原差异待修正：${check.issues.join('；')}`);
      const rows=effectiveSkuBom(base,diffs[sku.id] || [],sku);
      try{return {sku,rows,plan:planSkuBom(input.boms,rows)};}catch(error){throw new Error(`配置 ${sku.sku_code} 的完整 BOM 尚无法保留，请核对该配置：${(error as Error).message}`);}
    });
    for(const row of base.filter(row=>!ids.has(row.id)))await d.execute("UPDATE project_boms SET is_deleted=1,deleted_at=?,deleted_by='bom_editor' WHERE id=? AND project_id=?",[localNow(),row.id,input.projectId]);
    for(const row of input.boms){
      const old=byId.get(row.id),metadata=jsonObject(old?.custom_data,{}),values=[row.part_name,row.part_model || '',row.part_specs || '',row.module_name || '',row.quantity ?? null,row.part_cost ?? null,row.part_cost ?? null,row.price_state || (row.part_cost==null?'unknown':'confirmed'),row.main_category || '其他',row.sub_category || '',JSON.stringify({...metadata,category_snapshot:true})];
      if(old && skuBomFacts([old])===skuBomFacts([row]) && old.price_state===row.price_state)continue;
      if(old)await d.execute('UPDATE project_boms SET part_name=?,part_model=?,part_specs=?,module_name=?,quantity=?,part_cost=?,cost=?,price_state=?,main_category=?,sub_category=?,custom_data=? WHERE id=? AND project_id=?',[...values,old.id,input.projectId]);
      else await d.execute('INSERT INTO project_boms(part_name,part_model,part_specs,module_name,quantity,part_cost,cost,price_state,main_category,sub_category,custom_data,project_id,part_id,cost_layer) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,?)',[...values,input.projectId,inferredLayer({...row,cost_layer:row.main_category==='软件类'?'odm_processing':row.cost_layer})]);
    }
    for(const {sku,plan} of preserved){await d.execute('DELETE FROM sku_diffs WHERE sku_id=?',[sku.id]);await writeQuoteSkuDiffs(d,sku.id,plan.diffs);}
    const saved=await getProjectBOMs(input.projectId);
    if(skuBomFacts(saved)!==skuBomFacts(input.boms))throw skuBomMismatchError(input.boms,saved,'基础配置保存读回',true);
    const priceStates=(rows:BomRow[])=>JSON.stringify(rows.map(row=>JSON.stringify([skuBomFacts([row]),row.price_state || (row.part_cost==null?'unknown':'confirmed')])).sort());
    if(priceStates(saved)!==priceStates(input.boms))throw new Error('基础配置价格确认状态读回不一致，本次已回滚；请保留原价与未知状态，勿按错误读回值改价');
    for(const {sku,rows} of preserved)if(skuBomFacts((await getSkuBomBasis(input.projectId,sku.id)).boms)!==skuBomFacts(rows))throw new Error(`${sku.sku_code} 保留完整 BOM 校验失败，修改已回滚`);
    await recordProjectCostSnapshot(input.projectId,'bom_editor','基础配置 · 编辑保存');
    const operationId=await recordBomOperation(before,{projectId:input.projectId,label:'基础配置 · BOM 编辑保存'});
    await logDataChange({entityType:'project',entityId:input.projectId,projectId:input.projectId,fieldKey:'bom_editor',fieldLabel:'基础配置 BOM 编辑',oldValue:skuBomFacts(base),newValue:skuBomFacts(saved),source:'bom_editor'});
    if(isDataLocked())throw new Error('登录状态已变化，本次未保存');
    await d.execute('COMMIT');
    if(typeof window!=='undefined'){window.dispatchEvent(new CustomEvent('costhub-project-bom-updated',{detail:{projectId:input.projectId}}));window.dispatchEvent(new Event('costhub-data-safety-updated'));}
    return {operationId};
  }catch(error){await d.execute('ROLLBACK').catch(()=>{});throw error;}
}
export async function getSkuMergeCandidates(projectId:number,sourceId?:number,offset=0,limit=20) {
  if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>50)throw new Error('分页参数无效，limit 为 1–50');
  const {ensureArchitectureData}=await import('./architecture');await ensureArchitectureData();
  const {getProjects,getProjectBOMs,getSkus}=await import('./projects');
  const projects=await getProjects(),parent=projects.find(p=>p.id===projectId);
  if(!parent)throw new Error('父项目不存在');
  if(!parent.category || parent.category==='未分类')throw new Error('请先确认父项目的品类，再扫描同品类 SKU 候选');
  const base=await getProjectBOMs(projectId);
  if(!base.length)throw new Error('父项目没有基础 BOM，请先导入基础版本');
  const liveSkus=await getSkus(projectId);
  const candidates=projects.filter(p=>p.id!==projectId && p.category===parent.category && (sourceId==null || p.id===sourceId));
  if(sourceId!=null && !candidates.length)throw new Error('来源项目不存在、是父项目本身，或品类不同');
  const rows=[];
  for(const source of candidates.slice(offset,offset+limit)){
    const boms=await getProjectBOMs(source.id);
    try{if(!boms.length)throw new Error('来源项目没有完整 BOM');const plan=planSkuBom(base,boms),d=await getDb(),link=jsonObject((await d.select<any[]>('SELECT value FROM settings WHERE key=?',[`sku_project_link:${source.id}`]))[0]?.value,null);rows.push({projectId:source.id,code:source.code,name:source.name,commonItems:plan.common,differentItems:plan.diffs.length,total:plan.total,rowCount:boms.length,ready:true,linkedSku:link?.projectId===projectId&&liveSkus.some(s=>s.id===link.skuId)?{skuId:link.skuId,sourceChanged:link.sourceFingerprint!==bomImportFingerprint(boms)}:null,changes:plan.diffs.slice(0,40).map(diff=>({...diff,change:skuDiffChanges(base,diff)})),truncatedChanges:plan.diffs.length>40,bomFingerprint:bomImportFingerprint(boms)});}
    catch(e){rows.push({projectId:source.id,code:source.code,name:source.name,ready:false,issue:String(e),rowCount:boms.length});}
  }
  return {parent:{id:parent.id,code:parent.code,name:parent.name,category:parent.category},basisFingerprint:bomImportFingerprint(base),rows,pagination:{totalRows:candidates.length,offset,nextOffset:offset+limit<candidates.length?offset+limit:null},note:'程序核对完整 BOM；相似仅为合并建议，需人工确认实际配置关系。来源项目保留，保存时重新核验双方 BOM 与 SKU。'};
}
async function applySkuBomInTransaction(d:any,input:SaveSkuBomInput) {
  if(isDataLocked())throw new Error('请先登录后保存 SKU');
  if(!Number.isSafeInteger(input.projectId)||input.projectId<=0||input.skuId!=null&&(!Number.isSafeInteger(input.skuId)||input.skuId<=0)||!input.code?.trim()||input.code.trim().length>160||!input.name?.trim()||input.name.trim().length>160||!Array.isArray(input.boms)||input.boms.length>10000)throw new Error('请填写有效父项目、SKU 代号和名称，BOM 不超过 10000 行');
  const project=(await d.select('SELECT * FROM projects WHERE id=? AND COALESCE(is_deleted,0)=0',[input.projectId]))[0];
  if(!project)throw new Error('父项目不存在');
  const basis=await getSkuBomBasis(input.projectId,input.skuId,true);
  if(basis.expectedBOM!==input.expectedBOM)throw new Error('父项目基础 BOM 已变化，请刷新差异预览后确认；本次未保存');
  if(input.fromSku && (await getSkuBomBasis(input.projectId,input.fromSku.id,true)).expectedSku!==input.fromSku.fingerprint)
    throw new Error('原配置已变化，请刷新后重新试算');
  if(basis.expectedSku!==input.expectedSku)throw new Error('该 SKU 已变化，请刷新差异预览后确认；本次未保存');
  if(basis.skus.some(s=>s.id!==input.skuId&&s.sku_code.trim().toLowerCase()===input.code.trim().toLowerCase()))throw new Error('SKU 代号已存在，请选择更新该 SKU 或使用其他代号');
  let correctionHistory:any[]=[];
  if(input.sourceProjectId!=null){
    if(!Number.isSafeInteger(input.sourceProjectId)||input.sourceProjectId===input.projectId)throw new Error('请选择其他项目作为完整 BOM 来源');
    const {getProjectBOMs}=await import('./projects');
    const source=(await d.select('SELECT * FROM projects WHERE id=? AND COALESCE(is_deleted,0)=0',[input.sourceProjectId]))[0],rows=await getProjectBOMs(input.sourceProjectId);
    if(!source || bomImportFingerprint(rows)!==input.expectedSourceBOM)throw new Error('来源项目 BOM 已变化，请重新读取完整 BOM；本次未保存');
    if(skuBomFacts(applySkuSourceCorrections(rows,input.sourceCorrections || []))!==skuBomFacts(input.boms))throw new Error('SKU 审核稿与来源原行及明确修正不一致，请重新核对；本次未保存');
    correctionHistory=(input.sourceCorrections || []).map(c=>({...c,before:Object.fromEntries(Object.keys(c.values).map(key=>[key,(rows.find(row=>row.id===c.rowId) as any)[key]]))}));
    if(!project.category || project.category==='未分类' || project.category!==source.category)throw new Error('请先核对两个项目的产品品类；不能把不同或未知品类自动合并为 SKU');
  }
  // 人工修改器件没有提供新报价来源，应保留当前供应商及原稿依据。
  const source=(!input.source || input.source.kind==='manual') && basis.sku ? {batchId:basis.sku.source_batch_id,file:basis.sku.source_file_name,quoteDate:basis.sku.quote_date,supplier:basis.sku.supplier_name,...jsonObject((await d.select('SELECT value FROM settings WHERE key=?',[`sku_current_source:${basis.sku.id}`]))[0]?.value,{}),...input.source} : input.source;
  const plan=planSkuBom(basis.base,input.boms);
  const skuId=input.skuId || Number((await d.execute('INSERT INTO project_skus(project_id,sku_code,sku_name,remark,source_batch_id) VALUES(?,?,?,?,?)',[input.projectId,input.code.trim(),input.name.trim(),'完整 BOM 差异审核',source?.batchId || null])).lastInsertId);
  if(input.skuId){await d.execute('DELETE FROM sku_diffs WHERE sku_id=?',[skuId]);await d.execute('UPDATE project_skus SET sku_code=?,sku_name=?,source_batch_id=? WHERE id=?',[input.code.trim(),input.name.trim(),source?.batchId || null,skuId]);}
  await writeQuoteSkuDiffs(d,skuId,plan.diffs);
  const priorSource=jsonObject((await d.select('SELECT value FROM settings WHERE key=?',[`sku_current_source:${skuId}`]))[0]?.value,{});
  await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[`sku_current_source:${skuId}`,JSON.stringify({...priorSource,kind:source?.kind || 'manual',file:source?.file || '',hash:source?.hash || '',quoteDate:source?.quoteDate || '',supplier:source?.supplier || '',sourceProjectId:input.sourceProjectId || source?.sourceProjectId || null,bomState:'ready'})]);
  const saved=await getSkuBomBasis(input.projectId,skuId);
  if(skuBomFacts(saved.boms)!==skuBomFacts(input.boms))throw skuBomMismatchError(input.boms,saved.boms,'SKU 保存读回',true);
  const history={before:{sku:basis.sku || null,diffs:basis.diffs},after:{sku:saved.sku,diffs:saved.diffs},baseFingerprint:basis.expectedBOM,source:{...source,projectId:input.sourceProjectId || null,projectFingerprint:input.expectedSourceBOM || null,corrections:correctionHistory},total:plan.total};
  await logDataChange({entityType:'sku',entityId:skuId,projectId:input.projectId,fieldKey:'bom_snapshot',fieldLabel:'SKU 完整 BOM 与差异',oldValue:JSON.stringify(history.before),newValue:JSON.stringify(history),source:'sku_review'});
  await recordTenderEventWithDb(d,input.projectId,'sku_bom_saved',`${input.code.trim()} · SKU BOM 已保存`,JSON.stringify({skuId,total:plan.total,differences:plan.diffs.length,source:history.source}));
  const {freezeProjectBOMVersionInTransaction}=await import('./architecture');
  const versionId=await freezeProjectBOMVersionInTransaction(input.projectId,{versionName:`${input.code.trim()} · SKU BOM`,sourceType:'sku_review',sourceRefId:source?.batchId || skuId});
  if(input.sourceProjectId)await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[`sku_project_link:${input.sourceProjectId}`,JSON.stringify({projectId:input.projectId,skuId,sourceFingerprint:input.expectedSourceBOM,linkedAt:localNow()})]);
  return {skuId,code:input.code.trim(),total:plan.total,differences:plan.diffs.length,versionId};
}
export async function saveSkuBomSnapshot(input:SaveSkuBomInput, aiActionId?:string) {
  if(isDataLocked())throw new Error('请先登录后保存 SKU');
  const {invoke}=await import('@tauri-apps/api/core');
  await invoke('create_database_backup',{description:`SKU BOM 保存前 · 项目 #${input.projectId} · ${input.code}`,aiActionId});
  const d=await getDb();await d.execute('BEGIN');
  try{const before=await captureBomOperation(input.projectId);const result=await applySkuBomInTransaction(d,input);const operationId=await recordBomOperation(before,{projectId:input.projectId,label:`${input.code} · SKU BOM 保存`,skuId:result.skuId,batchId:input.source?.batchId});if(isDataLocked())throw new Error('登录状态已变化，未保存');await d.execute('COMMIT');if(typeof window!=='undefined'){window.dispatchEvent(new CustomEvent('costhub-project-bom-updated',{detail:{projectId:input.projectId}}));window.dispatchEvent(new Event('costhub-data-safety-updated'));}return {...result,operationId};}
  catch(e){await d.execute('ROLLBACK').catch(()=>{});throw e;}
}

async function duplicateQuote(d:any, input:ImportTenderQuoteInput) {
  const rows=await d.select('SELECT b.id,b.supplier_name,b.currency,b.tax_mode,r.review_json,t.stage FROM supplier_quote_batches b LEFT JOIN quote_import_reviews r ON r.batch_id=b.id LEFT JOIN tender_rounds t ON t.id=b.tender_round_id WHERE b.project_id=? AND b.source_file_hash=? ORDER BY b.id',[input.project_id,input.source_file_hash]);
  const currentSkus=input.review?.skuTarget?await d.select('SELECT id,sku_code FROM project_skus WHERE project_id=?',[input.project_id]):[];
  if(input.review?.skuTarget)for(const row of [...rows]){
    const extra=await d.select('SELECT value FROM settings WHERE key LIKE ?',[`quote_sku_review:${row.id}:%`]);
    for(const r of extra)rows.push({id:row.id,review_json:r.value});
  }
  for(const r of rows){
    if(input.review?.quoteKind && r.stage!==(input.review.quoteKind==='bid'?'招标报价':'摸底报价'))continue;
    if(input.review?.quoteKind){
      const prior=jsonObject(r.review_json,{});
      if(r.supplier_name!==input.supplier_name || r.currency!==input.currency || r.tax_mode!==input.tax_mode || prior.quotedDate!==input.review.quotedDate || prior.machineTotal!==input.review.machineTotal || JSON.stringify(prior.configPrices || {})!==JSON.stringify(input.review.configPrices || {}) || skuBomFacts(reviewSkuBom(prior.reviewedRows || []))!==skuBomFacts(reviewSkuBom(input.review.reviewedRows as ReviewLine[])))continue;
      if(input.review.quoteKind==='bid'){
        const sku=input.review.skuTarget?(await d.select('SELECT id FROM project_skus WHERE project_id=? AND lower(trim(sku_code))=lower(trim(?))',[input.project_id,input.review.skuTarget.code]))[0]:null;
        const value=jsonObject((await d.select('SELECT value FROM settings WHERE key=?',[sku?`sku_current_source:${sku.id}`:`project_bid_quote:${input.project_id}`]))[0]?.value,{});
        if((sku?value.bidQuote:value)?.batchId!==r.id)continue;
      }
    }
    if(!input.review?.skuTarget){
      const prior=jsonObject(r.review_json,{});
      if(!prior.skuTarget && (!input.review?.baseConfig || (prior.baseConfig===input.review.baseConfig &&
        JSON.stringify((prior.reviewedRows || []).filter((row:ReviewLine)=>row.included).map((row:ReviewLine)=>[row.source_sheet,row.source_row,row.config]))===
        JSON.stringify((input.review.reviewedRows as ReviewLine[]).filter(row=>row.included).map(row=>[row.source_sheet,row.source_row,row.config])))))return r;
      continue;
    }
    const prior=jsonObject(r.review_json,{}).skuTarget,next=input.review.skuTarget;
    const current=currentSkus.find((s:any)=>s.id===prior?.skuId);
    if(!current || !(next.skuId?current.id===next.skuId:String(current.sku_code).trim().toLowerCase()===next.code.trim().toLowerCase()))continue;
    const source=jsonObject((await d.select('SELECT value FROM settings WHERE key=?',[`quote_sku_sources:${r.id}:${current.id}`]))[0]?.value,null);
    if(source?.target?.sourceConfig!==next.sourceConfig || JSON.stringify([...(source.target.replaceModules || [])].sort())!==JSON.stringify([...(next.replaceModules || [])].sort()))continue;
    const basis=await getSkuBomBasis(input.project_id,current.id,true);
    if(source.expectedBOM===basis.expectedBOM && source.expectedSkus===basis.expectedSku)return r;
  }
}

async function saveBidQuote(d:any,input:ImportTenderQuoteInput,batchId:number,versionId:number,config:string,bomTotal:number,skuId?:number) {
  const rawRows=(input.review!.reviewedRows as ReviewLine[]).filter(row=>row.included && row.config===config),prices=rawRows.map(resolveQuotePrice);
  const detailTotal=rawRows.length && prices.every(price=>price.priceState==='confirmed')?prices.reduce((sum,price)=>sum+price.lineTotal!,0):bomTotal;
  const explicitPrice=quoteNumber(input.review!.configPrices?.[config]);
  const price=explicitPrice ?? input.review!.machineTotal ?? detailTotal;
  if(!Number.isFinite(price) || price<0)throw new Error(`配置「${config}」招标整机价格无效，请核对总价`);
  const quote={batchId,versionId,config,supplier:input.supplier_name,file:input.source_file_name,hash:input.source_file_hash,date:input.review!.quotedDate,price,bomTotal,currency:input.currency,priceBasis:explicitPrice!=null || input.review!.machineTotal!=null?'confirmed_total':'detail_sum',terms:{currency:input.currency,tax_mode:input.tax_mode,freight_mode:input.freight_mode || 'unknown'}};
  const key=skuId?`sku_current_source:${skuId}`:`project_bid_quote:${input.project_id}`,previous=jsonObject((await d.select('SELECT value FROM settings WHERE key=?',[key]))[0]?.value,{});
  const next=skuId?{...previous,bidQuote:quote}:quote;
  await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[key,JSON.stringify(next)]);
  await logDataChange({entityType:skuId?'sku':'project',entityId:skuId || input.project_id,projectId:input.project_id,fieldKey:'bid_quote',fieldLabel:'当前招标整机报价',oldValue:JSON.stringify(skuId?previous.bidQuote || null:previous),newValue:JSON.stringify(quote),source:'quote_import'});
  return {key,value:JSON.stringify(next)};
}

async function applyQuoteSkuReview(d:any,input:ImportTenderQuoteInput,batchId:number,ownQuoteRows:boolean) {
  const review=input.review!,target=review.skuTarget!,basis=await getSkuBomBasis(input.project_id,target.skuId,!target.replaceModules),imported=reviewSkuBom(input.lines as ReviewLine[]);
  const targetRows=target.replaceModules?replaceSkuModules(basis.boms,imported,target.replaceModules):imported;
  const {workbookBase64:_bytes,...payload}=review;
  const result=await applySkuBomInTransaction(d,{projectId:input.project_id,skuId:target.skuId,code:target.code,name:target.name,boms:targetRows,expectedBOM:review.expectedBOMFingerprint,expectedSku:target.expectedFingerprint,source:{kind:target.replaceModules?'excel_modules':'excel_sku',batchId,file:input.source_file_name,hash:input.source_file_hash,modules:target.replaceModules,quoteDate:review.quotedDate,supplier:input.supplier_name,review:payload}});
  const savedTarget={...target,skuId:result.skuId},saved=await getSkuBomBasis(input.project_id,result.skuId);
  await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[`quote_sku_review:${batchId}:${result.skuId}`,JSON.stringify({...payload,skuTarget:savedTarget})]);
  await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[`quote_sku_sources:${batchId}:${result.skuId}`,JSON.stringify({version:2,projectId:input.project_id,hash:input.source_file_hash,skuIds:[result.skuId],target:savedTarget,targetRows,lines:review.reviewedRows,ownQuoteRows,expectedBOM:saved.expectedBOM,expectedSkus:saved.expectedSku})]);
  return {...result,boms:targetRows};
}

export async function validateTenderQuoteInput(input:ImportTenderQuoteInput) {
  if(isDataLocked())throw new Error('请先登录后导入报价');
  if (!Number.isInteger(input.project_id) || input.project_id <= 0 || !text(input.supplier_name) || !input.lines?.length) throw new Error('请填写项目、供应商和报价明细');
  const terms: QuoteTerms = { ...input, currency: text(input.currency) || 'unknown', tax_mode: text(input.tax_mode) || 'unknown', pricing_mode: text(input.pricing_mode) || 'unknown', freight_mode: text(input.freight_mode) || 'unknown' };
  if (input.terms_confirmed && quoteTermsIssues(terms).length) throw new Error(quoteTermsIssues(terms).join('；'));
  const prices = input.lines.map(line => resolveQuotePrice({ ...line, quantity: line.quantity ?? 1 }));
  const totalAmount = prices.every(price => price.priceState === 'confirmed') ? prices.reduce((sum, price) => sum + price.lineTotal!, 0) : null;
  if(totalAmount!=null && !Number.isFinite(totalAmount))throw new Error('明细金额合计超出有效数值范围，请核对数量和价格');
  const d = await getDb();
  if (!(await d.select<any[]>('SELECT id FROM projects WHERE id=? AND COALESCE(is_deleted,0)=0', [input.project_id])).length) throw new Error('项目不存在');
  if (input.review) {
    if(input.review.quoteKind!==undefined && !['exploratory','bid'].includes(input.review.quoteKind))throw new Error('请选择摸底报价或招标报价');
    if(input.review.quoteKind==='bid' && (!input.review.applyBOM && !input.review.skuTarget || input.review.skuTarget?.replaceModules))throw new Error('招标报价需要完整整机 BOM；模块替换先保存为摸底，再导入完整整机招标报价');
    if(input.review.configPrices && (typeof input.review.configPrices!=='object' || Array.isArray(input.review.configPrices) || Object.entries(input.review.configPrices).some(([config,price])=>!config.trim() || typeof price!=='number' || !Number.isFinite(price) || price<0)))throw new Error('各配置的整机报价无效，请核对总价');
    if(input.review.configPrices){
      const rows=input.review.reviewedRows as ReviewLine[];
      for(const [config,price] of Object.entries(input.review.configPrices)){
        const scope=rows.filter(row=>row.included && row.config===config),details=scope.map(resolveQuotePrice);
        if(!scope.length)throw new Error(`整机报价引用了未纳入的配置「${config}」，请重新选择配置`);
        if(details.every(row=>row.priceState==='confirmed') && Math.abs(price-details.reduce((sum,row)=>sum+row.lineTotal!,0))>.01 && !text(input.review.differenceNote))throw new Error(`配置「${config}」整机价与明细小计不同，请填写差额口径说明`);
      }
    }
    if (!input.review.confirmed || !input.review.quantityBasisConfirmed) throw new Error('请先完成审核并确认数量是单台 BOM 用量');
    priceDate(input.review.quotedDate);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input.review.workbookBase64) || input.review.workbookBase64.length > 14 * 1024 * 1024) throw new Error('原文件留痕无效或过大');
    const binary=atob(input.review.workbookBase64);
    if (!binary.length) throw new Error('原文件为空');
    const digest=await crypto.subtle.digest('SHA-256',Uint8Array.from(binary,ch => ch.charCodeAt(0)));
    const actualHash=[...new Uint8Array(digest)].map(b => b.toString(16).padStart(2,'0')).join('');
    if (input.source_file_hash!==actualHash) throw new Error('原文件哈希不一致，请重新读取附件');
    if (JSON.stringify(input.review).length>40*1024*1024) throw new Error('审核原稿超过 40MB，请拆分工作表');
    if (input.lines.some(l => !text(l.raw_name) || !text(l.module_name) || !Number.isFinite(l.quantity) || Number(l.quantity) <= 0 || resolveQuotePrice(l).priceState === 'invalid')) throw new Error('仍有名称、模块、数量或价格冲突未处理');
    if (input.review.machineTotal != null && (!Number.isFinite(input.review.machineTotal) || input.review.machineTotal < 0)) throw new Error('整机原报价无效');
    if (input.review.machineTotal != null && (totalAmount == null || Math.abs(totalAmount - input.review.machineTotal) > .01) && !text(input.review.differenceNote)) throw new Error('整机报价与明细金额未对齐，请记录差额/口径依据');
    if ((input.review.applyBOM || input.review.skuTarget) && (terms.currency !== 'CNY' || terms.tax_mode !== 'exclusive' || !input.review.quoteKind && (!input.terms_confirmed || quoteTermsIssues(terms).length))) throw new Error('更新项目或 SKU BOM 需人民币未税口径，请在总价处核对；其他口径先转换并保留依据');
    if(input.review.skuTarget){
      const target=input.review.skuTarget;
      if(input.review.applyBOM || input.review.baseConfig)throw new Error('SKU 导入不能同时替换父项目基础 BOM');
      if(!target.completeConfirmed || !target.sourceConfig?.trim())throw new Error('请确认来源配置为完整 SKU BOM，或为所选模块的完整 BOM');
      const rows=(input.review.reviewedRows as ReviewLine[]).filter(l=>l.config===target.sourceConfig);
      if(JSON.stringify(reviewedLines(rows))!==JSON.stringify(input.lines))throw new Error('SKU 来源配置与已审核明细不一致，请重新选择原表配置');
      const basis=await getSkuBomBasis(input.project_id,target.skuId,!target.replaceModules),imported=reviewSkuBom(rows);
      planSkuBom(basis.base,target.replaceModules?replaceSkuModules(basis.boms,imported,target.replaceModules):imported);
    }
    if(input.review.sheetChoices){
      const names=input.review.originalSheets.map((s:any)=>s.name);
      if(input.review.sheetChoices.length!==names.length || input.review.sheetChoices.some(s=>!names.includes(s.name)))throw new Error('工作表关系与原稿不一致');
      validateQuoteSheetChoices(input.review.sheetChoices,input.review.reviewedRows as ReviewLine[],!!input.review.sheetRelationshipsConfirmed);
      if(!input.review.baseConfig && input.review.applyBOM && new Set((input.review.reviewedRows as ReviewLine[]).filter(l=>l.included).map(l=>l.config?.trim())).size>1)throw new Error('多配置不得合并为基础 BOM，请指定基准配置与 SKU');
    }
    if (input.review.baseConfig) {
      const rows=input.review.reviewedRows as ReviewLine[];
      if (input.review.applyBOM) planQuoteSkus(rows,input.review.baseConfig,!!input.review.configurationsComplete);
      if (JSON.stringify(reviewedLines(rows.filter(l => l.config===input.review!.baseConfig))) !== JSON.stringify(input.lines)) throw new Error('基准报价与审核稿不一致');
    }
  }
  return {d,terms,totalAmount};
}

type QuoteImportApproval = {revision:string; actionId?:string; signal?:AbortSignal};
type ValidatedQuote = Awaited<ReturnType<typeof validateTenderQuoteInput>>;

export async function importTenderQuoteBatch(input: ImportTenderQuoteInput, approval?:QuoteImportApproval) {
  const validated=await validateTenderQuoteInput(input);
  const {d}=validated;
  const duplicate = approval?null:await duplicateQuote(d,input);
  if (duplicate) {
    return { batchId: duplicate.id as number, roundId: 0, specBaselineId: 0, duplicate: true, importedLines: 0, roundLabel: '已导入',skuId:jsonObject(duplicate.review_json,{}).skuTarget?.skuId as number|undefined };
  }
  if(input.review?.applyBOM || input.review?.skuTarget){
    const {invoke}=await import('@tauri-apps/api/core');
    await invoke('create_database_backup',{description:`报价审核入库前 · 项目 #${input.project_id} · ${input.source_file_name}`,aiActionId:approval?.actionId});
  }
  if(approval?.signal?.aborted)throw Object.assign(new Error('本轮已取消，报价未保存'),{transactionRolledBack:true});
  await d.execute('BEGIN');
  try {
    const {receipt,publish}=await persistTenderQuote(input,validated,approval);
    if(approval?.signal?.aborted || isDataLocked())throw new Error('本轮已取消或登录状态变化，未导入');
    await d.execute('COMMIT');
    publish?.();
    return receipt;
  } catch (error) {
    const rolledBack=await d.execute('ROLLBACK').then(()=>true,()=>false);
    if(approval && rolledBack)throw Object.assign(new Error(error instanceof Error?error.message:String(error)),{transactionRolledBack:true});
    throw error;
  }
}

/** One confirmation may save competing original quotes, for one project only. */
export async function importTenderQuoteBatches(inputs:ImportTenderQuoteInput[]) {
  const projectId=inputs[0]?.project_id;
  if(!projectId || inputs.length>12 || new Set(inputs.map(input=>input.source_file_hash)).size!==inputs.length ||
    inputs.some(input=>input.project_id!==projectId || input.review?.quoteKind!=='exploratory' || input.review.applyBOM || input.review.skuTarget))
    throw new Error('请在同一项目下选择 1–12 份不同的摸底报价原稿');
  const withSource=async <T,>(input:ImportTenderQuoteInput, work:()=>Promise<T>)=>{
    try{return await work();}catch(error){throw new Error(`${input.source_file_name} · ${error instanceof Error?error.message:String(error)}`);}
  };
  const checked=await Promise.all(inputs.map(input=>withSource(input,()=>validateTenderQuoteInput(input))));
  const d=await getRawDb();
  const {invoke}=await import('@tauri-apps/api/core');
  await invoke('create_database_backup',{description:`批量报价入库前 · 项目 #${projectId} · ${inputs.length} 份原稿`});
  if(isDataLocked())throw new Error('登录状态已变化，请重新登录');
  const saved:Awaited<ReturnType<typeof persistTenderQuote>>[]=[];
  await d.execute('BEGIN IMMEDIATE');
  try {
    for(const [index,input] of inputs.entries()) {
      const result=await withSource(input,()=>persistTenderQuote(input,checked[index],undefined,true));
      saved.push(result);
    }
    if(isDataLocked())throw new Error('登录状态已变化，请重新登录');
    await d.execute('COMMIT');
  } catch(error) {
    await d.execute('ROLLBACK');
    throw new Error(`${error instanceof Error?error.message:String(error)}。本批未入库，修正后可重新确认。`);
  }
  saved.forEach((item,index)=>{
    item.publish?.();
    if(!item.receipt.duplicate)notifyQuoteImport(inputs[index]);
  });
  if(saved.some(item=>!item.receipt.duplicate) && typeof window!=='undefined')window.dispatchEvent(new Event('costhub-suppliers-changed'));
  return saved.map(item=>item.receipt);
}

async function persistTenderQuote(input:ImportTenderQuoteInput,{d,terms,totalAmount}:ValidatedQuote,approval?:QuoteImportApproval,batch=false) {
    let importedSkuId:number|undefined;
    const verification:{skuId?:number;rows:BomRow[]}[]=[],bidWrites:{key:string;value:string}[]=[];
    const draft=approval?await getQuoteReviewDraft(input.project_id,input.source_file_hash):null;
    if(approval && (!draft || draft.batchId || draft.revision!==approval.revision))throw new Error('报价审核稿已经变化，请重新打开并核对');
    const finishDraft=async(batchId:number,skuId?:number)=>{
      if(!approval)return;
      const key=quoteDraftKey(input.project_id,input.source_file_hash),next={...draft,batchId,quoteKind:input.review?.quoteKind,
        skuIntent:skuId && draft.skuIntent?{...draft.skuIntent,skuId}:draft.skuIntent,revision:crypto.randomUUID(),savedAt:localNow(),
        draftSummary:{unconfirmedIssueRows:0}};
      await d.execute('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)',[key,JSON.stringify(next)]);
      if((await getQuoteReviewDraft(input.project_id,input.source_file_hash))?.batchId!==batchId)throw new Error('报价草稿状态读回失败');
      await logDataChange({entityType:'project',entityId:input.project_id,projectId:input.project_id,fieldKey:'quote_import',fieldLabel:'报价原稿审核入库',
        oldValue:approval.revision,newValue:JSON.stringify({batchId,skuId,hash:input.source_file_hash}),source:'ai_business_review'});
    };
    const undoBefore=input.review?.applyBOM || input.review?.skuTarget ? await captureBomOperation(input.project_id) : null;
    const raced = await duplicateQuote(d,input);
    if (raced) {
      if(!approval && !batch)throw new Error('文件已被另一操作导入，请刷新');
      const skuId=jsonObject(raced.review_json,{}).skuTarget?.skuId as number|undefined;
      await finishDraft(raced.id,skuId);
      return {receipt:{batchId:raced.id as number,roundId:0,specBaselineId:0,duplicate:true,importedLines:0,roundLabel:'已导入',skuId},
        publish:approval ? ()=>notifyQuoteImport(input) : undefined};
    }
    if(batch){
      const existingDraft=await getQuoteReviewDraft(input.project_id,input.source_file_hash);
      if(existingDraft && !existingDraft.batchId)throw new Error('已有未保存的报价草稿，请打开单份审核继续处理');
    }
    const original=(await d.select<any[]>('SELECT id FROM supplier_quote_batches WHERE project_id=? AND source_file_hash=?',[input.project_id,input.source_file_hash]))[0];
    if(original && input.review?.skuTarget && !input.review.quoteKind){
      if(!(await d.select<any[]>('SELECT id FROM quote_import_reviews WHERE batch_id=? AND project_id=?',[original.id,input.project_id])).length){const {workbookBase64,...payload}=input.review;await d.execute('INSERT INTO quote_import_reviews(batch_id,project_id,source_file_base64,review_json) VALUES(?,?,?,?)',[original.id,input.project_id,workbookBase64,JSON.stringify(payload)]);}
      const result=await applyQuoteSkuReview(d,input,original.id,false);
      const operationId=undoBefore?await recordBomOperation(undoBefore,{projectId:input.project_id,label:`${input.source_file_name} · SKU 导入`,batchId:Number(original.id),skuId:result.skuId}):undefined;
      return {receipt:{batchId:Number(original.id),roundId:0,specBaselineId:0,duplicate:false,importedLines:input.lines.length,roundLabel:'沿用原报价 · SKU 差异审核',skuId:result.skuId,reusedOriginal:true,operationId}};
    }
    const stage = input.review?.quoteKind ? input.review.quoteKind==='bid'?'招标报价':'摸底报价' : text(input.stage) || '摸底报价';
    const baseline = await ensureSpecBaseline(d, input.project_id, stage);
    const round = await ensureRound(d, input.project_id, baseline, stage, numberValue(input.round_id));
    const batchNo = numberValue((await d.select<any[]>('SELECT MAX(batch_no) as max_no FROM supplier_quote_batches WHERE project_id=? AND supplier_name=?', [input.project_id, input.supplier_name]))[0]?.max_no, 0) + 1;
    const batchResult = await d.execute(
      'INSERT INTO supplier_quote_batches (project_id, tender_round_id, supplier_name, batch_no, source_file_name, source_file_hash, quoted_at, status, currency, tax_mode, pricing_mode, total_amount, tax_rate, freight_mode, freight_amount, order_quantity, valid_until, lead_time, terms_confirmed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [input.project_id, round.id, text(input.supplier_name), batchNo, text(input.source_file_name), text(input.source_file_hash), input.review ? input.review.quotedDate : text(input.quoted_at), 'frozen', terms.currency, terms.tax_mode, terms.pricing_mode, totalAmount, input.tax_rate ?? null, terms.freight_mode, input.freight_amount ?? null, input.order_quantity ?? null, text(input.valid_until), text(input.lead_time), input.terms_confirmed ? 1 : 0]
    );
    let importedLines = 0;
    for (const line of input.lines || []) {
      const name = text(line.raw_name);
      if (!name) continue;
      const quantity = line.quantity == null ? 1 : numberValue(line.quantity, 0);
      if (quantity < 0) continue;
      const price = resolveQuotePrice({ ...line, quantity });
      const unitPrice = price.unitPrice;
      const lineTotal = price.lineTotal;
      const canonicalKey = makeTenderCanonicalKey(name, line.raw_specs, line.raw_model, line.module_name);
      const lineResult = await d.execute(
        'INSERT INTO supplier_quote_lines (batch_id, source_row, raw_name, raw_model, raw_specs, module_name, quantity, unit_price, line_total, remark, raw_json, canonical_key, relation_type, match_confidence, price_state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [batchResult.lastInsertId, numberValue(line.source_row, importedLines + 1), name, text(line.raw_model), text(line.raw_specs), text(line.module_name), quantity, unitPrice, lineTotal, text(line.remark), text(line.raw_json) || JSON.stringify(line), canonicalKey, 'unmatched', 0, price.priceState]
      );
      await d.execute('INSERT INTO quote_line_matches (quote_line_id, relation_type, confidence, source, remark) VALUES (?,?,?,?,?)', [lineResult.lastInsertId, 'unmatched', 0, 'rule', '按项目配置核对物料对应']);
      importedLines += 1;
    }
    if (input.review) {
      const review = input.review;
      const { workbookBase64, ...payload } = review;
      await d.execute('INSERT INTO quote_import_reviews (batch_id,project_id,source_file_base64,review_json) VALUES (?,?,?,?)', [batchResult.lastInsertId, input.project_id, workbookBase64, JSON.stringify(payload)]);
      await d.execute('UPDATE supplier_quote_batches SET review_summary_json=? WHERE id=?', [JSON.stringify({ machineTotal: review.machineTotal, detailTotal: totalAmount, differenceNote: review.differenceNote, applyBOM: review.applyBOM, quotedDate: review.quotedDate,quoteKind:review.quoteKind,configPrices:review.configPrices,baseConfig:review.baseConfig || '',skuTarget:review.skuTarget || null,scope:review.skuTarget?.replaceModules?'modules':review.skuTarget?'sku':'project' }), batchResult.lastInsertId]);
      if(review.skuTarget){
        const result=await applyQuoteSkuReview(d,input,Number(batchResult.lastInsertId),true);
        // 实际目标 ID 留在审核历史；同一原稿仅在目标和依据未变时视为重复。
        const savedTarget={...review.skuTarget,skuId:result.skuId};importedSkuId=result.skuId;
        verification.push({skuId:result.skuId,rows:result.boms});
        await d.execute('UPDATE quote_import_reviews SET review_json=? WHERE batch_id=?',[JSON.stringify({...payload,skuTarget:savedTarget}),batchResult.lastInsertId]);
        if(review.quoteKind==='bid')bidWrites.push(await saveBidQuote(d,input,Number(batchResult.lastInsertId),result.versionId,review.skuTarget.sourceConfig,result.total,result.skuId));
      }
      if (review.applyBOM) {
        const { getProjectBOMs,getSkus,getAllSkuDiffs } = await import('./projects');
        const before = await getProjectBOMs(input.project_id);
        if (bomImportFingerprint(before) !== review.expectedBOMFingerprint) throw new Error('项目 BOM 已变化，请重新打开审核稿，避免覆盖刚才的修改');
        const existingSkus=await getSkus(input.project_id),existingDiffs=await getAllSkuDiffs(existingSkus.map(s=>s.id));
        const nextBase=reviewSkuBom(input.lines as ReviewLine[]),baseLabel=review.baseConfig || (input.lines[0] as ReviewLine)?.config || review.sheetChoices?.find(c=>c.kind==='configuration')?.config || '基础配置';
        verification.push({rows:nextBase});
        const skuPlans=review.baseConfig ? planQuoteSkus(review.reviewedRows as ReviewLine[],review.baseConfig,!!review.configurationsComplete) : [];
        const codeKey=(value:string)=>value.trim().toLowerCase();
        if(existingSkus.some(s=>codeKey(s.sku_code)===codeKey(baseLabel)))skuPlans.unshift({code:baseLabel,...planSkuBom(nextBase,nextBase)});
        const rebased:{id:number;plan:ReturnType<typeof planSkuBom>}[]=[];
        if((approval || existingSkus.length) && skuImportFingerprint(existingSkus,existingDiffs)!==review.expectedSkuFingerprint)throw new Error('项目 SKU 已变化，请重新打开审核稿，避免覆盖刚才的修改');
        if(existingSkus.length){
          if(new Set(existingSkus.map(s=>codeKey(s.sku_code))).size!==existingSkus.length)throw new Error('项目存在重复 SKU 代号，请先区分已有配置');
          const missing=existingSkus.filter(s=>s.bom_state!=='planned' && !skuPlans.some(p=>codeKey(p.code)===codeKey(s.sku_code)));
          if(!quoteBaseMatches(input.lines as ReviewLine[],before) && missing.length){
            if(!review.quoteKind)throw new Error(`基础 BOM 有变更，本次未包含 ${missing.map(s=>s.sku_code).join('、')}；请补齐这些 SKU 的完整配置，或只保存报价`);
            for(const sku of missing){const diffs=existingDiffs[sku.id] || [],check=calcSkuCost(before,diffs,0);if(check.issues.length)throw new Error(`SKU「${sku.sku_code}」原差异失效，请先导入其完整 BOM：${check.issues.join('；')}`);const rows=effectiveSkuBom(before,diffs,sku);rebased.push({id:sku.id,plan:planSkuBom(nextBase,rows)});verification.push({skuId:sku.id,rows});}
          }
          if(skuPlans.some(p=>existingSkus.some(s=>codeKey(s.sku_code)===codeKey(p.code))) && !review.updateExistingSkus)throw new Error('请核对 SKU 更新预览并明确确认更新已有配置');
        }
        await d.execute("UPDATE project_boms SET is_deleted=1,deleted_at=?,deleted_by='quote_review' WHERE project_id=? AND COALESCE(is_deleted,0)=0", [localNow(), input.project_id]);
        for (const line of input.lines) {
          const name = text(line.raw_name), model = text(line.raw_model), specs = text(line.raw_specs);
          const existing = (await d.select<any[]>('SELECT id FROM parts WHERE name=? AND model=? AND specs=? ORDER BY id LIMIT 1', [name, model, specs]))[0];
          const price = resolveQuotePrice(line);
          const main = text(line.main_category) || '其他';
          const part = existing?.id || (await d.execute('INSERT INTO parts (name,model,specs,category,main_category,sub_category,cost,remark) VALUES (?,?,?,?,?,?,?,?)', [name, model, specs, main, main, text(line.sub_category), price.unitPrice ?? 0, `来源：${input.source_file_name} / ${line.source_sheet || ''} 第${line.source_row}行；项目报价快照`])).lastInsertId;
          const layer = inferredLayer({cost_layer:main==='软件类'?'odm_processing':undefined,main_category:main,module_name:line.module_name});
          await d.execute('INSERT INTO project_boms (project_id,part_id,part_name,part_model,part_specs,main_category,sub_category,module_name,quantity,part_cost,cost,price_state,cost_layer,remark,custom_data) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [input.project_id, part, name, model, specs, main, text(line.sub_category), text(line.module_name), line.quantity, price.unitPrice, price.unitPrice, price.priceState, layer, text(line.remark), JSON.stringify({ category_snapshot:true, quote_batch_id: batchResult.lastInsertId, source_sheet: line.source_sheet || '', source_row: line.source_row })]);
        }
        for (const sku of skuPlans) {
          const existing=existingSkus.find(s=>codeKey(s.sku_code)===codeKey(sku.code));
          const skuId=existing?.id || (await d.execute('INSERT INTO project_skus (project_id,sku_code,sku_name,remark,source_batch_id) VALUES (?,?,?,?,?)',[input.project_id,sku.code,sku.code,`多配置报价审核：${input.source_file_name}；基准 ${review.baseConfig}`,batchResult.lastInsertId])).lastInsertId;
          if(existing){await d.execute('DELETE FROM sku_diffs WHERE sku_id=?',[skuId]);await d.execute('UPDATE project_skus SET source_batch_id=? WHERE id=?',[batchResult.lastInsertId,skuId]);}
          await writeQuoteSkuDiffs(d,Number(skuId),sku.diffs);
          verification.push({skuId:Number(skuId),rows:effectiveSkuBom(nextBase,sku.diffs.map((diff,id)=>({...diff,id})))});
          const source=jsonObject((await d.select('SELECT value FROM settings WHERE key=?',[`sku_current_source:${skuId}`]))[0]?.value,{});
          await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[`sku_current_source:${skuId}`,JSON.stringify({...source,kind:'excel_sku',bomState:'ready',file:input.source_file_name,hash:input.source_file_hash,quoteDate:review.quotedDate,supplier:input.supplier_name})]);
        }
        for(const {id,plan} of rebased){await d.execute('DELETE FROM sku_diffs WHERE sku_id=?',[id]);await writeQuoteSkuDiffs(d,id,plan.diffs);}
        if(skuPlans.length){
          const savedBase=await getProjectBOMs(input.project_id),savedSkus=await getSkus(input.project_id),savedDiffs=await getAllSkuDiffs(savedSkus.map(s=>s.id));
          const baseCost=savedBase.reduce((sum,b)=>sum+b.part_cost*b.quantity,0);
          for(const plan of skuPlans){const saved=savedSkus.find(s=>codeKey(s.sku_code)===codeKey(plan.code))!;const check=calcSkuCost(savedBase,savedDiffs[saved.id] || [],baseCost);if(check.issues.length || check.cost==null || Math.abs(check.cost-plan.total)>.000001)throw new Error(`${plan.code} 差异合成后的成本与审核稿不一致，导入已回滚`);}
        }
        for(const {id,plan} of rebased){const actual=await getSkuBomBasis(input.project_id,id);if(skuBomFacts(actual.boms)!==skuBomFacts(effectiveSkuBom(nextBase,plan.diffs.map((diff,index)=>({...diff,id:index+1})))))throw new Error(`SKU #${id} 保留原 BOM 校验失败，修改已回滚`);}
        await d.execute("UPDATE projects SET quote_date=?,base_config=COALESCE(NULLIF(?,''),base_config) WHERE id=?", [review.quotedDate,baseLabel.trim(),input.project_id]);
        if (totalAmount != null) {
          const { freezeProjectBOMVersionInTransaction } = await import('./architecture');
          const versionId=await freezeProjectBOMVersionInTransaction(input.project_id, { versionName: `${input.supplier_name} · 第${batchNo}份${stage}`, sourceType: 'supplier_quote', sourceRefId: Number(batchResult.lastInsertId), stage });
          if(review.quoteKind==='bid'){
            bidWrites.push(await saveBidQuote(d,input,Number(batchResult.lastInsertId),versionId,baseLabel,nextBase.reduce((sum,row)=>sum+row.part_cost!*row.quantity!,0)));
            for(const plan of skuPlans){const sku=(await getSkus(input.project_id)).find(s=>codeKey(s.sku_code)===codeKey(plan.code))!;bidWrites.push(await saveBidQuote(d,{...input,review:{...review,machineTotal:plan.code===baseLabel?review.machineTotal:null}},Number(batchResult.lastInsertId),versionId,plan.code,plan.total,sku.id));}
          }
        }
        if(skuPlans.length){
          const sourceSkus=(await getSkus(input.project_id)).filter(s=>skuPlans.some(p=>codeKey(p.code)===codeKey(s.sku_code))),sourceDiffs=await getAllSkuDiffs(sourceSkus.map(s=>s.id));
          await d.execute('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)',[`quote_sku_sources:${batchResult.lastInsertId}`,JSON.stringify({version:1,projectId:input.project_id,batchId:Number(batchResult.lastInsertId),hash:input.source_file_hash,baseConfig:review.baseConfig,lines:review.reviewedRows,skuIds:sourceSkus.map(s=>s.id),expectedBOM:bomImportFingerprint(await getProjectBOMs(input.project_id)),expectedSkus:skuImportFingerprint(sourceSkus,sourceDiffs)})]);
        }
      }
    }
    await recordTenderEventWithDb(d, input.project_id, 'quote_imported', `${input.supplier_name} 第${batchNo}份报价已导入`, JSON.stringify({ batchId: batchResult.lastInsertId, supplierName: input.supplier_name, importedLines, sourceFileName: input.source_file_name }));
    if(input.review?.quoteKind){
      const {getProjectBOMs}=await import('./projects');
      for(const check of verification){const rows=check.skuId?(await getSkuBomBasis(input.project_id,check.skuId)).boms:await getProjectBOMs(input.project_id);if(skuBomFacts(rows)!==skuBomFacts(check.rows))throw skuBomMismatchError(check.rows,rows,check.skuId?`SKU #${check.skuId} 保存读回`:'项目 BOM 保存读回',true);}
      for(const check of bidWrites)if((await d.select<any[]>('SELECT value FROM settings WHERE key=?',[check.key]))[0]?.value!==check.value)throw new Error('招标报价保存读回不一致，修改已回滚，请重新核对总价');
      const original=(await d.select<any[]>('SELECT source_file_base64,review_json FROM quote_import_reviews WHERE batch_id=?',[batchResult.lastInsertId]))[0];if(original?.source_file_base64!==input.review.workbookBase64)throw new Error('报价原稿保存读回不一致，修改已回滚，请重新选择原文件');
      if(batch){
        const saved=jsonObject(original.review_json,{});
        if(JSON.stringify(saved.reviewedRows)!==JSON.stringify(input.review.reviewedRows) || saved.baseConfig!==input.review.baseConfig)
          throw new Error('报价配置明细读回不一致，请重新核对原表');
        await logDataChange({entityType:'project',entityId:input.project_id,projectId:input.project_id,fieldKey:'quote_import',fieldLabel:'批量保存报价',
          oldValue:'',newValue:JSON.stringify({batchId:batchResult.lastInsertId,hash:input.source_file_hash}),source:'quote_review'});
      }
    }
    const operationId=undoBefore?await recordBomOperation(undoBefore,{projectId:input.project_id,label:`${input.source_file_name} · BOM 导入`,batchId:Number(batchResult.lastInsertId),skuId:importedSkuId}):undefined;
    await finishDraft(Number(batchResult.lastInsertId),importedSkuId);
    return {
      receipt:{ batchId: batchResult.lastInsertId as number, roundId: round.id as number, specBaselineId: baseline.id as number, duplicate: false, importedLines, roundLabel: `第${round.round_no}轮 · ${round.name}`,skuId:importedSkuId,operationId },
      publish:()=>{
        if(!batch && typeof window!=='undefined')window.dispatchEvent(new Event('costhub-suppliers-changed'));
        if(approval)notifyQuoteImport(input);
        void import('./worklog').then(({ recordSystemWorkLog }) => recordSystemWorkLog(input.project_id, 'PDCP', '供应商报价导入', `${input.supplier_name} 第${batchNo}份报价已导入，共 ${importedLines} 行，批次总额 ${totalAmount == null ? '待补报价' : formatMoney(totalAmount) + ' 元'}。`, [`supplier_quote_batches#${batchResult.lastInsertId}`])).catch(() => { });
      },
    };
}

function notifyQuoteImport(input:ImportTenderQuoteInput) {
  if(typeof window==='undefined')return;
  const {project_id:projectId,source_file_hash:hash}=input;
  window.dispatchEvent(new CustomEvent('costhub-quote-review-updated',{detail:{projectId,hash}}));
  window.dispatchEvent(new CustomEvent('costhub-project-bom-updated',{detail:{projectId,quoteConfig:input.review?.skuTarget?.sourceConfig || input.review?.baseConfig || input.lines[0]?.config}}));
}

const quoteDraftKey=(projectId:number,hash='')=>`quote_review_draft:${projectId}${hash?`:${hash}`:''}`;
const quoteDraftActiveKey=(projectId:number)=>`quote_review_draft_active:${projectId}`;
function validDraftProject(projectId:number) { if(!Number.isSafeInteger(projectId)||projectId<=0)throw new Error('审核草稿项目无效'); }
function validDraftHash(hash:string) { if(!hash.trim()||hash.length>256||[...hash].some(ch=>ch.charCodeAt(0)<32||ch===':'))throw new Error('审核草稿原文件标识无效');return hash; }
export async function getQuoteReviewDraftSummaries(projectId?:number,skuId?:number) {
  if(projectId!==undefined)validDraftProject(projectId);
  const rows=await (await getDb()).select<any[]>(`SELECT key, CASE WHEN json_valid(value) THEN json_extract(value,'$.projectId') END AS projectId,
    CASE WHEN json_valid(value) THEN json_extract(value,'$.book.hash') END AS hash,
    CASE WHEN json_valid(value) THEN json_extract(value,'$.book.name') END AS fileName,
    CASE WHEN json_valid(value) THEN json_extract(value,'$.supplier') END AS supplier,
    CASE WHEN json_valid(value) THEN json_extract(value,'$.batchId') END AS batchId,
    CASE WHEN json_valid(value) THEN json_extract(value,'$.savedAt') END AS savedAt,
    CASE WHEN json_valid(value) THEN json_extract(value,'$.quoteDate') END AS quoteDate,
    CASE WHEN json_valid(value) THEN json_extract(value,'$.revision') END AS revision,
    CASE WHEN json_valid(value) THEN json_extract(value,'$.baseConfig') END AS baseConfig,
    CASE WHEN json_valid(value) THEN json_extract(value,'$.multiConfig') END AS multiConfig,
    CASE WHEN json_valid(value) THEN CASE WHEN json_extract(value,'$.classificationOnly') THEN COALESCE(json_extract(value,'$.classificationDraft.skuId'),json_extract(value,'$.skuIntent.skuId')) ELSE json_extract(value,'$.skuIntent.skuId') END END AS skuId,
    CASE WHEN json_valid(value) THEN json_extract(value,'$.classificationOnly') END AS classificationOnly,
    (SELECT json_group_array(DISTINCT COALESCE(json_extract(l.value,'$.config'),'')) FROM json_each(CASE WHEN json_valid(s.value) AND json_type(s.value,'$.lines')='array' THEN json_extract(s.value,'$.lines') ELSE '[]' END) l WHERE CASE WHEN json_valid(l.value) THEN json_extract(l.value,'$.included') END) AS configsJson,
    (SELECT COUNT(*) FROM json_each(CASE WHEN json_valid(s.value) AND json_type(s.value,'$.lines')='array' THEN json_extract(s.value,'$.lines') ELSE '[]' END) l WHERE CASE WHEN json_valid(l.value) THEN json_extract(l.value,'$.included') END) AS totalRows,
    (SELECT COUNT(*) FROM json_each(CASE WHEN json_valid(s.value) AND json_type(s.value,'$.lines')='array' THEN json_extract(s.value,'$.lines') ELSE '[]' END) l WHERE CASE WHEN json_valid(l.value) THEN json_extract(l.value,'$.included') AND COALESCE(json_extract(l.value,'$.module_name'),'') IN ('','待研发分模块') END) AS pendingModuleRows,
    CASE WHEN json_valid(value) THEN json_extract(value,'$.draftSummary.unconfirmedIssueRows') END AS unconfirmedIssueRows
    FROM settings s WHERE key LIKE ? ORDER BY s.rowid DESC`,[projectId===undefined?'quote_review_draft:%':`${quoteDraftKey(projectId)}%`]);
  const seen=new Set<string>();
  return rows.flatMap(row=>{
    const pid=Number(String(row.key).split(':')[1]);
    if(!Number.isSafeInteger(pid)||pid<=0||(projectId!==undefined&&pid!==projectId)||!row.hash||!row.revision||(skuId!==undefined&&Number(row.skuId)!==skuId))return [];
    const id=`${pid}:${row.hash}`;if(seen.has(id))return [];seen.add(id);
    return [{projectId:pid,hash:String(row.hash),fileName:String(row.fileName||'原报价'),supplier:String(row.supplier||''),batchId:Number(row.batchId)||0,savedAt:String(row.savedAt||''),quoteDate:String(row.quoteDate||''),configs:jsonObject(row.configsJson,[]) as string[],revision:String(row.revision),baseConfig:String(row.baseConfig||''),multiConfig:!!row.multiConfig,totalRows:Number(row.totalRows)||0,pendingModuleRows:Number(row.pendingModuleRows)||0,unconfirmedIssueRows:row.unconfirmedIssueRows==null?null:Number(row.unconfirmedIssueRows),classificationOnly:!!row.classificationOnly}];
  });
}
export async function listQuoteReviewDrafts(projectId:number) {
  const summaries=await getQuoteReviewDraftSummaries(projectId),active=(await (await getDb()).select<any[]>('SELECT value FROM settings WHERE key=?',[quoteDraftActiveKey(projectId)]))[0]?.value;
  summaries.sort((a,b)=>Number(b.hash===active)-Number(a.hash===active)||b.savedAt.localeCompare(a.savedAt));
  return Promise.all(summaries.map(row=>getQuoteReviewDraft(projectId,row.hash)));
}
export async function getQuoteReviewDraft(projectId:number,hash?:string) {
  validDraftProject(projectId);const d=await getDb();
  if(hash===undefined){const active=(await d.select<any[]>('SELECT value FROM settings WHERE key=?',[quoteDraftActiveKey(projectId)]))[0]?.value;const summaries=await getQuoteReviewDraftSummaries(projectId);hash=summaries.find(s=>s.hash===active)?.hash||summaries.sort((a,b)=>b.savedAt.localeCompare(a.savedAt))[0]?.hash;if(!hash)return null;}
  validDraftHash(hash);
  const rows=await d.select<any[]>('SELECT key,value FROM settings WHERE key IN (?,?)',[quoteDraftKey(projectId,hash),quoteDraftKey(projectId)]);
  const row=rows.find(r=>r.key===quoteDraftKey(projectId,hash))||rows.find(r=>jsonObject(r.value)?.book?.hash===hash);
  if(!row)return null;let draft:any;try{draft=JSON.parse(row.value);}catch{throw new Error('审核草稿记录损坏，请核对本机数据');}
  if(draft?.book?.hash!==hash||draft.projectId!==projectId)throw new Error('审核草稿原文件或项目标识不一致');return draft;
}
export async function clearQuoteReviewDraft(projectId:number,expectedRevision?:string,hash?:string) {
  const prior=await getQuoteReviewDraft(projectId,hash);if(!prior)return null;
  return saveQuoteReviewDraft(projectId,{book:null},expectedRevision??prior.revision,prior.book.hash);
}
export async function saveQuoteReviewDraft(projectId:number,draft:any,expectedRevision:string,hash?:string) {
  if(isDataLocked())throw new Error('请先登录再保存审核草稿');
  validDraftProject(projectId);if(draft?.book?.hash && hash && draft.book.hash!==hash)throw new Error('审核草稿不能覆盖另一原文件');
  const prior=await getQuoteReviewDraft(projectId,hash||draft?.book?.hash),sourceHash=validDraftHash(hash||draft?.book?.hash||prior?.book?.hash||'');
  const issues=draft.book?.sheets && Array.isArray(draft.lines)?importReviewIssues(draft.lines,draft.book.sheets):null;
  const reviewScope:ReviewLine[]=draft.skuIntent
    ? (draft.lines || []).filter((line:ReviewLine)=>line.config===draft.skuIntent.sourceConfig)
    : draft.lines;
  const draftSummary=issues?{unconfirmedIssueRows:reviewIssueRows(reviewScope,issues,!!(draft.applyBOM || draft.skuIntent)).pending.length}:undefined;
  const d=await getDb(),key=quoteDraftKey(projectId,sourceHash),revision=crypto.randomUUID(),next={...draft,projectId,revision,savedAt:localNow(),draftSummary};
  const value=JSON.stringify(next);if(value.length>60*1024*1024)throw new Error('审核草稿超过 60MB，请拆分文件');
  await d.execute('BEGIN');
  try {
    const current=await getQuoteReviewDraft(projectId,sourceHash);
    if((current?.revision||'')!==expectedRevision)throw new Error('草稿已由另一入口修改，请重新继续审核');
    if(draft.book){await d.execute('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)',[key,value]);await d.execute('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)',[quoteDraftActiveKey(projectId),sourceHash]);}
    else {await d.execute('DELETE FROM settings WHERE key=?',[key]);await d.execute('DELETE FROM settings WHERE key=? AND value=?',[quoteDraftActiveKey(projectId),sourceHash]);}
    const legacy=(await d.select<any[]>('SELECT value FROM settings WHERE key=?',[quoteDraftKey(projectId)]))[0];
    if(legacy && jsonObject(legacy.value)?.book?.hash===sourceHash)await d.execute('DELETE FROM settings WHERE key=?',[quoteDraftKey(projectId)]);
    await d.execute('COMMIT');if(typeof window!=='undefined')window.dispatchEvent(new CustomEvent('costhub-quote-review-updated',{detail:{projectId,hash:sourceHash}}));return next;
  }catch(e){await d.execute('ROLLBACK').catch(()=>{});throw e;}
}

/** 补模块只改变当前项目归属；不重导报价、不改价、不改历史原稿或共用器件。 */
export async function completeQuoteModules(projectId:number,batchId:number,hash:string,expectedBOM:string,assignments:{sheet:string;row:number;module:string}[],skuId?:number) {
  if(isDataLocked())throw new Error('请先登录再补充研发模块');
  const d=await getDb();
  const {invoke}=await import('@tauri-apps/api/core');await invoke('create_database_backup',{description:`研发模块续补前 · 项目 #${projectId} · 报价 #${batchId}`});
  await d.execute('BEGIN');
  try {
    const batch=(await d.select<any[]>('SELECT * FROM supplier_quote_batches WHERE id=? AND project_id=?',[batchId,projectId]))[0];
    if(!batch || batch.source_file_hash!==hash) throw new Error('补充清单与报价原稿不一致');
    const {getProjectBOMs}=await import('./projects');
    const boms=await getProjectBOMs(projectId);
    if(bomImportFingerprint(boms)!==expectedBOM) throw new Error('项目 BOM 已变化，请重新继续审核');
    const quoteRows=await d.select<any[]>('SELECT * FROM supplier_quote_lines WHERE batch_id=?',[batchId]);
    const sourceKey=`quote_sku_sources:${batchId}${skuId?`:${skuId}`:''}`;
    const sourceRow=(await d.select<any[]>('SELECT value FROM settings WHERE key=?',[sourceKey]))[0];
    if(sourceRow){
      const source=jsonObject(sourceRow.value,null);
      if(source?.version===2){
        if(source.projectId!==projectId||source.hash!==hash||!Array.isArray(source.targetRows)||!Array.isArray(source.lines))throw new Error('SKU 原稿对应记录损坏');
        const basis=await getSkuBomBasis(projectId,source.target?.skuId);
        if(!basis.sku || source.expectedBOM!==basis.expectedBOM || source.expectedSkus!==basis.expectedSku)throw new Error('SKU 已修改，研发续补不能覆盖其他修改；请重新核对当前配置');
        const seen=new Set<string>();let changed=0;
        for(const a of assignments){
          const key=`${a.sheet}:${a.row}`;if(!Number.isSafeInteger(a.row)||a.row<1||!a.module?.trim()||a.module===PENDING_MODULE||seen.has(key))throw new Error('补充模块标识无效或重复');seen.add(key);
          const matches=source.targetRows.filter((b:BomRow)=>b.source_sheet===a.sheet&&b.source_row===a.row);
          if(!matches.length)continue; // 其他配置的原行不属于此 SKU。
          if(matches.length!==1)throw new Error('研发原行对应多个 SKU 器件，未保存');
          const row=matches[0];if(row.module_name!==PENDING_MODULE)continue;
          row.module_name=a.module.trim();changed++;
          const quoted=quoteRows.filter(q=>{const pos=jsonObject(q.raw_json);return pos.sheet===a.sheet&&pos.row===a.row;});
          if(source.ownQuoteRows){if(quoted.length!==1)throw new Error('研发原行对应报价不唯一');await d.execute('UPDATE supplier_quote_lines SET module_name=?,canonical_key=?,relation_type=?,match_confidence=0 WHERE id=?',[row.module_name,makeTenderCanonicalKey(row.part_name,row.part_specs,row.part_model,row.module_name),'unmatched',quoted[0].id]);await d.execute("UPDATE quote_line_matches SET relation_type='unmatched',confidence=0,source='manual',remark='研发补模块后待核对比价关系' WHERE quote_line_id=?",[quoted[0].id]);}
          for(const line of source.lines)if(line.source_sheet===a.sheet&&line.source_row===a.row){line.module_name=row.module_name;line.acknowledged=true;}
        }
        if(changed){await applySkuBomInTransaction(d,{projectId,skuId:basis.sku.id,code:basis.sku.sku_code,name:basis.sku.sku_name || basis.sku.sku_code,boms:source.targetRows,expectedBOM:basis.expectedBOM,expectedSku:basis.expectedSku,source:{kind:'research',batchId,file:batch.source_file_name,hash,quoteDate:basis.sku.quote_date || '',supplier:basis.sku.supplier_name || ''}});source.expectedSkus=(await getSkuBomBasis(projectId,basis.sku.id)).expectedSku;await d.execute('UPDATE settings SET value=? WHERE key=?',[JSON.stringify(source),sourceKey]);}
        if(isDataLocked())throw new Error('登录状态已变化，未保存');await d.execute('COMMIT');return changed;
      }
      if(!source||source.version!==1||source.projectId!==projectId||source.hash!==hash||!Array.isArray(source.lines)||!Array.isArray(source.skuIds))throw new Error('SKU 原稿对应记录损坏，请核对原报价');
      const {getSkus,getAllSkuDiffs}=await import('./projects'),skus=(await getSkus(projectId)).filter(s=>source.skuIds.includes(s.id)),diffs=await getAllSkuDiffs(skus.map(s=>s.id));
      if(source.expectedBOM!==expectedBOM||skus.length!==source.skuIds.length||skuImportFingerprint(skus,diffs)!==source.expectedSkus)throw new Error('BOM 或 SKU 已人工修改，请先核对原稿对应关系，续补不能覆盖修改');
      const lines=source.lines as ReviewLine[],seen=new Set<string>(),changes:{sheet:string;row:number;before:string;after:string;config:string}[]=[];
      for(const a of assignments){
        const key=`${a.sheet}:${a.row}`;if(!a.module?.trim()||a.module===PENDING_MODULE||!Number.isSafeInteger(a.row)||a.row<1||seen.has(key))throw new Error('补充模块标识无效或重复');seen.add(key);
        const matched=lines.filter(l=>l.included&&l.source_sheet===a.sheet&&l.source_row===a.row);if(matched.length!==1)throw new Error('研发补充行无法唯一对应原稿配置');
        const line=matched[0];if(line.module_name!==PENDING_MODULE)continue;
        if(line.config===source.baseConfig){
          const affected=boms.filter(b=>{const id=jsonObject(b.custom_data);return id.quote_batch_id===batchId&&id.source_sheet===a.sheet&&id.source_row===a.row;});
          if(affected.length!==1||affected[0].module_name!==PENDING_MODULE||affected[0].part_name!==line.raw_name||(affected[0].part_model||'')!==(line.raw_model||'')||(affected[0].part_specs||'')!==(line.raw_specs||''))throw new Error('当前基准器件身份或模块已变化，不能沿用旧研发归属');
          await d.execute('UPDATE project_boms SET module_name=? WHERE id=?',[a.module.trim(),affected[0].id]);
          const quote=quoteRows.filter(q=>{const id=jsonObject(q.raw_json);return id.sheet===a.sheet&&id.row===a.row;});if(quote.length!==1)throw new Error('基准报价原行对应不唯一');
          await d.execute('UPDATE supplier_quote_lines SET module_name=?,canonical_key=?,relation_type=?,match_confidence=0 WHERE id=?',[a.module.trim(),makeTenderCanonicalKey(line.raw_name,line.raw_specs,line.raw_model,a.module),'unmatched',quote[0].id]);
          await d.execute("UPDATE quote_line_matches SET relation_type='unmatched',confidence=0,source='manual',remark='研发补模块后待核对比价关系' WHERE quote_line_id=?",[quote[0].id]);
        }
        changes.push({sheet:a.sheet,row:a.row,before:PENDING_MODULE,after:a.module.trim(),config:line.config||''});line.module_name=a.module.trim();line.module_origin='研发清单';line.acknowledged=true;
      }
      if(changes.length){
        const plans=planQuoteSkus(lines,source.baseConfig,true),currentBase=await getProjectBOMs(projectId),baseTotal=currentBase.reduce((sum,b)=>sum+b.part_cost*b.quantity,0);
        for(const sku of skus){const plan=plans.find(p=>p.code.trim().toLowerCase()===sku.sku_code.trim().toLowerCase());if(!plan)throw new Error('SKU 原稿配置已变化');await d.execute('DELETE FROM sku_diffs WHERE sku_id=?',[sku.id]);await writeQuoteSkuDiffs(d,sku.id,plan.diffs);const currentDiffs=(await getAllSkuDiffs([sku.id]))[sku.id]||[],check=calcSkuCost(currentBase,currentDiffs,baseTotal);if(check.issues.length||check.cost==null||Math.abs(check.cost-plan.total)>.000001)throw new Error('研发续补后的 SKU 成本发生变化，修改已回滚');}
        source.expectedBOM=bomImportFingerprint(currentBase);source.expectedSkus=skuImportFingerprint(skus,await getAllSkuDiffs(skus.map(s=>s.id)));
        await d.execute('UPDATE settings SET value=? WHERE key=?',[JSON.stringify(source),`quote_sku_sources:${batchId}`]);
        await recordTenderEventWithDb(d,projectId,'modules_completed',`研发模块补充 ${changes.length} 行（含 SKU）`,JSON.stringify({batchId,hash,changes}));
      }
      await d.execute('COMMIT');return changes.length;
    }
    const seen=new Set<string>(),changes:any[]=[];
    for(const a of assignments){
      const key=`${a.sheet}:${a.row}`;
      if(!a.module?.trim() || a.module===PENDING_MODULE || !Number.isSafeInteger(a.row) || seen.has(key)) throw new Error('补充模块标识无效或重复');
      seen.add(key);
      const matched=quoteRows.filter(q=>{const source=jsonObject(q.raw_json);return source.sheet===a.sheet && source.row===a.row;});
      if(matched.length!==1) throw new Error('补充行无法唯一对应原报价');
      const quote=matched[0];
      if(quote.module_name!==PENDING_MODULE) continue;
      const affected=boms.filter(b=>{const source=jsonObject(b.custom_data);return source.quote_batch_id===batchId && source.source_sheet===a.sheet && source.source_row===a.row;});
      if(affected.length>1 || affected.some(b=>b.part_name!==quote.raw_name || (b.part_model || '')!==(quote.raw_model || '') || (b.part_specs || '')!==(quote.raw_specs || ''))) throw new Error('当前器件身份已变化，不能沿用旧原行的研发归属');
      for(const b of affected){const linked=await d.select<any[]>('SELECT d.id FROM sku_diffs d JOIN project_skus s ON s.id=d.sku_id WHERE s.project_id=? AND d.part_name=? AND d.part_model=? AND d.module_name=?',[projectId,b.part_name,b.part_model || '',PENDING_MODULE]);if(linked.length)throw new Error('已有 SKU 差异引用待分模块，请先核对 SKU 对应关系后手工调整');}
      if(affected.some(b=>b.module_name!==PENDING_MODULE)) throw new Error('器件模块已人工修改，请刷新，补充不覆盖已分配模块');
      await d.execute('UPDATE supplier_quote_lines SET module_name=?,canonical_key=?,relation_type=?,match_confidence=0 WHERE id=?',[a.module.trim(),makeTenderCanonicalKey(quote.raw_name,quote.raw_specs,quote.raw_model,a.module),'unmatched',quote.id]);
      await d.execute("UPDATE quote_line_matches SET relation_type='unmatched',confidence=0,source='manual',remark='研发补模块后待核对比价关系' WHERE quote_line_id=?",[quote.id]);
      for(const b of affected) await d.execute('UPDATE project_boms SET module_name=? WHERE id=?',[a.module.trim(),b.id]);
      changes.push({sheet:a.sheet,row:a.row,before:quote.module_name,after:a.module.trim(),bomIds:affected.map(b=>b.id)});
    }
    if(changes.length) await recordTenderEventWithDb(d,projectId,'modules_completed',`研发模块补充 ${changes.length} 行`,JSON.stringify({batchId,hash,changes}));
    await d.execute('COMMIT');return changes.length;
  }catch(e){await d.execute('ROLLBACK').catch(()=>{});throw e;}
}

export function bomImportFingerprint(rows: any[]) {
  return fingerprintSpec({ rows: JSON.stringify(rows.map(r => [r.id,r.part_id,r.part_name,r.part_model,r.part_specs,r.module_name,r.quantity,r.part_cost,r.price_state,r.main_category,r.sub_category,r.cost_layer,r.remark,r.custom_data || '{}']).sort((a,b) => Number(a[0])-Number(b[0]))) });
}

export async function getQuoteImportReview(batchId: number, projectId: number, skuId?:number) {
  const row = (await (await getDb()).select<any[]>('SELECT r.*,b.source_file_name,b.source_file_hash,b.currency AS quote_currency FROM quote_import_reviews r JOIN supplier_quote_batches b ON b.id=r.batch_id WHERE r.batch_id=? AND r.project_id=?', [batchId, projectId]))[0];
  if (!row) throw new Error('该批次没有可读取的审核原稿');
  const targetId=skuId || jsonObject(row.review_json,{}).skuTarget?.skuId;
  if(skuId){const sku=(await (await getDb()).select<any[]>('SELECT project_id FROM project_skus WHERE id=?',[skuId]))[0];if(sku?.project_id!==projectId)throw new Error('SKU 不属于该项目');const selected=(await (await getDb()).select<any[]>('SELECT value FROM settings WHERE key=?',[`quote_sku_review:${batchId}:${skuId}`]))[0];if(selected)row.review_json=selected.value;}
  let currentModules=(await (await getDb()).select<any[]>('SELECT raw_json,module_name FROM supplier_quote_lines WHERE batch_id=?',[batchId])).map(l=>({source:jsonObject(l.raw_json),module:l.module_name}));
  const source=(await (await getDb()).select<any[]>('SELECT value FROM settings WHERE key=?',[`quote_sku_sources:${batchId}${targetId?`:${targetId}`:''}`]))[0];
  const meta=source?jsonObject(source.value,null):null;
  if(meta?.projectId===projectId && meta.version===2 && Array.isArray(meta.targetRows))currentModules=meta.targetRows.filter((b:BomRow)=>b.source_sheet&&b.source_row).map((b:BomRow)=>({source:{sheet:b.source_sheet,row:b.source_row},module:b.module_name}));
  else if(meta?.projectId===projectId && Array.isArray(meta.lines)) {
    for(const line of meta.lines) {
      if(line.included && !currentModules.some(module=>module.source.sheet===line.source_sheet && module.source.row===line.source_row)) {
        currentModules.push({source:{sheet:line.source_sheet,row:line.source_row},module:line.module_name});
      }
    }
  }
  const ids=targetId ? [targetId] : Array.isArray(meta?.skuIds) ? meta.skuIds : [];
  const configurations=ids.length?(await (await getDb()).select<{id:number;code:string}[]>('SELECT id,sku_code AS code FROM project_skus WHERE project_id=? ORDER BY id',[projectId])).filter(s=>ids.includes(s.id)):[];
  return {...row,currentModules,configurations};
}

/** 显式开启一轮报价；相同阶段也允许重新开轮，避免把第二次报价覆盖到上一轮。 */
export async function createTenderRound(projectId: number, stage = '摸底报价', name = '') {
  const d = await getDb();
  const baseline = await ensureSpecBaseline(d, projectId, text(stage) || '摸底报价');
  const latest = (await d.select<any[]>('SELECT round_no FROM tender_rounds WHERE project_id=? ORDER BY round_no DESC, id DESC LIMIT 1', [projectId]))[0];
  const roundNo = numberValue(latest?.round_no) + 1;
  const label = text(name) || text(stage) || '摸底报价';
  const result = await d.execute('INSERT INTO tender_rounds (project_id, round_no, name, stage, spec_baseline_id) VALUES (?,?,?,?,?)', [projectId, roundNo, label, text(stage) || '摸底报价', baseline.id]);
  await recordTenderEventWithDb(d, projectId, 'tender_round_created', `已手动创建第${roundNo}轮${label}`, JSON.stringify({ roundNo, stage, specBaselineId: baseline.id }));
  return { id: Number(result.lastInsertId), roundNo, name: label, stage: text(stage) || '摸底报价', specBaselineId: Number(baseline.id) };
}

function mapBatch(row: any): QuoteBatch {
  return { id: row.id, projectId: row.project_id, roundId: row.round_id, roundNo: row.round_no, roundName: row.round_name, supplierName: row.supplier_name, batchNo: row.batch_no, sourceFileName: row.source_file_name, sourceFileHash: row.source_file_hash, quotedAt: row.quoted_at, status: row.status, taxMode: row.tax_mode, pricingMode: row.pricing_mode, totalAmount: quoteNumber(row.total_amount), tax_rate: quoteNumber(row.tax_rate), freight_mode: row.freight_mode, freight_amount: quoteNumber(row.freight_amount), order_quantity: quoteNumber(row.order_quantity), valid_until: row.valid_until, lead_time: row.lead_time, terms_confirmed: row.terms_confirmed, currency: row.currency, tax_mode: row.tax_mode, pricing_mode: row.pricing_mode, createdAt: row.created_at, reviewSummary:jsonObject(row.review_summary_json,{}) };
}

export async function getTenderQuoteBatches(projectId: number): Promise<QuoteBatch[]> {
  const rows = await (await getDb()).select<any[]>(`SELECT b.*, r.round_no, r.name as round_name, r.id as round_id
    FROM supplier_quote_batches b JOIN tender_rounds r ON r.id=b.tender_round_id
    WHERE b.project_id=? ORDER BY b.id DESC`, [projectId]);
  const lineRows = await (await getDb()).select<any[]>('SELECT l.* FROM supplier_quote_lines l JOIN supplier_quote_batches b ON b.id=l.batch_id WHERE b.project_id=?', [projectId]);
  return rows.map(row => {
    const batch = mapBatch(row), prices = lineRows.filter(line => line.batch_id === batch.id).map(resolveQuotePrice);
    batch.priceComplete = prices.length > 0 && prices.every(price => price.priceState === 'confirmed');
    batch.totalAmount = batch.priceComplete ? prices.reduce((sum, price) => sum + price.lineTotal!, 0) : null;
    return batch;
  });
}

/** Lightweight source list; original workbook bytes are never loaded for a price comparison. */
export async function getQuoteComparisonHistory(projectId:number) {
  validDraftProject(projectId);
  const rows=await (await getDb()).select<any[]>(`SELECT b.*,
    CASE WHEN json_valid(r.review_json) THEN json_extract(r.review_json,'$.quotedDate') END AS quote_date,
    (SELECT json_group_array(DISTINCT COALESCE(json_extract(l.value,'$.config'),'')) FROM json_each(CASE WHEN json_valid(r.review_json) THEN json_extract(r.review_json,'$.reviewedRows') ELSE '[]' END) l WHERE CASE WHEN json_valid(l.value) THEN COALESCE(json_extract(l.value,'$.included'),1) ELSE 0 END) AS configs_json
    FROM supplier_quote_batches b JOIN quote_import_reviews r ON r.batch_id=b.id AND r.project_id=b.project_id
    WHERE b.project_id=? AND CASE WHEN json_valid(r.review_json) THEN json_extract(r.review_json,'$.confirmed') AND json_extract(r.review_json,'$.quantityBasisConfirmed') ELSE 0 END ORDER BY b.id DESC`,[projectId]);
  return rows.map(row=>({...mapBatch(row),quotedDate:String(row.quote_date||''),configs:jsonObject(row.configs_json,[]) as string[]}));
}
export async function getQuoteComparisonLines(projectId:number,batchId:number):Promise<ReviewLine[]> {
  validDraftProject(projectId);
  if(!Number.isSafeInteger(batchId)||batchId<=0)throw new Error('报价对照批次无效');
  const row=(await (await getDb()).select<any[]>("SELECT CASE WHEN json_valid(review_json) THEN json_extract(review_json,'$.reviewedRows') END AS lines FROM quote_import_reviews WHERE project_id=? AND batch_id=? AND CASE WHEN json_valid(review_json) THEN json_extract(review_json,'$.confirmed') AND json_extract(review_json,'$.quantityBasisConfirmed') ELSE 0 END",[projectId,batchId]))[0];
  if(!row)throw new Error('对照报价不存在或尚未完成人工审核');
  const lines=jsonObject(row.lines,null);if(!Array.isArray(lines))throw new Error('对照报价明细无效');return lines;
}

export async function verifiedBoardModules(projectId:number,hash:string,lines:ReviewLine[]) {
  if(!lines.some(row=>row.included && row.boardRef))return [];
  const d=await getDb();
  // ponytail: check the most recent reviews only when the input carries PCB identity; index confirmed placements if history grows.
  const records=await d.select<{batchId:number;review:string}[]>(`SELECT r.batch_id AS batchId,r.review_json AS review
    FROM quote_import_reviews r JOIN supplier_quote_batches b ON b.id=r.batch_id AND b.project_id=r.project_id
    WHERE r.project_id=? AND b.source_file_hash<>? ORDER BY r.batch_id DESC LIMIT 12`,[projectId,hash]);
  if(!records.length)return [];
  const events=await d.select<{detail:string}[]>(`SELECT detail FROM project_process_events
    WHERE project_id=? AND event_type='modules_completed' ORDER BY id`,[projectId]);
  const scoped=new Map<string,string>();
  for(const event of events){
    const {batchId,changes}=jsonObject(event.detail,{});
    if(Array.isArray(changes))for(const change of changes)if(change.after && records.some(r=>r.batchId===batchId))
      scoped.set(JSON.stringify([batchId,change.sheet,change.row]),change.after);
  }
  const confirmed:ReviewLine[]=[];
  for(const record of records){
    const original=jsonObject(record.review,{});
    if(!original.confirmed || !original.quantityBasisConfirmed || !Array.isArray(original.reviewedRows))continue;
    const boardKeys=new Map<string,string>();
    if(original.reviewedRows.some((row:ReviewLine)=>!row.boardRef) && Array.isArray(original.originalSheets) && Array.isArray(original.mappings)){
      for(const sheet of original.originalSheets){
        const mapping=original.mappings.find((map:{name:string})=>map.name===sheet.name)?.mapping;
        if(!mapping || !Array.isArray(sheet.rows))continue;
        for(const row of reviewSheet({...sheet,mapping} as ReviewSheet))if(row.boardRef)boardKeys.set(row.review_id,row.boardRef);
      }
    }
    for(const row of original.reviewedRows as ReviewLine[]){
      const boardRef=row.boardRef || boardKeys.get(row.review_id);
      if(!boardRef)continue;
      const module=scoped.get(JSON.stringify([record.batchId,row.source_sheet,row.source_row]));
      confirmed.push({...row,boardRef,...(module && (!row.module_name || row.module_name===PENDING_MODULE)?{module_name:module,module_origin:'研发清单',acknowledged:true}:{})});
    }
  }
  return boardModuleSuggestions(lines,confirmed);
}
export async function getPendingTenderQuoteTasks() {
  return (await getDb()).select<{batchId:number;projectId:number;code:string;supplier:string;config:string;needsTerms:number;needsPrices:number}[]>(`WITH configs AS (
    SELECT DISTINCT b.id AS batchId,b.project_id AS projectId,p.code,b.supplier_name AS supplier,
      COALESCE(CASE WHEN json_valid(c.value) THEN json_extract(c.value,'$.config') END,'') AS config,(COALESCE(b.terms_confirmed,0)=0 OR (COALESCE(b.valid_until,'')<>'' AND b.valid_until<strftime('%Y-%m-%d','now','localtime'))) AS needsTerms,
      (NOT EXISTS (SELECT 1 FROM supplier_quote_lines l WHERE l.batch_id=b.id) OR EXISTS (SELECT 1 FROM supplier_quote_lines l WHERE l.batch_id=b.id AND (COALESCE(l.price_state,'unknown')<>'confirmed' OR l.quantity IS NULL OR l.quantity<=0))) AS needsPrices
    FROM supplier_quote_batches b JOIN projects p ON p.id=b.project_id
    LEFT JOIN quote_import_reviews r ON r.batch_id=b.id AND r.project_id=b.project_id
    LEFT JOIN json_each(CASE WHEN json_valid(r.review_json) THEN json_extract(r.review_json,'$.reviewedRows') ELSE '[]' END) c ON CASE WHEN json_valid(c.value) THEN COALESCE(json_extract(c.value,'$.included'),1) ELSE c.value IS NULL END
    WHERE COALESCE(p.is_deleted,0)=0)
    SELECT * FROM configs q WHERE (needsTerms OR needsPrices) AND NOT EXISTS (SELECT 1 FROM configs n WHERE n.projectId=q.projectId AND n.supplier=q.supplier AND n.config=q.config AND n.batchId>q.batchId) ORDER BY batchId DESC LIMIT 36`);
}

function tenderOffer(raw: any, batch: QuoteBatch): TenderOffer {
  const price = resolveQuotePrice(raw);
  return {
    quoteLineId: Number(raw.id) || 0, batchId: batch.id, supplierName: batch.supplierName,
    unitPrice: price.unitPrice, lineTotal: price.lineTotal, quantity: price.quantity ?? 0, priceState: price.priceState,
    comparisonIssues: [...quoteTermsIssues(batch), ...(price.priceState === 'confirmed' ? [] : [price.priceState === 'unknown' ? '价格待补' : '价格或数量无效'])],
    terms: batch, relationType: (text(raw.relation_type) || 'unmatched') as MatchRelation, confidence: numberValue(raw.match_confidence),
    roundNo: batch.roundNo, quotedAt: batch.quotedAt, sourceFileName: batch.sourceFileName,
    rawModel: text(raw.raw_model), rawSpecs: text(raw.raw_specs), remark: text(raw.remark), material: raw.material,
  };
}

function withTenderDifference(row: TenderMatrixRow) {
  const comparable = Object.values(row.offers).filter(isComparableTenderOffer);
  if (comparable.length >= (row.alignment ? 2 : 1)) {
    const low = comparable.reduce((best, item) => item.lineTotal! < best.lineTotal! ? item : best);
    row.comparableLow = { unitPrice: low.unitPrice!, lineTotal: low.lineTotal!, supplierName: low.supplierName, quoteLineId: low.quoteLineId };
    row.opportunity = Math.max(0, Math.max(...comparable.map(item => item.lineTotal!)) - low.lineTotal!);
  }
  return row;
}

export function buildTenderMatrix(rows: any[], batches: QuoteBatch[]): TenderMatrixRow[] {
  const byBatch = new Map(batches.map(batch => [batch.id, batch]));
  const groups = new Map<string, TenderMatrixRow>();
  for (const raw of rows) {
    const batch = byBatch.get(raw.batch_id);
    if (!batch) continue;
    const offer = tenderOffer(raw, batch);
    const material = offer.material;
    // Recompute from preserved fields. Older keys stripped decimal points.
    const key = JSON.stringify([makeTenderCanonicalKey(raw.raw_name, raw.raw_specs, raw.raw_model, raw.module_name),
      materialText(material?.manufacturer), materialText(material?.companyPart), tenderUnit(material?.unit || ''), quoteTermsKey(batch), offer.quantity]);
    const existing = groups.get(key) || { key, moduleName: text(raw.module_name), materialName: text(raw.raw_name), model: text(raw.raw_model), specs: text(raw.raw_specs), quantity: offer.quantity, conditionSummary: quoteTermsLabel(batch), offers: Object.create(null) as Record<string, TenderOffer>, opportunity: 0 };
    const prior = existing.offers[offer.supplierName];
    if (!prior) existing.offers[offer.supplierName] = offer;
    else {
      const sourceOffers = [...(prior.sourceOffers || [prior]), offer];
      existing.offers[offer.supplierName] = { ...prior, sourceOffers, duplicateCount: sourceOffers.length, comparisonIssues: [...new Set([...prior.comparisonIssues, ...offer.comparisonIssues, '同物料多行，请核对拆分数量'])] };
    }
    groups.set(key, existing);
  }
  return Array.from(groups.values()).map(withTenderDifference);
}

export function isComparableTenderOffer(offer: TenderOffer) {
  return offer.priceState === 'confirmed' && Array.isArray(offer.comparisonIssues) && !offer.comparisonIssues.length && (offer.relationType === 'exact' || offer.relationType === 'equivalent');
}

type AlignedMembers = ReturnType<ReturnType<typeof tenderAlignmentResolver>>;

function alignedTenderRow(key: string, label: string, alignment: NonNullable<TenderMatrixRow['alignment']>, members: AlignedMembers, byId: Map<string, TenderOffer>) {
  const source = members[0].rows[0];
  const isModule = alignment.kind === 'module';
  const offers = members.map(member => {
    const originals = member.rows.map(row => byId.get(row.id)!);
    const offer = originals[0];
    const total = originals.every(line => line.priceState === 'confirmed') ? originals.reduce((sum, line) => sum + line.lineTotal!, 0) : null;
    const combined = isModule ? {
      quoteLineId: 0, material: undefined, quantity: 1, unitPrice: Number.isFinite(total) ? total : null,
      lineTotal: Number.isFinite(total) ? total : null, priceState: (Number.isFinite(total) ? 'confirmed' : 'unknown') as QuotePriceState,
      sourceOffers: originals, comparisonIssues: [...new Set(originals.flatMap(line => line.comparisonIssues))],
    } : {};
    const relationType = alignment.kind === 'exact' ? 'exact' : 'equivalent';
    return { ...offer, ...combined, relationType: relationType as MatchRelation, comparisonIssues: [...(combined.comparisonIssues ?? offer.comparisonIssues)] };
  });
  const commercial = new Set(offers.map(offer => quoteTermsKey(offer.terms))).size > 1;
  const quantities = new Set(offers.map(offer => offer.quantity)).size > 1;
  const units = new Set(members.map(member => tenderUnit(member.rows[0].unit)));
  for (const offer of offers) {
    if (commercial) offer.comparisonIssues.push('币种、税运、批量或交期不同');
    if (quantities || (!isModule && units.size > 1)) offer.comparisonIssues.push('用量或计价单位不同');
    if (!isModule && units.has('')) offer.comparisonIssues.push('原表计价单位待补');
  }
  return withTenderDifference({
    key, materialName: label || source.name, moduleName: source.module, model: isModule ? '' : source.model,
    specs: isModule ? '已确认模块范围 · 单台合计' : source.specs, quantity: isModule ? 1 : source.quantity ?? 0,
    conditionSummary: commercial ? '报价口径不同' : quoteTermsLabel(offers[0].terms), offers: Object.fromEntries(offers.map(offer => [offer.supplierName, offer])),
    opportunity: 0, alignment,
  });
}

type ComparisonSource = { batch: QuoteBatch; config: string; key: string; price: number | null; rows: any[] };
type StoredAlignments = { revision: string; rules: TenderAlignment[] };
const alignmentSetting = (projectId: number, config: string) => 'tender_alignment:' + projectId + ':' + encodeURIComponent(materialText(config));

async function readTenderAlignments(projectId: number, config: string): Promise<StoredAlignments> {
  const d = await getDb();
  const [record] = await d.select<{value:string}[]>('SELECT value FROM settings WHERE key=?', [alignmentSetting(projectId, config)]);
  if (!record) return { revision: '', rules: [] };
  const value = jsonObject(record.value, null);
  if (!value || typeof value.revision !== 'string' || !Array.isArray(value.rules) || value.rules.some((rule: TenderAlignment) =>
    !rule?.id || !['exact', 'equivalent', 'module'].includes(rule.kind) || !Array.isArray(rule.members) || rule.members.length < 2
    || rule.members.some(member => !member.supplier || !Array.isArray(member.rows) || !member.rows.length || member.rows.some(row => !row.id || !row.signature)))) {
    throw new Error('报价物料对应记录无法读取，请检查数据恢复点');
  }
  return value;
}

function comparisonMaterial(row: any, batch: QuoteBatch, config: string, reviewed?: ReviewLine): TenderMaterial {
  const raw = jsonObject(row.raw_json);
  const sheet = text(reviewed?.source_sheet || row.source_sheet || raw.sheet);
  const sourceRow = Number(reviewed?.source_row || row.source_row || raw.row) || 0;
  const id = row.id > 0 ? 'line:' + row.id : 'workbook:' + JSON.stringify([batch.id, sheet, sourceRow]);
  const price = resolveQuotePrice(row);
  return {
    id, batchId: batch.id, lineId: Number(row.id) || 0, supplier: batch.supplierName, file: batch.sourceFileName, sheet, row: sourceRow, config,
    name: text(row.raw_name), model: text(row.raw_model), specs: text(row.raw_specs), module: text(row.module_name),
    manufacturer: text(reviewed?.manufacturer || row.manufacturer || raw.manufacturer),
    companyPart: text(reviewed?.company_part || row.company_part || raw.company_part),
    supplierPart: text(reviewed?.supplier_part || row.supplier_part || raw.supplier_part),
    unit: text(reviewed?.unit || row.unit || raw.unit), quantity: price.quantity, total: price.lineTotal, unitPrice: price.unitPrice, priceState: price.priceState,
  };
}

/** The persisted quote rows hold the base configuration. Other configurations are read from their reviewed workbook rows. */
async function loadTenderComparisonSources(batches: QuoteBatch[], baseConfig: string): Promise<ComparisonSource[]> {
  if (!batches.length) return [];
  const d = await getDb();
  const ids = batches.map(batch => batch.id);
  const placeholders = ids.map(() => '?').join(',');
  const [physicalRows, reviews] = await Promise.all([
    d.select<any[]>(`SELECT l.*, (SELECT m.relation_type FROM quote_line_matches m WHERE m.quote_line_id=l.id ORDER BY m.id DESC LIMIT 1) AS last_relation,
      (SELECT m.source FROM quote_line_matches m WHERE m.quote_line_id=l.id ORDER BY m.id DESC LIMIT 1) AS last_source
      FROM supplier_quote_lines l WHERE l.batch_id IN (${placeholders}) ORDER BY l.id`, ids),
    d.select<any[]>(`SELECT batch_id, json_extract(review_json,'$.reviewedRows') AS rows, json_extract(review_json,'$.baseConfig') AS base_config,
      json_extract(review_json,'$.skuTarget.sourceConfig') AS target_config, json_extract(review_json,'$.configPrices') AS prices,
      json_extract(review_json,'$.machineTotal') AS machine_total
      FROM quote_import_reviews WHERE project_id=? AND batch_id IN (${placeholders}) AND json_valid(review_json)`, [batches[0].projectId, ...ids]),
  ]);
  return batches.flatMap(batch => {
    const physical = physicalRows.filter(row => row.batch_id === batch.id);
    const review = reviews.find(item => item.batch_id === batch.id);
    const reviewRows = jsonObject(review?.rows, []) as ReviewLine[];
    const included = Array.isArray(reviewRows) ? reviewRows.filter(row => row.included !== false && text(row.raw_name)) : [];
    const sourceKey = (sheet: string, row: number) => JSON.stringify([sheet, row]);
    const byOrigin = new Map(included.map(row => [sourceKey(row.source_sheet, row.source_row), row]));
    const matched = physical.map(line => {
      const raw = jsonObject(line.raw_json);
      return { line, reviewLine: byOrigin.get(sourceKey(raw.sheet, Number(raw.row))) };
    });
    const primary = text(review?.target_config || review?.base_config || batch.reviewSummary?.baseConfig
      || matched.find(item => text(item.reviewLine?.config))?.reviewLine?.config
      || included.find(line => text(line.config))?.config || baseConfig) || '基础配置';
    const configRows = new Map<string, any[]>([[primary, []]]);
    const put = (config: string, row: any) => {
      const rows = configRows.get(config) || [];
      rows.push(row);
      configRows.set(config, rows);
    };
    const represented = new Set<ReviewLine>();
    for (const { line, reviewLine } of matched) {
      if (reviewLine) represented.add(reviewLine);
      const config = text(reviewLine?.config) || primary;
      // Old automatic matches used a lossy key and sometimes another project.
      const relation = line.last_source === 'user' ? line.last_relation : 'unmatched';
      put(config, { ...line, relation_type: relation, material: comparisonMaterial(line, batch, config, reviewLine) });
    }
    for (const line of included) {
      const config = text(line.config) || primary;
      if (represented.has(line) || config === primary || !line.source_sheet || line.source_row <= 0) continue;
      put(config, { ...line, batch_id: batch.id, relation_type: 'unmatched', material: comparisonMaterial(line, batch, config, line) });
    }
    const prices = jsonObject(review?.prices, {}) as Record<string, number>;
    return [...configRows].filter(([, rows]) => rows.length).map(([config, rows]) => {
      const explicit = quoteNumber(prices[config]) ?? (config === primary ? quoteNumber(review?.machine_total) : null);
      const total = rows.reduce((sum, row) => sum + (row.material.total ?? 0), 0);
      const price = explicit ?? (rows.every(row => row.material.total !== null) && Number.isFinite(total) ? total : null);
      return { batch, config, key: materialText(config), rows, price };
    });
  });
}

export async function getTenderComparison(projectId: number, requestedConfig?: string, batchId?: number, existingBatches?: QuoteBatch[]) {
  if (batchId!==undefined && (!Number.isSafeInteger(batchId) || batchId<=0)) throw new Error('报价核对批次无效');
  const d = await getDb();
  const [project] = await d.select<{base_config:string; round_id:number | null}[]>(`SELECT p.base_config,
    (SELECT r.id FROM tender_rounds r WHERE r.project_id=p.id ORDER BY r.id DESC LIMIT 1) AS round_id
    FROM projects p WHERE p.id=?`, [projectId]);
  const batches = existingBatches ?? await getTenderQuoteBatches(projectId);
  const candidates = batchId === undefined
    ? batches.filter(batch => batch.roundId === project?.round_id && batch.reviewSummary?.scope !== 'modules')
    : batches.filter(batch => batch.id === batchId);
  if (batchId !== undefined && !candidates.length) throw new Error('指定报价批次不存在于本项目');
  const sources = await loadTenderComparisonSources(candidates, project?.base_config || '');
  const configs = [...new Map(sources.map(scope => [scope.key, scope.config])).values()];
  const preferred = batchId === undefined ? requestedConfig || project?.base_config : configs[0];
  const config = configs.find(option => materialText(option) === materialText(preferred)) || requestedConfig || configs[0] || '基础配置';
  const selected = new Map<string, ComparisonSource>();
  for (const source of sources) if (source.key === materialText(config) && !selected.has(source.batch.supplierName)) selected.set(source.batch.supplierName, source);
  const scopes = [...selected.values()];
  const rows = scopes.flatMap(scope => scope.rows);
  const materials = rows.map(row => row.material as TenderMaterial);
  const byId = new Map(rows.map(row => [row.material.id, tenderOffer(row, selected.get(row.material.supplier)!.batch)]));
  const stored = batchId === undefined ? await readTenderAlignments(projectId, config) : { revision: '', rules: [] };
  const resolve = tenderAlignmentResolver(materials);
  const used = new Set<string>();
  const aligned: TenderMatrixRow[] = [];
  const append = (key: string, label: string, relation: NonNullable<TenderMatrixRow['alignment']>, members: AlignedMembers) => {
    const match = members.flatMap(member => member.rows);
    if (members.length < 2 || match.some(row => used.has(row.id))) return;
    aligned.push(alignedTenderRow(key, label, relation, members, byId));
    for (const row of match) used.add(row.id);
  };
  const savedGroups = stored.rules.map(rule => ({ rule, members: resolve(rule) })).filter(group => group.members.length >= 2);
  const claims = new Map<string, number>();
  for (const { members } of savedGroups) for (const row of members.flatMap(member => member.rows)) {
    claims.set(row.id, (claims.get(row.id) ?? 0) + 1);
  }
  for (const { rule, members } of savedGroups) {
    if (members.every(member => member.rows.every(row => claims.get(row.id) === 1))) append('aligned:' + rule.id, rule.label, rule, members);
  }
  if (batchId === undefined) {
    const strongGroups = new Map<string, TenderMaterial[]>();
    for (const material of materials) {
      if (used.has(material.id) || ['incomparable', 'reference'].includes(byId.get(material.id)!.relationType)) continue;
      const key = strongMaterialKey(material);
      if (key) strongGroups.set(key, [...(strongGroups.get(key) || []), material]);
    }
    for (const [key, matches] of strongGroups) {
      if (matches.length < 2 || new Set(matches.map(row => row.supplier)).size !== matches.length
        || matches.some((row, index) => matches.slice(index + 1).some(other => !strongMaterialAgreement(row, other)))) continue;
      append('automatic:' + key, matches[0].name, { kind: 'exact', note: '我方料号或制造商与完整型号一致' }, matches.map(row => ({ supplier: row.supplier, rows: [row] })));
    }
  }
  const ordinary = buildTenderMatrix(rows.filter(row => !used.has(row.material.id)), scopes.map(scope => scope.batch));
  return {
    projectId, config, configs, roundId: batchId === undefined ? project?.round_id ?? 0 : candidates[0].roundId, materials, matchedIds: [...used],
    revision: stored.revision, rules: stored.rules, matrix: [...aligned, ...ordinary],
    suppliers: scopes.map(scope => ({ name: scope.batch.supplierName, batchId: scope.batch.id, price: scope.price, currency: scope.batch.currency })),
  };
}

export async function getTenderMatrix(projectId: number, batchId?:number) {
  return (await getTenderComparison(projectId, undefined, batchId)).matrix;
}

type AlignmentEdit =
  | { remove: string }
  | { kind: TenderAlignmentKind; label: string; note: string; roundId: number; selection: [string[], string[]]; bases: Record<string,string> };

export async function saveTenderAlignment(projectId: number, config: string, expectedRevision: string, edit: AlignmentEdit) {
  if (isDataLocked()) throw new Error('请先登录后保存');
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('create_database_backup', { description: '报价物料对应保存前 · 项目 #' + projectId });
  const d = await getDb();
  await d.execute('BEGIN IMMEDIATE');
  try {
    const current = await getTenderComparison(projectId, config);
    if (current.revision !== expectedRevision) throw new Error('对应关系已变化，请刷新后重新核对');
    let old: TenderAlignment | undefined;
    let replacement: TenderAlignment | undefined;
    if ('remove' in edit) {
      old = current.rules.find(rule => rule.id === edit.remove);
      if (!old) throw new Error('该对应关系已撤销');
    } else {
      if (!['exact', 'equivalent', 'module'].includes(edit.kind) || current.roundId !== edit.roundId) throw new Error('报价轮次或对应类型已变化，请重新核对');
      const lookup = new Map(current.materials.map(row => [row.id, row]));
      const ids = edit.selection.flat();
      if (edit.selection.length !== 2 || ids.length < 2 || ids.length > 200 || new Set(ids).size !== ids.length
        || edit.selection.some(ids => !ids.length || ids.length > (edit.kind === 'module' ? 100 : 1))) throw new Error('请选择两家供应商的真实原行。同一器件时每家选一行');
      const selected = edit.selection.map(ids => ids.map(id => {
        const row = lookup.get(id);
        if (!row || tenderMaterialBasis(row) !== edit.bases[id]) throw new Error('原报价行、规格或金额已变化，请重新确认');
        return row;
      }));
      const [left, right] = selected;
      if (left[0].supplier === right[0].supplier || selected.some(rows => rows.some(row => row.supplier !== rows[0].supplier))) throw new Error('请分别选择两家供应商的报价行');
      if (edit.kind === 'exact' && materialSpecConflicts(left[0], right[0]).length) throw new Error('关键规格或制造商／型号冲突，请使用已核实的替代料关系');
      const note = text(edit.note);
      const label = text(edit.label) || left[0].name.slice(0, 160);
      if (label.length > 160 || note.length > 500 || (edit.kind !== 'exact' && !note)) throw new Error('请填写模块覆盖范围或替代料的确认依据');
      const members = selected.map(rows => ({ supplier: rows[0].supplier, rows: rows.map(row => ({ id: row.id, signature: materialSignature(row, edit.kind) })) }));
      const resolve = tenderAlignmentResolver(current.materials);
      const overlaps = current.rules.filter(rule => rule.members.some(member => member.rows.some(ref => ids.includes(ref.id)))
        || resolve(rule).some(member => member.rows.some(row => ids.includes(row.id))));
      if (overlaps.length > 1 || (overlaps[0] && overlaps[0].kind !== edit.kind)) throw new Error('选中原行已有其他对应，请先撤销旧对应后重新确认');
      old = overlaps[0];
      replacement = { id: old?.id ?? crypto.randomUUID(), kind: edit.kind, label, note, members: [...(old?.members || []).filter(member => !members.some(next => next.supplier === member.supplier)), ...members] };
      const resolved = resolve(replacement).flatMap(member => member.rows);
      if (edit.kind === 'exact' && resolved.some((row, i) => resolved.slice(i + 1).some(other => materialSpecConflicts(row, other).length))) throw new Error('新供应商与已确认供应商的规格冲突，请核对原有对应');
    }
    const rules = current.rules.filter(rule => rule.id !== old?.id);
    if (replacement) rules.push(replacement);
    const stored = JSON.stringify({ revision: crypto.randomUUID(), rules });
    const key = alignmentSetting(projectId, current.config);
    await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', [key, stored]);
    await logDataChange({ entityType: 'project', entityId: projectId, projectId, fieldKey: 'tender_alignment', fieldLabel: '报价物料对应 · ' + current.config,
      oldValue: JSON.stringify(old || null), newValue: JSON.stringify(replacement || null), source: 'tender_alignment' });
    await recordTenderEventWithDb(d, projectId, 'quote_match_confirmed', (replacement ? '确认物料对应 · ' : '撤销物料对应 · ') + (replacement || old)!.label, JSON.stringify({ config: current.config, before: old, after: replacement }));
    const [readback] = await d.select<{value:string}[]>('SELECT value FROM settings WHERE key=?', [key]);
    if (readback?.value !== stored) throw new Error('报价物料对应读回不一致，本次未保存');
    if (isDataLocked()) throw new Error('登录状态已变化，本次未保存');
    await d.execute('COMMIT');
  } catch (error) {
    await d.execute('ROLLBACK').catch(() => {});
    throw error;
  }
}

export async function updateTenderLineMatch(lineId: number, relation: MatchRelation, confidence = 0, remark = '') {
  const d = await getDb();
  const line = (await d.select<any[]>('SELECT id, batch_id FROM supplier_quote_lines WHERE id=?', [lineId]))[0];
  if (!line) throw new Error('报价行不存在');
  await d.execute('UPDATE supplier_quote_lines SET relation_type=?, match_confidence=? WHERE id=?', [relation, confidence, lineId]);
  await d.execute('INSERT INTO quote_line_matches (quote_line_id, relation_type, confidence, source, remark) VALUES (?,?,?,?,?)', [lineId, relation, confidence, 'user', remark]);
  const batch = (await d.select<any[]>('SELECT project_id FROM supplier_quote_batches WHERE id=?', [line.batch_id]))[0];
  if (batch) await recordTenderEventWithDb(d, batch.project_id, 'quote_match_confirmed', `报价行已标记为${relation}`, JSON.stringify({ lineId, relation, confidence, remark }));
}

export async function getTenderOverview(projectId: number, scoped?: Awaited<ReturnType<typeof getTenderComparison>>): Promise<TenderOverview> {
  const d = await getDb();
  const specRow = (await d.select<any[]>('SELECT * FROM project_spec_baselines WHERE project_id=? ORDER BY id DESC LIMIT 1', [projectId]))[0];
  const roundRow = (await d.select<any[]>('SELECT * FROM tender_rounds WHERE project_id=? ORDER BY id DESC LIMIT 1', [projectId]))[0];
  const batches = await getTenderQuoteBatches(projectId);
  const comparison = scoped?.projectId === projectId ? scoped : await getTenderComparison(projectId, undefined, undefined, batches);
  const { matrix } = comparison;
  const offers = matrix.flatMap(row => Object.values(row.offers));
  const comparableCount = offers.filter(isComparableTenderOffer).length;
  const referenceCount = offers.filter(offer => offer.relationType === 'reference').length;
  const unmatchedCount = offers.filter(offer => offer.relationType === 'unmatched' || offer.comparisonIssues.length).length;
  const sameTerms = new Set(offers.map(offer => quoteTermsKey(offer.terms))).size <= 1;
  const supplierNames = new Set(offers.map(offer => offer.supplierName));
  const complete = matrix.length > 0 && sameTerms && offers.every(offer => !(offer.terms.freight_mode === 'excluded' && (offer.terms.freight_amount ?? 0) > 0)) && matrix.every(row => !!row.comparableLow && Object.keys(row.offers).length === supplierNames.size && Object.values(row.offers).every(isComparableTenderOffer));
  const theoreticalLow = complete ? matrix.reduce((sum, row) => sum + row.comparableLow!.lineTotal, 0) : null;
  const fullQuotes = comparison.suppliers.flatMap(supplier => {
    const batch = batches.find(batch => batch.id === supplier.batchId);
    if (!batch || supplier.price == null || supplier.price < 0 || !matrix.every(row => row.offers[supplier.name] && isComparableTenderOffer(row.offers[supplier.name]))) return [];
    return [supplier.price + (batch.freight_mode === 'excluded' ? batch.freight_amount ?? 0 : 0)];
  });
  const bestFullQuote = sameTerms && fullQuotes.length ? Math.min(...fullQuotes) : null;
  const opportunity = new Set(offers.map(offer => offer.terms.currency)).size <= 1 ? matrix.reduce((sum, row) => sum + row.opportunity, 0) : null;
  const roundRows = await d.select<any[]>('SELECT id, round_no, name, stage, spec_baseline_id FROM tender_rounds WHERE project_id=? ORDER BY round_no, id', [projectId]);
  const allLines = await d.select<any[]>(`SELECT l.raw_name, l.raw_model, l.raw_specs, l.module_name, l.quantity, l.unit_price, l.line_total, l.price_state, b.supplier_name, b.tender_round_id
    FROM supplier_quote_lines l JOIN supplier_quote_batches b ON b.id=l.batch_id WHERE b.project_id=?`, [projectId]);
  const rounds = roundRows.map((round, index) => {
    const roundBatches = batches.filter(batch => batch.roundId === round.id);
    const roundLines = allLines.filter(line => Number(line.tender_round_id) === Number(round.id));
    const diff = { added: 0, removed: 0, priceChanged: 0, quantityChanged: 0, specChanged: 0 };
    if (index > 0) {
      const previousLines = allLines.filter(line => Number(line.tender_round_id) === Number(roundRows[index - 1].id));
      const roundLineKey = (line: any) => JSON.stringify([line.supplier_name, makeTenderCanonicalKey(line.raw_name, line.raw_specs, line.raw_model, line.module_name)]);
      const before = new Map<string, any[]>();
      const after = new Map<string, any[]>();
      for (const [rows, groups] of [[previousLines, before], [roundLines, after]] as const) for (const line of rows) {
        const key = roundLineKey(line);
        groups.set(key, [...(groups.get(key) || []), line]);
      }
      for (const [key, lines] of after) {
        const oldRows = before.get(key) || [];
        diff.added += Math.max(0, lines.length - oldRows.length);
        if (lines.length !== 1 || oldRows.length !== 1) continue;
        const [line] = lines;
        const [old] = oldRows;
        if (resolveQuotePrice(line).priceState === 'confirmed' && resolveQuotePrice(old).priceState === 'confirmed' && Math.abs(numberValue(line.unit_price) - numberValue(old.unit_price)) > 0.000001) diff.priceChanged += 1;
        if (Math.abs(numberValue(line.quantity, 1) - numberValue(old.quantity, 1)) > 0.000001) diff.quantityChanged += 1;
        if (text(line.raw_model) !== text(old.raw_model) || text(line.raw_specs) !== text(old.raw_specs)) diff.specChanged += 1;
      }
      diff.removed = [...before].reduce((sum, [key, lines]) => sum + Math.max(0, lines.length - (after.get(key)?.length || 0)), 0);
    }
    return { id: Number(round.id), roundNo: numberValue(round.round_no), name: text(round.name), stage: text(round.stage), specBaselineId: Number(round.spec_baseline_id), batchCount: roundBatches.length, supplierCount: new Set(roundBatches.map(batch => batch.supplierName)).size, lineCount: roundLines.length, totalAmount: roundBatches.reduce((sum, batch) => sum + (batch.totalAmount ?? 0), 0), diff };
  });
  const events = await d.select<any[]>('SELECT id, event_type, summary, detail, actor, created_at FROM project_process_events WHERE project_id=? ORDER BY id DESC LIMIT 30', [projectId]);
  return {
    currentSpec: specRow ? { id: specRow.id, versionNo: specRow.version_no, fingerprint: specRow.fingerprint, changedFields: jsonObject(specRow.changed_fields_json, []), createdAt: specRow.created_at, spec: jsonObject(specRow.spec_json, {}) } : undefined,
    currentRound: roundRow ? { id: roundRow.id, roundNo: roundRow.round_no, name: roundRow.name, stage: roundRow.stage, specBaselineId: roundRow.spec_baseline_id, createdAt: roundRow.created_at } : undefined,
    batches, summary: { supplierCount: comparison.suppliers.length, lineCount: offers.length, comparableCount, referenceCount, unmatchedCount, comparableCoverage: offers.length ? comparableCount / offers.length : 0, theoreticalLow, bestFullQuote, opportunity }, rounds,
    events: events.map(row => ({ id: row.id, eventType: row.event_type, summary: row.summary, detail: row.detail, actor: row.actor, createdAt: row.created_at })),
  };
}

export async function saveNegotiationItems(projectId: number, items: NegotiationItemInput[]) {
  const d = await getDb();
  let saved = 0;
  for (const item of items || []) {
    if (!text(item.materialName)) continue;
    const quoteLineId = numberValue(item.quoteLineId, 0) || null;
    const existing = (await d.select<any[]>('SELECT id FROM negotiation_items WHERE project_id=? AND quote_line_id IS ? AND target_supplier=? AND material_name=? AND module_name=? LIMIT 1', [projectId, quoteLineId, text(item.targetSupplier), text(item.materialName), text(item.moduleName)]))[0];
    const values = [projectId, quoteLineId, text(item.moduleName), text(item.materialName), text(item.specs), text(item.benchmarkSupplier), numberValue(item.benchmarkPrice), text(item.targetSupplier), numberValue(item.targetPrice), numberValue(item.currentPrice), text(item.note)];
    if (existing) {
      await d.execute('UPDATE negotiation_items SET module_name=?, material_name=?, specs=?, benchmark_supplier=?, benchmark_price=?, target_price=?, current_price=?, note=?, updated_at=datetime(\'now\',\'localtime\') WHERE id=?', [values[2], values[3], values[4], values[5], values[6], values[8], values[9], values[10], existing.id]);
    } else {
      await d.execute('INSERT INTO negotiation_items (project_id, quote_line_id, module_name, material_name, specs, benchmark_supplier, benchmark_price, target_supplier, target_price, current_price, note) VALUES (?,?,?,?,?,?,?,?,?,?,?)', values);
    }
    await d.execute(`INSERT OR IGNORE INTO project_measures (project_id, main_category, measure, status, remark, forecast_saving, negotiation_item_id)
      SELECT project_id, module_name, material_name || ' · ' || CASE WHEN target_supplier='' THEN '待指定供应商' ELSE target_supplier END || ' 谈价', '待执行', note, 0, id
      FROM negotiation_items WHERE project_id=? AND (quote_line_id IS ? OR (quote_line_id IS NULL AND material_name=?)) AND target_supplier=?`, [projectId, quoteLineId, text(item.materialName), text(item.targetSupplier)]);
    saved += 1;
  }
  if (saved) await recordTenderEventWithDb(d, projectId, 'negotiation_items_created', `已沉淀${saved}条议价清单`, JSON.stringify({ saved }));
  return saved;
}

export async function getNegotiationItems(projectId: number): Promise<NegotiationItem[]> {
  const rows = await (await getDb()).select<any[]>('SELECT n.*, m.id as measure_id, m.status as measure_status FROM negotiation_items n LEFT JOIN project_measures m ON m.negotiation_item_id=n.id WHERE n.project_id=? ORDER BY n.id DESC', [projectId]);
  return rows.map(row => ({ id: row.id, projectId: row.project_id, quoteLineId: row.quote_line_id || undefined, moduleName: row.module_name, materialName: row.material_name, specs: row.specs, benchmarkSupplier: row.benchmark_supplier, benchmarkPrice: numberValue(row.benchmark_price), targetSupplier: row.target_supplier, targetPrice: numberValue(row.target_price), currentPrice: numberValue(row.current_price), status: row.measure_id ? ({ '待执行': 'draft', '执行中': 'sent', '已完成': 'agreed', '已实现': 'agreed', '已取消': 'closed', '未实现': 'closed', '放弃': 'closed' } as Record<string,string>)[row.measure_status] || 'draft' : row.status, measureId: row.measure_id, note: row.note, createdAt: row.created_at, updatedAt: row.updated_at }));
}

export async function updateNegotiationItemStatus(id: number, status: 'draft' | 'sent' | 'agreed' | 'closed', note = '') {
  if (!['draft', 'sent', 'agreed', 'closed'].includes(status)) throw new Error('议价状态无效');
  const d = await getDb();
  const item = (await d.select<any[]>('SELECT n.*, m.id as measure_id FROM negotiation_items n LEFT JOIN project_measures m ON m.negotiation_item_id=n.id WHERE n.id=?', [id]))[0];
  if (!item) throw new Error('议价项不存在');
  if (item.measure_id) {
    const { saveMeasure } = await import('./projects');
    await saveMeasure({ id: item.measure_id, status: { draft: '待执行', sent: '执行中', agreed: '已完成', closed: '已取消' }[status], ...(note ? { remark: note } : {}) });
  } else await d.execute("UPDATE negotiation_items SET status=?, updated_at=datetime('now','localtime') WHERE id=?", [status, id]);
  await recordTenderEventWithDb(d, item.project_id, 'negotiation_status_changed', `议价项状态更新为${status}`, JSON.stringify({ id, status }));
}

async function saveTenderEdit(d: Awaited<ReturnType<typeof getDb>>, projectId: number, eventType: string, summary: string, detail: string, write: () => Promise<unknown>) {
  await d.execute('SAVEPOINT tender_edit');
  try {
    await write();
    await recordTenderEventWithDb(d, projectId, eventType, summary, detail);
    await d.execute('RELEASE SAVEPOINT tender_edit');
    if(typeof window!=='undefined')window.dispatchEvent(new CustomEvent('costhub-quote-review-updated',{detail:{projectId}}));
  } catch (error) {
    await d.execute('ROLLBACK TO SAVEPOINT tender_edit');
    await d.execute('RELEASE SAVEPOINT tender_edit');
    throw error;
  }
}

export async function updateTenderQuoteTerms(batchId: number, terms: QuoteTerms) {
  const issues = quoteTermsIssues(terms);
  if (issues.length) throw new Error(issues.join('；'));
  const d = await getDb();
  const before = (await d.select<any[]>('SELECT * FROM supplier_quote_batches WHERE id=?', [batchId]))[0];
  if (!before) throw new Error('报价批次不存在');
  await saveTenderEdit(d, before.project_id, 'quote_terms_confirmed', `${before.supplier_name} 第${before.batch_no}份报价条件已核对`, JSON.stringify({ batchId, before, after: terms }), () => d.execute('UPDATE supplier_quote_batches SET currency=?,tax_mode=?,tax_rate=?,pricing_mode=?,freight_mode=?,freight_amount=?,order_quantity=?,valid_until=?,lead_time=?,terms_confirmed=? WHERE id=?', [terms.currency, terms.tax_mode, terms.tax_rate ?? null, terms.pricing_mode, terms.freight_mode, terms.freight_amount ?? null, terms.order_quantity ?? null, terms.valid_until || '', terms.lead_time || '', 1, batchId]));
}

export async function updateTenderLinePrice(lineId: number, quantity: number, unitPrice: number) {
  const price = resolveQuotePrice({ quantity, unit_price: unitPrice, price_state: 'confirmed' });
  if (price.priceState !== 'confirmed') throw new Error('数量必须大于零，价格必须是非负有限数字');
  const d = await getDb();
  const before = (await d.select<any[]>('SELECT l.*,b.project_id FROM supplier_quote_lines l JOIN supplier_quote_batches b ON b.id=l.batch_id WHERE l.id=?', [lineId]))[0];
  if (!before) throw new Error('报价明细不存在');
  await saveTenderEdit(d, before.project_id, 'quote_price_corrected', `${before.raw_name} 报价已核对`, JSON.stringify({ lineId, before, after: price }), () => d.execute("UPDATE supplier_quote_lines SET quantity=?,unit_price=?,line_total=?,price_state='confirmed' WHERE id=?", [quantity, unitPrice, price.lineTotal, lineId]));
}

export async function getQuoteEvidenceOptions(projectId: number, includeHistorical=false) {
  const d = await getDb();
  const rows = await d.select<any[]>(`SELECT l.*, b.id as batch_id, b.supplier_name, b.batch_no, b.source_file_name, b.currency, b.tax_mode, b.tax_rate, b.pricing_mode, b.freight_mode, b.freight_amount, b.order_quantity, b.valid_until, b.lead_time, b.terms_confirmed FROM supplier_quote_lines l JOIN supplier_quote_batches b ON b.id=l.batch_id WHERE b.project_id=? ORDER BY b.id DESC,l.id`, [projectId]);
  return rows.filter(row => resolveQuotePrice(row).priceState === 'confirmed' && !quoteTermsIssues(row,includeHistorical?'0000-00-00':undefined).length).map(row => ({ value: `quote_line:${row.id}`, label: `${row.supplier_name} · 第${row.batch_no}份 · ${row.raw_name} · ${resolveQuotePrice(row).unitPrice} ${row.currency} · ${row.source_file_name}` }));
}

export interface TenderAwardCandidate {
  batchId:number;config:string;supplierName:string;sourceFileName:string;sourceFileHash:string;quoteDate:string;
  recordedQuote:number|null;bomCost:number|null;terms:QuoteTerms;versionId:number|null;versionName:string;
  fingerprint:string;evidenceFingerprint:string;currentBOMMatches:boolean;canFreezeCurrent:boolean;isBaseConfig:boolean;issues:string[];
}
export interface TenderAwardInput {
  batchId:number;config:string;versionId?:number;expectedFingerprint:string;confirmed:boolean;
  finalQuote:number|null;rationale?:string;reviewSummary?:string;acceptHistoricalBOM?:boolean;
}
const awardBindingKey=(projectId:number)=>`tender_award_binding:${projectId}`;
const awardSpec=(p:any)=>JSON.stringify([p?.category||'',p?.category_specs||'',p?.specs||'',...(p?.category==='显示器'?[p?.screen_size||'',p?.resolution||'',p?.refresh_rate||'',p?.panel_type||'']:[])]);
const awardFacts=(rows:any[])=>JSON.stringify(rows.map(r=>[r.part_name,r.part_model||'',r.part_specs||r.specs||'',r.module_name||'',Number(r.quantity),Number(r.part_cost??r.unit_cost),r.price_state||'unknown',r.main_category||'其他']).map(r=>JSON.stringify(r)).sort());
const awardReviewFacts=(rows:ReviewLine[])=>awardFacts(rows.map(l=>({part_name:l.raw_name,part_model:l.raw_model,part_specs:l.raw_specs,module_name:l.module_name,quantity:l.quantity,part_cost:resolveQuotePrice(l).unitPrice,price_state:resolveQuotePrice(l).priceState,main_category:l.main_category})));
async function awardVersionRows(projectId:number,version:any,config:string,baseConfig:string) {
  const d=await getDb(),base=await d.select<any[]>('SELECT * FROM project_bom_version_lines WHERE version_id=? ORDER BY id',[version.id]);
  if(config===baseConfig)return base;
  const skus=jsonObject(version.sku_snapshot_json,[]);if(!Array.isArray(skus))throw new Error('冻结 SKU 来源记录损坏');
  const matches=skus.filter((s:any)=>s.sku_code===config&&Number(s.project_id)===projectId);if(matches.length!==1)return null;
  const check=calcSkuCost(base.map(b=>({...b,part_cost:b.unit_cost,part_specs:b.specs})),matches[0].diffs||[],Number(version.total_cost));if(check.issues.length)return null;
  return effectiveSkuBom(base.map(b=>({...b,part_cost:b.unit_cost,part_specs:b.specs})),matches[0].diffs||[]);
}
export async function getTenderAwardCandidates(projectId:number,selectedVersionId?:number):Promise<TenderAwardCandidate[]> {
  validDraftProject(projectId);const d=await getDb(),{getProjectBOMs,getSkus,getAllSkuDiffs}=await import('./projects');
  const project=(await d.select<any[]>('SELECT * FROM projects WHERE id=? AND COALESCE(is_deleted,0)=0',[projectId]))[0];if(!project)throw new Error('项目不存在');
  const currentBOM=await getProjectBOMs(projectId),currentSkus=await getSkus(projectId),currentDiffs=await getAllSkuDiffs(currentSkus.map(s=>s.id));
  const profile=await import('./architecture').then(a=>a.getProjectSpecProfile(projectId,project.category||'未分类')),profileFacts=profile.map(f=>[f.field_key,text(f.value_text)]);
  const versions=await d.select<any[]>("SELECT * FROM project_bom_versions WHERE project_id=? AND status IN ('frozen','superseded') ORDER BY version_no DESC",[projectId]);
  const records=await d.select<any[]>('SELECT r.review_json,b.* FROM quote_import_reviews r JOIN supplier_quote_batches b ON b.id=r.batch_id WHERE r.project_id=? ORDER BY b.id DESC',[projectId]);
  const candidates:TenderAwardCandidate[]=[];
  for(const batch of records){
    const review=jsonObject(batch.review_json,null);if(!review?.confirmed||!review.quantityBasisConfirmed||!Array.isArray(review.reviewedRows))continue;
    const sourceRows=(review.reviewedRows as ReviewLine[]).filter(l=>l.included!==false),namedConfigs=[...new Set(sourceRows.map(l=>l.config||'').filter(Boolean))];
    const baseConfig=review.baseConfig||review.sheetChoices?.find((c:any)=>c.kind==='configuration')?.config||(namedConfigs.length===1?namedConfigs[0]:'基础配置');
    const configs=[...new Set(sourceRows.map(l=>l.config||baseConfig))];
    for(const config of configs){
      const rows=sourceRows.filter(l=>(l.config||baseConfig)===config),issues:string[]=[],complete=rows.length>0&&rows.every(l=>!!l.raw_name?.trim()&&Number(l.quantity)>0&&resolveQuotePrice(l).priceState==='confirmed');
      const terms={currency:batch.currency,tax_mode:batch.tax_mode,tax_rate:batch.tax_rate,pricing_mode:batch.pricing_mode,freight_mode:batch.freight_mode,freight_amount:batch.freight_amount,order_quantity:batch.order_quantity,valid_until:batch.valid_until,lead_time:batch.lead_time,terms_confirmed:batch.terms_confirmed} as QuoteTerms;
      if(!complete)issues.push('配置价格或单台用量尚未完整');if(!batch.terms_confirmed||quoteTermsIssues(terms).length)issues.push('原报价条件尚未核对');
      if(terms.currency!=='CNY'||terms.tax_mode!=='exclusive')issues.push('冻结 BOM 为人民币未税口径，本份报价未提供已确认的相同口径转换依据');
      if(config!==baseConfig&&!review.configurationsComplete)issues.push('本配置尚未确认是完整单台 BOM');
      const selected=selectedVersionId?versions.find(v=>v.id===selectedVersionId):versions.find(v=>v.source_type==='supplier_quote'&&Number(v.source_ref_id)===Number(batch.id));
      const version:any=selected;let versionRows=version?await awardVersionRows(projectId,version,config,baseConfig):null;
      if(versionRows&&awardFacts(versionRows)!==awardReviewFacts(rows)){issues.push('冻结 BOM 与所选原稿配置不一致');versionRows=null;}
      if(version&&awardSpec(jsonObject(version.project_snapshot_json))!==awardSpec(project))issues.push('当前产品规格与报价冻结规格不同，请重新核对');
      if(version){const frozenSpecs=jsonObject(version.project_snapshot_json)?.spec_json||{};if(profile.some(f=>text(frozenSpecs[f.field_key])!==text(f.value_text)))issues.push('当前高级规格与报价冻结依据不同，请重新核对');}
      if(version&&!versionRows)issues.push('所选冻结版本没有准确对应的完整配置');
      const currentSku=config===baseConfig?null:currentSkus.find(s=>s.sku_code===config),currentRows=config===baseConfig?currentBOM:currentSku?effectiveSkuBom(currentBOM,currentDiffs[currentSku.id]||[]):[];
      const canFreezeCurrent=!version&&config===baseConfig&&complete&&awardFacts(currentBOM)===awardReviewFacts(rows)&&terms.currency==='CNY'&&terms.tax_mode==='exclusive';
      if(!version&&!canFreezeCurrent)issues.push('请明确关联对应的已冻结 BOM，或先审核并应用本份报价');
      const evidenceFingerprint=await sha256(JSON.stringify([batch.id,batch.source_file_hash,batch.review_json,terms,version?.id||null,version?.project_snapshot_json||null,version?.sku_snapshot_json||null,versionRows?awardFacts(versionRows):null,awardSpec(project),profileFacts]));
      const fingerprint=await sha256(JSON.stringify([evidenceFingerprint,bomImportFingerprint(currentBOM),skuImportFingerprint(currentSkus,currentDiffs)]));
      candidates.push({batchId:batch.id,config,supplierName:batch.supplier_name,sourceFileName:batch.source_file_name,sourceFileHash:batch.source_file_hash,quoteDate:review.quotedDate||'',recordedQuote:config===baseConfig?quoteNumber(review.machineTotal):null,bomCost:versionRows?versionRows.reduce((sum,r)=>sum+Number(r.quantity)*Number(r.part_cost??r.unit_cost),0)*(1+numberValue(version.platform_fee_rate)/100):canFreezeCurrent?rows.reduce((sum,l)=>sum+resolveQuotePrice(l).lineTotal!,0)*(1+numberValue(project.platform_fee_rate)/100):null,terms,versionId:version?.id||null,versionName:version?.version_name||'',fingerprint,evidenceFingerprint,isBaseConfig:config===baseConfig,currentBOMMatches:!!versionRows&&awardFacts(currentRows)===awardFacts(versionRows),canFreezeCurrent,issues:[...new Set(issues)]});
    }
  }
  return candidates;
}
export async function getTenderAwardBinding(projectId:number) {
  const row=(await (await getDb()).select<any[]>('SELECT value FROM settings WHERE key=?',[awardBindingKey(projectId)]))[0];if(!row)return null;
  const binding=jsonObject(row.value,null);if(!binding||binding.projectId!==projectId)return {valid:false,issues:['定点依据记录损坏']};
  const current=(await getTenderAwardCandidates(projectId,binding.versionId)).find(c=>c.batchId===binding.batchId&&c.config===binding.config),decision=await getTenderDecision(projectId);
  const source=(await (await getDb()).select<any[]>('SELECT source_file_base64 FROM quote_import_reviews WHERE batch_id=? AND project_id=?',[binding.batchId,projectId]))[0];
  let sourceValid=false;try{sourceValid=!!source&&await quoteSourceDigest(source.source_file_base64)===binding.sourceFileHash;}catch{/* 原稿缺失或损坏，保持无效 */}
  const valid=sourceValid&&!!current&&current.evidenceFingerprint===binding.evidenceFingerprint&&current.issues.length===0&&decision?.status==='selected'&&decision.selectedSupplier===binding.supplierName&&decision.finalQuote===binding.finalQuote;
  return {...binding,valid,isBaseConfig:current?.isBaseConfig??false,currentBOMMatches:current?.currentBOMMatches??false,issues:valid?[]:current?.issues.length?current.issues:['定点原稿、冻结依据或记录价已变化，请复核']};
}
async function quoteSourceDigest(base64:string) {const bytes=Uint8Array.from(atob(base64),(c)=>c.charCodeAt(0)),digest=await crypto.subtle.digest('SHA-256',bytes);return [...new Uint8Array(digest)].map(b=>b.toString(16).padStart(2,'0')).join('');}
export async function confirmTenderAward(projectId:number,input:TenderAwardInput,aiActionId?:string) {
  if(isDataLocked())throw new Error('请先登录再确认定点');
  if(!input.confirmed||!Number.isSafeInteger(input.batchId)||input.batchId<=0||!text(input.config)||!text(input.expectedFingerprint))throw new Error('请核对所选原稿、配置和冻结依据，并确认定点');
  if(input.finalQuote!==null&&(!Number.isFinite(input.finalQuote)||input.finalQuote<0))throw new Error('正式记录价无效；未知请留空');
  const before=(await getTenderAwardCandidates(projectId,input.versionId)).find(c=>c.batchId===input.batchId&&c.config===input.config);if(!before||before.fingerprint!==input.expectedFingerprint)throw new Error('定点依据已变化，请重新打开核对');
  const {invoke}=await import('@tauri-apps/api/core');await invoke('create_database_backup',{description:`确认定点前 · 项目 #${projectId} · 原稿 #${input.batchId}`,aiActionId});
  const d=await getDb();await d.execute('BEGIN');
  try {
    const candidate=(await getTenderAwardCandidates(projectId,input.versionId)).find(c=>c.batchId===input.batchId&&c.config===input.config);if(!candidate||candidate.fingerprint!==input.expectedFingerprint)throw new Error('定点依据已变化，请重新打开核对');if(candidate.issues.length)throw new Error(candidate.issues.join('；'));
    const source=(await d.select<any[]>('SELECT source_file_base64 FROM quote_import_reviews WHERE batch_id=? AND project_id=?',[input.batchId,projectId]))[0];
    if(await quoteSourceDigest(source.source_file_base64)!==candidate.sourceFileHash)throw new Error('报价原稿字节或来源哈希已变化');
    let versionId=candidate.versionId;
    if(isDataLocked())throw new Error('登录状态已变化，定点未提交');
    if(!versionId){if(!candidate.canFreezeCurrent)throw new Error('缺少准确冻结依据');const {freezeProjectBOMVersionInTransaction}=await import('./architecture');versionId=await freezeProjectBOMVersionInTransaction(projectId,{versionName:`${candidate.supplierName} · 定点基准`,sourceType:'supplier_quote',sourceRefId:input.batchId,stage:'定点',quoteDate:candidate.quoteDate});}
    else if(!candidate.currentBOMMatches&&!input.acceptHistoricalBOM)throw new Error('当前 BOM 与所选冻结报价不同，请明确确认使用该历史冻结基准，当前 BOM 不会自动修改');
    const linked=(await getTenderAwardCandidates(projectId,versionId)).find(c=>c.batchId===input.batchId&&c.config===input.config);if(!linked||linked.issues.length)throw new Error('定点冻结来源核验失败');
    const existing=(await d.select<any[]>('SELECT * FROM tender_decisions WHERE project_id=?',[projectId]))[0],at=localNow(),binding={version:1,projectId,batchId:input.batchId,config:input.config,versionId,supplierName:linked.supplierName,sourceFileName:linked.sourceFileName,sourceFileHash:linked.sourceFileHash,quoteDate:linked.quoteDate,currency:linked.terms.currency,terms:linked.terms,finalQuote:input.finalQuote,bomCost:linked.bomCost,evidenceFingerprint:linked.evidenceFingerprint,confirmedAt:at};
    if(existing)await d.execute("UPDATE tender_decisions SET selected_supplier=?,final_quote=?,status='selected',rationale=?,review_summary=?,decided_at=?,updated_at=? WHERE id=?",[linked.supplierName,input.finalQuote,text(input.rationale),text(input.reviewSummary),at,at,existing.id]);
    else await d.execute("INSERT INTO tender_decisions (project_id,selected_supplier,final_quote,status,rationale,review_summary,decided_at) VALUES (?,?,?,'selected',?,?,?)",[projectId,linked.supplierName,input.finalQuote,text(input.rationale),text(input.reviewSummary),at]);
    await d.execute('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)',[awardBindingKey(projectId),JSON.stringify(binding)]);
    await recordTenderEventWithDb(d,projectId,'tender_decision_saved',`已确认 ${linked.supplierName} / ${linked.config} 定点`,JSON.stringify({before:existing||null,binding}));
    if(isDataLocked())throw new Error('登录状态已变化，定点未提交');await d.execute('COMMIT');if(typeof window!=='undefined'){window.dispatchEvent(new CustomEvent('costhub-project-saved',{detail:{projectId}}));window.dispatchEvent(new CustomEvent('costhub-quote-review-updated',{detail:{projectId}}));window.dispatchEvent(new Event('costhub-data-safety-updated'));}return {...binding,valid:true,currentBOMMatches:linked.currentBOMMatches,issues:[]};
  }catch(e){await d.execute('ROLLBACK').catch(()=>{});throw e;}
}
export async function getTenderDecision(projectId: number): Promise<TenderDecision | null> {
  const row = (await (await getDb()).select<any[]>('SELECT * FROM tender_decisions WHERE project_id=? LIMIT 1', [projectId]))[0];
  if (!row) return null;
  return { id: row.id, projectId: row.project_id, selectedSupplier: row.selected_supplier, finalQuote: quoteNumber(row.final_quote), status: row.status, rationale: row.rationale, reviewSummary: row.review_summary, decidedAt: row.decided_at, createdAt: row.created_at, updatedAt: row.updated_at };
}

export async function saveTenderDecision(projectId: number, input: TenderDecisionInput) {
  if(input.status==='selected')throw new Error('请通过“确认定点”选择已审核原稿、配置与冻结依据');
  const d = await getDb();
  const existing = (await d.select<any[]>('SELECT id FROM tender_decisions WHERE project_id=? LIMIT 1', [projectId]))[0];
  const values = [text(input.selectedSupplier), quoteNumber(input.finalQuote), text(input.status) || 'draft', text(input.rationale), text(input.reviewSummary), text(input.decidedAt) || localNow()];
  if (existing) {
    await d.execute('UPDATE tender_decisions SET selected_supplier=?, final_quote=?, status=?, rationale=?, review_summary=?, decided_at=?, updated_at=datetime(\'now\',\'localtime\') WHERE id=?', [...values, existing.id]);
  } else {
    const result = await d.execute('INSERT INTO tender_decisions (project_id, selected_supplier, final_quote, status, rationale, review_summary, decided_at) VALUES (?,?,?,?,?,?,?)', [projectId, ...values]);
    await recordTenderEventWithDb(d, projectId, 'tender_decision_saved', `已保存定点/复盘记录（${values[0] || '供应商待定'}）`, JSON.stringify({ decisionId: result.lastInsertId, status: values[2] }));
    void import('./worklog').then(({ recordSystemWorkLog }) => recordSystemWorkLog(projectId, 'ADCP', '供应商定点记录', `已记录定点供应商：${values[0] || '待定'}，最终报价 ${formatMoney(numberValue(input.finalQuote))} 元。`, [`tender_decisions#${result.lastInsertId}`])).catch(() => { });
    return result.lastInsertId as number;
  }
  await recordTenderEventWithDb(d, projectId, 'tender_decision_saved', `已更新定点/复盘记录（${values[0] || '供应商待定'}）`, JSON.stringify({ decisionId: existing.id, status: values[2] }));
  void import('./worklog').then(({ recordSystemWorkLog }) => recordSystemWorkLog(projectId, 'ADCP', '供应商定点记录更新', `已更新定点供应商：${values[0] || '待定'}，最终报价 ${formatMoney(numberValue(input.finalQuote))} 元。`, [`tender_decisions#${existing.id}`])).catch(() => { });
  return existing.id as number;
}
