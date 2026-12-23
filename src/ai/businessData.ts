import { catalogKeys,MAX_OPERATIONS,MAX_SHEET_ROWS,sheetOperations } from './sheetOperations';
import { catalogChanges, organizeCatalog, reverseCatalog } from './catalogBatch';
import { getDb, isDataLocked, logDataChange } from '../db/core';
import { confirmPartPriceBaseline, getPartPriceEvidence, savePart, updatePartWeightedCost } from '../db/parts';
import { getProject, getProjectBOMs, getSkus, getSkuDiffs, getAllSkuDiffs, recordProjectCostSnapshot, saveProject, validateSkuPlans, getCategoryPlatformFeeRate, getPlatformFeeContext, saveCategoryPlatformFees, saveSku, deleteSku, getTargetFeatures, getMeasureSyncContext, saveMeasure } from '../db/projects';
import { getSkuBomBasis, getQuoteComparisonHistory, saveSkuBomSnapshot, updateTenderQuoteTerms, updateTenderLinePrice, getTenderAwardCandidates, getTenderAwardBinding, confirmTenderAward,
  getQuoteReviewDraft, importTenderQuoteBatch, validateTenderQuoteInput } from '../db/tender';
import { planSkuBom, quoteHeaderFacts, quoteSubmissionInput, reviewReconciliation, skuImportFingerprint, type ReviewLine } from '../quoteImportReview';
import { costWithPlatformFee, platformFeeBasis } from '../platformFee';
import { currentMaterialPriceReview } from '../materialPriceReview';
import { previewMaterialPriceImport, importMaterialPrices, getMaterialProjectLinks, getMaterialProjectScope, getMaterialPriceSeries, getMaterialPricePoints, saveMaterialProjectLink, removeMaterialProjectLink } from '../db/materialPrices';
import { getCompetitorBOMs, getCompetitorModuleMap, saveCompetitorModuleMap } from '../db/competitors';
import { getSupplierCategoryMap, setSupplierCategories } from '../db/suppliers';
import { costEvidence, validateCostEvidence } from '../competitorEvidence';
import { quoteTermsIssues } from '../tenderQuote';
import { savingDetail, validateSaving, savingAmounts } from '../savingConfirmation';
import { materialScopeFingerprint, validateMaterialLink, type MaterialProjectLink } from '../materialProjectImpact';
import { priceSeriesKey } from '../materialPrices';
import { PENDING_MODULE } from '../quoteImportReview';
import { createChangePackage, createProjectTargetVersion, ensureArchitectureData, freezeProjectBOMVersionInTransaction, freezeProjectSpecBaseline, getChangePackageLines, getChangePackages, getLatestProjectSpecBaseline, getProjectBOMVersions, getProjectSpecProfile, getProjectTargetRows, getProjectTargetVersions, notifyProjectTargetVersion, previewProjectTargetVersion } from '../db/architecture';
import { getGoals } from '../db/goals';
import { getSellingPoints } from '../db/selling';
import { ensureVoiceTables } from '../db/voice';
import { measureAnnualSync } from '../productionSavingInsight';
import { priceDate } from '../priceDate';
import { protectAiWrite } from './dataSafety';
import { sumBomCostStrict, type AiToolResult, type RunContext } from './contracts';
import { calcSkuCost } from '../skuCalc';
import { materialInsightSavePlan } from './materialInsightWrite';
import { listHistoricalPrices } from '../db/historicalPrices';

type Row = Record<string, any>;
type Operation = { entity: string; action: 'create' | 'update' | 'delete'; id?: number | string; values?: Row };
type Entity = { table: string; label: string; fields: string; required?: string; unique?: string; actions?: string[]; pk?: string };

// Explicit business fields, never an arbitrary table/SQL/settings gateway. Histories and original files remain immutable.
export const BUSINESS_ENTITIES: Record<string, Entity> = {
  project: { table:'projects', label:'项目', fields:'code name project_type stage tier status category screen_size resolution refresh_rate panel_type specs target_price financial_target_cost charter_assumptions reference_project_id profit_rate quote_date base_config expected_quantity sort_order', required:'code name', unique:'code' },
  part: { table:'parts', label:'器件', fields:'name model main_category sub_category category cost specs projects remark price_date trend_enabled trend_query_category trend_category_type', required:'name cost' },
  project_bom: { table:'project_boms', label:'项目 BOM 原行', fields:'project_id part_id module_name part_name part_model part_specs part_cost quantity main_category sub_category cost_layer remark custom_data ref_project_id is_reference reference_remark', required:'project_id part_name module_name part_cost quantity' },
  product_category: { table:'product_categories', label:'产品品类', fields:'name sort_order', required:'name', unique:'name' },
  project_group: { table:'project_groups', label:'项目分组', fields:'name color sort_order', required:'name', unique:'name' },
  project_group_member: { table:'project_group_members', label:'分组成员', fields:'group_id project_id', required:'group_id project_id', unique:'group_id project_id' },
  module: { table:'modules', label:'项目模块信息', fields:'project_id name module_category description category', required:'project_id name', unique:'project_id name' },
  bom_custom_column: { table:'project_bom_custom_columns', label:'BOM 自定义列', fields:'project_id field_key title data_type sort_order', required:'project_id field_key title data_type', unique:'project_id field_key' },
  part_supplier: { table:'part_suppliers', label:'器件供应商报价', fields:'part_id supplier_name price share_ratio is_active remark', required:'part_id supplier_name price', unique:'part_id supplier_name' },
  project_supplier: { table:'project_suppliers', label:'整机供应商报价', fields:'project_id supplier_name quoted_price share_ratio is_active remark', required:'project_id supplier_name quoted_price', unique:'project_id supplier_name' },
  supplier_profile: { table:'supplier_profiles', label:'供应商档案', fields:'supplier_name category contact phone rating remark address province city longitude latitude', required:'supplier_name', unique:'supplier_name' },
  supplier_site: { table:'supplier_sites', label:'供应商工厂与地图', fields:'supplier_name site_name address province city longitude latitude contact phone is_primary remark', required:'supplier_name site_name' },
  competitor: { table:'competitors', label:'竞品', fields:'brand model tier category screen_size resolution refresh_rate panel_type specs market_price bom_cost platform_fee_rate remark sort_order', required:'brand model market_price bom_cost', unique:'brand model' },
  competitor_bom: { table:'competitor_boms', label:'竞品 BOM 与成本依据', fields:'competitor_id part_name part_model module_name estimated_cost quantity cost_evidence_json', required:'competitor_id part_name module_name estimated_cost quantity' },
  competitor_part: { table:'competitor_parts', label:'竞品器件', fields:'name model main_category sub_category category cost specs remark', required:'name cost' },
  project_target: { table:'project_targets', label:'项目目标成本', fields:'project_id domain target_cost remark', required:'project_id domain target_cost', unique:'project_id domain' },
  project_target_feature: { table:'project_target_features', label:'目标特性分配', fields:'project_id domain feature_name is_new voice prev_cost target_cost sort_order', required:'project_id domain feature_name prev_cost target_cost' },
  project_measure: { table:'project_measures', label:'谈价与降本跟进', fields:'project_id main_category measure status due_date owner remark', required:'project_id measure' },
  cost_review: { table:'project_cost_reviews', label:'成本评审', fields:'project_id stage reviewed_cost reviewer reviewed_at remark', required:'project_id stage reviewed_cost reviewer' },
  feature: { table:'product_features', label:'竞争特性', fields:'name weight', required:'name weight', unique:'name' },
  score: { table:'product_scores', label:'竞争特性评分', fields:'ref_type ref_id feature_id score', required:'ref_type ref_id feature_id score', unique:'ref_type ref_id feature_id' },
  project_dimension: { table:'project_competitive_dimensions', label:'项目竞争维度', fields:'project_id feature_id name sort_order enabled', required:'project_id feature_id name', unique:'project_id feature_id' },
  module_feature: { table:'module_feature_links', label:'模块特性关联', fields:'module_name feature_id', required:'module_name feature_id', unique:'module_name feature_id' },
  project_module_feature: { table:'project_module_feature_links', label:'项目模块特性关联', fields:'project_id module_name feature_id', required:'project_id module_name feature_id', unique:'project_id module_name feature_id' },
  part_alias: { table:'part_aliases', label:'器件名称对应', fields:'module_name alias_name alias_model canonical_name canonical_model main_category sub_category', required:'module_name alias_name canonical_name', unique:'module_name alias_name alias_model' },
  module_rule: { table:'module_rules', label:'模块识别规则', fields:'keywords module main_category sub_category sort_order', required:'keywords module main_category' },
  voice_item: { table:'voice_item', label:'用户原声', fields:'content source product project_id source_platform source_product collected_at', required:'content product', unique:'product project_id content' },
  voice_dimension: { table:'voice_dimension', label:'原声维度与人工决策', fields:'name weight product project_id module_name kind kano_category decision rationale confirmed spec_keys verification_status archived', required:'name weight product' },
  selling_point: { table:'selling_points', label:'产品卖点', fields:'project_id product name description positive negative sort_order', required:'project_id name' },
  selling_point_module: { table:'selling_point_modules', label:'卖点模块关联', fields:'selling_point_id module_name', required:'selling_point_id module_name', unique:'selling_point_id module_name' },
  selling_point_dimension: { table:'selling_point_dims', label:'卖点原声关联', fields:'selling_point_id voice_dimension_id', required:'selling_point_id voice_dimension_id', unique:'selling_point_id voice_dimension_id' },
  spec_template: { table:'project_spec_templates', label:'项目规格模板', fields:'project_id spec_name spec_value sort_order', required:'project_id spec_name', unique:'project_id spec_name' },
  category_spec_field: { table:'category_spec_fields', label:'品类规格字段', fields:'category_id category_name field_key field_label data_type unit options_json group_name sort_order required compare_direction active', required:'category_name field_key field_label data_type', unique:'category_name field_key' },
  project_spec_value: { table:'project_spec_values', label:'项目规格值', fields:'project_id field_id value_text', required:'project_id field_id value_text', unique:'project_id field_id' },
  worklog: { table:'work_logs', label:'工作手账与待办', fields:'project_id work_project log_date title content category tags is_todo done stage record_type impact next_action importance due_at evidence_json', required:'content title' },
  work_summary: { table:'work_summaries', label:'工作总结', fields:'title content start_date end_date', required:'title content' },
  ai_goal: { table:'ai_goals', label:'AI 工作目标', fields:'text status progress linked_project', required:'text' },
  material_series: { table:'material_price_series', label:'原材图表置顶', fields:'pinned', actions:['update'] },
  material_category: { table:'material_categories', label:'物料洞察品类', fields:'category_name', required:'category_name', unique:'category_name' },
  analysis_artifact: { table:'analysis_artifacts', label:'分析资料', fields:'artifact_type title summary data_json source_json data_fingerprint source_version_ids', required:'title summary data_json source_json' },
  analysis_meta: { table:'analysis_item_meta', label:'资料分类与收藏', fields:'item_key domain object_type object_id object_name favorite archived', required:'item_key', pk:'item_key' },
  negotiation: { table:'negotiation_items', label:'供应商议价事项', fields:'project_id quote_line_id module_name material_name specs benchmark_supplier benchmark_price target_supplier target_price current_price status note', required:'project_id material_name current_price target_price' },
  quote_terms: { table:'supplier_quote_batches', label:'报价商业条件', fields:'currency tax_mode tax_rate pricing_mode freight_mode freight_amount order_quantity valid_until lead_time', actions:['update'] },
  quote_line: { table:'supplier_quote_lines', label:'报价明细价格核对', fields:'quantity unit_price', actions:['update'] },
};
export const BUSINESS_TOOL_INSTRUCTIONS='【业务维护与自建工具】用 query_business_data 查询目录、字段、准确 ID 和原值；不唯一先澄清。write_business_data 经完整预览、人审、恢复点和日志维护业务。同一任务中互不依赖的普通改动合成一次 operations 预览，确认由工具卡完成。洞察用工具返回的 review_id 按 material_insight 保存。save_business_tool 只编排 JSON 业务模板，custom_tools 发现；不执行代码或改安全策略。未知价不补零，原稿和冻结历史不覆写；取消/未知不重放。';
const WORKFLOWS: Record<string, string> = {
  part_price_baseline:'update id=器件 ID，values={rationale?:说明}。沿用器件库当前价格证据的最低价，保留器件参考价。',
  project_spec_baseline:'create values={project_id:项目 ID}。按项目当前品类与规格冻结版本，旧版本可读。',
  project_change_package:'create values={project_id,title,trigger_type?,before_value?,after_value?,source_bom_version_id?,rationale?}。创建变更包草稿，明细可在项目成本规划维护。',
  project_target_version:'create values={project_id,target_cost}。目标含平台费，程序使用此项目的费率、当前 BOM 和已冻结来源核算。',
  material_insight:'create values={review_id:物料行情洞察工具返回的审核稿ID,trend_item_id?:准确物料ID}；完整结论和来源存入物料洞察，缺少对象自动新增；同名多目标先 read id=review_id 读取候选。不接收模型自编来源或任意新结论，保留低置信及历史。',
  project_plan:'create values={code,name,category?,specs?,financial_target_cost?,skus:[{sku_code,sku_name?,spec_desc?,target_cost?}]}；一次建立项目与各配置，BOM 空着，目标成本含平台分摊费；不猜价格或规格。',
  sku:'values 支持 project_id、sku_code、sku_name、spec_desc、target_cost（含平台分摊费，未知 null）、bom_state（新建默认 planned 空 BOM，明确沿用基础 BOM 时 ready）、remark、supplier_name；已有 BOM 不得改成 planned 清空。',
  sku_bom:'SKU 器件增删改／整模块移除；先读取本工具返回的 basis 和 row_index，程序生成严格差异并保留父 BOM。',
  category_platform_fee:'values={category_ids:[准确品类ID],rate:百分比}；统一更新品类及项目，历史冻结版本保留。',
  material_import:'values={file_hash:审核稿原文件哈希,replace_conflicts:是否采用新版同月价格}；完整预览原单元格事实后审批入库，缺价保持未知、历史追加。',
  bom_version:'先 read entity=bom_version,project_id 读取 current_basis；create values={project_id,basis,version_name,stage?,quote_date?}，冻结当前真实 BOM/规格/SKU 并保留旧版本。不是供应商正式报价。',
  tender_award:'先 read 读取 project_id 的已审报价候选；update values={project_id,batch_id,config,expected_fingerprint,final_quote,rationale?,review_summary?,accept_historical_bom?}，关联实际原稿、配置与冻结依据。',
  competitor_module_map:'update values={competitor_id,project_id,sku_code?,mapping:{竞品实际模块:本项目实际模块}}；只采用人工/研发已确认的对应，不猜模块。',
  supplier_categories:'update id=供应商档案 ID，values={categories:[实际供货品类]}；同步地图与档案，不把项目名称当供应商。',
  material_project_link:'先 read entity=material_project_link,id=原材系列ID,project_id=项目ID；create/update values={series_id,link:{id,projectId,skuId,bomKey,baselinePeriod,baselinePointId,baselinePrice,seriesKey,scopeFingerprint,method,min,max,basisCost,evidence,confirmedAt}}；delete id=关联ID@系列ID；只记录理论影响依据，不形成降本成果。',
  measure_outcome:'update id=谈价跟进ID，values={detail:{phase,beforePrice,afterPrice,plannedQuantity,purchasedQuantity,effectiveDate,sameBasisConfirmed,purchaseEvidence},source_type:quote_line/bom_version,source_id,annual_sync?:{enabled,year?,quantity?,year_change_confirmed?}}；按实际来源核验，生效采购量同步年度测算，实际收益需采购依据。',
  quote_import:'用 prepare_quote_import_review(open_review=false) 准备后，create values={project_id,file_hash,revision,quote_kind?:exploratory/bid,supplier_name?,currency?,tax_mode?}。以真实草稿为准，一次人工确认写入原稿及所选项目、SKU 或报价；仅可补用户明确提供的供应商和口径，原表有冲突时打开审核处理。',
  competitor_import:'使用 prepare_competitor_import_review 识别原附件并打开完整审核，不猜模块或成本。',
};
const REF_TABLES: Record<string, string> = { project_id:'projects',part_id:'parts',competitor_id:'competitors',group_id:'project_groups',feature_id:'product_features',field_id:'category_spec_fields',category_id:'product_categories',selling_point_id:'selling_points',voice_dimension_id:'voice_dimension',quote_line_id:'supplier_quote_lines',reference_project_id:'projects',ref_project_id:'projects' };
const nullable = new Set(['project_bom.part_cost','competitor_bom.estimated_cost','competitor_bom.quantity','competitor.market_price','competitor.bom_cost','project.expected_quantity','score.score','quote_terms.tax_rate','quote_terms.freight_amount','quote_terms.order_quantity']);
const flags = new Set('is_active is_primary is_new enabled active confirmed archived favorite pinned is_todo done required is_reference trend_enabled'.split(' '));
const names = new Set('code name brand supplier_name site_name category_name part_name field_key field_label spec_name material_name module_name module measure domain content title'.split(' '));
const wordList = (text = '') => text.split(' ').filter(Boolean);
const object = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const stable = (value: unknown) => JSON.stringify(value, (_key, v) => object(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
async function hash(value: unknown) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(stable(value))))].map(b=>b.toString(16).padStart(2,'0')).join(''); }
function fail(message: string): never { throw new Error(message); }
function positiveId(value: unknown, label = 'id'): number { return typeof value==='number' && Number.isSafeInteger(value) && value>0 ? value : fail(`${label} 须为查询返回的准确正整数 ID`); }
function safeObject(value: unknown, label: string): Row {
  if(!object(value) || Object.keys(value).some(k=>['__proto__','constructor','prototype'].includes(k))) fail(`${label} 必须为有效对象，不得含可执行内容或特殊属性`);
  return value;
}
function definition(entity: string) { return Object.hasOwn(BUSINESS_ENTITIES,entity) ? BUSINESS_ENTITIES[entity] : fail(`未知或受保护的数据类型「${entity}」；请先查询 catalog`); }
async function columns(entity: string) {
  const def=definition(entity),d=await getDb();
  if(entity==='ai_goal') await getGoals();
  if(entity==='project_target_feature') await getTargetFeatures(0);
  if(entity.startsWith('selling_point') || ['spec_template','module'].includes(entity)) await getSellingPoints(0);
  if(entity.startsWith('voice_')) await ensureVoiceTables();
  const fields=await d.select<Row[]>(`PRAGMA table_info(${def.table})`);
  if(!fields.length) fail(`${def.label}尚未初始化，请先打开对应业务入口`);
  return fields;
}
function validateValue(entity: string,key: string,value: unknown,cols: Row[]) {
  const column=cols.find(c=>c.name===key);
  if(!column)fail(`${entity}.${key} 当前版本不存在；请刷新字段清单`);
  if(value===null) { if(nullable.has(`${entity}.${key}`))return null;fail(`${key} 不能留空；未知价格不能按零处理`); }
  if(/INT|REAL|NUM|FLOAT|DOUBLE/i.test(column.type)) {
    if(typeof value!=='number' || !Number.isFinite(value))fail(`${key} 须为有限数字；不得将空白、布尔或未知价格换成零`);
    // SQLite's original quantity column has INTEGER affinity but BOM usage legitimately includes fractions.
    if((key.endsWith('_id') || flags.has(key) || ['sort_order','rating','positive','negative'].includes(key)) && !Number.isSafeInteger(value))fail(`${key} 须为整数`);
    if(flags.has(key) && value!==0 && value!==1)fail(`${key} 只允许 0 或 1`);
    if(!['longitude','latitude'].includes(key) && value<0)fail(`${key} 不能为负数`);
    if(key==='quantity' && value<=0)fail('单台用量须大于零；移除器件请使用删除操作');
    if(['share_ratio','platform_fee_rate','profit_rate'].includes(key) && value>100)fail(`${key} 不能超过 100%`);
    if(key==='longitude' && Math.abs(value)>180 || key==='latitude' && Math.abs(value)>90)fail(`${key} 超出地理坐标范围`);
    if(key==='rating' && value>5)fail('供应商评分只允许 0–5');
    if(entity==='score' && key==='score' && value>10)fail('竞争特性评分只允许 0–10');
    return value;
  }
  if(typeof value!=='string' || value.length>12000)fail(`${key} 须为不超过 12000 字的文本`);
  if(names.has(key) && !value.trim())fail(`${key} 不能为空`);
  if(key.endsWith('_json') || ['custom_data','source_version_ids','spec_keys'].includes(key)) { try{JSON.parse(value);}catch{fail(`${key} 须为有效 JSON 文本`);} }
  if(['quote_date','price_date','due_date','start_date','end_date','log_date','valid_until'].includes(key) && value){
    if(['quote_date','price_date'].includes(key))return priceDate(value);
    const date=new Date(value+'T00:00:00Z');
    if(!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0,10)!==value)fail(`${key} 须为真实 YYYY-MM-DD 日期`);
  }
  return value;
}
async function rowOf(entity: string,id: unknown) {
  const def=definition(entity),pk=def.pk || 'id';
  if(def.pk){if(typeof id!=='string' || !id || id.length>200)fail('item_key 须为准确资料键');}else positiveId(id);
  return (await (await getDb()).select<Row[]>(`SELECT * FROM ${def.table} WHERE ${pk}=?`,[id]))[0] || null;
}
const recipePrefix='ai_business_tool:';
export async function listBusinessRecipes() {
  if(isDataLocked())fail('请先登录');
  return (await (await getDb()).select<{key:string;value:string}[]>("SELECT key,value FROM settings WHERE key LIKE 'ai_business_tool:%' ORDER BY key")).map(row=>({key:row.key,...validateRecipe(JSON.parse(row.value))}));
}
function templateInputs(value: unknown,result=new Set<string>(),depth=0): Set<string> {
  if(depth>16)fail('自定义工具参数嵌套过深');
  if(object(value)){
    safeObject(value,'模板');
    if(Object.hasOwn(value,'$input')) { if(Object.keys(value).length!==1 || typeof value.$input!=='string' || !/^[a-z][a-z0-9_]{0,63}$/.test(value.$input))fail('输入占位只允许 {$input:"字段名"}');result.add(value.$input); }
    else for(const item of Object.values(value))templateInputs(item,result,depth+1);
  }else if(Array.isArray(value))for(const item of value)templateInputs(item,result,depth+1);
  return result;
}
export function validateOperations(value: unknown,template=false,limit=MAX_OPERATIONS): Operation[] {
  if(!Array.isArray(value) || !value.length || value.length>limit)fail('单次支持 1–'+limit+' 项普通操作。完整 BOM 请用报价导入');
  for(const item of value){
    const op=safeObject(item,'操作');
    if(Object.keys(op).some(k=>!['entity','action','id','values'].includes(k)) || typeof op.entity!=='string' || !['create','update','delete'].includes(op.action))fail('操作仅接受 entity、action、id、values；不接受 SQL、脚本或授权字段');
    const def=Object.hasOwn(BUSINESS_ENTITIES,op.entity)?definition(op.entity):null;
    if(!def && (!Object.hasOwn(WORKFLOWS,op.entity) || op.entity==='competitor_import'))fail(`「${op.entity}」不支持直接写入；请先查询对应审核工具`);
    if(def?.actions && !def.actions.includes(op.action))fail(`${def.label}只允许 ${def.actions.join('、')}`);
    if(op.action==='delete' && op.values!==undefined)fail('删除不接受 values，请先读取准确目标 ID');
    if(op.action!=='delete'){
      const values=safeObject(op.values,'values');
      if(!Object.keys(values).length)fail('请至少提供一个实际修改字段');
      if(def && Object.keys(values).some(k=>!wordList(def.fields).includes(k)))fail(`${def.label}含未开放或不可修改字段，请先读取 schema`);
    }
    if(!template && def){if(op.action==='create' && op.id!==undefined)fail('新增不接受目标 id');if(op.action!=='create'){if(def.pk){if(typeof op.id!=='string' || !op.id)fail('请传准确 item_key');}else positiveId(op.id);}}
  }
  if(value.some(op=>!Object.hasOwn(BUSINESS_ENTITIES,op.entity)) && value.length!==1)fail('此业务流程沿用独立审核事务，请分次执行；本次未开始任何写入');
  if(new Set(value.filter(op=>op.id!==undefined).map(op=>`${op.entity}:${stable(op.id)}`)).size!==value.filter(op=>op.id!==undefined).length)fail('同一记录请合并成一次修改，不能在一批内重复操作');
  return value;
}
export function validateRecipe(value: unknown) {
  const row=safeObject(value,'自定义工具');
  if(Object.keys(row).some(k=>!['name','description','operations'].includes(k)) || typeof row.name!=='string' || !/^[a-z][a-z0-9_]{0,63}$/.test(row.name) || typeof row.description!=='string' || !row.description.trim() || row.description.length>1000)fail('工具需要英文小写代号、用途说明和明确业务操作模板');
  const operations=validateOperations(row.operations,true);
  templateInputs(operations);
  if(stable(row).length>16000)fail('自定义工具定义过大，请缩小到一项具体业务');
  return {name:row.name,description:row.description,operations};
}
async function expandOperations(args: Row) {
  if(!args.custom_tool){if(args.inputs!==undefined)fail('inputs 仅用于自定义工具');return {operations:validateOperations(args.operations),recipe:null};}
  if(args.operations!==undefined)fail('自定义工具与直接操作不能同时提交');
  if(typeof args.custom_tool!=='string' || !/^[a-z][a-z0-9_]{0,63}$/.test(args.custom_tool))fail('自定义工具代号无效');
  const row=(await (await getDb()).select<Row[]>('SELECT value FROM settings WHERE key=?',[recipePrefix+args.custom_tool]))[0];
  if(!row)fail('自定义工具不存在，请先读取 custom_tools');
  const recipe=validateRecipe(JSON.parse(row.value)),inputs=safeObject(args.inputs || {},'inputs'),needed=templateInputs(recipe.operations);
  if(Object.keys(inputs).some(key=>!needed.has(key)) || [...needed].some(key=>!Object.hasOwn(inputs,key)))fail(`请只提供工具声明的输入：${[...needed].join('、') || '无'}`);
  const replace=(value:any):any=>object(value)?Object.hasOwn(value,'$input')?inputs[value.$input]:Object.fromEntries(Object.entries(value).map(([k,v])=>[k,replace(v)])):Array.isArray(value)?value.map(replace):value;
  return {operations:validateOperations(replace(recipe.operations)),recipe};
}

