import { formatMoney } from '../formatMoney';
import { priceDate } from '../priceDate';
import { formatQuoteMoney } from '../tenderQuote';
import { costWithPlatformFee, validPlatformFeeRate } from '../platformFee';
import { analyzeBom } from './bomAnalysis';
import { normalizeEntity, resolveProject } from './entityResolver';
import {
  getProjects,
  getProjectBOMs,
  getTargets,
  getProjectCostSnapshots,
  getTenderOverview,
  getTenderComparison,
  localNow,
} from '../db';
import { computeTargetStatuses } from '../targetInsight';
import type { AiToolManifest, AiToolResult, EvidenceRef, RunContext, ToolCall, ToolPrivacyLevel } from './contracts';
import { bomExtendedCost, bomPriceState, bomQuantity, bomQuantityState, bomUnitCost, sumBomCostStrict, toFiniteNumber } from './contracts';
import { executeSkillTool, SKILL_TOOL_IDS } from './skills/core';
import { getPart, getParts, savePart } from '../db/parts';
import { addBOMItem, getMeasures, getProject, getQuoteReviewLogs, getTargets as getProjectTargets, saveMeasure, saveProject, saveQuoteReviewLog, saveTarget, updateBOMItem,getSkus,getSkuDiffs,saveSku,getCategoryPlatformFeeRate } from '../db/projects';
import { getProjectBOMVersions } from '../db/architecture';
import { getQuoteComparisonHistory, getQuoteReviewDraftSummaries } from '../db/tender';
import { effectiveSkuBom,calcSkuCost } from '../skuCalc';
import { getWorkLog, saveWorkLog } from '../db/worklog';
import { getCompetitor, getCompetitors, saveCompetitor, getCompetitorBOMs, getCompetitorReviewDraft, getCompetitorImportReview, getCompetitorImportReviews, compareProjectCompetitor,getSavedCompetitorComparison } from '../db/competitors';
import {summarizeSheetComparison} from '../competitorSheetComparison';
import { competitorReviewIssues, competitorRowFacts } from '../competitorImportReview';
import { competitorCostRange } from '../competitorEvidence';
import { getSupplierProfiles, saveSupplierProfile } from '../db/suppliers';
import { protectAiWrite } from './dataSafety';
import { queryBusinessData, previewBusinessWrite, executeBusinessWrite } from './businessData';

function pageRows<T>(rows: T[], args: Record<string, unknown>) {
  const offset = Number(args.offset ?? 0), limit = Number(args.limit ?? 200);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('分页参数无效：offset 为非负整数，limit 为 1–200');
  const nextOffset = offset + limit < rows.length ? offset + limit : null;
  const pagination = { totalRows: rows.length, offset, returnedRows: rows.slice(offset, offset + limit).length, nextOffset };
  return { rows: rows.slice(offset, offset + limit), truncated: nextOffset !== null || offset > 0, pagination, warning: `分页 ${JSON.stringify(pagination)}；需要完整明细时继续用 nextOffset 查询，合计口径不随分页改变。` };
}

/**
 * Manifest 构造器（Stage 2：隐私声明改为**显式参数**）
 *
 * 为什么把 privacyLevel 做成必填参数而不是写在注释里：
 *   注释会被忽略，类型不会。构造器强制每个新工具在登记时就回答
 *   「它读的数据是什么敏感级别」，而不是事后补。
 *
 * cloudEligible 不在此处手写，而是由 `resolveToolCloudEligible` 从 privacyLevel 推导
 * （sensitive 恒 false、非 public 一律 false）—— 避免两处声明互相矛盾。
 */
const read = (requiredData: string[], outputSchema: string, maxRows = 200, privacyLevel: ToolPrivacyLevel = 'internal'): AiToolManifest => ({
  id: '', kind: 'read', risk: 'low', requiresConfirmation: false, requiredData, outputSchema, evidencePolicy: 'required', maxRows, privacyLevel,
});
const calculate = (requiredData: string[], outputSchema: string, privacyLevel: ToolPrivacyLevel = 'internal'): AiToolManifest => ({
  id: '', kind: 'calculate', risk: 'low', requiresConfirmation: false, requiredData, outputSchema, evidencePolicy: 'optional', privacyLevel,
});
/** 写工具一律 sensitive：它们落库的是本地业务数据（BOM/报价/目标/原声），不得参与云端上下文。 */
const write = (requiredData: string[], outputSchema: string, risk: 'medium' | 'high' = 'medium', privacyLevel: ToolPrivacyLevel = 'sensitive'): AiToolManifest => ({
  id: '', kind: 'write', risk, requiresConfirmation: true, requiredData, outputSchema, evidencePolicy: 'optional', privacyLevel,
});
/**
 * 云工具特殊：它们**发起**外发，而不是把本地数据喂给云端。
 * 外发内容受隐私路由与审批双重约束（只发通用物料名/品类/公开问题），
 * 因此其输出本身可参与云端上下文 —— 标 public 是**如实声明**，不是放宽。
 */
const cloud = (requiredData: string[], outputSchema: string, privacyLevel: ToolPrivacyLevel = 'public'): AiToolManifest => ({
  id: '', kind: 'cloud', risk: 'high', requiresConfirmation: true, requiredData, outputSchema, evidencePolicy: 'required', privacyLevel,
});

const manifestRows: Record<string, AiToolManifest> = {
  delegate_readonly_task: read(['current local conversation task','read-only business evidence'], 'DelegatedAnalysis', 8, 'sensitive'),
  query_business_data: read(['local business catalog and observed records','approved custom business tools'],'BusinessRecordPage',100,'sensitive'),
  write_business_data: write(['local business records','explicit operations or custom business template'],'BusinessWriteResult','high'),
  save_business_tool: write(['approved declarative business template'],'BusinessToolDefinition','high'),
  query_parts: read(['parts'], 'PartPage',200,'sensitive'),
  query_competitors: read(['competitors'], 'CompetitorPage',200,'sensitive'),
  query_project_skus: read(['projects','project_skus','sku_diffs'], 'SkuPage',200,'sensitive'),
  query_project_followups: read(['projects','project_measures'], 'FollowupPage',200,'sensitive'),
  query_quote_versions: read(['projects','project_bom_versions'], 'QuoteVersionPage',200,'sensitive'),
  save_project_sku: write(['projects','project_skus'],'ProjectSku'),
  query_projects: read(['projects', 'project_boms', 'project_skus', 'quote_import_reviews', 'saved quote draft'], 'ProjectOverview[]',200,'sensitive'),
  query_project_bom: read(['projects', 'project_boms', 'parts','project_skus','sku_diffs','supplier_quote_batches'], 'ProjectBomResult'),
  query_project_cost: read(['projects', 'project_boms'], 'ProjectCostResult'),
  query_part_suppliers: read(['parts', 'part_suppliers'], 'PartSupplierResult'),
  query_supplier_trend: read(['parts', 'part_supplier_price_history'], 'SupplierTrendResult'),
  query_target_status: read(['projects', 'project_targets', 'project_boms'], 'TargetStatus[]'),
  query_cost_snapshots: read(['projects', 'project_cost_snapshots'], 'ProjectSnapshotResult[]'),
  query_price_insights: read(['part_insights'], 'PriceInsight[]'),
  query_advisor_insights: read(['ai_advisor_insights'], 'AdvisorInsight[]'),
  query_worklog: read(['work_logs'], 'WorkLog[]'),
  query_todos: read(['work_logs'], 'Todo[]'),
  compare_subcategory_cost: read(['projects', 'project_boms'], 'SubcategoryCostComparison'),
  insight_material_trend: cloud(['public market data'], 'MaterialTrendInsight', 'public'),
  cloud_abstract_analysis: cloud(['C2 abstract feature payload'], 'AbstractMarketInsight', 'public'),
  quote_review: calculate(['quote text', 'parts', 'part_suppliers'], 'QuoteReview[]', 'sensitive'),
  query_project_module_value: read(['projects', 'project_boms', 'selling_points'], 'ModuleValue[]'),
  query_modules: read(['projects', 'project_boms', 'modules'], 'ModuleSummary[]'),
  query_project_health: read(['projects', 'project_boms', 'project_targets', 'project_cost_snapshots'], 'ProjectHealth'),
  read_excel: read(['user selected file'], 'TabSeparatedText', 200, 'sensitive'),
  calc: calculate(['expression'], 'number', 'public'),
  now: calculate([], 'local datetime', 'public'),
  create_todo: write(['work_logs'], 'Todo', 'medium', 'sensitive'),
  add_goal: write(['ai_goals'], 'Goal', 'medium', 'sensitive'),
  query_voice_dims: read(['voice_dimensions'], 'VoiceDimension[]'),
  query_competitor_bom: read(['competitors', 'competitor_boms'], 'CompetitorBom[]',200,'sensitive'),
  prepare_competitor_import_review: read(['user selected competitor Excel'], 'CompetitorReviewRequest',15,'sensitive'),
  query_competitor_review_draft: read(['original competitor draft','source cells'], 'CompetitorReviewPage',200,'sensitive'),
  compare_project_competitor: read(['project BOM and SKU','competitor BOM','confirmed module map'], 'CompetitorComparison',200,'sensitive'),
  query_data_readiness: read(['data readiness scan'], 'DataReadiness'),
  query_material_insight: read(['trend_items', 'trend_snapshots'], 'MaterialTrendInsight'),
  query_material_price_history: read(['material_price_series','material_price_points','material_price_imports'], 'MaterialPriceHistory',200,'sensitive'),
  prepare_material_price_review: read(['user selected original material price Excel','source cells'], 'MaterialPriceReview',200,'sensitive'),
  save_selling_analysis: write(['projects', 'selling_points'], 'SellingAnalysis', 'medium', 'sensitive'),
  save_project_analysis: write(['projects', 'project_analysis_logs'], 'ProjectAnalysis', 'medium', 'sensitive'),
  import_bom_to_project: write(['user selected BOM', 'projects', 'parts', 'project_boms'], 'ImportStats', 'high', 'sensitive'),
  prepare_quote_import_review: read(['user selected Excel','projects'], 'QuoteReviewDraft',12,'sensitive'),
  query_sku_merge_candidates: read(['projects','project_boms','project_skus'],'SkuMergeCandidates',50,'sensitive'),
  prepare_sku_bom_review: read(['projects','project_boms','project_skus','sku_diffs'],'SkuBomReview',50,'sensitive'),
  query_quote_review_draft: read(['saved quote draft','project original rows'], 'QuoteReviewDraftRows',200,'sensitive'),
  query_cost_decision_summary: read(['project BOM','quote versions','tender quotes','measures'], 'CostDecisionSummary',18,'sensitive'),
  import_supplier_quote: write(['user selected quote', 'supplier_quote_batches'], 'ImportStats', 'high', 'sensitive'),
  import_competitor_bom: write(['user selected competitor BOM', 'competitors', 'competitor_boms'], 'ImportStats', 'high', 'sensitive'),
  import_voice_items: write(['user selected user voice', 'voice_items'], 'ImportStats', 'high', 'sensitive'),
  generate_report: write(['analysis results', 'export directory'], 'ExportFile', 'high', 'sensitive'),
  write_excel: write(['analysis results', 'export directory'], 'ExportFile', 'high', 'sensitive'),
  ask_user: read(['user input'], 'UserAnswer', 12),
  query_supplier_profile: read(['supplier_profiles', 'part_suppliers'], 'SupplierProfile[]'),
  canonicalize_project: write(['projects', 'project_boms', 'parts'], 'CanonicalizeResult', 'high', 'sensitive'),
  query_tender_analysis: read(['projects', 'tender rounds', 'supplier quote batches', 'supplier quote lines'], 'TenderAnalysis'),
  visualize_cost_analysis: calculate(['projects', 'project_boms'], 'ChartData'),
  estimate_similar_projects: read(['projects', 'project_boms'], 'SimilarProjectEstimate'),
  rank_quote_negotiations: read(['tender rounds', 'supplier quote batches', 'supplier quote lines'], 'NegotiationRanking'),
  explain_quote_change: read(['supplier quote batches', 'supplier quote lines', 'project_spec_baselines'], 'QuoteChangeAttribution'),
  save_part: write(['parts'], 'Part', 'medium', 'sensitive'),
  save_project: write(['projects'], 'Project', 'medium', 'sensitive'),
  save_project_bom_item: write(['projects', 'parts', 'project_boms'], 'ProjectBomItem', 'medium', 'sensitive'),
  save_project_target: write(['projects', 'project_targets'], 'ProjectTarget', 'medium', 'sensitive'),
  save_project_measure: write(['projects', 'project_measures'], 'ProjectMeasure', 'medium', 'sensitive'),
  save_worklog: write(['projects', 'work_logs'], 'WorkLog', 'medium', 'sensitive'),
  save_quote_review: write(['quote_review_logs'], 'QuoteReviewLog', 'medium', 'sensitive'),
  save_competitor: write(['competitors'], 'Competitor', 'medium', 'sensitive'),
  save_supplier_profile: write(['supplier_profiles'], 'SupplierProfile', 'medium', 'sensitive'),
};

export const AI_TOOL_MANIFESTS: Record<string, AiToolManifest> = Object.fromEntries(
  Object.entries(manifestRows).map(([id, manifest]) => [id, { ...manifest, id }]),
);

export const STRUCTURED_TOOL_IDS = [
  'query_business_data','write_business_data','save_business_tool',
  'query_competitor_bom','query_competitor_review_draft','compare_project_competitor',
  'query_parts','query_competitors','query_project_skus','query_project_followups','query_quote_versions','save_project_sku',
  'query_projects',
  'query_project_bom',
  'query_target_status',
  'query_tender_analysis',
  'query_cost_snapshots',
  'save_part',
  'save_project',
  'save_project_bom_item',
  'save_project_target',
  'save_project_measure',
  'save_worklog',
  'save_quote_review',
  'save_competitor',
  'save_supplier_profile',
  ...SKILL_TOOL_IDS,
] as const;

export const STRUCTURED_WRITE_TOOL_IDS = ['write_business_data','save_business_tool','save_part', 'save_project', 'save_project_bom_item', 'save_project_target', 'save_project_measure', 'save_worklog', 'save_quote_review', 'save_competitor', 'save_supplier_profile','save_project_sku'] as const;

export const WRITE_TOOL_IDS = Object.values(AI_TOOL_MANIFESTS)
  .filter(manifest => manifest.kind === 'write')
  .map(manifest => manifest.id);

export function listToolManifests(): AiToolManifest[] {
  return Object.values(AI_TOOL_MANIFESTS);
}

export function getToolManifest(id: string): AiToolManifest | undefined {
  return AI_TOOL_MANIFESTS[id];
}

export function toolRequiresConfirmation(id: string): boolean {
  return AI_TOOL_MANIFESTS[id]?.requiresConfirmation === true;
}

export interface ProjectOverviewRow {
  projectId: number;
  code: string;
  name: string;
  projectType: string;
  tier: string;
  status: string;
  category: string;
  specs: string;
  baseConfig: string;
  skuSummary?: {
    existingCount: number;
    existingCodes: string[];
    reviewedConfigurations: Array<{ batchId: number; fileName: string; supplier: string; date: string; configs: string[] }>;
    draftConfigurations: Array<{ hash: string; fileName: string; supplier: string; date: string; configs: string[]; pendingModuleRows: number }>;
    evidenceStatus: 'already_managed' | 'reviewed_configurations' | 'draft_configurations' | 'needs_confirmation';
  };
  bomCost: number | null;
  costStatus: 'confirmed' | 'unknown';
  bomItemCount: number;
  updatedAt: string;
}

export interface ProjectBomRow {
  bomId: number;
  module: string;
  name: string;
  model: string;
  quantity: number | null;
  unitCost: number | null;
  extendedCost: number | null;
  priceState: string;
  category: string;
}

export interface TargetStatusRow {
  projectId: number;
  code: string;
  domain: string;
  actual: number | null;
  target: number;
  gap: number | null;
  achievementRate: number | null;
  missed: boolean;
}

export interface ProjectSnapshotRow {
  snapshotId: number;
  projectId: number;
  projectCode: string;
  bomCost: number;
  totalCost: number;
  deltaFromNewer: number;
  changeReason: string;
  observedAt: string;
}

const money = (value: number | null) => value == null ? '待补证据' : '¥' + formatMoney(value);
const text = (value: unknown) => String(value ?? '').trim();
const nullableNumber = (value: unknown) => value === undefined || value === null || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null;
const argsOf = (call: ToolCall) => call.args || {};
const currentFreshness = () => '本地 SQLite，查询于 ' + localNow();

function projectLink(projectId: number) {
  return { page: 'projects', params: { projectId } };
}

function ref(
  refType: EvidenceRef['refType'],
  refId: number,
  label: string,
  field: string,
  value: string | number,
  observedAt?: string,
  deepLink?: EvidenceRef['deepLink'],
): EvidenceRef {
  return { refType, refId, label, field, value, observedAt, deepLink };
}

function failure<T = null>(summary: string, warning = summary): AiToolResult<T> {
  return { ok: false, summary, data: null as T, evidence: [], warnings: [warning], freshness: currentFreshness() };
}

function success<T>(summary: string, data: T, evidence: EvidenceRef[], warnings: string[] = [], display?: AiToolResult<T>['display']): AiToolResult<T> {
  return { ok: true, summary, data, evidence, warnings, freshness: currentFreshness(), ...(display ? { display } : {}) };
}

async function projectOverview(args: Record<string, unknown>): Promise<AiToolResult<ProjectOverviewRow[]>> {
  const type = text(args.project_type);
  const search = normalizeEntity(args.search);
  const projects = (await getProjects('', '', ''))
    .filter((project: any) => !project.is_deleted && (!type || text(project.project_type) === type) && (!search || normalizeEntity(project.code).includes(search) || normalizeEntity(project.name).includes(search)));
  const includeConfigurations = args.include_configurations === true;
  const limited = pageRows(projects, { ...args, limit: args.limit ?? (includeConfigurations ? 20 : 200) });
  const drafts = includeConfigurations && limited.rows.length ? await getQuoteReviewDraftSummaries() : [];
  const rows: ProjectOverviewRow[] = [];
  const evidence: EvidenceRef[] = [];
  for (const project of limited.rows) {
    const boms = (await getProjectBOMs(Number(project.id))).filter((bom: any) => !bom.is_deleted);
    const cost = sumBomCostStrict(boms);
    const bomCost = cost.missing.length ? null : cost.total;
    let skuSummary: ProjectOverviewRow['skuSummary'];
    if (includeConfigurations) {
      const skus = await getSkus(Number(project.id));
      const configs = (values: string[]) => [...new Set(values.map(text).filter(Boolean))];
      // Same-source configurations are evidence candidates, never an inferred shared BOM or an import approval.
      const reviewedConfigurations = (await getQuoteComparisonHistory(Number(project.id)))
        .map(batch => ({ batchId: batch.id, fileName: batch.sourceFileName, supplier: batch.supplierName, date: batch.quotedDate || batch.quotedAt || '', configs: configs(batch.configs) }))
        .filter(batch => batch.configs.length > 1);
      const draftConfigurations = drafts.filter(draft => draft.projectId === Number(project.id) && draft.multiConfig)
        .map(draft => ({ hash: draft.hash, fileName: draft.fileName, supplier: draft.supplier, date: draft.quoteDate, configs: configs(draft.configs), pendingModuleRows: draft.pendingModuleRows }))
        .filter(draft => draft.configs.length > 1);
      skuSummary = { existingCount: skus.length, existingCodes: skus.map(sku => text(sku.sku_code)), reviewedConfigurations, draftConfigurations,
        evidenceStatus: skus.length ? 'already_managed' : reviewedConfigurations.length ? 'reviewed_configurations' : draftConfigurations.length ? 'draft_configurations' : 'needs_confirmation' };
      evidence.push(ref('project', Number(project.id), text(project.code) + ' 已有 SKU 数', 'sku_count', skus.length, undefined, projectLink(Number(project.id))));
      reviewedConfigurations.forEach(batch => evidence.push(ref('quote_batch', batch.batchId, batch.fileName, 'configurations', batch.configs.join(' / '), batch.date || undefined, projectLink(Number(project.id)))));
    }
    rows.push({
      projectId: Number(project.id), code: text(project.code), name: text(project.name),
      projectType: text(project.project_type), tier: text(project.tier), status: text(project.status),
      category: text(project.category) || '未分类', specs: [...(project.category === '显示器' ? [project.screen_size, project.resolution, project.refresh_rate, project.panel_type] : []), project.category_specs, project.specs].map(text).filter(Boolean).join(' / '), baseConfig: text(project.base_config),
      ...(skuSummary ? { skuSummary } : {}),
      bomCost, costStatus: cost.missing.length ? 'unknown' : 'confirmed', bomItemCount: boms.length, updatedAt: text(project.updated_at || project.created_at),
    });
    evidence.push(ref('project', Number(project.id), text(project.code) + ' 项目定位', 'code', text(project.code), undefined, projectLink(Number(project.id))));
    if (bomCost != null) evidence.push(ref('project', Number(project.id), '项目 ' + text(project.code), 'bom_cost', bomCost, text(project.updated_at || project.created_at), projectLink(Number(project.id))));
  }
  if (!rows.length && limited.pagination.offset > 0) return success<ProjectOverviewRow[]>('该分页没有更多项目；分页已结束', [], [], [limited.warning], { type: 'table', title: '项目概览' });
  if (!rows.length) return failure<ProjectOverviewRow[]>(type ? '没有找到类型为「' + type + '」的项目' : '没有找到项目');
  const summary = rows.map(row => row.code + '｜' + row.name + '｜ID ' + row.projectId + '｜品类 ' + row.category + '｜基础配置 ' + (row.baseConfig || '未确认') + '｜BOM ' + money(row.bomCost) + '｜' + row.bomItemCount + ' 项' + (row.skuSummary ? `｜SKU ${row.skuSummary.existingCount} 个｜${({already_managed:'已管理 SKU',reviewed_configurations:'已审原稿有多配置，需核对共同 BOM',draft_configurations:'待审多配置原稿',needs_confirmation:'暂无多配置依据，需确认'})[row.skuSummary.evidenceStatus]}` : '')).join('\n');
  return success('项目概览（' + rows.length + ' 个）：\n' + summary, rows, evidence, [...(includeConfigurations ? ['所有品类均可使用父项目 + SKU；是否适合须有同平台共同 BOM 与配置差异依据。已有 SKU、已审原稿和待审草稿分别列出；没有 SKU 不等于不能使用。供应商、报价轮次、历史 sheet 和独立产品不能自动当 SKU；候选不代表可直接入库。'] : []), ...(rows.some(row => row.costStatus === 'unknown') ? ['部分项目存在未确认价格，合计不输出为 0'] : []), ...(limited.truncated ? [limited.warning] : [])], { type: 'table', title: '项目概览' });
}