export async function queryBusinessData(args: Row):Promise<Row> {
  if(isDataLocked())fail('请先登录');
  const action=args.action || 'catalog';
  if(action==='custom_tools'){
    const all=await listBusinessRecipes(),offset=args.offset ?? 0,limit=args.limit ?? 10;
    if(!Number.isSafeInteger(offset) || offset<0 || !Number.isSafeInteger(limit) || limit<1 || limit>100)fail('工具分页 offset≥0，limit 为 1–100');
    if(args.id!==undefined && (typeof args.id!=='string' || !/^[a-z][a-z0-9_]{0,63}$/.test(args.id)))fail('自定义工具 id 使用准确英文代号');
    const selected=args.id?all.filter(r=>r.name===args.id):all,tools=selected.slice(offset,offset+limit).map(recipe=>({...recipe,inputs:[...templateInputs(recipe.operations)]}));
    if(new TextEncoder().encode(JSON.stringify(tools)).length>30000)fail('工具定义本页过大，请减小 limit 或用 id 读取单个工具');
    return {tools,totalRows:selected.length,nextOffset:offset+tools.length<selected.length?offset+tools.length:null,execute:'write_business_data(custom_tool=工具代号,inputs=实际值)。保存定义不等于批准执行，每次执行均重新预览和审核。'};
  }
  if(action==='catalog')return {entities:Object.entries(BUSINESS_ENTITIES).map(([entity,def])=>({entity,label:def.label,actions:def.actions || ['create','update','delete']})),workflows:WORKFLOWS,readOnly:{
    quote_comparison:'read project_id，返回同项目可用于差额图的已审批次、配置与口径。',
    historical_price:'read search=型号或描述，查独立历史单价及原文件、工作表、原行。',
  },customTools:'query_business_data(action=custom_tools)；save_business_tool 保存可复用 JSON 操作模板，write_business_data 执行。',protected:'账户、密钥、外发授权、安全策略、审计、不可变原稿和冻结历史不接受直接覆写。'};
  if (action==='read' && args.entity==='historical_price') {
    const offset=args.offset ?? 0, limit=args.limit ?? 30;
    if(!Number.isSafeInteger(offset) || offset<0 || !Number.isSafeInteger(limit) || limit<1 || limit>100) fail('分页 offset≥0，limit 为 1–100');
    if(args.search!==undefined && (typeof args.search!=='string' || args.search.length>160)) fail('搜索词请使用准确描述或型号，长度不超过 160');
    const {rows,total}=await listHistoricalPrices(args.search || '',offset,limit);
    return {rows:rows.map(({archive_dir,archive_name,...source})=>source),totalRows:total,nextOffset:offset+rows.length<total ? offset+rows.length : null};
  }
  if(action==='schema' && Object.hasOwn(WORKFLOWS,args.entity) && !Object.hasOwn(BUSINESS_ENTITIES,args.entity))return {entity:args.entity,workflow:WORKFLOWS[args.entity],note:'这是已有业务审核流程，按上面明确的字段准备单项操作，不接受普通表字段或 SQL。'};
  if (action==='read' && args.entity==='quote_comparison') {
    const rows = await getQuoteComparisonHistory(positiveId(args.project_id,'项目 ID'));
    const offset = args.offset ?? 0, limit = args.limit ?? 30;
    if (!Number.isSafeInteger(offset) || offset<0 || !Number.isSafeInteger(limit) || limit<1 || limit>100) fail('分页 offset≥0，limit 为 1–100');
    return { rows:rows.slice(offset,offset+limit), totalRows:rows.length, nextOffset:offset+limit<rows.length ? offset+limit : null };
  }
  if (action==='read' && args.entity==='part_price_baseline') {
    const id = positiveId(args.id,'器件 ID');
    const part = await rowOf('part',id);
    if (!part) fail('器件不存在');
    return {id, name:part.name, evidence:(await getPartPriceEvidence([id]))[id] || null, instruction:WORKFLOWS.part_price_baseline};
  }
  if (action==='read' && ['project_spec_baseline','project_change_package','project_target_version'].includes(args.entity)) {
    const id = positiveId(args.project_id,'项目 ID');
    const project = await getProject(id);
    if (!project) fail('项目不存在');
    const rows = args.entity==='project_spec_baseline' ? [await getLatestProjectSpecBaseline(id)].filter(Boolean)
      : args.entity==='project_change_package' ? (await getChangePackages(id)).slice(0,20) : (await getProjectTargetVersions(id)).slice(0,20);
    return {project_id:id, code:project.code, category:project.category, rows, instruction:WORKFLOWS[args.entity]};
  }
  if(args.entity==='sku_bom'){
    const basis=await getSkuBomBasis(positiveId(args.project_id,'project_id'),args.id==null?undefined:positiveId(args.id),false);
    const offset=args.offset ?? 0,limit=args.limit ?? 30;
    if(!Number.isSafeInteger(offset) || offset<0 || !Number.isSafeInteger(limit) || limit<1 || limit>100)fail('SKU 分页 offset≥0，limit 为 1–100');
    return {project_id:args.project_id,id:basis.sku?.id || null,basis:await hash([basis.expectedBOM,basis.expectedSku]),sku:basis.sku || null,total:basis.sku?.bom_state==='planned' || !basis.boms.length?null:sumBomCostStrict(basis.boms).total,totalRows:basis.boms.length,modules:[...new Set(basis.boms.map(r=>r.module_name))],rows:basis.boms.slice(offset,offset+limit).map((r,i)=>({row_index:offset+i+1,part_name:r.part_name,part_model:r.part_model,part_specs:r.part_specs,module_name:r.module_name,quantity:r.quantity,part_cost:r.part_cost,price_state:r.price_state,main_category:r.main_category,sub_category:r.sub_category,cost_layer:r.cost_layer})),nextOffset:offset+limit<basis.boms.length?offset+limit:null,instruction:'使用 row_index 精确定位本次读取原行，values.basis 必须带回；不猜同名器件，不把单页当完整 BOM。'};
  }
  if(args.entity==='sku')return {rows:await getSkus(positiveId(args.project_id,'project_id'))};
  if(args.entity==='category_platform_fee')return getPlatformFeeContext();
  if(args.entity==='bom_version'){
    await ensureArchitectureData();const id=positiveId(args.project_id),sku=await getSkuBomBasis(id,undefined,true),project=await rowOf('project',id),versions=await (await getDb()).select<Row[]>('SELECT * FROM project_bom_versions WHERE project_id=? ORDER BY id DESC LIMIT 30',[id]);
    return {project_id:id,current_basis:await hash([project,sku.expectedBOM,await affectedBasis([{projects:[id]}])]),currentRows:sku.base.length,versions,instruction:WORKFLOWS.bom_version};
  }
  if(args.entity==='material_insight'){const plan=await materialInsightSavePlan(args.id);return {before:plan.before,after:plan.after,candidates:plan.candidates,instruction:WORKFLOWS.material_insight};}
  if(args.entity==='tender_award')return {candidates:await getTenderAwardCandidates(positiveId(args.project_id,'project_id'),args.id==null?undefined:positiveId(args.id)),current:await getTenderAwardBinding(args.project_id),instruction:WORKFLOWS.tender_award};
  if(args.entity==='competitor_module_map'){
    const competitorId=positiveId(args.id,'竞品 ID'),projectId=positiveId(args.project_id,'project_id'),own=await getSkuBomBasis(projectId,args.filters?.sku_id==null?undefined:positiveId(args.filters.sku_id),true);
    return {current:await getCompetitorModuleMap(competitorId,projectId),ownModules:[...new Set(own.boms.map(r=>r.module_name))],competitorModules:[...new Set((await getCompetitorBOMs(competitorId)).map(r=>r.module_name))],sku:own.sku || null,instruction:WORKFLOWS.competitor_module_map};
  }
  if(args.entity==='supplier_categories')return {mapping:await getSupplierCategoryMap(),instruction:WORKFLOWS.supplier_categories};
  if(args.entity==='material_project_link'){
    const id=positiveId(args.id,'原材系列 ID'),series=(await getMaterialPriceSeries()).find(r=>r.id===id);if(!series)fail('原材系列不存在');
    const scope=args.project_id?await getMaterialProjectScope(positiveId(args.project_id),args.filters?.sku_id==null?null:positiveId(args.filters.sku_id)):null;
    return {series,seriesKey:priceSeriesKey(series),current:await getMaterialProjectLinks(id),points:await getMaterialPricePoints(id,100),scope:scope?{...scope,scopeFingerprint:materialScopeFingerprint(scope,null),totalRows:scope.rows.length,rows:scope.rows.slice(0,30),instruction:'默认仅返回前 30 条 BOM。整机影响用 bomKey=null；具体物料依据须完整查询准确器件，不猜同料分行。'}:null,instruction:WORKFLOWS.material_project_link};
  }
  const entity=String(args.entity || ''),def=definition(entity),cols=await columns(entity),allowed=wordList(def.fields).filter(k=>cols.some(c=>c.name===k));
  if(action==='schema')return {entity,label:def.label,pk:def.pk || 'id',actions:def.actions || ['create','update','delete'],requiredOnCreate:wordList(def.required),fields:allowed.map(key=>({key,type:/INT|REAL|NUM|FLOAT|DOUBLE/i.test(cols.find(c=>c.name===key)!.type)?'number':'string',integer:key.endsWith('_id') || flags.has(key) || ['sort_order','rating','positive','negative'].includes(key),nullable:nullable.has(`${entity}.${key}`),enum:enumFields[`${entity}.${key}`] || null,reference:REF_TABLES[key] || null})),note:'修改仅传实际需要更改的字段；更新、删除先读取准确 ID。同 BOM 同料分行保留，不去重。'};
  if(action!=='read')fail('action 使用 catalog/schema/read/custom_tools');
  const d=await getDb(),filters=safeObject(args.filters || {},'filters'),offset=args.offset ?? 0,limit=args.limit ?? 30;
  if(!Number.isSafeInteger(offset) || offset<0 || !Number.isSafeInteger(limit) || limit<1 || limit>100)fail('分页 offset≥0，limit 为 1–100');
  const where:string[]=[],values:unknown[]=[];
  for(const [key,value] of Object.entries(filters)){if(!cols.some(c=>c.name===key) || ['image','logo','source_file_base64'].includes(key))fail('筛选含未开放字段');if(key==='id')positiveId(value);else validateValue(entity,key,value,cols);where.push(`${key} IS ?`);values.push(value);}
  if(args.project_id!==undefined){positiveId(args.project_id,'project_id');if(cols.some(c=>c.name==='project_id')){where.push('project_id=?');values.push(args.project_id);}else if(entity==='quote_line'){where.push('batch_id IN(SELECT id FROM supplier_quote_batches WHERE project_id=?)');values.push(args.project_id);}else fail('此数据类型不支持 project_id，请用准确 filters');}
  if(args.id!==undefined){const row=await rowOf(entity,args.id);if(row){const {image,logo,source_file_base64,...safe}=row;if(stable(safe).length>32000)fail('此记录内容过大，请通过原业务审核入口读取');return {entity,rows:[safe],nextOffset:null};}return {entity,rows:[],nextOffset:null};}
  if(cols.some(c=>c.name==='is_deleted'))where.push('COALESCE(is_deleted,0)=0');
  const condition=where.length?` WHERE ${where.join(' AND ')}`:'';
  const count=(await d.select<Row[]>(`SELECT COUNT(*) AS total FROM ${def.table}${condition}`,values))[0].total;
  const rows=await d.select<Row[]>(`SELECT * FROM ${def.table}${condition} ORDER BY ${def.pk || 'id'} LIMIT ? OFFSET ?`,[...values,limit,offset]);
  // Do not emit images or original file blobs as model context.
  const compact=rows.map(({image,logo,source_file_base64,...row})=>row);
  if(stable(compact).length>32000)fail('本页内容过大，请减小 limit 或使用单记录读取');
  return {entity,totalRows:count,rows:compact,offset,nextOffset:offset+rows.length<count?offset+rows.length:null};
}