async function projectBom(args: Record<string, unknown>): Promise<AiToolResult<any>> {
  let code = text(args.project_code);
  const project = await exactProject(code, args.project_id, true);
  code = text(project.code);
  let boms = (await getProjectBOMs(Number(project.id))).filter((bom: any) => !bom.is_deleted);
  let sku:any=null;
  if(args.sku_code){
    const matches=(await getSkus(Number(project.id))).filter(s=>text(s.sku_code).toLowerCase()===text(args.sku_code).toLowerCase());
    if(matches.length!==1)return failure('SKU 不存在或代号不唯一，请核对父项目与 SKU 代号');
    sku=matches[0];
    if(sku.bom_state==='planned')return success(`SKU ${sku.sku_code} 已建立，BOM 待录入；目标整机成本 ${sku.target_cost==null?'未设置':sku.target_cost+' 元'}。`,{view:args.view || 'details',project:{id:project.id,code:project.code,name:project.name,skuId:sku.id,skuCode:sku.sku_code,platformFeeRate:project.platform_fee_rate},specs:sku.spec_desc,targetCost:sku.target_cost,bomState:'planned',costStatus:'unknown',rows:[],total:null,totalCost:null,matchedCount:0},[ref('project',Number(project.id),`SKU ${sku.sku_code} BOM 状态`,'bom_state','planned')],['BOM 未录入，不能使用基础项目的价格或模块作为该 SKU 的实际数据']);
    const diffs=await getSkuDiffs(sku.id),check=calcSkuCost(boms,diffs,sumBomCostStrict(boms).total,sku);
    if(check.issues.length)return failure(`SKU 差异依据待核对：${check.issues.join('；')}`);
    boms=effectiveSkuBom(boms,diffs,sku).map(b=>({...b,id:0}));code=`${project.code} / ${sku.sku_code}`;
  }
  const scope={id:project.id,code:project.code,name:project.name,platformFeeRate:project.platform_fee_rate ?? 0,currentQuote:sku?sku.current_quote:project.current_quote,...(sku?{skuId:sku.id,skuCode:sku.sku_code,quoteDate:sku.quote_date,sourceFile:sku.source_file_name}: {})};
  if (args.view && args.view !== 'details') {
    const data = analyzeBom(boms, args);
    const warnings = [ ...(data.missingCount ? [`${data.missingCount} 行价格或数量缺失，总成本未知；已知小计不是完整总额`] : []), ...(data.excludedFromRanking ? [`${data.excludedFromRanking} 行缺少排名所需字段，最高/最低仅针对已确认项`] : []), ...(data.tiedAtBoundary > 1 ? [`返回边界有 ${data.tiedAtBoundary} 项并列，勿称唯一`] : []) ];
    const evidence = [ref('project', Number(project.id), `${code} 匹配 BOM 行数`, 'matched_rows', data.matchedCount, localNow(), projectLink(Number(project.id)))];
    if (data.total != null) evidence.push(ref('project', Number(project.id), `${code} 匹配 BOM 总额`, 'matched_total', data.total, localNow(), projectLink(Number(project.id))));
    if (data.view === 'group' && data.groupCount != null) {
      const groups = data.rows as Array<{ name: string; count: number; knownSubtotal: number; total: number | null; sharePercent: number | null }>;
      evidence.push(ref('project', Number(project.id), `${code} BOM 分组数`, 'group_count', data.groupCount, localNow(), projectLink(Number(project.id))));
      for (const row of groups) {
        evidence.push(ref('project', Number(project.id), `${code} · ${row.name} BOM 行数`, `group_count:${row.name}`, row.count, localNow(), projectLink(Number(project.id))));
        evidence.push(ref('project', Number(project.id), `${code} · ${row.name} 已知小计`, `group_known_subtotal:${row.name}`, row.knownSubtotal, localNow(), projectLink(Number(project.id))));
        if (row.total != null) evidence.push(ref('project', Number(project.id), `${code} · ${row.name} 总额`, `group_total:${row.name}`, row.total, localNow(), projectLink(Number(project.id))));
        if (row.sharePercent != null) evidence.push(ref('project', Number(project.id), `${code} · ${row.name} 占比`, `group_share_percent:${row.name}`, row.sharePercent, localNow(), projectLink(Number(project.id))));
      }
      if (groups.length === data.groupCount && groups.every(row => row.sharePercent != null)) {
        const totalSharePercent = groups.reduce((sum, row) => sum + row.sharePercent!, 0);
        evidence.push(ref('project', Number(project.id), `${code} 已返回分组占比合计`, 'group_share_percent_total', totalSharePercent, localNow(), projectLink(Number(project.id))));
      }
    }
    evidence.push(...data.rows.filter((row:any)=>row.bomId).map((row:any)=>ref('bom',row.bomId,`${row.name} ${row.model}`,data.metric,data.metric === 'unit_cost' ? row.unitCost : row.extendedCost,undefined,projectLink(Number(project.id)))));
    return success(`${code}：已在工具内完成${data.view === 'rank' ? '全量排名' : data.view === 'group' ? '分组汇总' : '汇总/极值/平均值'}，共 ${data.matchedCount} 行。结果已计算，无需逐页读取或调用 calc 重算。`, {project:scope,...data}, evidence, warnings, {type:'table',title:`${code} 成本统计`});
  }
  const limited = pageRows(boms, args);
  const rows = limited.rows.map((bom: any): ProjectBomRow => ({
    bomId: Number(bom.id), module: text(bom.module_name) || '未分模块', name: text(bom.part_name), model: text(bom.part_model),
    quantity: bomQuantityState(bom) === 'confirmed' ? bomQuantity(bom) : null, unitCost: bomPriceState(bom) === 'confirmed' ? bomUnitCost(bom) : null, extendedCost: bomPriceState(bom) === 'confirmed' && bomQuantityState(bom) === 'confirmed' ? bomExtendedCost(bom) : null, priceState: bomPriceState(bom), category: text(bom.main_category),
  }));
  const cost = sumBomCostStrict(boms); const total = cost.missing.length ? null : cost.total;
  const whole = costWithPlatformFee(boms.length ? total : null, project.platform_fee_rate);
  const evidence: EvidenceRef[] = total == null ? [] : [ref('project', Number(project.id), '项目 ' + code + ' BOM 合计', 'bom_cost', total, text(project.updated_at || project.created_at), projectLink(Number(project.id)))];
  rows.forEach(row => {
    if(sku)return; // SKU 器件来自配置投影，不能把其报价冒充父项目行的价格证据。
    if (row.unitCost != null) evidence.push(ref('bom', row.bomId, row.name + (row.model ? ' ' + row.model : ''), 'unit_cost', row.unitCost, undefined, projectLink(Number(project.id))));
    if (row.extendedCost != null) evidence.push(ref('bom', row.bomId, row.name + ' 小计', 'extended_cost', row.extendedCost, undefined, projectLink(Number(project.id))));
  });
  const detail = rows.map(row => '[' + row.module + '] ' + row.name + ' ' + row.model + ' ×' + row.quantity + ' @' + money(row.unitCost) + ' =' + money(row.extendedCost)).join('\n');
  return success('项目 ' + code + ' BOM 共 ' + boms.length + ' 项，合计 ' + money(total) + '\n整机核算（含平台分摊费 ' + String(project.platform_fee_rate ?? 0) + '%）：' + money(whole.total) + '；平台分摊费 ' + money(whole.fee) + '，不是供应商正式报价或采购收益' + (detail ? '\n' + detail : ''), { project: scope, total, platformFee: whole.fee, wholeMachineCost: whole.total, rows, ...{ pagination: limited.pagination } }, evidence, [
    ...(boms.length === 0 ? ['项目暂无 BOM'] : []), ...(cost.missing.length ? [`${cost.missing.length} 行价格/数量未确认，合计标记为待补证据`] : []), ...(limited.truncated ? [limited.warning] : []),
  ], { type: 'table', title: code + ' BOM 明细' });
}