type Plan = { operation:Operation; before:Row|null; after:Row|null; dependencies:unknown[]; projects:number[]; cols:Row[] };
const enumFields:Record<string,string[]>={
  'project_bom.cost_layer':['material','packaging','odm_processing'],
  'bom_custom_column.data_type':['text','number'],
  'category_spec_field.data_type':['text','number','select','boolean'],
  'category_spec_field.compare_direction':['higher_better','lower_better','exact_match','manual'],
  'ai_goal.status':['active','paused','done'],
  'score.ref_type':['project','competitor'],
  'negotiation.status':['draft','sent','agreed','closed'],
};
async function references(entity:string,row:Row) {
  const result:unknown[]=[],d=await getDb();
  for(const [key,table] of Object.entries(REF_TABLES)){
    const value=row[key];
    if(value===0 && wordList(definition(entity).required).includes(key) && !(key==='project_id' && ['module','voice_item','voice_dimension','selling_point','spec_template'].includes(entity)))fail(`${key} 须为实际存在的正整数 ID`);
    if(value===undefined || value===null || value===0)continue;
    positiveId(value,key);
    const parent=(await d.select<Row[]>(`SELECT * FROM ${table} WHERE id=?${table==='projects'?' AND COALESCE(is_deleted,0)=0':''}`,[value]))[0];
    if(!parent)fail(`${key}=${value} 不存在或已删除，请重新查询准确目标`);
    const {image,logo,...safe}=parent;result.push({key,value,row:safe});
    if(entity==='project_spec_value' && key==='field_id'){
      const project=(await d.select<Row[]>('SELECT category FROM projects WHERE id=?',[row.project_id]))[0];
      if(!project || parent.category_name!==project.category || parent.active!==1)fail('规格字段不属于项目当前品类，或已经停用');
    }
    if(entity==='category_spec_field' && key==='category_id' && parent.name!==row.category_name)fail('品类 ID 与名称不一致，请核对');
    if(['quote_line_id','selling_point_id','voice_dimension_id'].includes(key) && row.project_id && parent.project_id && parent.project_id!==row.project_id)fail(`${key} 不属于当前项目，不能混用其他项目的依据`);
  }
  if(row.ref_type){
    const table=row.ref_type==='project'?'projects':row.ref_type==='competitor'?'competitors':fail('评分对象只能是项目或竞品');
    const parent=(await d.select<Row[]>(`SELECT id FROM ${table} WHERE id=?`,[positiveId(row.ref_id,'ref_id')]))[0];if(!parent)fail('评分对象不存在');result.push({ref:parent});
  }
  if(entity==='negotiation' && row.quote_line_id){const [batch]=await d.select<Row[]>('SELECT b.project_id FROM supplier_quote_lines l JOIN supplier_quote_batches b ON b.id=l.batch_id WHERE l.id=?',[row.quote_line_id]);if(batch?.project_id!==row.project_id)fail('报价明细不属于当前项目');}
  return result;
}
async function assertDeleteSafe(entity:string,current:Row) {
  const def=definition(entity),d=await getDb();
  const existing=new Set((await d.select<Row[]>("SELECT name FROM sqlite_master WHERE type='table'")).map(r=>r.name));
  if(['project','project_bom','analysis_meta','material_series'].includes(entity))return;
  if(entity==='product_category'){
    if(current.name==='未分类')fail('默认未分类品类不能删除');
    if((await d.select('SELECT id FROM projects WHERE category=? AND COALESCE(is_deleted,0)=0 LIMIT 1',[current.name])).length || (await d.select('SELECT id FROM category_spec_fields WHERE category_name=? LIMIT 1',[current.name])).length)fail('此品类仍有项目或规格字段，请先调整归属再删除');
  }
  for(const [key,table] of Object.entries(REF_TABLES)){
    if(table!==def.table)continue;
    for(const other of Object.values(BUSINESS_ENTITIES)){
      if(!wordList(other.fields).includes(key))continue;
      if(!existing.has(other.table))continue;
      const active=['projects','project_boms'].includes(other.table)?' AND COALESCE(is_deleted,0)=0':'';
      if((await d.select<Row[]>(`SELECT COUNT(*) AS count FROM ${other.table} WHERE ${key}=?${active}`,[current.id]))[0]?.count>0)fail(`${def.label}仍被${other.label}使用，请先处理引用；未删除任何记录`);
    }
  }
  if(entity==='module' && (await d.select('SELECT id FROM project_boms WHERE project_id=? AND module_name=? AND COALESCE(is_deleted,0)=0 LIMIT 1',[current.project_id,current.name])).length)fail('此模块还有项目器件；SKU 模块删除请使用 sku_bom，主项目先处理对应 BOM 原行');
  if(entity==='module' && (await d.select('SELECT id FROM module_items WHERE module_id=? LIMIT 1',[current.id])).length)fail('模块仍有器件库记录，请先处理模块器件，不能留下孤立原行');
  if(entity==='project_measure' && measureAnnualSync(current.saving_detail_json))fail('此跟进已关联年度测算，请从原跟进先撤回年度同步');
  if(entity==='project_target' && current.version_id)fail('此目标属于冻结版本，请在目标版本入口调整，保留历史依据');
  if(entity==='supplier_profile'){
    for(const table of ['part_suppliers','project_suppliers','supplier_sites','supplier_quote_batches'])if((await d.select(`SELECT id FROM ${table} WHERE supplier_name=? LIMIT 1`,[current.supplier_name])).length)fail('供应商仍有关联报价或工厂，请先处理业务引用；原报价不会随档案删除');
  }
}
const catalogKey=(keys:string[],row:Row)=>JSON.stringify(keys.map(k=>String(row[k]??'').trim().toLowerCase()));
async function regularPlan(op:Operation,fields?:Row[],catalog?:Map<string,Row[]>):Promise<Plan> {
  const cols=fields || await columns(op.entity);
  const def=definition(op.entity),before=op.action==='create'?null:await rowOf(op.entity,op.id),d=await getDb();
  if(op.action!=='create' && (!before || before.is_deleted===1))fail(`${def.label} #${op.id} 不存在或已删除；请重新读取`);
  if(op.action==='delete'){await assertDeleteSafe(op.entity,before!);return {operation:op,before,after:null,dependencies:[],projects:before!.project_id?[before!.project_id]:[],cols};}
  const values={...op.values};
  for(const [key,value] of Object.entries(values)){
    values[key]=validateValue(op.entity,key,value,cols);
    if(enumFields[`${op.entity}.${key}`] && !enumFields[`${op.entity}.${key}`].includes(String(value)))fail(`${key} 必须为 ${enumFields[`${op.entity}.${key}`].join('、')}`);
    if(before && ['project_id','part_id','competitor_id','field_id','selling_point_id','voice_dimension_id','feature_id','group_id','ref_type','ref_id','item_key'].includes(key) && before[key]!==value)fail(`${key} 是原记录归属，不能通过修改移动到其他对象；请保留原稿并新增正确记录`);
  }
  if(op.action==='create')for(const key of wordList(def.required))if(!Object.hasOwn(values,key) || typeof values[key]==='string' && !values[key].trim())fail(`${def.label}新增缺少 ${key}，请提供真实值；未知请明确留空，不能按默认零写入`);
  const after={...before,...values};
  if(op.entity==='part')after.main_category ||= '硬件类';
  if(op.entity==='part' && before && values.cost!==undefined && values.cost!==before.cost && values.price_date===undefined)after.price_date='';
  if(after.quantity!=null && (after.part_cost!=null || after.estimated_cost!=null) && !Number.isFinite(after.quantity*(after.part_cost ?? after.estimated_cost)))fail('单行金额超出有效范围，请核对数量与单价');
  const dependencies=await references(op.entity,after);
  const unique=op.entity==='part' && (!before || before.name!==after.name || before.model!==after.model)
    ?catalogKeys.part:wordList(def.unique);
  if(unique.length){
    const candidates=catalog
      ? catalog.get(catalogKey(unique,after)) || []
      :await d.select<Row[]>(`SELECT * FROM ${def.table} WHERE ${unique.map(k=>`lower(trim(COALESCE(${k},'')))=lower(trim(?))`).join(' AND ')}${op.entity==='project'?' AND COALESCE(is_deleted,0)=0':''}`,[...unique.map(k=>String(after[k] ?? ''))]);
    if(candidates.some(row=>before ? row[def.pk || 'id']!==before[def.pk || 'id'] : true))fail(`${def.label}已有相同 ${unique.join(' / ')}；${catalog?'请选择「更新并新增」或按准确 ID 更新':'先读准确 ID 修改，不能重复创建'}`);
    dependencies.push({unique,candidates});
  }
  const projects:number[]=after.project_id?[after.project_id]:[];
  if(op.entity==='project'){
    after.category=after.category || '未分类';
    const fee=await getCategoryPlatformFeeRate(after.category);after.platform_fee_rate=fee ?? before?.platform_fee_rate ?? 0;dependencies.push({category:after.category,fee});
    if(after.reference_project_id===before?.id && after.reference_project_id)fail('项目不能将自己设置为参考项目');
    if(before)projects.push(before.id);
  }
  if(op.entity==='project_bom'){
    if(Object.hasOwn(values,'part_cost'))after.price_state=values.part_cost===null?'unknown':'confirmed';
    if(op.action==='create')after.price_state=after.part_cost===null?'unknown':'confirmed';
    if(after.part_id==null)after.part_id=0;
  }
  if(op.entity==='worklog' && after.project_id){const [project]=await d.select<Row[]>('SELECT name FROM projects WHERE id=?',[after.project_id]);after.work_project=project.name;}
  if(op.entity==='competitor_bom'){
    if(Object.hasOwn(values,'estimated_cost') || op.action==='create')after.price_state=after.estimated_cost===null?'unknown':'confirmed';
    if(Object.hasOwn(values,'quantity') || op.action==='create')after.quantity_state=after.quantity===null?'unknown':'confirmed';
    if(before && ['part_name','part_model','estimated_cost'].some(k=>Object.hasOwn(values,k) && values[k]!==before[k]))after.cost_evidence_json='{}';
    if(Object.hasOwn(values,'cost_evidence_json')){
      const raw=safeObject(JSON.parse(values.cost_evidence_json),'成本依据');
      if(Object.keys(raw).some(k=>!['kind','min','max','date','source','assumption'].includes(k)) || [raw.min,raw.max].some(v=>v!==null && (typeof v!=='number' || !Number.isFinite(v))))fail('成本依据范围必须为数字或明确未知，不能把空白或布尔值变成零');
      const evidence=costEvidence(raw);if(!evidence)fail('请明确成本资料类型');validateCostEvidence(evidence);
      const cost=evidence.kind==='unknown'?null:(evidence.min!+evidence.max!)/2;
      if(cost!==null && !Number.isFinite(cost))fail('竞品成本范围金额溢出');
      if(Object.hasOwn(values,'estimated_cost') && values.estimated_cost!==cost)fail('审核单价与成本依据范围中值不一致，请核对真实资料');
      after.estimated_cost=cost;after.price_state=cost===null?'unknown':'confirmed';after.cost_evidence_json=JSON.stringify(evidence);
    }
  }
  if(op.entity==='quote_terms'){
    after.terms_confirmed=1;const issues=quoteTermsIssues(after as any);if(issues.length)fail(issues.join('；'));
  }
  if(op.entity==='quote_line'){
    if(typeof after.quantity!=='number' || after.quantity<=0 || typeof after.unit_price!=='number' || after.unit_price<0 || !Number.isFinite(after.quantity*after.unit_price))fail('报价数量须为正数，价格须为有限非负数字；未知请先核对');
    after.line_total=after.quantity*after.unit_price;after.price_state='confirmed';
    const [batch]=await d.select<Row[]>('SELECT * FROM supplier_quote_batches WHERE id=?',[after.batch_id]);if(!batch)fail('原报价批次不存在');dependencies.push({batch});projects.push(batch.project_id);
  }
  if(op.entity==='part_supplier'){
    const rows=await d.select<Row[]>('SELECT * FROM part_suppliers WHERE part_id=? ORDER BY id',[after.part_id]);dependencies.push({suppliers:rows});
  }
  if(op.entity==='supplier_profile' && before && values.supplier_name!==undefined && values.supplier_name!==before.supplier_name)fail('供应商改名会影响报价与地图对应，请新增正确档案并核对关联原记录');
  if(op.entity==='project_target' && before?.version_id)fail('此目标属于版本依据，请在目标版本入口调整');
  if(op.entity==='category_spec_field' && before && ['category_name','field_key','data_type'].some(k=>values[k]!==undefined && values[k]!==before[k])){
    if((await d.select('SELECT id FROM project_spec_values WHERE field_id=? LIMIT 1',[before.id])).length)fail('此规格字段已经被项目使用，不能改变原身份或类型；可修改标签或新增字段');
  }
  if(op.entity==='module' && before && after.name!==before.name){
    dependencies.push({boms:await getProjectBOMs(before.project_id),skus:await getSkus(before.project_id)});
    for(const sku of await getSkus(before.project_id))dependencies.push({skuId:sku.id,diffs:await getSkuDiffs(sku.id)});
  }
  if(op.entity==='product_category' && before){
    dependencies.push({projects:await d.select<Row[]>('SELECT id,category,platform_fee_rate FROM projects WHERE category=? AND COALESCE(is_deleted,0)=0 ORDER BY id',[before.name])});
    if(after.name!==before.name && after.name==='未分类')fail('未分类为默认品类，请直接移动项目分类，不合并品类身份');
  }
  if(op.entity==='supplier_site' && after.is_primary===1)dependencies.push({otherPrimarySites:await d.select<Row[]>('SELECT id,site_name,is_primary FROM supplier_sites WHERE supplier_name=? AND id<>? AND is_primary=1 ORDER BY id',[after.supplier_name,before?.id || 0])});
  if(op.entity==='part' && before){const refs=await d.select<Row[]>('SELECT id,project_id,part_cost,price_state FROM project_boms WHERE part_id=? AND COALESCE(is_deleted,0)=0 ORDER BY id',[before.id]);dependencies.push({references:refs});projects.push(...refs.map(r=>r.project_id));}
  return {operation:op,before,after,dependencies,projects,cols};
}
async function affectedBasis(plans:Array<{projects:number[]}>) {
  const projectIds=new Set(plans.flatMap(p=>p.projects)),result:Row[]=[];
  for(const id of projectIds){
    if(!id)continue;
    const base=await getProjectBOMs(id),skus=await getSkus(id),skuRows=[];
    for(const sku of skus)skuRows.push({sku,diffs:await getSkuDiffs(sku.id)});
    result.push({id,base,skus:skuRows});
  }
  return result;
}
function assertSkuIntegrity(basis:Row[],plans:Plan[]) {
  for(const project of basis){
    let next=project.base.map((r:Row)=>({...r}));
    for(const plan of plans){
      if(plan.operation.entity==='project_bom' && (plan.after || plan.before)?.project_id===project.id){
        const index=next.findIndex((r:Row)=>r.id===plan.before?.id);
        if(plan.operation.action==='delete')next=next.filter((r:Row)=>r.id!==plan.before?.id);
        else if(index>=0)next[index]={...next[index],...plan.after};else next.push({...plan.after,id:-next.length-1});
      }
      if(plan.operation.entity==='module' && plan.before && plan.before.project_id===project.id && plan.after?.name!==plan.before.name && plan.after)next=next.map((r:Row)=>r.module_name===plan.before!.name?{...r,module_name:plan.after!.name}:r);
    }
    const total=sumBomCostStrict(next).total;
    if(total!==null && !Number.isFinite(total))fail('项目 BOM 总额溢出，请核对金额');
    for(const {sku,diffs} of project.skus){
      if(sku.bom_state==='planned')continue;
      const updated=diffs.map((r:Row)=>{const rename=plans.find(p=>p.operation.entity==='module' && p.before && p.before.project_id===project.id && p.after && p.before.name===r.module_name);return rename?{...r,module_name:rename.after!.name}:r;});
      const issues=calcSkuCost(next,updated,0).issues;
      if(issues.length)fail(`修改会使 SKU「${sku.sku_code}」失去原行依据：${issues.join('；')}。请先审核对应完整 SKU BOM；本次未写入`);
    }
  }
}
async function applyRegular(plan:Plan, changeIds?:number[]) {
  const {operation:op,before,after,cols}=plan,def=definition(op.entity),d=await getDb(),pk=def.pk || 'id';
  if(after)await references(op.entity,after);
  let id=op.id;
  if(op.entity==='project' && op.action!=='delete'){
    id=await saveProject({...after,expectedPlatformFeeRate:after!.platform_fee_rate});
    const extra=Object.keys(op.values!).filter(k=>['quote_date','base_config','expected_quantity','sort_order'].includes(k));
    if(extra.length)await d.execute(`UPDATE projects SET ${extra.map(k=>`${k}=?`).join(',')} WHERE id=?`,[...extra.map(k=>after![k]),id]);
  }
  else if(op.entity==='part' && op.action!=='delete'){
    id=await savePart({model:'',...after},false,false,'ai_business_review',op.values!.price_date!==undefined);
    const extra=Object.keys(op.values!).filter(k=>['trend_enabled','trend_query_category','trend_category_type'].includes(k));
    if(extra.length)await d.execute(`UPDATE parts SET ${extra.map(k=>`${k}=?`).join(',')} WHERE id=?`,[...extra.map(k=>after![k]),id]);
  }
  else if(op.entity==='quote_terms')await updateTenderQuoteTerms(positiveId(id),after as any);
  else if(op.entity==='quote_line')await updateTenderLinePrice(positiveId(id),after!.quantity,after!.unit_price);
  else if(op.action==='delete'){
    if(op.entity==='project' || op.entity==='project_bom')await d.execute(`UPDATE ${def.table} SET is_deleted=1 WHERE ${pk}=?`,[id]);
    else await d.execute(`DELETE FROM ${def.table} WHERE ${pk}=?`,[id]);
  }else{
    const fields=Object.keys(after!).filter(k=>k!==pk && cols.some(c=>c.name===k) && (op.action==='create' || Object.hasOwn(op.values!,k) || ['price_state','quantity_state','estimated_cost','cost_evidence_json','work_project'].includes(k) && after![k]!==before?.[k]));
    if(op.action==='create'){
      if(def.pk)fields.unshift(pk);
      const result=await d.execute(`INSERT INTO ${def.table} (${fields.join(',')}) VALUES (${fields.map(()=>'?').join(',')})`,fields.map(k=>after![k]));
      id=def.pk?after![pk]:result.lastInsertId;
    }else await d.execute(`UPDATE ${def.table} SET ${fields.map(k=>`${k}=?`).join(',')}${cols.some(c=>c.name==='updated_at')?",updated_at=datetime('now','localtime')":''} WHERE ${pk}=?`,[...fields.map(k=>after![k]),id]);
  }
  if(op.entity==='product_category' && before && after && before.name!==after.name){
    await d.execute('UPDATE projects SET category=? WHERE category=?',[after.name,before.name]);
    await d.execute('UPDATE category_spec_fields SET category_name=? WHERE category_name=?',[after.name,before.name]);
  }
  if(op.entity==='module' && before && after && before.name!==after.name){
    await d.execute('UPDATE project_boms SET module_name=? WHERE project_id=? AND module_name=?',[after.name,before.project_id,before.name]);
    await d.execute('UPDATE sku_diffs SET module_name=? WHERE sku_id IN(SELECT id FROM project_skus WHERE project_id=?) AND module_name=?',[after.name,before.project_id,before.name]);
    await d.execute('UPDATE project_module_feature_links SET module_name=? WHERE project_id=? AND module_name=?',[after.name,before.project_id,before.name]);
    await d.execute('UPDATE selling_point_modules SET module_name=? WHERE selling_point_id IN(SELECT id FROM selling_points WHERE project_id=?) AND module_name=?',[after.name,before.project_id,before.name]);
  }
  if(op.entity==='project_spec_value' && after){
    const [field]=await d.select<Row[]>('SELECT field_key,category_name FROM category_spec_fields WHERE id=?',[after.field_id]);
    if(field.category_name==='显示器' && ['screen_size','resolution','refresh_rate','panel_type'].includes(field.field_key))await d.execute(`UPDATE projects SET ${field.field_key}=? WHERE id=?`,[after.value_text,after.project_id]);
  }
  if(op.entity==='part_supplier'){
    const partId=(after || before)!.part_id;
    if(before && after && before.price!==after.price)await d.execute("INSERT INTO part_supplier_price_history(supplier_id,part_id,supplier_name,old_price,new_price,change_reason) VALUES(?,?,?,?,?,?)",[id,partId,after.supplier_name,before.price,after.price,'AI 审核修改']);
    // Preserve the last known part cost when all supplier quotes are removed; no quote does not mean a zero price.
    if((await d.select('SELECT id FROM part_suppliers WHERE part_id=? AND is_active=1',[partId])).length)await updatePartWeightedCost(partId);
  }
  if(op.entity==='project_supplier' && before && after && before.quoted_price!==after.quoted_price)await d.execute('INSERT INTO project_supplier_price_history(supplier_id,old_price,new_price,change_reason) VALUES(?,?,?,?)',[id,before.quoted_price,after.quoted_price,'AI 审核修改']);
  if(op.entity==='supplier_site' && after?.is_primary===1)await d.execute('UPDATE supplier_sites SET is_primary=0 WHERE supplier_name=? AND id<>?',[after.supplier_name,id]);
  const readback=await verifyRegular(plan,id);
  const changeId=await logDataChange({entityType:def.table,entityId:typeof id==='number'?id:0,projectId:(after || before)?.project_id || 0,fieldKey:op.action,fieldLabel:`AI 审核${def.label}`,oldValue:stable(before),newValue:stable(readback),source:'ai_business_review'});
  if(changeIds){
    if(!changeId)fail('缺少变更审计，已停止本次写入');
    changeIds.push(changeId);
  }
  return {entity:op.entity,action:op.action,id,after:readback};
}
async function verifyRegular(plan:Plan,id:unknown){
  return checkReadback(plan,id,await rowOf(plan.operation.entity,id));
}
function checkReadback(plan:Plan,id:unknown,readback:Row|null){
  const {operation:op,after,cols}=plan,def=definition(op.entity);
  if(op.action==='delete'){
    if(op.entity==='project' || op.entity==='project_bom'){if(readback?.is_deleted!==1)fail('删除读回不一致');}
    else if(readback)fail('删除读回发现原记录仍存在');
  }else{
    const keys=Object.keys(after!).filter(k=>wordList(def.fields).includes(k) || ['platform_fee_rate','price_state','quantity_state','cost_evidence_json','terms_confirmed','line_total'].includes(k));
    const errors=keys.filter(k=>cols.some(c=>c.name===k) && readback?.[k]!==after![k]);
    if(errors.length)fail(`${def.label} #${id} 保存读回不一致：${errors.map(k=>`${k} 审核 ${stable(after![k])}，读回 ${stable(readback?.[k])}`).join('；')}`);
  }
  return readback;
}