async function targetStatus(args: Record<string, unknown>): Promise<AiToolResult<TargetStatusRow[]>> {
  const code = text(args.project_code);
  const projects = (await getProjects('', '', '')).filter((project: any) => !project.is_deleted && text(project.project_type) === '在研' && (!code || text(project.code) === code));
  if (!projects.length) return failure<TargetStatusRow[]>(code ? '没有找到符合条件的在研项目：' + code : '没有符合条件的在研项目');
  const targetsBy: Record<number, any[]> = {};
  const bomsBy: Record<number, any[]> = {};
  for (const project of projects) {
    targetsBy[Number(project.id)] = await getTargets(Number(project.id));
    bomsBy[Number(project.id)] = (await getProjectBOMs(Number(project.id))).filter((bom: any) => !bom.is_deleted);
  }
  const statuses = computeTargetStatuses(projects, targetsBy, bomsBy);
  if (!statuses.length) return success('所选项目未设定目标成本（需先在项目 → 成本分析设定）', [], [], ['未设定目标成本'], { type: 'table', title: '目标成本达成' });
  const limited = pageRows(statuses, args);
  const rows: TargetStatusRow[] = limited.rows.map((status: any) => ({
    projectId: Number(status.projectId), code: text(status.code), domain: text(status.domain), actual: status.unknown ? null : toFiniteNumber(status.actual), target: toFiniteNumber(status.target),
    gap: status.unknown ? null : toFiniteNumber(status.diff), achievementRate: status.unknown ? null : toFiniteNumber(status.rate), missed: Boolean(status.missed),
  }));
  const evidence: EvidenceRef[] = [];
  rows.forEach(row => {
    const target = (targetsBy[row.projectId] || []).find(item => text(item.domain) === row.domain);
    if (row.actual != null) evidence.push(ref('project', row.projectId, '项目 ' + row.code + ' ' + row.domain + ' 实际成本', 'actual_cost', row.actual, undefined, projectLink(row.projectId)));
    if (target?.id) {
      evidence.push(ref('target', Number(target.id), '项目 ' + row.code + ' ' + row.domain + ' 目标', 'target_cost', row.target, text(target.updated_at || target.created_at), projectLink(row.projectId)));
      if (row.gap != null) evidence.push(ref('target', Number(target.id), '项目 ' + row.code + ' ' + row.domain + ' 目标差', 'target_gap', row.gap, text(target.updated_at || target.created_at), projectLink(row.projectId)));
    }
  });
  const summary = rows.map(row => row.code + '｜' + row.domain + '：目标 ' + money(row.target) + '，实际 ' + money(row.actual) + '，达成率 ' + (row.achievementRate == null ? '待补证据' : row.achievementRate + '%') + (row.missed ? ' ⚠️未达标' : row.actual == null ? ' ⚠️待补证据' : ' ✓')).join('\n');
  return success('目标成本达成：\n' + summary, rows, evidence, [...(rows.some(row => row.actual == null) ? ['部分领域存在未确认价格，未给出达成率'] : []), ...(limited.truncated ? [limited.warning] : [])], { type: 'table', title: '目标成本达成' });
}

async function tenderAnalysis(args: Record<string, unknown>): Promise<AiToolResult<any>> {
  const project = await exactProject(args.project_code, args.project_id, true);
  const code = text(project.code);
  const comparison = await getTenderComparison(Number(project.id), text(args.config) || undefined);
  const overview = await getTenderOverview(Number(project.id), comparison);
  const { matrix } = comparison;
  const limited = pageRows(matrix, args);
  const rows = limited.rows.map(row => ({
    key: row.key, module: row.moduleName, material: row.materialName, model: row.model, specs: row.specs,
    quantity: row.quantity, conditions: row.conditionSummary,
    alignment: row.alignment ? { kind: row.alignment.kind, note: row.alignment.note, confirmed: !!row.alignment.id } : null,
    currency: Object.values(row.offers).find(offer => offer.terms.currency)?.terms.currency || 'CNY',
    offers: Object.values(row.offers).map(offer => ({
      supplier: offer.supplierName, unitPrice: offer.unitPrice, lineTotal: offer.lineTotal, relation: offer.relationType,
      quoteLineId: offer.quoteLineId || null, batchId: offer.batchId, priceState: offer.priceState,
      currency: offer.terms.currency || 'CNY', comparisonIssues: offer.comparisonIssues,
      sourceCount: (offer.sourceOffers || [offer]).length,
      sourceRows: (offer.sourceOffers || [offer]).slice(0, 12).map(original => ({
        quoteLineId: original.quoteLineId || null, name: original.material?.name || row.materialName, batchId: original.batchId,
        sheet: original.material?.sheet || null, row: original.material?.row || null,
        unitPrice: original.unitPrice, lineTotal: original.lineTotal,
      })),
    })),
    comparableLow: row.comparableLow ? { ...row.comparableLow, supplier: row.comparableLow.supplierName, quoteLineId: row.comparableLow.quoteLineId || null } : null,
    opportunity: nullableNumber(row.opportunity),
  }));
  const evidence: EvidenceRef[] = [];
  for (const supplier of comparison.suppliers) {
    if (supplier.price != null) evidence.push(ref('quote_batch', supplier.batchId, supplier.name + ' · ' + comparison.config, 'configuration_price', supplier.price, undefined, projectLink(Number(project.id))));
  }
  rows.forEach(row => {
    row.offers.forEach(offer => {
      for (const source of offer.sourceRows) {
        if (source.quoteLineId && source.unitPrice != null) evidence.push(ref('quote_line', source.quoteLineId, source.name + ' · ' + offer.supplier + ' 单价', 'unit_price', source.unitPrice, undefined, projectLink(Number(project.id))));
        if (source.lineTotal == null) continue;
        if (source.quoteLineId) evidence.push(ref('quote_line', source.quoteLineId, source.name + ' · ' + offer.supplier + ' 小计', 'line_total', source.lineTotal, undefined, projectLink(Number(project.id))));
        else if (source.sheet && source.row) evidence.push(ref('quote_batch', source.batchId, source.name + ' · ' + source.sheet + ' 第 ' + source.row + ' 行', 'reviewed_line_total', source.lineTotal, undefined, projectLink(Number(project.id))));
      }
    });
    if (row.comparableLow?.quoteLineId) {
      if (row.comparableLow.unitPrice != null) evidence.push(ref('quote_line', row.comparableLow.quoteLineId, row.material + ' · 可比最低单价', 'unit_price', row.comparableLow.unitPrice, undefined, projectLink(Number(project.id))));
      if (row.comparableLow.lineTotal != null) evidence.push(ref('quote_line', row.comparableLow.quoteLineId, row.material + ' · 可比最低小计', 'line_total', row.comparableLow.lineTotal, undefined, projectLink(Number(project.id))));
      if (row.opportunity != null) evidence.push(ref('quote_line', row.comparableLow.quoteLineId, row.material + ' · 可谈机会', 'opportunity', row.opportunity, undefined, projectLink(Number(project.id))));
    }
  });
  const summary = rows.map(row => {
    const offers = row.offers.map((offer: any) => offer.supplier + ' ' + formatQuoteMoney(offer.lineTotal, offer.currency) + '[' + (offer.comparisonIssues.length ? offer.comparisonIssues.join('；') : offer.relation) + ']').join('；');
    return '[' + (row.module || '未归类') + '] ' + row.material + (row.model ? ' ' + row.model : '') + '｜' + row.conditions + '｜' + offers + '｜最低 ' + (row.comparableLow ? row.comparableLow.supplier + ' ' + formatQuoteMoney(row.comparableLow.lineTotal, row.currency) : '待确认') + '｜机会 ' + formatQuoteMoney(row.opportunity, row.currency);
  }).join('\n');
  const s = overview.summary;
  const theoreticalLow = nullableNumber(s.theoreticalLow), opportunity = nullableNumber(s.opportunity);
  if (theoreticalLow != null) evidence.push(ref('project', Number(project.id), '项目 ' + code + ' 理论组合底价', 'theoretical_low', theoreticalLow, undefined, projectLink(Number(project.id))));
  if (opportunity != null) evidence.push(ref('project', Number(project.id), '项目 ' + code + ' 可谈机会', 'opportunity', opportunity, undefined, projectLink(Number(project.id))));
  return success('项目 ' + code + ' 招标分析（当前轮次 · ' + comparison.config + '）\n供应商 ' + s.supplierCount + ' 家，明细 ' + s.lineCount + ' 行，可比覆盖率 ' + Math.round(s.comparableCoverage * 100) + '%，理论组合底价 ' + formatQuoteMoney(theoreticalLow, comparison.suppliers[0]?.currency) + '，可谈机会 ' + formatQuoteMoney(opportunity, comparison.suppliers[0]?.currency) + (summary ? '\n' + summary : ''), { project: { id: Number(project.id), code, name: text(project.name) }, round: overview.currentRound || null, config: comparison.config, availableConfigs: comparison.configs, summary: s, rows }, evidence, [
    ...(s.referenceCount || s.unmatchedCount ? ['参考价/待确认价不计入理论组合底价'] : []), ...(matrix.length === 0 ? ['所选配置暂无本轮报价明细'] : []), ...(limited.truncated ? [limited.warning] : []),
  ], { type: 'table', title: code + ' 招标比价' });
}

async function costSnapshots(args: Record<string, unknown>): Promise<AiToolResult<ProjectSnapshotRow[]>> {
  const code = text(args.project_code);
  const projects = (await getProjects('', '', '')).filter((project: any) => !project.is_deleted && (!code || text(project.code) === code));
  if (!projects.length) return failure<ProjectSnapshotRow[]>(code ? '未找到项目代号：' + code : '没有找到项目');
  const allRows: ProjectSnapshotRow[] = [];
  for (const project of projects) {
    const snapshots = await getProjectCostSnapshots(Number(project.id));
    const top = snapshots;
    top.forEach((snapshot: any, index: number) => {
      const bomCost = toFiniteNumber(snapshot.bom_cost);
      const row: ProjectSnapshotRow = {
        snapshotId: Number(snapshot.id), projectId: Number(project.id), projectCode: text(project.code), bomCost, totalCost: toFiniteNumber(snapshot.total_cost),
        deltaFromNewer: index === 0 ? 0 : bomCost - toFiniteNumber(top[index - 1].bom_cost), changeReason: text(snapshot.change_reason), observedAt: text(snapshot.created_at),
      };
      allRows.push(row);
    });
  }
  const limited = pageRows(allRows, args);
  const evidence: EvidenceRef[] = [];
  limited.rows.forEach((row, index) => {
    evidence.push(ref('snapshot', row.snapshotId, row.projectCode + ' BOM 成本快照', 'bom_cost', row.bomCost, row.observedAt, projectLink(row.projectId)));
    evidence.push(ref('snapshot', row.snapshotId, row.projectCode + ' 整机成本快照', 'total_cost', row.totalCost, row.observedAt, projectLink(row.projectId)));
    if (index > 0) evidence.push(ref('snapshot', row.snapshotId, row.projectCode + ' 快照变化', 'delta', row.deltaFromNewer, row.observedAt, projectLink(row.projectId)));
  });
  const summary = limited.rows.map(row => row.projectCode + '｜' + row.observedAt.slice(0, 16) + ' BOM ' + money(row.bomCost) + (row.deltaFromNewer ? '（变化 ' + (row.deltaFromNewer > 0 ? '+' : '') + money(row.deltaFromNewer) + '）' : '') + (row.changeReason ? '｜' + row.changeReason : '')).join('\n');
  return success('成本快照（' + limited.rows.length + ' 条）' + (summary ? '\n' + summary : '：暂无快照'), limited.rows, evidence, limited.truncated ? [limited.warning] : [], { type: 'table', title: '成本历史' });
}

interface StructuredWritePlan {
  token: string;
  summary: string;
  before: Record<string, unknown> | null;
  expected: Record<string, unknown>;
  write: (aiActionId?: string) => Promise<number>;
  read: (id: number) => Promise<Record<string, unknown> | null>;
  evidence: (id: number) => EvidenceRef[];
  label: string;
}

const writeText = (args: Record<string, unknown>, key: string, fallback = '', required = false, max = 500): string => {
  const value = args[key] === undefined ? fallback : String(args[key] ?? '').trim();
  if (required && !value) throw new Error(`${key} 必填`);
  if (value.length > max) throw new Error(`${key} 超过 ${max} 字限制`);
  return value;
};
const numericInput = (raw: unknown) => typeof raw === 'number' ? raw :
  typeof raw === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim()) ? Number(raw) : NaN;
const writeNumber = (args: Record<string, unknown>, key: string, fallback?: number, minimum = 0): number => {
  const value = args[key] === undefined ? fallback : numericInput(args[key]);
  if (value === undefined || !Number.isFinite(value) || value < minimum) throw new Error(`${key} 必须是大于等于 ${minimum} 的有限数字`);
  return value;
};
const writeId = (args: Record<string, unknown>, key: string): number => {
  const value = numericInput(args[key]);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${key} 必须是正整数`);
  return value;
};
const stableJson = (value: any): string => JSON.stringify(value, (_key, nestedValue) => nestedValue && typeof nestedValue === 'object' && !Array.isArray(nestedValue)
  ? Object.fromEntries(Object.keys(nestedValue).sort().map(key => [key, nestedValue[key]]))
  : nestedValue);
const displayValue = (value: unknown) => value === undefined || value === null || value === '' ? '（空）' : typeof value === 'object' ? stableJson(value) : String(value);

function makeWritePlan(name: string, action: string, before: Record<string, unknown> | null, after: Record<string, unknown>, args: Record<string, unknown>, label: string, write: StructuredWritePlan['write'], read: StructuredWritePlan['read'], evidence: StructuredWritePlan['evidence']): StructuredWritePlan {
  const changed = Object.keys(after);
  const summary = `${label} · ${action === 'create' || action === 'add' ? '新增' : '修改'}\n${changed.map(key => `${key}：${before ? displayValue(before[key]) + ' → ' : ''}${displayValue(after[key])}`).join('\n')}`;
  return { token: stableJson({ name, args, before, after }), summary, before, expected: after, write, read, evidence, label };
}

export async function exactProject(value: unknown, projectId?: unknown, allowUniquePartial = false) {
  const input = text(value);
  const resolved = input ? await resolveProject(input) : { selected: null, candidates: [] };
  const matched = resolved.selected || (allowUniquePartial && resolved.candidates.length === 1 ? resolved.candidates[0].project : null);
  if (projectId !== undefined && projectId !== null) {
    const id = Number(projectId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('project_id 必须是项目列表返回的正整数 ID');
    const project = await getProject(id);
    if (!project) throw new Error(`未找到项目 ID ${id}；请先 query_projects 核对真实项目`);
    if (input && Number(matched?.id) !== id && !resolved.candidates.some(item => item.score === 1 && Number(item.project.id) === id)) throw new Error('project_id 与 project_code 不对应同一唯一项目；请核对后再查询');
    return project;
  }
  if (matched) return matched;
  if (!input) throw new Error('请先 query_projects 获取项目，再传 project_id 或准确 project_code；全部项目的 SKU 分析使用 include_configurations=true');
  if (!resolved.candidates.length) throw new Error(`未找到项目「${input}」；请先 query_projects 查询实际代号和 projectId，不要重复猜名称`);
  throw new Error(`项目「${input}」需要确认；候选 ${resolved.candidates.length} 个：${resolved.candidates.slice(0,5).map(item=>`${item.project.code} · ${item.project.name}（ID ${item.project.id}）`).join('、')}。请让用户选择后使用准确代号；读取也可用 project_id，写入不允许模糊匹配。`);
}
async function buildStructuredWritePlan(name: string, args: Record<string, unknown>): Promise<StructuredWritePlan> {
  if(name==='save_project_sku'){
    if(Object.keys(args).some(key=>!['project_code','sku_code','new_sku_code','sku_name','spec_desc','remark'].includes(key)))throw new Error('只能修改 SKU 代号、名称、规格说明和备注；配置成本须通过 BOM 审核');
    const project=await exactProject(args.project_code);
    const matches=(await getSkus(Number(project.id))).filter(s=>text(s.sku_code)===text(args.sku_code));
    if(matches.length!==1)throw new Error('SKU 不存在或不能唯一定位到指定父项目');
    const current=matches[0],after:Record<string,unknown>={};
    for(const key of ['sku_name','spec_desc','remark'])if(args[key]!==undefined)after[key]=writeText(args,key,'',key==='sku_name',key==='sku_name'?160:2000);
    if(args.new_sku_code!==undefined){after.sku_code=writeText(args,'new_sku_code','',true,160);if((await getSkus(Number(project.id))).some(s=>s.id!==current.id && normalizeEntity(s.sku_code)===normalizeEntity(after.sku_code)))throw new Error('同一父项目已存在这个 SKU 代号');}
    if(!Object.keys(after).length)throw new Error('至少提供一个需要修改的字段');
    const before=Object.fromEntries(Object.keys(after).map(key=>[key,current[key] ?? '']));
    return makeWritePlan(name,'update',before,after,args,`${text(project.code)} / SKU ${text(current.sku_code)}`,async aiActionId=>Number(await saveSku({...current,...after,target_cost:undefined,bom_state:undefined,supplier_name:undefined,expectedInfo:JSON.stringify([current.sku_code,current.sku_name || '',current.spec_desc || '',current.remark || ''])},aiActionId)),async id=>{
      const row=(await getSkus(Number(project.id))).find(s=>s.id===id);return row?Object.fromEntries(Object.keys(after).map(key=>[key,row[key] ?? ''])):null;
    },()=>[ref('project',Number(project.id),`SKU ${text(current.sku_code)}`,'code',text(project.code))]);
  }
  const action = writeText(args, 'action', '', true, 16);
  if (name === 'save_part') {
    const fields = ['name', 'model', 'cost', 'main_category', 'sub_category', 'category', 'specs', 'projects', 'remark', 'price_date'];
    const allowed = ['action', 'part_id', ...fields];
    if (Object.keys(args).some(key => !allowed.includes(key))) throw new Error('包含未支持的器件字段');
    if (!['create', 'update'].includes(action)) throw new Error('action 必须为 create 或 update');
    const current = action === 'update' ? await getPart(writeId(args, 'part_id')) : null;
    if (action === 'update' && !current) throw new Error('未找到指定器件');
    if (action === 'create' && args.part_id !== undefined) throw new Error('新建器件不能传 part_id');
    if (current && !fields.some(key => args[key] !== undefined)) throw new Error('至少提供一个需要修改的字段');
    const after: Record<string, unknown> = {};
    for (const key of fields) {
      if (action === 'create' || args[key] !== undefined) {
        if (key === 'name') after[key] = writeText(args, key, text(current?.[key]), true, 160);
        else if (key === 'cost') after[key] = writeNumber(args, key);
        else if (key === 'price_date') after[key] = priceDate(args[key]);
        else after[key] = writeText(args, key, text(current?.[key]), false, key === 'remark' || key === 'specs' ? 2000 : 160);
      }
    }
    after.name ??= current.name;
    after.model ??= current.model ?? '';
    if (!current || after.main_category !== undefined || !current.main_category) after.main_category ||= '硬件类';
    if (current && after.cost !== undefined && after.cost !== current.cost && after.price_date === undefined) after.price_date = '';
    if (!current || after.name !== current.name || after.model !== current.model) {
      const duplicate = (await getParts(String(after.name))).some(part => text(part.name).toLowerCase() === text(after.name).toLowerCase() && text(part.model).toLowerCase() === text(after.model).toLowerCase() && Number(part.id) !== Number(current?.id || 0));
      if (duplicate) throw new Error('器件名称与型号已存在；请用 part_id 指定现有器件修改');
    }
    const before = current ? Object.fromEntries(Object.keys(after).map(key => [key, current[key] ?? ''])) : null;
    const payload = { ...current, ...after };
    const label = ['器件',after.name,after.model,current && '#'+current.id].filter(Boolean).join(' ');
    return makeWritePlan(name, action, before, after, args, label, async () => Number(await savePart(payload, true, false, 'ai_agent', args.price_date !== undefined)), async id => {
      const row = await getPart(id); return row ? Object.fromEntries(Object.keys(after).map(key => [key, row[key] ?? ''])) : null;
    }, id => [ref('part', id, '器件 ' + String(after.name), 'name', String(after.name))]);
  }
  if (name === 'save_project') {
    const fields = ['code', 'name', 'project_type', 'stage', 'tier', 'status', 'category', 'screen_size', 'resolution', 'refresh_rate', 'panel_type', 'specs', 'target_price', 'financial_target_cost', 'charter_assumptions', 'reference_project_id', 'platform_fee_rate', 'profit_rate'];
    if (Object.keys(args).some(key => !['action', 'project_id', ...fields].includes(key))) throw new Error('包含未支持的项目字段');
    if (!['create', 'update'].includes(action)) throw new Error('action 必须为 create 或 update');
    const current = action === 'update' ? await getProject(writeId(args, 'project_id')) : null;
    if (action === 'update' && !current) throw new Error('未找到指定项目');
    if (action === 'create' && args.project_id !== undefined) throw new Error('新建项目不能传 project_id');
    const after: Record<string, unknown> = {};
    for (const key of fields) {
      if (action === 'create' || args[key] !== undefined) {
        if (['target_price', 'financial_target_cost', 'platform_fee_rate', 'profit_rate'].includes(key)) after[key] = writeNumber(args, key, current ? toFiniteNumber(current[key]) : 0);
        else if (key === 'reference_project_id') after[key] = args[key] === undefined ? Number(current?.[key] || 0) : writeNumber(args, key, 0);
        else after[key] = writeText(args, key, text(current?.[key]) || (key === 'project_type' ? '在研' : key === 'stage' ? 'Charter' : key === 'tier' ? '主流级' : key === 'status' ? '进行中' : key === 'category' ? '未分类' : ''), ['code', 'name'].includes(key), key === 'specs' || key === 'charter_assumptions' ? 2000 : 160);
      }
    }
    if (action === 'create' && (!args.code || !args.name)) throw new Error('新建项目必须提供 code 和 name');
    const managedFee = await getCategoryPlatformFeeRate(String(after.category || current?.category || '未分类'));
    if (after.platform_fee_rate !== undefined) validPlatformFeeRate(after.platform_fee_rate);
    if (managedFee != null) {
      if (args.platform_fee_rate !== undefined && after.platform_fee_rate !== managedFee) throw new Error('该品类的平台分摊费已统一管理，请在项目顶部「平台分摊费」修改；本次未写入');
      after.platform_fee_rate = managedFee;
    }
    const duplicate = (await getProjects('', '', '')).find((project: any) => text(project.code).toLocaleLowerCase() === String(after.code || current?.code || '').toLocaleLowerCase() && Number(project.id) !== Number(current?.id || 0));
    if (duplicate) throw new Error('项目代号已存在，请先定位并修改现有项目');
    const before = current ? Object.fromEntries(Object.keys(after).map(key => [key, current[key] ?? ''])) : null;
    const payload = action === 'update' ? { ...current, ...after, id: Number(current.id), ...(managedFee == null ? {} : { expectedPlatformFeeRate: managedFee }) } : { project_type: '在研', stage: 'Charter', tier: '主流级', status: '进行中', category: '未分类', ...after, ...(managedFee == null ? {} : { expectedPlatformFeeRate: managedFee }) };
    return makeWritePlan(name, action, before, after, args, '项目 ' + String(after.code || current?.code), async () => Number(await saveProject(payload)), async id => {
      const row = await getProject(id); return row ? Object.fromEntries(Object.keys(after).map(key => [key, row[key] ?? ''])) : null;
    }, id => [ref('project', id, '项目 ' + String(after.code || current?.code), 'code', String(after.code || current?.code))]);
  }
  if (name === 'save_competitor') {
    const fields = ['brand', 'model', 'tier', 'category', 'screen_size', 'resolution', 'refresh_rate', 'panel_type', 'specs', 'market_price', 'bom_cost', 'platform_fee_rate', 'remark'];
    if (Object.keys(args).some(key => !['action', 'competitor_id', ...fields].includes(key))) throw new Error('包含未支持的竞品字段');
    if (!['create', 'update'].includes(action)) throw new Error('action 必须为 create 或 update');
    if (action === 'create' && args.competitor_id !== undefined) throw new Error('新建竞品不能传 competitor_id');
    const current = action === 'update' ? await getCompetitor(writeId(args, 'competitor_id')) : null;
    if (action === 'update' && !current) throw new Error('未找到指定竞品');
    if (action === 'create' && (args.brand === undefined || args.model === undefined || args.market_price === undefined || args.bom_cost === undefined)) throw new Error('新建竞品必须明确提供品牌、型号、市场售价和 BOM 估价；未知价格请先不要写入');
    const after: Record<string, unknown> = {};
    for (const key of fields) {
      if (args[key] === undefined) continue;
      if (['market_price', 'bom_cost', 'platform_fee_rate'].includes(key)) after[key] = writeNumber(args, key, undefined, key === 'platform_fee_rate' ? 0 : Number.MIN_VALUE);
      else after[key] = writeText(args, key, '', ['brand', 'model'].includes(key), key === 'specs' || key === 'remark' ? 2000 : 160);
    }
    if (!Object.keys(after).length) throw new Error('update 至少需要一个变更字段');
    const brand = String(after.brand ?? current?.brand ?? '');
    const model = String(after.model ?? current?.model ?? '');
    const duplicate = (await getCompetitors()).find((row: any) => text(row.brand).toLocaleLowerCase() === brand.toLocaleLowerCase() && text(row.model).toLocaleLowerCase() === model.toLocaleLowerCase() && Number(row.id) !== Number(current?.id || 0));
    if (duplicate) throw new Error('相同品牌与型号的竞品已存在；请指定 competitor_id 修改');
    const before = current ? { id: Number(current.id), ...Object.fromEntries(Object.keys(after).map(key => [key, current[key] ?? ''])) } : null;
    const payload = current ? { ...current, ...after, id: Number(current.id) } : { tier: '主流级', ...after };
    return makeWritePlan(name, action, before, after, args, `竞品 ${brand} ${model}`, async () => Number(await saveCompetitor(payload)), async id => {
      const row = await getCompetitor(id);
      return row ? Object.fromEntries(Object.keys(after).map(key => [key, row[key] ?? ''])) : null;
    }, id => [ref('competitor', id, `竞品 ${brand} ${model}`, 'model', model)]);
  }
  if (name === 'save_supplier_profile') {
    const fields = ['category', 'contact', 'phone', 'rating', 'remark', 'address', 'province', 'city'];
    if (Object.keys(args).some(key => !['action', 'supplier_name', ...fields].includes(key))) throw new Error('包含未支持的供应商档案字段');
    if (!['create', 'update'].includes(action)) throw new Error('action 必须为 create 或 update');
    const supplierName = writeText(args, 'supplier_name', '', true, 160);
    const matches = (await getSupplierProfiles()).filter((row: any) => text(row.supplier_name).toLocaleLowerCase() === supplierName.toLocaleLowerCase());
    if (matches.length > 1) throw new Error('存在同名供应商档案，无法唯一定位');
    const current = matches[0] ?? null;
    if (action === 'create' && current) throw new Error('供应商档案已存在；请用 update 修改');
    if (action === 'update' && !current) throw new Error('未找到准确的供应商档案');
    const after: Record<string, unknown> = { supplier_name: current ? text(current.supplier_name) : supplierName };
    for (const key of fields) {
      if (args[key] === undefined) continue;
      if (key === 'rating') {
        const rating = writeNumber(args, key);
        if (!Number.isInteger(rating) || rating > 5) throw new Error('rating 必须是 0–5 的整数');
        after[key] = rating;
      } else after[key] = writeText(args, key, '', false, key === 'remark' || key === 'address' ? 2000 : 160);
    }
    if (action === 'update' && Object.keys(after).length === 1) throw new Error('update 至少需要一个变更字段');
    const before = current ? { id: Number(current.id), ...Object.fromEntries(Object.keys(after).map(key => [key, current[key] ?? ''])) } : null;
    return makeWritePlan(name, action, before, after, args, `供应商档案 ${supplierName}`, async () => Number(await saveSupplierProfile(after)), async id => {
      const row = (await getSupplierProfiles()).find((item: any) => Number(item.id) === id);
      return row ? Object.fromEntries(Object.keys(after).map(key => [key, row[key] ?? ''])) : null;
    }, id => [ref('supplier', id, `供应商 ${supplierName}`, 'supplier_name', supplierName)]);
  }
  if (name === 'save_project_bom_item') {
    if (Object.keys(args).some(key => !['action', 'project_code', 'bom_id', 'part_id', 'quantity', 'module_name', 'remark'].includes(key))) throw new Error('包含未支持的 BOM 字段');
    if (!['add', 'update'].includes(action)) throw new Error('action 必须为 add 或 update');
    const project = await exactProject(args.project_code);
    const rows = await getProjectBOMs(Number(project.id));
    if (action === 'add') {
      if (args.bom_id !== undefined) throw new Error('新增 BOM 行不能传 bom_id');
      const partId = writeId(args, 'part_id');
      const part = await getPart(partId);
      if (!part) throw new Error('未找到指定器件');
      const quantity = writeNumber(args, 'quantity', 1, Number.MIN_VALUE);
      const moduleName = writeText(args, 'module_name', '未归类', false, 120);
      const remark = writeText(args, 'remark', '', false, 1000);
      const after = { project_code: text(project.code), part_id: partId, material: text(part.name), model: text(part.model), quantity, module_name: moduleName, remark };
      return makeWritePlan(name, action, null, after, args, `${text(project.code)} BOM · ${text(part.name)}`, async () => Number(await addBOMItem(Number(project.id), partId, quantity, moduleName, remark, 0, true)), async id => {
        const row = (await getProjectBOMs(Number(project.id))).find((item: any) => Number(item.id) === id); return row ? { project_code: text(project.code), part_id: Number(row.part_id), material: text(row.part_name), model: text(row.part_model), quantity: Number(row.quantity), module_name: text(row.module_name), remark: text(row.remark) } : null;
      }, id => [ref('bom', id, `${text(project.code)} BOM · ${text(part.name)}`, 'quantity', quantity, undefined, projectLink(Number(project.id)))]);
    }
    const bomId = writeId(args, 'bom_id');
    const current = rows.find((row: any) => Number(row.id) === bomId);
    if (!current) throw new Error('该 BOM 行不属于指定项目或已不存在');
    const after: Record<string, unknown> = {};
    if (args.quantity !== undefined) after.quantity = writeNumber(args, 'quantity', undefined, Number.MIN_VALUE);
    if (args.module_name !== undefined) after.module_name = writeText(args, 'module_name', '', false, 120);
    if (args.remark !== undefined) after.remark = writeText(args, 'remark', '', false, 1000);
    if (!Object.keys(after).length) throw new Error('update 至少需要提供 quantity、module_name 或 remark 之一');
    const before = Object.fromEntries(Object.keys(after).map(key => [key, current[key] ?? '']));
    const updated = { quantity: Number(after.quantity ?? current.quantity), module_name: String(after.module_name ?? current.module_name ?? ''), remark: String(after.remark ?? current.remark ?? '') };
    return makeWritePlan(name, action, before, after, args, `${text(project.code)} BOM #${bomId}`, async () => { await updateBOMItem(bomId, updated.quantity, updated.module_name, updated.remark, true); return bomId; }, async id => {
      const row = (await getProjectBOMs(Number(project.id))).find((item: any) => Number(item.id) === id); return row ? Object.fromEntries(Object.keys(after).map(key => [key, key === 'quantity' ? Number(row[key]) : text(row[key])])) : null;
    }, id => [ref('bom', id, `${text(project.code)} BOM #${id}`, 'quantity', updated.quantity, undefined, projectLink(Number(project.id)))]);
  }
  if (name === 'save_project_target') {
    if (Object.keys(args).some(key => !['action', 'project_code', 'target_id', 'domain', 'target_cost', 'remark'].includes(key))) throw new Error('包含未支持的目标字段');
    if (!['create', 'update'].includes(action)) throw new Error('action 必须为 create 或 update');
    const project = await exactProject(args.project_code);
    const targets = await getProjectTargets(Number(project.id));
    const current = action === 'update' ? targets.find((row: any) => Number(row.id) === writeId(args, 'target_id')) : null;
    if (action === 'update' && !current) throw new Error('目标不存在或不属于指定项目');
    if (action === 'create' && args.target_id !== undefined) throw new Error('新建目标不能传 target_id');
    const after = { domain: writeText(args, 'domain', text(current?.domain), true, 120), target_cost: writeNumber(args, 'target_cost', current ? toFiniteNumber(current.target_cost) : undefined), remark: writeText(args, 'remark', text(current?.remark), false, 1000) };
    if (action === 'create' && targets.some((row: any) => text(row.domain).toLocaleLowerCase() === after.domain.toLocaleLowerCase())) throw new Error('该项目已存在同领域目标；请指定 target_id 修改');
    const before = current ? Object.fromEntries(Object.keys(after).map(key => [key, current[key] ?? ''])) : null;
    return makeWritePlan(name, action, before, after, args, `${text(project.code)} 目标 · ${after.domain}`, async () => Number(await saveTarget({ ...after, project_id: Number(project.id), ...(current ? { id: Number(current.id) } : {}) })), async id => {
      const row = (await getProjectTargets(Number(project.id))).find((item: any) => Number(item.id) === id); return row ? { domain: text(row.domain), target_cost: Number(row.target_cost), remark: text(row.remark) } : null;
    }, id => [ref('target', id, `${text(project.code)} ${after.domain} 目标`, 'target_cost', after.target_cost, undefined, projectLink(Number(project.id)))]);
  }
  if (name === 'save_project_measure') {
    if (Object.keys(args).some(key => !['action', 'project_code', 'measure_id', 'main_category', 'measure', 'status', 'due_date', 'owner', 'remark', 'forecast_saving', 'realized_saving', 'realized_evidence'].includes(key))) throw new Error('包含未支持的措施字段');
    if (!['create', 'update'].includes(action)) throw new Error('action 必须为 create 或 update');
    const project = await exactProject(args.project_code);
    const measures = await getMeasures(Number(project.id));
    const current = action === 'update' ? measures.find((row: any) => Number(row.id) === writeId(args, 'measure_id')) : null;
    if (action === 'update' && !current) throw new Error('降本措施不存在或不属于指定项目');
    if (action === 'create' && args.measure_id !== undefined) throw new Error('新增措施不能传 measure_id');
    const after = {
      main_category: writeText(args, 'main_category', text(current?.main_category) || '其他', false, 120),
      measure: writeText(args, 'measure', text(current?.measure), true, 1000),
      status: writeText(args, 'status', text(current?.status) || '待执行', false, 80),
      due_date: writeText(args, 'due_date', text(current?.due_date), false, 40),
      owner: writeText(args, 'owner', text(current?.owner), false, 120),
      remark: writeText(args, 'remark', text(current?.remark), false, 2000),
      forecast_saving: writeNumber(args, 'forecast_saving', current ? toFiniteNumber(current.forecast_saving) : 0),
      realized_saving: writeNumber(args, 'realized_saving', current ? toFiniteNumber(current.realized_saving) : 0),
      realized_evidence: writeText(args, 'realized_evidence', text(current?.realized_evidence), false, 1000),
    };
    if (after.realized_saving > 0 && !after.realized_evidence.trim()) throw new Error('已实现降本必须提供 realized_evidence 依据');
    if (action === 'create' && measures.some((row: any) => text(row.measure).toLocaleLowerCase() === after.measure.toLocaleLowerCase())) throw new Error('该项目已有同名降本措施；请指定 measure_id 修改');
    const before = current ? Object.fromEntries(Object.keys(after).map(key => [key, current[key] ?? ''])) : null;
    return makeWritePlan(name, action, before, after, args, `${text(project.code)} 降本措施 · ${after.measure}`, async () => Number(await saveMeasure({ ...after, project_id: Number(project.id), ...(current ? { id: Number(current.id) } : {}) })), async id => {
      const row = (await getMeasures(Number(project.id))).find((item: any) => Number(item.id) === id); return row ? Object.fromEntries(Object.keys(after).map(key => [key, ['forecast_saving', 'realized_saving'].includes(key) ? toFiniteNumber(row[key]) : text(row[key])])) : null;
    }, id => [ref('project', Number(project.id), `${text(project.code)} 降本措施 #${id}`, 'measure', after.measure, undefined, projectLink(Number(project.id)))]);
  }
  if (name === 'save_worklog') {
    if (Object.keys(args).some(key => !['action', 'project_code', 'worklog_id', 'log_date', 'title', 'content', 'category', 'tags', 'stage', 'record_type', 'impact', 'next_action', 'importance', 'due_at', 'is_todo', 'done'].includes(key))) throw new Error('包含未支持的手账字段');
    if (!['create', 'update'].includes(action)) throw new Error('action 必须为 create 或 update');
    const project = await exactProject(args.project_code);
    const current: any = action === 'update' ? await getWorkLog(writeId(args, 'worklog_id')) : null;
    if (action === 'update' && (!current || Number(current.project_id) !== Number(project.id))) throw new Error('手账记录不存在或不属于指定项目');
    if (action === 'create' && args.worklog_id !== undefined) throw new Error('新建手账不能传 worklog_id');
    const after: Record<string, unknown> = {
      project_id: Number(project.id), work_project: text(project.name),
      log_date: writeText(args, 'log_date', text(current?.log_date) || localNow().slice(0, 10), true, 40),
      title: writeText(args, 'title', text(current?.title), true, 200),
      content: writeText(args, 'content', text(current?.content), true, 4000),
      category: writeText(args, 'category', text(current?.category) || '工作进展', true, 80),
      tags: writeText(args, 'tags', text(current?.tags), false, 300),
      stage: writeText(args, 'stage', text(current?.stage), false, 120),
      record_type: writeText(args, 'record_type', text(current?.record_type) || 'work_progress', false, 40),
      impact: writeText(args, 'impact', text(current?.impact), false, 1000),
      next_action: writeText(args, 'next_action', text(current?.next_action), false, 1000),
      importance: writeText(args, 'importance', text(current?.importance) || 'normal', false, 40),
      due_at: writeText(args, 'due_at', text(current?.due_at), false, 40),
      is_todo: args.is_todo === undefined ? Number(current?.is_todo || 0) : args.is_todo ? 1 : 0,
      done: args.done === undefined ? Number(current?.done || 0) : args.done ? 1 : 0,
    };
    const before = current ? Object.fromEntries(Object.keys(after).filter(key => !['project_id', 'work_project'].includes(key)).map(key => [key, current[key] ?? ''])) : null;
    const expected = Object.fromEntries(Object.keys(after).filter(key => !['project_id', 'work_project'].includes(key)).map(key => [key, after[key]]));
    return makeWritePlan(name, action, before, expected, args, `${text(project.code)} 手账 · ${String(after.title)}`, async () => Number(await saveWorkLog({ ...after, content: String(after.content), ...(current ? { id: Number(current.id) } : {}) })), async id => {
      const row: any = await getWorkLog(id); return row && Number(row.project_id) === Number(project.id) ? Object.fromEntries(Object.keys(expected).map(key => [key, row[key] ?? ''])) : null;
    }, id => [ref('project', Number(project.id), `${text(project.code)} 手账 #${id}`, 'title', String(after.title), String(after.log_date), projectLink(Number(project.id)))]);
  }
  if (name === 'save_quote_review') {
    if (Object.keys(args).some(key => !['action', 'quote_input', 'verdict_summary'].includes(key))) throw new Error('包含未支持的审价记录字段');
    if (action !== 'create') throw new Error('action 必须为 create');
    const after = {
      quote_input: writeText(args, 'quote_input', '', true, 2000),
      verdict_summary: writeText(args, 'verdict_summary', '', true, 4000),
    };
    return makeWritePlan(name, action, null, after, args, 'AI 审价历史', async () => {
      const id = Number(await saveQuoteReviewLog(after.quote_input, after.verdict_summary));
      try { window.dispatchEvent(new CustomEvent('costhub-quote-review-updated')); } catch { }
      return id;
    }, async id => {
      const row = (await getQuoteReviewLogs(100)).find((item: any) => Number(item.id) === id);
      return row ? { quote_input: text(row.quote_input), verdict_summary: text(row.verdict_summary) } : null;
    }, id => [ref('history', id, `AI 审价记录 #${id}`, 'verdict_summary', after.verdict_summary)]);
  }
  throw new Error(`不是受控结构化写工具：${name}`);
}