// Only plain, same-column catalog inserts. Keep edits and linked writes on their domain paths.
async function insertCatalogRows(plans:Plan[],changeIds:number[]){
  const entity=plans[0].operation.entity,def=definition(entity),keys=catalogKeys[entity];
  const d=await getDb();
  const fields=Object.keys(plans[0].after!);
  if(entity==='part' && !fields.includes('category'))fields.push('category');
  const tuple='('+fields.map(()=>'?').join(',')+')';
  const rows=await d.select<Row[]>('INSERT INTO '+def.table+' ('+fields.join(',')+') VALUES '+plans.map(()=>tuple).join(',')+' RETURNING *',
    plans.flatMap(p=>fields.map(k=>p.after![k]??'')));
  // SQLite does not guarantee RETURNING order. Never infer IDs from their position.
  const byKey=new Map(rows.map(r=>[catalogKey(keys,r),r]));
  if(byKey.size!==plans.length)fail('批量新增的档案数量不一致');
  const saved=plans.map(p=>{
    const row=byKey.get(catalogKey(keys,p.after!));
    if(!row)throw Error('新增档案未按原表身份读回');
    const id=positiveId(row.id);
    return {entity,id,action:p.operation.action,after:checkReadback(p,id,row)};
  });
  const logs=await d.select<Row[]>(
    'INSERT INTO data_change_history (entity_type,entity_id,project_id,module_name,field_key,field_label,old_value,new_value,source) VALUES '+
    saved.map(()=>"(?,?,0,'','create',?,?,?,'ai_business_review')").join(',')+' RETURNING id,entity_id',
    saved.flatMap(r=>[def.table,r.id,'AI 审核'+def.label,stable(null),stable(r.after)]));
  const ids=new Map(logs.map(r=>[r.entity_id,r.id]));
  for(const row of saved)changeIds.push(positiveId(ids.get(row.id),'变更审计 ID'));
  return saved;
}

async function specialPlan(op:Operation, aiActionId?:string, signal?:AbortSignal) {
  const d=await getDb(),values=op.values || {};
  if(op.entity==='quote_import'){
    if(op.action!=='create' || op.id!==undefined || Object.keys(values).some(key=>!['project_id','file_hash','revision','quote_kind','supplier_name','currency','tax_mode'].includes(key)))fail('报价只能引用已保存草稿，不能直接提交改写的原行');
    const projectId=positiveId(values.project_id,'项目 ID');
    const {file_hash:fileHash,revision}=values;
    if(typeof fileHash!=='string' || !/^[a-f0-9]{64}$/.test(fileHash) || typeof revision!=='string' || !revision)fail('请先从报价草稿读取原文件 SHA-256 与版本');
    const draft=await getQuoteReviewDraft(projectId,fileHash);
    if(!draft || draft.revision!==revision || draft.batchId || draft.classificationOnly)fail('草稿已修改、已保存或属于分类续补，请重新读取对应报价审核稿');
    const quoteKind=values.quote_kind ?? draft.quoteKind;
    if(!['exploratory','bid'].includes(quoteKind))fail('请选择摸底报价或招标报价');
    const isBom=!!(draft.applyBOM || draft.skuIntent);
    const choices=draft.sheetChoices || [];
    const facts=quoteHeaderFacts(draft.book.sheets,draft.skuIntent?choices.filter((choice:{config:string})=>choice.config===draft.skuIntent.sourceConfig):choices);
    for(const [key,original] of [['supplier_name',facts.supplier],['currency',facts.currency],['tax_mode',facts.taxMode]]){
      const value=values[key];
      if(value!==undefined && (typeof value!=='string' || !value.trim() || value.length>160 || original && value!==original))fail('供应商、币种或含税口径与原表不同，请在报价审核稿核对原件');
    }
    if(facts.supplierConflict || facts.currency==='unknown' || facts.taxMode==='unknown')fail('原表内的供应商或口径互相冲突，请在报价审核稿按配置核对');
    const currency=values.currency || facts.currency || (isBom?'':draft.terms.currency);
    const taxMode=values.tax_mode || facts.taxMode || (isBom?'':draft.terms.tax_mode);
    if(values.currency && !/^[A-Z]{3}$/.test(currency) || values.tax_mode && !['exclusive','inclusive'].includes(taxMode))fail('币种请使用三位大写代码，税口径选择含税或未税');
    if(isBom && (!currency || !taxMode))fail('原表缺少币种或含税口径。请提供你确认的口径，或在报价审核页核对后保存');
    const basis=isBom?await getSkuBomBasis(projectId,draft.skuIntent?.skuId,!draft.skuIntent?.replaceModules):null;
    const currentSkus=draft.applyBOM && basis?skuImportFingerprint(basis.skus,await getAllSkuDiffs(basis.skus.map(sku=>sku.id))):null;
    if(basis && (basis.expectedBOM!==draft.expectedBOM || draft.applyBOM && currentSkus!==draft.expectedSkus || draft.skuIntent && basis.expectedSku!==draft.expectedTarget))fail('项目 BOM 或配置已变化，请重新打开资料核对草稿，避免覆盖刚才的编辑');
    const input=quoteSubmissionInput(projectId,{...draft,quoteKind,supplier:values.supplier_name || facts.supplier || draft.supplier,terms:{...draft.terms,currency,tax_mode:taxMode}});
    await validateTenderQuoteInput(input);
    const rows=(input.review!.reviewedRows as ReviewLine[]).filter(row=>row.included && (!draft.skuIntent || row.config===draft.skuIntent.sourceConfig));
    const configurations=reviewReconciliation(rows,draft.book.sheets).map(row=>({配置:row.config,工作表:row.sourceSheets,原表明细行数:row.original.rows,保存行数:row.reviewed.rows,
      单台明细金额:row.reviewed.amount,报价总额:input.review!.configPrices?.[row.config] ?? (row.config===(draft.skuIntent?.sourceConfig || draft.baseConfig)?draft.machine:null),
      备注:row.reviewed.amount===null?'包含未知价':undefined}));
    const existingRows=basis?(draft.skuIntent?basis.sku?basis.boms:[]:basis.base):[];
    const currentCost=sumBomCostStrict(existingRows);
    const before=basis?{当前BOM行数:existingRows.length,当前BOM小计:currentCost.missing.length?null:currentCost.total,现有SKU:basis.skus.map(sku=>sku.sku_code)}:null;
    const pendingModuleRows=rows.filter(row=>row.module_name===PENDING_MODULE).length;
    const comparison=configurations.slice(0,5).map(row=>`${row.配置} · ${row.保存行数} 行 · 明细 ${row.单台明细金额 ?? '待核对'} ${currency || ''}${row.报价总额==null?'':` · 报价 ${row.报价总额}`}`);
    if(configurations.length>5)comparison.push(`另有 ${configurations.length-5} 个配置，见完整依据`);
    return {before,after:{目标:draft.skuIntent?draft.skuIntent.replaceModules?'替换指定 SKU 模块':'更新完整 SKU BOM':draft.applyBOM?'写入项目 BOM 及所列配置':'只保存报价',
      供应商:input.supplier_name,配置对账:comparison.join('\n'),待研发模块行数:pendingModuleRows,project_id:projectId,sku_code:draft.skuIntent?.code,
      项目配置:draft.skuIntent?.name || draft.baseConfig,替换模块:draft.skuIntent?.replaceModules,
      原文件:input.source_file_name,报价日期:draft.quoteDate || '原稿日期待补',币种:currency || '待核对',含税口径:taxMode==='exclusive'?'未税':taxMode==='inclusive'?'含税':'待核对',
      报价用途:quoteKind==='bid'?'招标报价':'摸底报价',数量口径:'确认原表用量为单台用量',配置核对:configurations,差额说明:draft.differenceNote || undefined},
      basis:{revision,fileHash,bom:basis?.expectedBOM,sku:basis?.expectedSku,skus:currentSkus},
      run:async()=>({...await importTenderQuoteBatch(input,{revision,actionId:aiActionId,signal}),pendingModuleRows})};
  }
  if (['part_price_baseline','project_spec_baseline','project_change_package','project_target_version'].includes(op.entity)) {
    await ensureArchitectureData();
    const isPart = op.entity === 'part_price_baseline';
    const keys = {
      part_price_baseline: ['rationale'],
      project_spec_baseline: ['project_id'],
      project_change_package: ['project_id','title','trigger_type','before_value','after_value','source_bom_version_id','rationale'],
      project_target_version: ['project_id','target_cost'],
    }[op.entity]!;
    if (op.action !== (isPart ? 'update' : 'create') || (!isPart && op.id !== undefined) || Object.keys(values).some(key => !keys.includes(key))) fail('动作或字段不符合此业务流程，请重新读取业务目录');
    for (const [key, value] of Object.entries(values)) {
      if (!['project_id','target_cost','source_bom_version_id'].includes(key) && (typeof value !== 'string' || value.length > 2000)) fail(`${key} 须为有效文字`);
    }
    const id = positiveId(isPart ? op.id : values.project_id, isPart ? '器件 ID' : '项目 ID');
    const owner = await rowOf(isPart ? 'part' : 'project', id);
    if (!owner || owner.is_deleted) fail('目标已删除或不存在，请重新定位');
    let before: Row | null = null;
    const after: Row = isPart ? { part_id: id, name: owner.name } : { project_id: id, code: owner.code };
    let save: () => Promise<Row>;
    let notify: ((saved: Row) => void) | undefined;
    if (isPart) {
      const evidence = (await getPartPriceEvidence([id]))[id];
      if (!Number.isFinite(evidence?.low) || evidence.low <= 0) fail('器件暂无有效价格证据，不能确认基线');
      before = { baseline: evidence.baseline ?? null };
      Object.assign(after, { price: evidence.low, evidence, rationale: values.rationale || '用户确认物料价格基线' });
      save = async () => {
        await confirmPartPriceBaseline(id, after.price, after.rationale);
        const [row] = await d.select<Row[]>("SELECT * FROM cost_baseline_decisions WHERE baseline_type='material' AND scope_key=? AND status='confirmed' ORDER BY id DESC LIMIT 1", [`part:${id}`]);
        if (row?.value !== after.price || row?.rationale !== after.rationale) fail('器件基线读回不一致');
        return row;
      };
    } else if (op.entity === 'project_spec_baseline') {
      const category = owner.category || '未分类';
      const profile = await getProjectSpecProfile(id, category);
      before = await getLatestProjectSpecBaseline(id);
      const spec = { ...Object.fromEntries(profile.map(field => [field.field_key, field.value_text])), category: String(owner.category ?? ''), specs: String(owner.specs ?? '') };
      after.spec = spec;
      save = async () => {
        const saved = await freezeProjectSpecBaseline(id, category, 'ai_business_review');
        const row = await getLatestProjectSpecBaseline(id);
        if (row?.id !== saved || stable(JSON.parse(row.spec_json)) !== stable(spec)) fail('规格基线读回不一致');
        return row;
      };
    } else if (op.entity === 'project_change_package') {
      if (!values.title?.trim()) fail('请输入变更包标题');
      const sourceId = values.source_bom_version_id === undefined ? 0 : positiveId(values.source_bom_version_id, '来源版本 ID');
      const source = sourceId ? (await getProjectBOMVersions(id)).find(row => row.id === sourceId && ['frozen','superseded'].includes(row.status)) : null;
      if (sourceId && !source) fail('来源 BOM 版本不属于本项目，或尚未冻结');
      Object.assign(after, { title:values.title.trim(), trigger_type:values.trigger_type?.trim() || 'other', before_value:values.before_value?.trim() || '', after_value:values.after_value?.trim() || '', source_version_id:sourceId, rationale:values.rationale?.trim() || '', status:'draft', source });
      save = async () => {
        const saved = await createChangePackage({ projectId:id, title:after.title, triggerType:after.trigger_type, beforeValue:after.before_value, afterValue:after.after_value, sourceVersionId:sourceId, rationale:after.rationale }, true);
        const [row] = await d.select<Row[]>('SELECT * FROM project_change_packages WHERE id=?', [saved]);
        const lines = await getChangePackageLines(saved);
        if (!row || ['project_id','title','trigger_type','before_value','after_value','source_version_id','rationale','status'].some(key => row[key] !== after[key]) || lines.length) fail('变更包草稿读回不一致');
        return { ...row, lines };
      };
    } else {
      if (typeof values.target_cost !== 'number' || !Number.isFinite(values.target_cost) || values.target_cost <= 0) fail('含平台费目标须为已明确的正数');
      const fee = Number(owner.platform_fee_rate ?? 0);
      const sourceIds = {
        bom: (await getProjectBOMVersions(id)).find(row => row.status === 'frozen')?.id || 0,
        spec: (await getLatestProjectSpecBaseline(id))?.id || 0,
      };
      [before = null] = await getProjectTargetVersions(id);
      const preview = await previewProjectTargetVersion(id, values.target_cost, fee);
      if (!preview.rows.length || preview.missingCostRows.length) fail('当前 BOM 缺少可核算的成本或数量，不能冻结目标版本');
      Object.assign(after, { target_cost:values.target_cost, platform_fee_rate:fee, source_version_ids:sourceIds, ...preview });
      save = async () => {
        const output = await createProjectTargetVersion(id, values.target_cost, fee, sourceIds, true);
        const [row] = await getProjectTargetVersions(id);
        const rows = await getProjectTargetRows(output.id);
        if (row?.id !== output.id || row?.version_no !== preview.versionNo || row?.target_cost !== values.target_cost || row?.baseline_cost !== preview.baselineCost || row?.challenge_gap !== preview.challengeGap || stable(JSON.parse(row.source_version_ids)) !== stable(sourceIds) || rows.length !== preview.rows.length || preview.rows.some(expected => !rows.some(row => row.project_id === id && row.domain === expected.domain && row.target_cost === expected.target && row.baseline_cost === expected.baseline && row.opportunity_amount === expected.opportunity && row.allocated_challenge === expected.allocated && row.status === 'frozen'))) fail('目标成本版本读回不一致');
        return { ...output, project_id:id };
      };
      notify = saved => notifyProjectTargetVersion(id, saved.id, saved.versionNo, values.target_cost, saved.uncoveredGap);
    }
    return { before, after, basis: owner, transactional: true, notify, run: save };
  }
  if(op.entity==='project_plan'){
    const {skus,...projectValues}=values;
    if(op.action!=='create' || op.id!==undefined || Object.keys(projectValues).some(key=>!wordList('code name category specs screen_size resolution refresh_rate panel_type project_type stage tier status financial_target_cost target_price charter_assumptions reference_project_id profit_rate').includes(key)))fail('项目规划使用 create，填写项目代号、名称和 SKU 规格目标；其他资料可建立后维护');
    const skuPlans=validateSkuPlans(skus);if(!skuPlans.length)fail('项目规划请至少填写一个 SKU，单一项目可用 project 建立');
    const plan=await regularPlan({entity:'project',action:'create',values:{project_type:'在研',stage:'Charter',tier:'主流级',status:'进行中',category:'未分类',...projectValues}});
    return {before:null,after:{project:plan.after,skus:skuPlans,bomState:'planned'},basis:plan.dependencies,run:async()=>{
      const id=await saveProject(plan.after,undefined,{skus:skuPlans,aiActionId});return {id,project:await getProject(id),skus:await getSkus(id)};
    }};
  }
  if(op.entity==='material_insight'){
    if(op.action!=='create' || op.id!==undefined || Object.keys(values).some(key=>!['review_id','trend_item_id'].includes(key)))fail('保存洞察使用 create 与真实 review_id；结论和来源从实际工具稿读取，不能覆写原稿');
    return materialInsightSavePlan(values.review_id,values.trend_item_id,signal);
  }
  if(op.entity==='bom_version'){
    if(op.action!=='create' || op.id!==undefined || Object.keys(values).some(k=>!['project_id','basis','version_name','stage','quote_date'].includes(k)))fail('冻结当前 BOM 使用 create，必须明确项目、basis 与版本名称；旧版本不能覆写');
    const id=positiveId(values.project_id);for(const key of ['version_name','stage'])if(values[key]!==undefined && (typeof values[key]!=='string' || !values[key].trim() || values[key].length>160))fail(`${key} 须为明确文本`);
    if(!values.version_name)fail('请明确本轮版本名称');const date=values.quote_date===undefined?undefined:priceDate(values.quote_date),read=await queryBusinessData({action:'read',entity:'bom_version',project_id:id});
    if(values.basis!==read.current_basis)fail('项目 BOM/规格/SKU 已变化，请重新读取冻结依据');
    const boms=await getProjectBOMs(id),cost=sumBomCostStrict(boms);if(!boms.length || cost.missing.length || !Number.isFinite(cost.total))fail('当前 BOM 有缺失价格、无效数量或溢出金额，不能冻结');
    return {before:{project:await rowOf('project',id),versions:read.versions},after:{project_id:id,versionName:values.version_name,stage:values.stage || '',quoteDate:date,total:cost.total,rows:boms.length},basis:read.current_basis,run:async()=>{
      await d.execute('BEGIN IMMEDIATE');try{
        if((await queryBusinessData({action:'read',entity:'bom_version',project_id:id})).current_basis!==read.current_basis)fail('冻结依据已变化');
        const versionId=await freezeProjectBOMVersionInTransaction(id,{versionName:values.version_name,stage:values.stage,quoteDate:date,sourceType:'manual'});
        const [version]=await d.select<Row[]>('SELECT * FROM project_bom_versions WHERE id=?',[versionId]);if(!version || version.total_cost!==cost.total)fail('冻结版本金额读回不一致');
        await logDataChange({entityType:'project_bom_version',entityId:versionId,projectId:id,fieldKey:'freeze',fieldLabel:'AI 审核冻结当前 BOM',oldValue:stable(read.versions),newValue:stable(version),source:'ai_business_review'});
        await d.execute('COMMIT');return {versionId};
      }catch(error){await d.execute('ROLLBACK').catch(()=>{});throw error;}
    }};
  }
  if(op.entity==='tender_award'){
    if(op.action!=='update' || op.id!==undefined || Object.keys(values).some(k=>!['project_id','batch_id','config','version_id','expected_fingerprint','final_quote','rationale','review_summary','accept_historical_bom'].includes(k)))fail('中选确认须明确项目、已审报价、配置、正式报价及读取到的 fingerprint');
    const projectId=positiveId(values.project_id),batchId=positiveId(values.batch_id),versionId=values.version_id==null?undefined:positiveId(values.version_id);
    if(typeof values.config!=='string' || typeof values.expected_fingerprint!=='string' || (values.final_quote!==null && (typeof values.final_quote!=='number' || !Number.isFinite(values.final_quote) || values.final_quote<0)))fail('正式报价须为准确非负数字或明确未知，配置及依据不能留空');
    for(const key of ['rationale','review_summary'])if(values[key]!==undefined && (typeof values[key]!=='string' || values[key].length>4000))fail(`${key} 须为有效说明`);
    if(values.accept_historical_bom!==undefined && typeof values.accept_historical_bom!=='boolean')fail('历史冻结基准确认须为布尔值');
    const candidate=(await getTenderAwardCandidates(projectId,versionId)).find(c=>c.batchId===batchId && c.config===values.config);
    if(!candidate || candidate.fingerprint!==values.expected_fingerprint)fail('报价候选或依据已经变化，请重新读取');if(candidate.issues.length)fail(candidate.issues.join('；'));
    if(!candidate.currentBOMMatches && candidate.versionId && values.accept_historical_bom!==true)fail('当前 BOM 与历史冻结报价不同，请先明确审核历史基准');
    const input={batchId,config:values.config,versionId,expectedFingerprint:candidate.fingerprint,finalQuote:values.final_quote,confirmed:true,rationale:values.rationale,reviewSummary:values.review_summary,acceptHistoricalBOM:values.accept_historical_bom};
    return {before:await getTenderAwardBinding(projectId),after:{candidate,finalQuote:values.final_quote,rationale:values.rationale || '',reviewSummary:values.review_summary || '',acceptHistoricalBOM:values.accept_historical_bom===true},basis:candidate.fingerprint,run:()=>confirmTenderAward(projectId,input,aiActionId)};
  }
  if(op.entity==='competitor_module_map'){
    if(op.action!=='update' || op.id!==undefined || Object.keys(values).some(k=>!['competitor_id','project_id','sku_code','mapping'].includes(k)))fail('竞品模块对应须明确 competitor_id、project_id、实际 mapping，可指定 sku_code');
    const competitorId=positiveId(values.competitor_id),projectId=positiveId(values.project_id),mapping=safeObject(values.mapping,'模块对应'),skuCode=values.sku_code ?? '';
    if(typeof skuCode!=='string' || Object.entries(mapping).some(([k,v])=>!k.trim() || typeof v!=='string' || !v.trim()) || Object.keys(mapping).length>100)fail('请使用实际模块名称，对应最多 100 项');
    const skus=await getSkus(projectId),sku=skuCode?skus.find(s=>s.sku_code===skuCode):undefined;if(skuCode && !sku)fail('SKU 不存在，请重新读取');
    const own=await getSkuBomBasis(projectId,sku?.id,true),their=await getCompetitorBOMs(competitorId),[competitor]=await d.select<Row[]>('SELECT * FROM competitors WHERE id=?',[competitorId]);if(!competitor)fail('竞品不存在');
    for(const [source,target] of Object.entries(mapping))if(source===PENDING_MODULE || target===PENDING_MODULE || !their.some(r=>r.module_name===source) || !own.boms.some(r=>r.module_name===target))fail('只能对应两边实际存在且已由研发确认的模块，不猜归属');
    const before=await getCompetitorModuleMap(competitorId,projectId);
    return {before,after:{competitorId,projectId,skuCode,mapping,basisConfirmed:true},basis:[before,own.expectedBOM,own.expectedSku,their,competitor],run:()=>saveCompetitorModuleMap(competitorId,projectId,mapping,true,before.revision,skuCode,aiActionId)};
  }
  if(op.entity==='supplier_categories'){
    if(op.action!=='update' || Object.keys(values).some(k=>k!=='categories') || !Array.isArray(values.categories) || values.categories.length>100 || values.categories.some((v:unknown)=>typeof v!=='string' || !v.trim() || v.length>100))fail('供应商品类使用准确档案 ID 和 categories 文本数组');
    const before=await rowOf('supplier_profile',op.id);if(!before)fail('供应商档案不存在，请先读取或创建');
    if(new Set(values.categories).size!==values.categories.length)fail('供货品类重复，请核对');const map=await getSupplierCategoryMap();
    return {before:{profile:before,categories:map[before.supplier_name] || []},after:{supplierName:before.supplier_name,categories:values.categories},basis:map,run:async()=>{
      await d.execute('BEGIN IMMEDIATE');try{
        if(stable(await rowOf('supplier_profile',op.id))!==stable(before) || stable(await getSupplierCategoryMap())!==stable(map))fail('供应商或分类已变化，请重新审核');
        await setSupplierCategories(before.supplier_name,values.categories);
        if(!values.categories.length)await d.execute("UPDATE supplier_profiles SET category='' WHERE id=?",[before.id]);
        const categories=(await getSupplierCategoryMap())[before.supplier_name] || [];
        if(stable(categories)!==stable(values.categories))fail('供货品类保存读回不一致');
        await logDataChange({entityType:'supplier_profile',entityId:before.id,fieldKey:'categories',fieldLabel:'供应商供货品类',oldValue:stable(map[before.supplier_name] || []),newValue:stable(categories),source:'ai_business_review'});
        await d.execute('COMMIT');return {id:before.id,categories};
      }catch(error){await d.execute('ROLLBACK').catch(()=>{});throw error;}
    }};
  }
  if(op.entity==='measure_outcome'){
    if(op.action!=='update' || Object.keys(values).some(k=>!['detail','source_type','source_id','annual_sync'].includes(k)))fail('成果审核使用准确跟进 ID、detail、来源类型和 ID；年度同步单独明确 annual_sync');
    const before=await rowOf('project_measure',op.id);if(!before)fail('跟进事项不存在');const raw=safeObject(values.detail,'成果详情');
    if(Object.keys(raw).some(k=>!['phase','beforePrice','afterPrice','plannedQuantity','purchasedQuantity','effectiveDate','sameBasisConfirmed','purchaseEvidence'].includes(k)) || ['beforePrice','afterPrice','plannedQuantity','purchasedQuantity'].some(k=>!Object.hasOwn(raw,k) || raw[k]!==null && (typeof raw[k]!=='number' || !Number.isFinite(raw[k]) || raw[k]<0)) || typeof raw.sameBasisConfirmed!=='boolean' || typeof raw.effectiveDate!=='string' || typeof raw.purchaseEvidence!=='string')fail('价格、采购量必须为明确数字或 null，同口径须明确确认；不得推测实际采购');
    const detail=savingDetail(raw)!;if(!detail)fail('请选择真实成果阶段');
    const sourceType=values.source_type,sourceId=positiveId(values.source_id);if(!['quote_line','bom_version'].includes(sourceType))fail('成果依据只允许原项目报价明细或冻结 BOM');validateSaving(detail,true);
    const basis=await getMeasureSyncContext(before.project_id,sourceType,sourceId,before.id),source=sourceType==='quote_line'?(await d.select<Row[]>('SELECT l.*,b.currency,b.tax_mode,b.tax_rate,b.pricing_mode,b.freight_mode,b.freight_amount,b.order_quantity,b.valid_until,b.lead_time,b.terms_confirmed,b.supplier_name,b.project_id FROM supplier_quote_lines l JOIN supplier_quote_batches b ON b.id=l.batch_id WHERE l.id=?',[sourceId]))[0]:(await d.select<Row[]>('SELECT * FROM project_bom_versions WHERE id=?',[sourceId]))[0];
    if(!source || source.project_id!==before.project_id)fail('成果依据不属于当前项目');
    let annual:Row|undefined;
    if(values.annual_sync!==undefined){const request=safeObject(values.annual_sync,'年度同步');if(Object.keys(request).some(k=>!['enabled','year','quantity','year_change_confirmed'].includes(k)) || typeof request.enabled!=='boolean' || request.year_change_confirmed!==undefined && typeof request.year_change_confirmed!=='boolean')fail('年度同步需明确 enabled；年份与数量须为实际值');
      if(request.enabled && (!Number.isSafeInteger(request.year) || request.year<2000 || request.year>2100 || typeof request.quantity!=='number' || !Number.isFinite(request.quantity) || request.quantity<=0 || !Number.isFinite((savingAmounts(detail).unit ?? NaN)*request.quantity)))fail('年度和生效期内采购量无效，不得用总采购量或理论影响代替');
      annual={...basis,enabled:request.enabled,year:request.year,quantity:request.quantity,confirmed:true,yearChangeConfirmed:request.year_change_confirmed===true};
    }
    return {before,after:{detail,source,annualSync:values.annual_sync || '保留原年度关联',amounts:savingAmounts(detail)},basis,run:()=>saveMeasure({...before,saving_detail_json:JSON.stringify({...detail,...(measureAnnualSync(before.saving_detail_json)?{annualSync:measureAnnualSync(before.saving_detail_json)}:{})}),realized_source_type:sourceType,realized_source_id:sourceId,aiBusinessReview:true},annual as any,aiActionId)};
  }
  if(op.entity==='material_project_link'){
    if(op.action==='delete'){
      if(typeof op.id!=='string' || !/^([a-zA-Z0-9-]{1,80})@([1-9][0-9]*)$/.test(op.id))fail('解除关联请使用 read 返回的 关联ID@原材系列ID');
      const [linkId,series]=op.id.split('@'),seriesId=positiveId(Number(series)),record=await getMaterialProjectLinks(seriesId),before=record.links.find(r=>r.id===linkId);if(!before)fail('原材关联不存在');
      return {before,after:null,basis:record.value,run:()=>removeMaterialProjectLink(seriesId,linkId,record.value,aiActionId)};
    }
    if(!['create','update'].includes(op.action) || op.id!==undefined || Object.keys(values).some(k=>!['series_id','link'].includes(k)))fail('原材关联使用 create/update，并明确 series_id、link');
    const seriesId=positiveId(values.series_id),link=safeObject(values.link,'关联依据') as MaterialProjectLink;
    if(Object.keys(link).some(k=>!['id','projectId','skuId','bomKey','baselinePeriod','baselinePointId','baselinePrice','seriesKey','scopeFingerprint','method','min','max','basisCost','evidence','confirmedAt'].includes(k)) || [link.min,link.max,link.basisCost].some(v=>v!==null && (typeof v!=='number' || !Number.isFinite(v))))fail('关联金额、用量范围须为数字或明确未知');
    const record=await getMaterialProjectLinks(seriesId),before=record.links.find(r=>r.id===link.id) || null;
    if(op.action==='create' && before || op.action==='update' && !before)fail('关联新增/修改状态不符，请重新读取');
    const series=(await getMaterialPriceSeries()).find(r=>r.id===seriesId),scope=await getMaterialProjectScope(link.projectId,link.skuId);if(!series || !scope)fail('原材、项目或 SKU 不存在');validateMaterialLink(link,series);
    const point=(await getMaterialPricePoints(seriesId)).find(r=>r.period===link.baselinePeriod);
    if(!point || point.id!==link.baselinePointId || point.price!==link.baselinePrice || link.scopeFingerprint!==materialScopeFingerprint(scope,link.bomKey))fail('参照价格或 BOM 依据不符，请重新读取');
    return {before,after:{series,link},basis:[record.value,scope,point],run:()=>saveMaterialProjectLink(seriesId,link,record.value,true,aiActionId)};
  }
  if(op.entity==='category_platform_fee'){
    if(op.action!=='update' || op.id!==undefined || Object.keys(values).some(k=>!['category_ids','rate'].includes(k)) || !Array.isArray(values.category_ids) || !values.category_ids.length || typeof values.rate!=='number')fail('平台分摊费使用 update、category_ids 与 rate，不接受其他字段');
    const ids=values.category_ids.map((id:unknown)=>positiveId(id,'category_ids'));
    if(new Set(ids).size!==ids.length || !Number.isFinite(values.rate) || values.rate<0 || values.rate>100)fail('品类不能重复，分摊费率须为 0–100%');
    const context=await getPlatformFeeContext(),basis=platformFeeBasis(context.categories,context.projects,ids);
    if(context.categories.filter(c=>ids.includes(c.id)).length!==ids.length)fail('所选品类不存在，请重新查询');
    const categories=context.categories.filter(c=>ids.includes(c.id)),names=new Set(categories.map(c=>c.name)),projects=context.projects.filter(p=>names.has(p.category || '未分类'));
    return {before:{categories,projects},after:{rate:values.rate,category_ids:ids},basis,run:()=>saveCategoryPlatformFees(ids,values.rate,basis,aiActionId)};
  }
  if(op.entity==='sku'){
    const allowed=['project_id','sku_code','sku_name','spec_desc','target_cost','bom_state','remark','supplier_name'];
    if(Object.keys(values).some(k=>!allowed.includes(k)))fail('SKU 信息支持代号、规格、目标、BOM 状态和当前供应商；器件差异使用 sku_bom');
    const current=op.action==='create'?null:(await d.select<Row[]>('SELECT project_id FROM project_skus WHERE id=?',[positiveId(op.id)]))[0];
    const projectId=op.action==='create'?positiveId(values.project_id,'project_id'):positiveId(current?.project_id,'SKU 所属项目');
    const before=current?(await getSkus(projectId)).find(s=>s.id===op.id)!:null;
    if(values.project_id!==undefined && values.project_id!==projectId)fail('不能改变 SKU 所属父项目');
    const after=op.action==='delete'?null:{bom_state:'planned',target_cost:null,...before,...values,project_id:projectId};
    if(after){
      for(const [key,value] of Object.entries(values))if(!['project_id','target_cost','bom_state'].includes(key) && (typeof value!=='string' || value.length>(['sku_code','sku_name','supplier_name'].includes(key)?160:2000)))fail(`${key} 内容无效或过长`);
      validateSkuPlans([{sku_code:after.sku_code,sku_name:after.sku_name,spec_desc:after.spec_desc,target_cost:after.target_cost}]);
      if(!['planned','ready'].includes(after.bom_state) || before && before.bom_state!=='planned' && after.bom_state==='planned')fail('已有 BOM 不可通过规格修改清空，请使用 sku_bom 明确删除器件');
      if(!after.sku_code?.trim() || !after.sku_name?.trim())fail('请明确 SKU 代号与显示名称');
      if((await getSkus(projectId)).some(s=>s.id!==before?.id && s.sku_code.trim().toLowerCase()===after.sku_code.trim().toLowerCase()))fail('同一父项目已存在该 SKU 代号');
    }
    const basis=await getSkuBomBasis(projectId,before?.id,true);
    return {before,after,basis:[basis.expectedBOM,basis.expectedSku,before?.target_cost ?? null,before?.bom_state || null],run:async()=>{
      if(!after){await deleteSku(before!.id,aiActionId);return {id:before!.id,deleted:true};}
      return {id:await saveSku({...after,expectedInfo:before?JSON.stringify([before.sku_code,before.sku_name || '',before.spec_desc || '',before.remark || '']):undefined,expectedSupplierName:before?String(before.supplier_name || '').trim():undefined,expectedPlan:before?JSON.stringify([before.target_cost ?? null,before.bom_state]):undefined},aiActionId)};
    }};
  }
  if(op.entity==='sku_bom'){
    if(op.action!=='update' || Object.keys(values).some(k=>!['project_id','sku_code','sku_name','basis','changes'].includes(k)))fail('SKU BOM 使用 update，提供 project_id、basis、changes，可指定 sku_code/sku_name');
    const projectId=positiveId(values.project_id,'project_id'),basis=await getSkuBomBasis(projectId,op.id==null?undefined:positiveId(op.id));
    if(values.basis!==await hash([basis.expectedBOM,basis.expectedSku]))fail('SKU 或父 BOM 依据已经变化，请重新读取 sku_bom 后修改；原输入保留');
    if(!Array.isArray(values.changes) || !values.changes.length || values.changes.length>100)fail('请明确 1–100 项器件或模块变更；整表替换使用 Excel 审核');
    let boms=basis.boms.map((row,index)=>({...row,reviewRow:index+1}));
    const seen=new Set<number>();
    for(const raw of values.changes){
      const change=safeObject(raw,'器件变更');
      if(Object.keys(change).some(k=>!['action','row_index','module_name','values'].includes(k)))fail('器件变更含未开放字段');
      if(change.action==='remove_module'){
        if(typeof change.module_name!=='string' || !boms.some(r=>r.module_name===change.module_name) || change.row_index!==undefined || change.values!==undefined)fail('请明确当前真实模块名称，再删除整个模块');
        boms=boms.filter(r=>r.module_name!==change.module_name);continue;
      }
      if(!['add','update','delete'].includes(change.action))fail('器件变更仅允许 add/update/delete/remove_module');
      if(change.action==='add' && change.row_index!==undefined || change.action!=='remove_module' && change.module_name!==undefined)fail('新增不接受旧行号；器件模块请填 values.module_name');
      const index=change.action==='add'?-1:boms.findIndex(r=>r.reviewRow===positiveId(change.row_index,'row_index'));
      if(change.action!=='add' && (index<0 || seen.has(change.row_index)))fail('原器件行不存在或一批内重复操作，请重新读取准确 row_index');
      if(index>=0)seen.add(change.row_index);
      if(change.action==='delete'){if(change.values!==undefined)fail('删除不接受 values');boms.splice(index,1);continue;}
      const patch=safeObject(change.values,'器件 values'),allowed=['part_name','part_model','part_specs','module_name','part_cost','quantity','main_category','sub_category'];
      if(!Object.keys(patch).length || Object.keys(patch).some(k=>!allowed.includes(k)))fail('器件可修改名称、型号、规格、模块、用量、单价与分类');
      const next={...(index<0?{}:boms[index]),...patch};
      if(typeof next.part_name!=='string' || !next.part_name.trim() || typeof next.module_name!=='string' || !next.module_name.trim() || typeof next.part_cost!=='number' || !Number.isFinite(next.part_cost) || next.part_cost<0 || typeof next.quantity!=='number' || !Number.isFinite(next.quantity) || next.quantity<=0)fail('SKU 器件需准确名称、模块、非负单价和正数单台用量；未知不得按零处理');
      for(const key of allowed.filter(k=>!['part_cost','quantity'].includes(k)))if(next[key]!==undefined && (typeof next[key]!=='string' || next[key].length>500))fail(`${key} 须为有效文本`);
      next.price_state='confirmed';
      if(index<0)boms.push({...next,reviewRow:0} as typeof boms[number]);else boms[index]=next as typeof boms[number];
    }
    if(!boms.length)fail('SKU 完整 BOM 不能为空，请补充有效器件后再保存');
    const code=values.sku_code ?? basis.sku?.sku_code,name=values.sku_name ?? basis.sku?.sku_name;
    if(typeof code!=='string' || !code.trim() || code.length>160 || typeof name!=='string' || !name.trim() || name.length>160)fail('新 SKU 需要明确 sku_code 与 sku_name');
    const plan=planSkuBom(basis.base,boms),[project]=await d.select<Row[]>('SELECT platform_fee_rate FROM projects WHERE id=?',[projectId]);
    const changedRows=basis.boms.filter((row,index)=>seen.has(index+1) || values.changes.some((change:Row)=>change.action==='remove_module' && change.module_name===row.module_name));
    const editedRows=boms.filter(row=>row.reviewRow===0 || seen.has(row.reviewRow));
    const beforeCost=sumBomCostStrict(basis.boms);
    return {before:{sku:basis.sku || null,code:basis.sku?.sku_code,name:basis.sku?.sku_name,totalRows:basis.boms.length,total:beforeCost.total,wholeCost:costWithPlatformFee(beforeCost.missing.length?null:beforeCost.total,project.platform_fee_rate),changedRows},after:{code,name,totalRows:boms.length,editedRows,removedModules:values.changes.filter((change:Row)=>change.action==='remove_module').map((change:Row)=>change.module_name),total:plan.total,wholeCost:costWithPlatformFee(plan.total,project.platform_fee_rate)},basis:[basis.expectedBOM,basis.expectedSku,boms],run:()=>saveSkuBomSnapshot({projectId,skuId:basis.sku?.id,code,name,boms,expectedBOM:basis.expectedBOM,expectedSku:basis.expectedSku,source:{kind:'manual'}},aiActionId)};
  }
  if(op.entity==='material_import'){
    if(op.action!=='create' || op.id!==undefined || Object.keys(values).some(k=>!['file_hash','replace_conflicts'].includes(k)) || typeof values.replace_conflicts!=='boolean')fail('原材导入使用 create，并明确 file_hash 与 replace_conflicts');
    const draft=currentMaterialPriceReview();
    if(!draft || draft.workbook.hash!==values.file_hash)fail('当前原材审核稿不存在或文件哈希不符，请先 prepare_material_price_review');
    const preview=await previewMaterialPriceImport(draft);
    const facts=preview.facts.map(f=>({meta:f.meta,row:f.row,oldPrice:f.oldPrice,state:f.state}));
    return {before:{revision:preview.revision},after:{file:draft.workbook.name,hash:draft.workbook.hash,facts,replaceConflicts:values.replace_conflicts,historyRetained:preview.historyRetained},basis:preview.fingerprint,run:()=>importMaterialPrices(draft,preview,values.replace_conflicts,true,aiActionId)};
  }
  return fail('没有对应审核流程');
}
async function writePlan(args:Row, aiActionId?:string, signal?:AbortSignal) {
  if(isDataLocked())fail('请先登录，未写入');
  const schemas=new Map<string,Row[]>();
  const getFields=async(entity:string)=>{
    if(!schemas.has(entity))schemas.set(entity,await columns(entity));
    return schemas.get(entity)!;
  };
  const source=args.sheet_rows;
  if((args.organize_files!==undefined || args.undo_catalog!==undefined) && Object.keys(args).length!==1)fail('整理附件和撤销批次须单独执行');
  const auto=args.organize_files!==undefined?await organizeCatalog(args.organize_files,getFields):undefined;
  const reverse=args.undo_catalog!==undefined?await reverseCatalog(positiveId(args.undo_catalog)):undefined;
  if(auto){
    for(let i=auto.operations.length-1;i>=0;i--){
      const op=auto.operations[i],cols=await getFields(op.entity);
      try{for(const [k,v] of Object.entries(op.values!))validateValue(op.entity,k,v,cols);}
      catch(error){
        auto.info.issues.push(auto.info.sources[i]+' · '+(error as Error).message);
        auto.operations.splice(i,1);auto.info.sources.splice(i,1);
      }
    }
    if(!auto.operations.length)fail(auto.info.issues.length?'未写入，以下资料待补：\n'+auto.info.issues.join('\n'):'已核对 '+auto.info.unchanged+' 行，资料与库内一致，无需写入');
  }
  if(source!==undefined){
    if(Object.keys(args).some(k=>k!=='sheet_rows'))fail('Excel 取行与直接操作、模板请分别使用');
    safeObject(source,'Excel 取行');safeObject(source.columns,'Excel 列映射');
    if(!Object.hasOwn(BUSINESS_ENTITIES,source.entity))fail('请指定普通业务资料类型，报价和专项导入沿用原审核');
  }
  const sheet=source && await sheetOperations(source,(await getFields(source.entity)).map(c=>({name:c.name,type:c.type})));
  const keys=sheet && !source.id_header && Object.hasOwn(catalogKeys,source.entity) ? catalogKeys[source.entity] : undefined;
  const catalog=keys?new Map<string,Row[]>():undefined;
  const totalRows=sheet?.rows.length || 0;
  if(sheet && catalog && keys){
    const def=definition(source.entity);
    const fields=['id',...new Set([...keys,...wordList(def.fields).filter(k=>Object.hasOwn(source.columns,k))])];
    for(const row of await (await getDb()).select<Row[]>(`SELECT ${fields.join(',')} FROM ${def.table}`)){
      const key=catalogKey(keys,row);
      const matches=catalog.get(key) || [];
      matches.push(row);catalog.set(key,matches);
    }
    const seen=new Map<string,number>();
    const rows:number[]=[];
    sheet.operations=sheet.operations.filter((op:Operation,i:number)=>{
      const row=sheet.rows[i],where=source.sheet+' 第 '+row+' 行 · '+def.label;
      const values=op.values!,key=catalogKey(keys,values),matches=catalog.get(key) || [];
      if(seen.has(key))fail(where+'与第 '+seen.get(key)+' 行重复，请核对后合并档案修改');
      seen.set(key,row);
      if(source.action!=='create'){
        for(const k of keys)if(!values[k])fail(where+'缺少'+(source.columns[k] || k)+'，无法唯一匹配');
        if(matches.length>1)fail(where+'在库内有多条同名记录，请用原记录 ID 指定');
        const match=matches[0];
        if(!match && source.action==='update')fail(where+'未匹配，请核对名称和型号或选择「更新并新增」');
        if(match){
          if(keys.some(k=>String(match[k]).trim()!==values[k]))fail(where+'大小写与已有记录不同，请核对原表或指定 ID');
          op.action='update';op.id=match.id;
          op.values=catalogChanges(values,match,keys);
          if(!Object.keys(op.values).length)return false;
        }
      }
      rows.push(row);return true;
    });
    sheet.rows=rows;
    if(totalRows && !rows.length)fail('已核对 '+totalRows+' 行，资料与库内一致，无需写入');
  }
  const imported=auto || reverse || sheet;
  const {operations,recipe}=imported?{operations:validateOperations(imported.operations,false,MAX_SHEET_ROWS),recipe:null}:await expandOperations(args);
  if(operations.some(op=>!Object.hasOwn(BUSINESS_ENTITIES,op.entity))){
    const special=await specialPlan(operations[0],aiActionId,signal);
    const projectId=Number(operations[0].values?.project_id || special.before?.project_id || special.before?.sku?.project_id || special.after?.project_id || 0);
    const project=projectId ? await getProject(projectId) : null;
    const targets=[...(project?[`${project.code} · ${project.name}（项目 #${projectId}）`]:[]),...(special.after?.material ? [`物料洞察 · ${special.after.material}（${special.after.category}）`] : special.after?.code || special.after?.sku_code ? [`SKU ${special.after.code || special.after.sku_code} · ${special.after.name || special.after.sku_name || ''}`]:[])];
    const preview={operations,recipe,before:special.before,after:special.after,basis:special.basis};
    if(stable({before:special.before,after:special.after}).length>32000)fail('完整变更超过对话内审核大小，请明确分批，或在原 Excel 审核页确认');
    return {token:await hash(preview),summary:`${recipe?`${recipe.name} · ${recipe.description}\n`:''}${WORKFLOWS[operations[0].entity]}\n完整审核内容：\n${JSON.stringify({before:special.before,after:special.after},null,2)}`,before:special.before,after:special.after,special,entity:operations[0].entity,plans:[],basis:[],recipe,targets,projectIds:project ? [projectId] : []};
  }
  const plans:Plan[]=[];
  for(const [i,op] of operations.entries()){
    if(signal?.aborted)fail('已取消，未写入');
    try{
      const plan=await regularPlan(op,await getFields(op.entity),catalog ?? auto?.indexes.get(op.entity));
      if(reverse){
        const saved=reverse.records[i];
        if(stable(plan.before)!==stable(saved.after))fail(saved.name+' 在保存后已变化，为避免覆盖后续工作，整批未撤销');
        if(saved.before && Object.keys(saved.before).some(k=>k!=='updated_at' && saved.before[k]!==plan.after?.[k]))fail(saved.name+' 无法准确恢复，整批未撤销');
      }
      plans.push(plan);
    }
    catch(e){fail((sheet?source.sheet+' 第 '+sheet.rows[i]+' 行':'第 '+(i+1)+' 项')+' · '+(e instanceof Error?e.message:String(e)));}
  }
  const uniqueKeys=plans.flatMap(({operation,before,after})=>{
    if(!after)return [];
    const fields=operation.entity==='part' && (!before || before.name!==after.name || before.model!==after.model)
      ?catalogKeys.part:wordList(definition(operation.entity).unique);
    return fields.length?[operation.entity+':'+catalogKey(fields,after)]:[];
  });
  if(new Set(uniqueKeys).size!==uniqueKeys.length)fail('本批操作含重复业务身份，请合并同一对象的修改；没有删除或合并 BOM 原行');
  const effects:Row[]=[],d=await getDb();
  for(const partId of new Set(plans.filter(p=>p.operation.entity==='part_supplier').map(p=>(p.after || p.before)!.part_id))){
    if(plans.some(p=>p.operation.entity==='part' && p.before?.id===partId))fail('本批同时维护器件主档和该器件供应商会联动参考价，请分次审核');
    const before=await rowOf('part',partId);if(!before)fail('报价所属器件不存在');
    let rows=await d.select<Row[]>('SELECT * FROM part_suppliers WHERE part_id=? ORDER BY id',[partId]);
    for(const p of plans.filter(p=>p.operation.entity==='part_supplier' && (p.after || p.before)!.part_id===partId)){rows=rows.filter(r=>r.id!==p.before?.id);if(p.after)rows.push({share_ratio:0,is_active:1,...p.after,id:p.before?.id || -rows.length-1});}
    const active=rows.filter(r=>r.is_active===1),share=active.reduce((s,r)=>s+r.share_ratio,0);
    if(share>100)fail('同一器件启用供应商份额合计超过 100%，请重新分配');
    if(share===0 && active.length>1 && new Set(active.map(r=>r.price)).size>1)fail('多个供应商价格不同且未分配份额，请明确 share_ratio，不能随意选一个成本');
    const cost=!active.length?before.cost:share===0?active[0].price:active.reduce((s,r)=>s+r.price*r.share_ratio/share,0);if(!Number.isFinite(cost))fail('供应商加权价格超出有效金额范围');
    effects.push({entity:'part',id:partId,before:{cost:before.cost,price_date:before.price_date},after:{cost,price_date:Math.abs(before.cost-cost)<.0001?before.price_date:''},label:'供应商报价联动器件参考价；项目 BOM 行快照保留'});
  }
  const primarySites=plans.filter(p=>p.operation.entity==='supplier_site' && p.after?.is_primary===1);
  if(new Set(primarySites.map(p=>p.after!.supplier_name)).size!==primarySites.length)fail('同一供应商只能设置一个主要工厂');
  for(const p of primarySites)for(const group of p.dependencies as Row[])for(const site of group.otherPrimarySites || [])effects.push({entity:'supplier_site',id:site.id,before:site,after:{is_primary:0},label:'原主要工厂改为普通工厂，地址保留'});
  for(const p of plans)if(p.operation.entity==='product_category' && p.before && p.after && p.before.name!==p.after.name)effects.push({label:'品类改名同步项目及品类规格名称，平台费率和历史版本保留',projects:(p.dependencies as Row[]).find(r=>r.projects)?.projects,before:p.before.name,after:p.after.name});
  for(const p of plans)if(p.operation.entity==='module' && p.before && p.after && p.before.name!==p.after.name)effects.push({label:'同步本项目 BOM、SKU 差异及模块关联的名称；不改数量和价格',project_id:p.before.project_id,before:p.before.name,after:p.after.name});
  const basis=await affectedBasis(plans);assertSkuIntegrity(basis,plans);
  const info=auto?.info ?? (sheet && keys ? {sources:sheet.rows.map((n:number)=>source.file+' · '+source.sheet+' 第 '+n+' 行'),files:{[source.file]:sheet.hash},issues:[],matched:0,unchanged:totalRows-operations.length}:undefined);
  const preview={operations,recipe,plans,basis,effects,info,undo:args.undo_catalog,...(sheet?{source,hash:sheet.hash,rows:sheet.rows}:{})};
  const created=operations.filter(op=>op.action==='create').length;
  const counts=keys && source.action!=='create'?` · 新增 ${created}，更新 ${operations.length-created}，未变 ${totalRows-operations.length} 行`:'';
  const origin=sheet?source.file+' · '+source.sheet+' · '+totalRows+' 行'+counts+'，原表列 '+JSON.stringify(source.columns)+'\n':'';
  let summary=origin+`${recipe?`${recipe.name} · ${recipe.description}\n`:''}将${operations.length}项业务操作一起保存；任何一项失败整批回滚。\n${plans.map((plan,index)=>`${index+1}. ${definition(plan.operation.entity).label} · ${plan.operation.action} · ${plan.operation.id ?? '新增'}\n原值：${JSON.stringify(plan.before)}\n审核值：${JSON.stringify(plan.after)}`).join('\n')}\n联动影响：${JSON.stringify(effects)}\n涉及项目：${basis.map(r=>r.id).join('、') || '无项目 BOM 修改'}。已核对当前归属、引用和 SKU 差异；未知值保持未知。`;
  if(summary.length>32000 || operations.length>20){
    const counts=new Map<string,number>();
    for(const op of operations){
      const k=definition(op.entity).label+' · '+({create:'新增',update:'修改',delete:'删除'}[op.action]);
      counts.set(k,(counts.get(k) || 0)+1);
    }
    summary=origin+'将'+operations.length+'项业务操作一起保存，任一项失败整批回滚。'+[...counts].map(([k,n])=>k+' '+n+' 条').join('，')
      +'。完整原值、审核值见展开明细。'+(effects.length?'联动影响 '+JSON.stringify(effects):'');
  }
  const bytes=(v:unknown)=>new TextEncoder().encode(JSON.stringify(v)).length;
  const priceChanges=plans.filter(p=>p.before && p.after && ['cost','market_price','bom_cost'].some(k=>p.before![k]!==p.after![k])).length;
  const overview=auto?`新增 ${created} · 更新 ${operations.length-created}（含改价 ${priceChanges}）· 未变 ${auto.info.unchanged} · 待补 ${auto.info.issues.length}`:
    reverse?`撤销本批 · 移除新增 ${plans.filter(p=>!p.after).length} 条，恢复修改 ${plans.filter(p=>p.after).length} 条`:'';
  if(overview)summary=overview+'\n'+summary;
  if(bytes(args)>1_000_000 || bytes({summary,before:plans.map(p=>p.before),after:plans.map(p=>p.after)})>1_000_000)
    fail('本批数据超过本地恢复点的 1 MB 限制，请按工作表拆分。未写入任何数据');
  const targets=[...new Set(plans.flatMap((plan,i)=>{
    const row=plan.after ?? plan.before;
    const subject=row?.name || row?.supplier_name || row?.sku_code || row?.title || row?.part_name || row?.model || `#${plan.operation.id || '新增'}`;
    const projectCode=plan.operation.entity==='project' && row?.code ? `${row.code} · ` : '';
    const prefix=auto?auto.info.sources[i]+' · '+(plan.before?'更新':'新增')+' ':sheet?'第 '+sheet.rows[i]+' 行 · '+(plan.before?'更新':'新增')+' ':'';
    const title=auto||reverse?catalogKeys[plan.operation.entity].map(k=>row?.[k]).filter(Boolean).join(' / '):keys?keys.map(k=>row?.[k]).filter(Boolean).join(' / '):subject;
    return [`${prefix}${definition(plan.operation.entity).label} · ${projectCode}${title}`,
      ...plan.dependencies.filter(item=>(item as Row).key==='project_id').map(item=>{
        const project=(item as Row).row;
        return `${project.code} · ${project.name}（项目 #${project.id}）`;
      })];
  }))];
  const projectIds = [...new Set(plans.flatMap(plan => plan.projects).filter(id => id > 0))];
  return {token:await hash(preview),summary,before:plans.map(p=>p.before),after:plans.map(p=>p.after),special:null,plans,basis,recipe,effects,targets,projectIds,sheetRows:sheet?.rows,info,overview};
}
export async function previewBusinessWrite(name:string,args:Row) {
  if(name==='save_business_tool'){
    if(isDataLocked())fail('请先登录');
    if(!['create','update','delete'].includes(args.action) || typeof args.name!=='string' || !/^[a-z][a-z0-9_]{0,63}$/.test(args.name))fail('请指定 create/update/delete 和有效工具代号');
    const [stored]=await (await getDb()).select<Row[]>('SELECT value FROM settings WHERE key=?',[recipePrefix+args.name]);
    if(args.action==='create' && stored)fail('同名工具已经存在，请读取后修改');
    if(args.action!=='create' && !stored)fail('工具不存在，请重新读取列表');
    if(args.action==='delete' && (args.description!==undefined || args.operations!==undefined))fail('删除工具定义不接受其他字段');
    const before=stored?validateRecipe(JSON.parse(stored.value)):null,after=args.action==='delete'?null:validateRecipe({name:args.name,description:args.description,operations:args.operations});
    return {token:await hash({name,args,before,after}),summary:`自定义业务工具 · ${args.action} ${args.name}\n用途与输入：\n${JSON.stringify({before,after,inputs:after?[...templateInputs(after.operations)]:[]},null,2)}\n这里只保存业务操作模板。本次不执行模板；未来每次执行仍须完整预览、确认、日志和恢复点。`,before,after};
  }
  return writePlan(args);
}
const result=(ok:boolean,summary:string,data:unknown):AiToolResult<unknown>=>({ok,summary,data,evidence:[],warnings:[],freshness:new Date().toISOString()});
function changedEvents(projectIds:number[], competitorChanged = false){
  if(typeof window==='undefined')return;
  if (competitorChanged) window.dispatchEvent(new CustomEvent('costhub-competitor-updated'));
  for(const projectId of new Set(projectIds))window.dispatchEvent(new CustomEvent('costhub-project-bom-updated',{detail:{projectId}}));
  for(const event of ['costhub-project-saved','costhub-parts-updated','costhub-suppliers-changed','costhub-supplier-updated','costhub-targets-updated','costhub-material-prices-updated','costhub-project-measures-updated','costhub-production-saving-updated','costhub-worklog-updated','costhub-data-safety-updated'])window.dispatchEvent(new CustomEvent(event,{detail:{projectIds:[...new Set(projectIds)]}}));
}
export async function executeBusinessWrite(name:string,args:Row,context:RunContext):Promise<AiToolResult<unknown>> {
  try{
    if(!context.confirmed || !context.actionId || !context.previewToken)fail('必须先审核本次完整变更，未写入数据');
    const approved=await previewBusinessWrite(name,args);
    if(approved.token!==context.previewToken)fail('工具定义、数据或修改内容已经变化，请重新预览后确认；未写入');
    return await protectAiWrite(name,args,context,{summary:approved.summary,before:approved.before,after:approved.after},async()=>{
      const d=await getDb();let transaction=false,committing=false,specialStarted=false;
      try{
        const latest=name==='save_business_tool'?await previewBusinessWrite(name,args):await writePlan(args,context.actionId,context.signal);
        if(latest.token!==context.previewToken)fail('建立恢复点期间数据已经变化，请重新预览；未写入');
        if(context.signal?.aborted)fail('本轮已取消，未写入');
        if(name==='save_business_tool'){
          await d.execute('BEGIN IMMEDIATE');transaction=true;
          const actual=await previewBusinessWrite(name,args);if(actual.token!==context.previewToken)fail('工具定义已变化，请重新审核');
          if(actual.after)await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[recipePrefix+args.name,JSON.stringify(actual.after)]);
          else await d.execute('DELETE FROM settings WHERE key=?',[recipePrefix+args.name]);
          const [readback]=await d.select<Row[]>('SELECT value FROM settings WHERE key=?',[recipePrefix+args.name]);
          if((readback?.value || null)!==(actual.after?JSON.stringify(actual.after):null))fail('工具定义保存读回不一致');
          await logDataChange({entityType:'ai_business_tool',entityId:0,fieldKey:args.name,fieldLabel:'自定义业务工具',oldValue:stable(actual.before),newValue:stable(actual.after),source:'ai_business_review'});
          committing=true;await d.execute('COMMIT');transaction=false;changedEvents([]);
          return result(true,`工具「${args.name}」定义已${args.action==='delete'?'删除':'保存'}并核对；尚未执行任何模板操作。`,{writeStatus:'succeeded',name:args.name,definition:actual.after});
        }
        const plan=latest as Awaited<ReturnType<typeof writePlan>>;
        if(plan.special){
          if ('transactional' in plan.special && plan.special.transactional) {
            await d.execute('BEGIN IMMEDIATE');
            transaction = true;
            const current = await writePlan(args, context.actionId, context.signal);
            if (current.token !== context.previewToken || !current.special) fail('业务依据已变化，请重新预览');
            const saved = await current.special.run();
            await logDataChange({ entityType:current.special.after?.part_id ? 'part' : 'project', entityId:current.special.after?.part_id || current.projectIds[0], fieldKey:args.operations?.[0]?.entity || 'workflow', fieldLabel:'业务依据与版本', oldValue:stable(current.before), newValue:stable(saved), source:'ai_business_review' });
            if (context.signal?.aborted || isDataLocked()) fail('本轮已取消或登录状态变化');
            committing = true;
            await d.execute('COMMIT');
            transaction = false;
            if ('notify' in current.special) current.special.notify?.(saved as Row);
            changedEvents(current.projectIds);
            if (typeof window!=='undefined' && current.special.after?.part_id) window.dispatchEvent(new CustomEvent('costhub-part-baseline-updated',{detail:{partId:current.special.after.part_id}}));
            return result(true,'业务记录已保存并读回核对。',{writeStatus:'succeeded',result:saved,location:current.special.after?.part_id ? {kind:'part',id:current.special.after.part_id} : {kind:'project',id:current.projectIds[0],tab:'analysis'}});
          }
          // Reuse each domain's own exact verification and atomic transaction, never wrap a nested BEGIN.
          specialStarted=true;const output=await plan.special.run();changedEvents(plan.projectIds);
          const saved=output as Row;
          if(plan.entity==='quote_import'){
            const skuId=saved.skuId;
            const status=(saved.duplicate?'原报价已对应到项目，未重复导入。':'报价及原稿已保存。')+
              (plan.after?.目标==='只保存报价' || saved.duplicate?'':' BOM 已更新。')+
              (saved.pendingModuleRows?` ${saved.pendingModuleRows} 行模块待研发。`:'');
            return result(true,status,{writeStatus:'succeeded',result:saved,location:{kind:'project',id:plan.projectIds[0],tab:skuId?'bom':'tender',skuId,batchId:saved.batchId}});
          }
          const skuId=plan.entity==='sku_bom'?saved?.skuId:plan.entity==='sku' && !saved?.deleted?saved?.id:undefined;
          const location=plan.projectIds.length===1 && Number.isSafeInteger(skuId) && skuId>0
            ? {kind:'project',id:plan.projectIds[0],tab:'bom',skuId,skuCode:plan.after?.sku_code || plan.after?.code} : undefined;
          return result(true,'业务审核操作已完成；原回执与完整恢复点已保留。',{writeStatus:'succeeded',result:output,...(location?{location}:{})});
        }
        await d.execute('BEGIN IMMEDIATE');transaction=true;
        const current=await writePlan(args);if(current.token!==context.previewToken)fail('数据库依据已经变化，请重新审核');
        const saved=[],changeIds:number[]=[];
        const info='info' in current ? current.info : undefined;
        const plans=current.plans;
        const groups=new Map<number,number>();
        for(let i=0;i<plans.length;){
          if(context.signal?.aborted || isDataLocked())fail('本轮已取消或登录状态变化，整批未提交');
          const item=plans[i],{entity,action}=item.operation;
          let end=i+1;
          if(info && action==='create' && Object.hasOwn(catalogKeys,entity) && !item.projects.length){
            const shape=Object.keys(item.after!).join(',');
            while(end<plans.length && end-i<60 && plans[end].operation.entity===entity &&
              plans[end].operation.action==='create' && Object.keys(plans[end].after!).join(',')===shape)end++;
          }
          if(end>i+1){
            groups.set(i,end);
            saved.push(...await insertCatalogRows(plans.slice(i,end),changeIds));
          }else saved.push(await applyRegular(item,info?changeIds:undefined));
          i=end;
        }
        const batchId=info?await logDataChange({entityType:'ai_catalog_batch',oldValue:'',entityId:0,fieldKey:'save',fieldLabel:'整理成本资料',newValue:stable({changeIds,info}),source:'ai_business_review'}):undefined;
        if(info && !batchId)fail('未能记录批次，已停止写入');
        if(args.undo_catalog)await logDataChange({entityType:'ai_catalog_batch',oldValue:'',entityId:args.undo_catalog,fieldKey:'undo',fieldLabel:'撤销资料批次',newValue:String(context.actionId),source:'ai_business_review'});
        const projectIds=current.plans.flatMap(p=>p.projects);
        for(const id of new Set(projectIds))if((await d.select('SELECT id FROM projects WHERE id=? AND COALESCE(is_deleted,0)=0',[id])).length)await recordProjectCostSnapshot(id,'ai_business_write','AI 审核批量修改业务数据');
        // Verify once more after later operations, audit and snapshots: a later trigger must not corrupt an earlier approved record.
        for(const effect of current.effects || [])if(effect.entity){
          const row=await rowOf(effect.entity,effect.id);if(Object.entries(effect.after).some(([k,v])=>row?.[k]!==v))fail(`${effect.label}读回不一致；请核对器件参考价或主要工厂设置`);
          await logDataChange({entityType:definition(effect.entity).table,entityId:effect.id,fieldKey:'related_update',fieldLabel:effect.label,oldValue:stable(effect.before),newValue:stable(effect.after),source:'ai_business_review'});
        }
        for(let i=0;i<plans.length;){
          const end=groups.get(i);
          if(!end){await verifyRegular(plans[i],saved[i].id);i++;continue;}
          const ids=saved.slice(i,end).map(r=>r.id);
          const table=definition(plans[i].operation.entity).table;
          const rows=await d.select<Row[]>('SELECT * FROM '+table+' WHERE id IN ('+ids.map(()=>'?').join(',')+')',ids);
          const byId=new Map(rows.map(r=>[r.id,r]));
          for(;i<end;i++){
            const row=byId.get(saved[i].id);
            if(!row || stable(row)!==stable(saved[i].after))fail('批量新增后档案 #'+saved[i].id+' 最终读回不一致');
          }
        }
        for(const effect of current.effects || [])if(effect.entity){const row=await rowOf(effect.entity,effect.id);if(Object.entries(effect.after).some(([k,v])=>row?.[k]!==v))fail(`${effect.label}最终读回不一致`);}
        assertSkuIntegrity(await affectedBasis(current.plans),[]);
        if(context.signal?.aborted || isDataLocked())fail('本轮已取消或登录状态变化，整批未提交');
        committing=true;await d.execute('COMMIT');transaction=false;
        changedEvents(projectIds, saved.some(row => ['competitor','competitor_bom','competitor_part','score','feature'].includes(row.entity)));
        const receipt=batchId&&info?{catalogBatchId:batchId,pending:info.issues.length,overview:current.overview}:args.undo_catalog?{undoneBatchId:args.undo_catalog}:{};
        if(saved.length>100){
          const records=saved.map(({entity,action,id,after})=>({entity,action,id,...(after?.project_id || after?.competitor_id ? {after:{project_id:after.project_id,competitor_id:after.competitor_id}}:{})}));
          return result(true,`${saved.length}项业务操作已保存、逐项核对并记录审计。逐项原值和审核值见本次恢复点。`,{writeStatus:'succeeded',records,...receipt});
        }
        return result(true,`${saved.length}项业务操作已保存、逐项核对并记录审计。记录：${saved.map(r=>`${r.entity} ${r.action} #${r.id}`).join('；')}`,{writeStatus:'succeeded',records:saved,...receipt});
      }catch(error){
        const message=String(error instanceof Error?error.message:error);
        let rolledBack=(error as Row)?.transactionRolledBack===true;
        if(transaction)try{await d.execute('ROLLBACK');rolledBack=true;}catch{/* Unknown commit/connection outcome must not be replayed. */}
        return result(false,`${rolledBack?'本批修改已回滚，原数据保留。':committing || specialStarted?'执行结果须核对，请在数据管理查看恢复点和原回执，禁止重复执行。':'未开始修改，请重新读取和审核。'} ${message}`,{writeStatus:rolledBack || !committing && !specialStarted?'blocked':'unknown',error:message,actionId:context.actionId});
      }
    },r=>({ok:r.ok,text:r.summary,blocked:(r.data as Row)?.writeStatus==='blocked',unknown:(r.data as Row)?.writeStatus==='unknown'}));
  }catch(error){return result(false,String(error instanceof Error?error.message:error),{writeStatus:(error as Row)?.failureKind==='unknown'?'unknown':'blocked',actionId:context.actionId});}
}