export async function previewStructuredWrite(name: string, args: Record<string, unknown>) {
  if (!(STRUCTURED_WRITE_TOOL_IDS as readonly string[]).includes(name)) throw new Error('该工具没有结构化变更预览');
  if (name==='write_business_data' || name==='save_business_tool') return previewBusinessWrite(name,args);
  const plan = await buildStructuredWritePlan(name, args);
  return { summary: plan.summary, token: plan.token, before: plan.before, after: plan.expected, targets:[plan.label] };
}

async function executeStructuredWrite(name: string, args: Record<string, unknown>, context: RunContext): Promise<AiToolResult<unknown>> {
  if (!context.confirmed || !context.actionId || !context.previewToken) return failure('写入必须具备本次用户确认、稳定 actionId 和变更预览凭据；未执行任何写入');
  if (context.signal?.aborted) return failure('本轮已取消；写入未开始。');
  let plan: StructuredWritePlan;
  try { plan = await buildStructuredWritePlan(name, args); }
  catch (error: any) { return failure('无法生成安全写入计划：' + String(error?.message || error).slice(0, 300)); }
  if (plan.token !== context.previewToken) return failure('确认后目标数据或变更内容已变化，写入已取消；请重新预览并确认。');
  if (context.signal?.aborted) return failure('本轮已取消；写入未开始。');
  return protectAiWrite(name, args, context, { summary: plan.summary, before: plan.before, after: plan.expected }, async () => {
  // Snapshot creation is asynchronous. Re-read the approved target before any mutation.
  const latest = await buildStructuredWritePlan(name, args);
  if (latest.token !== context.previewToken) return { ...failure('建立恢复点期间数据发生变化，请重新预览；未写入。'), data: { writeStatus: 'blocked' } };
  let writeStarted = false;
  try {
    writeStarted = true;
    const id = await latest.write(context.actionId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('数据库写入未返回有效记录 ID');
    if (context.signal?.aborted) return { ...failure('取消信号在数据库写入期间到达；写入结果未知，需人工核对。'), data: { writeStatus: 'unknown', actionId: context.actionId, id } };
    const readBack = await plan.read(id);
    if (context.signal?.aborted) return { ...failure('取消信号在数据库读回期间到达；写入结果未知，需人工核对。'), data: { writeStatus: 'unknown', actionId: context.actionId, id } };
    const matches = Boolean(readBack) && Object.entries(plan.expected).every(([key, expected]) => {
      const actual = readBack?.[key];
      return typeof expected === 'number' ? numericInput(actual) === expected : String(actual ?? '') === String(expected ?? '');
    });
    if (!matches) return { ...failure('写入后读回校验不一致；结果未知，禁止自动重放，请人工核对数据。'), data: { writeStatus: 'unknown', actionId: context.actionId, id } };
    if (name === 'save_part' && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('costhub-parts-updated'));
    return success(`${plan.label} 已写入并读回核对（记录 #${id}）。`, { writeStatus: 'succeeded', actionId: context.actionId, id, after: readBack }, plan.evidence(id));
  } catch (error: any) {
    const message = String(error?.message || error).slice(0, 300);
    return writeStarted
      ? { ...failure('写入过程中出现错误，无法确认是否已提交；结果未知，禁止自动重放，请人工核对数据。'), data: { writeStatus: 'unknown', actionId: context.actionId, error: message } }
      : failure('写入失败：' + message);
  }
  }, result => ({ ok: result.ok, text: result.summary, unknown: (result.data as any)?.writeStatus === 'unknown', blocked: (result.data as any)?.writeStatus === 'blocked' }));
}

export async function executeStructuredTool(call: ToolCall, context: RunContext = {}): Promise<AiToolResult<unknown>> {
  try {
    const args = argsOf(call) as Record<string, unknown>;
    if(call.name==='write_business_data' || call.name==='save_business_tool')return executeBusinessWrite(call.name,args,context);
    if ((STRUCTURED_WRITE_TOOL_IDS as readonly string[]).includes(call.name)) return await executeStructuredWrite(call.name, args, context);
    switch (call.name) {
      case 'query_business_data': { const data=await queryBusinessData(args);return success('已读取本机业务数据；完整目录、可写字段或原记录见 data，分页须沿用 nextOffset。',data,[]); }
      case 'query_competitor_review_draft': {
        const cid=Number(args.competitor_id),current=(window as any).__costhub_competitor_review_draft || (window as any).__costhub_pending_competitor_draft;
        const draft=current?.competitorId===cid?current:await getCompetitorReviewDraft(cid);
        if(!draft)throw new Error('没有审核稿，请先准备原附件审核或继续草稿');
        if(draft.comparison){
          const rows=draft.comparison.rows.filter((r:any)=>(!args.sheet || r.sheet===args.sheet) && (!args.issues_only || r.issues.length));
          const page=pageRows(rows,args);
          return success('已从原格读取双方对照；保存前由用户核对一次范围与金额。',{competitorId:cid,hash:draft.workbook.hash,file:draft.workbook.name,mode:'excel_comparison',summary:summarizeSheetComparison(draft.comparison),...page},[ref('competitor',cid,draft.workbook.name,'source_file_hash',draft.workbook.hash)]);
        }
        const issues=competitorReviewIssues(draft.lines,draft.workbook.sheets);
        const scoped=(l:any)=>l.included && (!draft.sheetsConfirmed || draft.selectedSheets.includes(l.source_sheet));
        const lines=draft.lines.filter((l:any)=>(!args.sheet || l.source_sheet===args.sheet) && (!args.issues_only || scoped(l) && (issues.get(l.review_id)?.length || 0)>0));
        const issueCounts:Record<string,number>={};for(const line of draft.lines.filter(scoped)){for(const issue of issues.get(line.review_id) || [])issueCounts[issue]=(issueCounts[issue] || 0)+1;}
        const page=pageRows(lines.map((l:any)=>({sheet:l.source_sheet,row:l.source_row,included:scoped(l),name:l.raw_name,model:l.raw_model,specs:l.raw_specs,module:l.module_name,moduleOrigin:l.module_origin,quantity:l.quantity,original:l.original,evidence:l.evidence,issues:issues.get(l.review_id) || [],aiNote:l.ai_note || ''})),{...args,limit:args.limit ?? 40});
        return success(`竞品审核稿 ${lines.length} 行，分页 ${page.rows.length} 行。`,{competitorId:cid,hash:draft.workbook.hash,file:draft.workbook.name,selectedSheets:draft.selectedSheets,sheetsConfirmed:draft.sheetsConfirmed,basisConfirmed:draft.basisConfirmed,issueCounts,caution:'通用硬件归属交给研发，不逐行猜模块；缺失成本保持未知，先处理真正歧义或冲突。',...page},[ref('competitor',cid,`竞品审核稿 · ${draft.workbook.name}`,'source_file_hash',draft.workbook.hash)],page.truncated?[page.warning]:[]);
      }
      case 'compare_project_competitor': {
        const project=await exactProject(args.project_code,args.project_id,true);
        if(args.source==='excel'){
          const saved=await getSavedCompetitorComparison(Number(args.competitor_id),project.id,text(args.sku_code));
          if(!saved)throw new Error('本项目与配置尚未保存 Excel 对照分析，请先准备原表审核');
          const summary=summarizeSheetComparison(saved.comparison),page=pageRows(saved.comparison.rows,args);
          return success('已读取保存时的 Excel 对照快照；模块金额由程序计算。',{project:{id:project.id,code:project.code},source:{file:saved.file,hash:saved.hash,date:saved.date,reviewId:saved.id},summary,...page},[ref('competitor',Number(args.competitor_id),saved.file,'source_file_hash',saved.hash)]);
        }
        const comparison=await compareProjectCompetitor(project.id,Number(args.competitor_id),text(args.sku_code));
        const page=pageRows(comparison.rows,args);
        return success('完整 BOM 由程序计算；差额须具备人工确认模块对应和核算口径。',{...comparison,...page},[ref('project',project.id,project.code,'code',project.code),ref('competitor',comparison.competitor.id,`${comparison.competitor.brand} ${comparison.competitor.model}`,'id',comparison.competitor.id)],page.truncated?[page.warning,comparison.warning]:[comparison.warning]);
      }
      case 'query_competitor_bom': {
        const candidates=(await getCompetitors()).filter(c=>args.competitor_id?c.id===Number(args.competitor_id):(!args.brand || c.brand===args.brand) && (!args.model || c.model===args.model));
        if(candidates.length!==1)throw new Error('请用 query_competitors 选择唯一 competitor_id，再读取完整 BOM');
        const c=candidates[0];let rows=await getCompetitorBOMs(c.id),version:any=null;
        if(args.review_id){
          version=await getCompetitorImportReview(c.id,Number(args.review_id));
          if(version.review.comparison){
            const page=pageRows(version.review.comparison.rows,args);
            return success('本原稿为 Excel 对照分析快照，保留双方已列范围；不是完整竞品 BOM。',{competitor:c,mode:'excel_comparison',version:{id:version.id,file:version.source_file_name,hash:version.source_file_hash},summary:summarizeSheetComparison(version.review.comparison),...page},[ref('competitor',c.id,version.source_file_name,'source_file_hash',version.source_file_hash)]);
          }
          rows=version.review.lines.map((l:any)=>({part_name:l.raw_name,part_model:l.raw_model,part_specs:l.raw_specs,module_name:l.module_name,quantity:l.quantity,quantity_state:l.quantity==null?'unknown':'confirmed',price_state:l.evidence.kind==='unknown'?'unknown':'confirmed',cost_evidence_json:l.evidence,source_review_id:version.review.importedReviewId || version.id,module_origin:l.module_origin,source_sheet:l.source_sheet,source_row:l.source_row}));
        }
        const page=pageRows(competitorRowFacts(rows),{...args,limit:args.limit ?? 40});
        return success(`竞品 #${c.id} ${c.brand} ${c.model} 完整 BOM ${rows.length} 行。`,{competitor:c,version:version?{id:version.id,file:version.source_file_name,hash:version.source_file_hash,supplement:!!version.review.supplement,originalSource:{reviewId:version.review.importedReviewId || version.id,hash:version.review.workbook.hash,file:version.review.workbook.name}}:null,range:competitorCostRange(rows),history:await getCompetitorImportReviews(c.id),...page},[ref('competitor',c.id,`${c.brand} ${c.model}`,'id',c.id)],page.truncated?[page.warning]:[]);
      }
      case 'query_parts': {
        const rows=await getParts(text(args.search),'',text(args.main_category));
        const page=pageRows(rows.map(row=>{const {image,...fields}=row as any;return fields;}),args);
        return success(`器件 ${rows.length} 条；本页 ${page.rows.length} 条。`,page,page.rows.map(row=>ref('part',Number(row.id),text(row.name),'id',Number(row.id))),page.truncated?[page.warning]:[]);
      }
      case 'query_competitors': {
        const search=text(args.search).toLocaleLowerCase();
        const rows=(await getCompetitors()).filter(row=>!search || `${row.brand} ${row.model}`.toLocaleLowerCase().includes(search)).map(row=>{const {image,...fields}=row as any;return fields;});
        const page=pageRows(rows,args);return success(`竞品 ${rows.length} 条；本页 ${page.rows.length} 条。`,page,page.rows.map(row=>ref('competitor',Number(row.id),`${row.brand} ${row.model}`,'id',Number(row.id))),page.truncated?[page.warning]:[]);
      }
      case 'query_project_skus':
      case 'query_project_followups':
      case 'query_quote_versions': {
        const project=await exactProject(args.project_code,args.project_id,true);
        const rows=call.name==='query_project_skus' ? await getSkus(Number(project.id)) : call.name==='query_project_followups' ? await getMeasures(Number(project.id)) : (await getProjectBOMVersions(Number(project.id))).map(row=>({id:row.id,version_no:row.version_no,version_name:row.version_name,quote_date:row.quote_date,total_cost:row.total_cost,source_type:row.source_type,source_ref_id:row.source_ref_id,created_at:row.created_at}));
        const page=pageRows(rows,args);return success(`${project.code}：${rows.length} 条；本页 ${page.rows.length} 条。`,{project:{id:project.id,code:project.code,base_config:project.base_config},...page},[ref('project',Number(project.id),text(project.code),'code',text(project.code))],page.truncated?[page.warning]:[]);
      }
      case 'query_projects': return await projectOverview(args);
      case 'query_project_bom': return await projectBom(args);
      case 'query_target_status': return await targetStatus(args);
      case 'query_tender_analysis': return await tenderAnalysis(args);
      case 'query_cost_snapshots': return await costSnapshots(args);
      case 'estimate_similar_projects':
      case 'rank_quote_negotiations':
      case 'explain_quote_change': return executeSkillTool(call);
      default: return failure<unknown>('工具「' + call.name + '」尚未迁移到结构化结果适配器');
    }
  } catch (error: any) {
    const result=failure('结构化工具执行失败：' + String(error?.message || error).slice(0, 200));
    return (STRUCTURED_WRITE_TOOL_IDS as readonly string[]).includes(call.name) ? {...result,data:{writeStatus:error?.failureKind==='unknown'?'unknown':'blocked',actionId:context.actionId}} : result;
  }
}
