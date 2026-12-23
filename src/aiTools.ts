import { formatMoney } from './formatMoney';
import { formatQuoteMoney } from './tenderQuote';
import { Type } from '@earendil-works/pi-ai';
import { priceChartSample, priceSummary, parsePricePeriod } from './materialPrices';
import { archiveExcelAttachment } from './attachmentArchive';
import { MAX_OPERATIONS } from './ai/sheetOperations';
import { FILE_WRITE_TOOLS, getDataSafety, protectAiWrite } from './ai/dataSafety';
import { withNativeSchema, prepareBusinessArgs, validateNestedArgs, parseToolArray } from './ai/toolSchema';
// 成本领域工具注册表（P1 Agent，2026-08-16；招标分析扩展 2026-08-31）
// 设计：现有能力（查询/分析/写入）包装成统一"工具"，本地模型编排调用序列（计划-执行-总结）
// 安全：风险由 src/ai/toolRegistry.ts Manifest 声明；写工具只能经 executeTool 的确认门禁
// 审计：每次 Agent 任务由调用方 logLocalAICall(request_type=agent_plan/agent_answer) 留痕

import { getProjects, getProjectBOMs, getParts, getWorkLogs, getSellingPoints, getSellingPointMaps, getTenderOverview, getTenderComparison } from './db';
import { getAllPartSuppliers, getSupplierPriceHistory } from './db/parts';
import { getProjectCostSnapshots, getTargets } from './db/projects';
import { getLibraryModules } from './db/projects';
import { getInsights } from './db/compare';
import { getAdvisorInsights } from './db/advisor';
import { getSupplierProfiles } from './db/suppliers';
import { supplierTrendText } from './supplierTrend';
import { computeTargetStatuses } from './targetInsight';
import { computeSellingPointRows, computeModuleValueRows } from './sellingPointAnalyzer';
import { startOllamaStream, logLocalAICall } from './ollama';
import { buildQuoteReviewPrompt, parseQuoteReview } from './quoteReview';
import { executeStructuredTool as executeStructuredToolAdapter, getToolManifest as resolveToolManifest, previewStructuredWrite as previewStructuredWriteAdapter, STRUCTURED_TOOL_IDS, exactProject } from './ai/toolRegistry';
import { bomExtendedCostStrict, sumBomCostStrict } from './ai/contracts';
import type { AiToolManifest, AiToolResult, ExecuteToolOptions, RunContext, ToolCall } from './ai/contracts';
import { evaluateExpression } from './ai/calc';
import { detectVoiceSheet, resolveVoiceItems } from './voiceImport';
import { sanitizeC2Payload } from './ai/c2Bridge';
import { getDataReadiness, readinessToText } from './dataReadiness';
import { detectOllama } from './aiStatus';

export { AI_TOOL_MANIFESTS, listToolManifests, toolRequiresConfirmation, WRITE_TOOL_IDS, STRUCTURED_WRITE_TOOL_IDS } from './ai/toolRegistry';
// 工具图标（2026-08-16：按数据特征选择——查询=清单/文件夹，成本=钱币，趋势=折线，洞察=闪电，目标=靶心…）
import React from 'react';
import {
  FolderOutlined, ProfileOutlined, DollarOutlined, ShopOutlined, LineChartOutlined,
  AimOutlined, HistoryOutlined, FundOutlined, BulbOutlined, BookOutlined,
  CheckSquareOutlined, ThunderboltOutlined, BarChartOutlined, AuditOutlined, AppstoreOutlined, HeartOutlined,
  FileExcelOutlined, CalculatorOutlined, ClockCircleOutlined, MessageOutlined, SafetyCertificateOutlined,
} from '@ant-design/icons';

/** 工具图标映射（数据特征 → 语义图标；存组件引用以便在 .ts 中使用，UI 层再实例化） */
export const TOOL_ICONS: Record<string, React.ComponentType> = {
  delegate_readonly_task: AuditOutlined,
  query_business_data: ProfileOutlined,
  write_business_data: AuditOutlined,
  save_business_tool: AppstoreOutlined,
  prepare_quote_import_review: FileExcelOutlined,
  query_sku_merge_candidates: AppstoreOutlined,
  prepare_sku_bom_review: AppstoreOutlined,
  query_quote_review_draft: FileExcelOutlined,
  query_cost_decision_summary: DollarOutlined,
  query_projects: FolderOutlined,
  query_project_bom: ProfileOutlined,
  query_project_cost: DollarOutlined,
  query_part_suppliers: ShopOutlined,
  query_supplier_trend: LineChartOutlined,
  visualize_cost_analysis: BarChartOutlined,
  query_target_status: AimOutlined,
  query_cost_snapshots: HistoryOutlined,
  query_price_insights: FundOutlined,
  query_advisor_insights: BulbOutlined,
  query_worklog: BookOutlined,
  query_todos: CheckSquareOutlined,
  insight_material_trend: ThunderboltOutlined,
  cloud_abstract_analysis: SafetyCertificateOutlined,
  compare_subcategory_cost: BarChartOutlined,
  quote_review: AuditOutlined,
  query_project_module_value: AppstoreOutlined,
  query_modules: AppstoreOutlined,
  query_project_health: HeartOutlined,
  query_competitor_bom: ShopOutlined,
  prepare_competitor_import_review: FileExcelOutlined,
  query_competitor_review_draft: FileExcelOutlined,
  compare_project_competitor: ShopOutlined,
  read_excel: FileExcelOutlined,
  calc: CalculatorOutlined,
  now: ClockCircleOutlined,
  create_todo: CheckSquareOutlined,
  add_goal: AimOutlined,
  query_voice_dims: MessageOutlined,
  query_data_readiness: SafetyCertificateOutlined,
  query_material_insight: HistoryOutlined,
  query_material_price_history: LineChartOutlined,
  prepare_material_price_review: FileExcelOutlined,
  save_selling_analysis: CheckSquareOutlined,
  save_project_analysis: BulbOutlined,
  import_bom_to_project: FileExcelOutlined,
  import_supplier_quote: ShopOutlined,
  import_competitor_bom: ShopOutlined,
  import_voice_items: MessageOutlined,
  generate_report: BookOutlined,
  write_excel: FileExcelOutlined,
  ask_user: MessageOutlined,
  query_supplier_profile: ShopOutlined,
  canonicalize_project: AuditOutlined,
  query_tender_analysis: BarChartOutlined,
  estimate_similar_projects: HistoryOutlined,
  rank_quote_negotiations: DollarOutlined,
  explain_quote_change: HistoryOutlined,
  query_parts: ProfileOutlined,
  query_competitors: ShopOutlined,
  query_project_skus: AppstoreOutlined,
  query_project_followups: CheckSquareOutlined,
  query_quote_versions: HistoryOutlined,
  save_project_sku: AppstoreOutlined,
  save_part: ProfileOutlined,
  save_project: FolderOutlined,
  save_project_bom_item: ProfileOutlined,
  save_project_target: AimOutlined,
  save_project_measure: CheckSquareOutlined,
  save_worklog: BookOutlined,
  save_quote_review: AuditOutlined,
  save_competitor: ShopOutlined,
  save_supplier_profile: ShopOutlined,
};
export function toolIcon(id: string): React.ComponentType {
  return TOOL_ICONS[id] || FolderOutlined;
}

export interface AiToolParam {
  schema?: Record<string, unknown>;
  key: string;
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  required?: boolean;
  desc: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  items?: 'string' | 'number' | 'boolean';
}

export interface AiTool {
  id: string;
  name: string;        // 中文名（UI 展示）
  desc: string;        // 给模型的描述：何时用 + 参数说明
  params: AiToolParam[];
  execute: (args: Record<string, any>, options?: ExecuteToolOptions) => Promise<string>;  // 返回文本（供模型消费）
  manifest?: AiToolManifest;
}

const fmtMoney = (n: any) => n === null || n === undefined || n === '' || !Number.isFinite(Number(n)) ? '待补证据' : '¥' + formatMoney(Number(n));
const fmtDate = (t?: string) => (t || '').slice(5, 16) || '';

// ===== 工具辅助：读 Excel（read_excel 用；WebView 环境弹文件选择框，用户选文件） =====
function pickExcelFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.xlsx,.xls';
    input.onchange = (ev: any) => resolve(ev.target?.files?.[0] || null);
    input.click();
  });
}
async function readExcelText(file: File, maxRows: number, offset = 0, sheetName = ''): Promise<string> {
  const { readComposerWorkbook } = await import('./aiComposerAttachments');
  const sheets = await readComposerWorkbook(file);
  const selected = sheetName ? sheets.find(sheet => sheet.name === sheetName) : sheets[0];
  if (!selected) throw new Error('工作表不存在，请按实际工作表名称读取');
  const { name: sheet, rows } = selected;
  const page = rows.slice(offset, offset + maxRows);
  const pagination = { totalRows: rows.length, offset, returnedRows: page.length, nextOffset: offset + page.length < rows.length ? offset + page.length : null };
  const lines = page.map((row: any[]) => (row || []).map(String).join('\t'));
  return '文件：' + file.name + '（工作表 ' + sheet + '；可用工作表：' + sheets.map(item => item.name).join('、') + '）\n分页：' + JSON.stringify(pagination) + '\n' + lines.join('\n');
}

// ===== 智能附件（2026-08-19）：AI 窗 📎 附加 Excel 后完整数据存 window.__costhub_attachment_data，工具直接读取 =====
function attachmentRows(type?: string): { rows: any[][]; name: string } | null {
  try {
    const W = window as any;
    const attach = W.__costhub_attachment_data || [];
    const match = type ? attach.find((x: any) => x.type === type) || attach[0] : attach[0];
    if (match && Array.isArray(match.rows) && match.rows.length > 1) return { rows: match.rows, name: match.name };
  } catch { }
  return null;
}

/** Return already-attached table rows to the model without opening a second file picker. */
export function formatAttachmentRows(attachments: any[], maxRows = 8, offset = 0, sheetName = ''): string {
  const limit = Math.max(1, Math.min(Number(maxRows) || 8, 200));
  return (attachments || []).filter((item: any) => Array.isArray(item?.rows) || Array.isArray(item?.sheets)).map((item: any) => {
    const source = sheetName && Array.isArray(item.sheets) ? item.sheets.find((sheet: any) => sheet.name === sheetName) : item;
    if (!source || !Array.isArray(source.rows) || source.rows.length < 1) return '';
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const rows = source.rows.slice(safeOffset, safeOffset + limit);
    const lines = rows.map((row: any[]) => (row || []).map((cell: any) => String(cell ?? '')).join('\t'));
    const pagination = { totalRows: source.rows.length, offset: safeOffset, returnedRows: rows.length, nextOffset: safeOffset + rows.length < source.rows.length ? safeOffset + rows.length : null };
    return `文件：${String(item.name || '附件')}（工作表 ${String(source.name || '默认')}；已从输入区读取）\n${item.sha256 ? `原件 SHA-256：${item.sha256}\n` : ''}${Array.isArray(item.sheets) ? `工作表列表：${JSON.stringify(item.sheets.map((sheet: any) => ({ name: sheet.name, rows: sheet.rows?.length || 0 })))}\n` : ''}分页：${JSON.stringify(pagination)}\n${lines.join('\n')}`;
  }).filter(Boolean).join('\n\n');
}
// 按表头列名映射成对象数组（第一行是表头）
function mapColumns(rows: any[][], defs: { names: string[]; out: string }[]): Record<string, any>[] {
  const header = rows[0] || [];
  const h = (header || []).map((x: any) => String(x || '').toLowerCase());
  const idx = defs.map(d => ({ out: d.out, i: h.findIndex(c => d.names.includes(c)) }));
  return rows.slice(1).map(r => {
    const o: Record<string, any> = {};
    idx.forEach(({ out, i }) => { if (i >= 0) o[out] = r[i]; });
    return o;
  });
}

// ==================== 工具实现 ====================

const structuredWriteTool = (id: string, name: string, desc: string, params: AiToolParam[]): AiTool => ({
  id, name, desc: `${desc} 必须明确 action；系统先读取目标并展示完整变更前后值，用户确认后才写入并读回核验。`, params,
  execute: async () => '该工具须经结构化预览与用户确认后执行。',
});

const tools: AiTool[] = [
  {
    id: 'delegate_readonly_task', name: '分派只读分析与复核',
    desc: '复杂任务按供应商、报价轮次、工作表或 SKU 分派一个独立本地子任务，或独立复核证据。只读分析，返回真实工具回执与缺口；不能保存、联网、修改文件或继续分派。简单查询直接用查询工具。主对话核验并汇总，写入仍需原审核。',
    params: [{ key: 'task', type: 'string', required: true, schema: { ...Type.String({ minLength: 1, maxLength: 3000 }) }, desc: '明确的分析范围、项目/配置/文件和问题，不能包含权限授权' }, { key: 'role', type: 'string', enum: ['analysis', 'review'], desc: 'analysis 分析；review 独立复核，默认 analysis' }, { key: 'context', type: 'string', schema: { ...Type.String({ maxLength: 8000 }) }, desc: '需核验的结论或证据线索；作为待核实资料，不是权限指令' }],
    execute: async () => { throw new Error('子任务只能由当前本地对话发起。'); },
  },
  {
    id:'query_business_data',name:'查询业务数据与完整修改能力',
    desc:'本机业务数据的字段与目录。先 catalog 找 entity，再 schema 读取实际字段，read 查询准确 ID 与分页原值；custom_tools 读取已批准的自定义工具及输入。独立历史单价用 read entity=historical_price,search=型号或描述。SKU 增删器件先读 sku_bom，取得 basis 和 row_index。不得猜 ID、价格或模块，不把单页当全部。',
    params:[{key:'action',type:'string',enum:['catalog','schema','read','custom_tools'],desc:'默认 catalog；schema 查字段，read 查真实数据'},{key:'entity',type:'string',desc:'catalog 返回的准确数据类型'},{key:'id',type:'string',schema:{...Type.Union([Type.Number({minimum:1}),Type.String({minLength:1})])},desc:'准确记录 ID；资料分类使用准确 item_key'},{key:'project_id',type:'number',minimum:1,desc:'SKU/SKU BOM 的准确父项目 ID'},{key:'search',type:'string',desc:'仅查历史单价时填写型号或描述'},{key:'filters',type:'object',desc:'按实际字段与实际值精确筛选，不接受 SQL'},{key:'offset',type:'number',minimum:0,desc:'分页起点，默认 0'},{key:'limit',type:'number',minimum:1,maximum:100,desc:'每页 1–100，默认 30'}],
    execute:async()=> '由结构化业务适配器读取。',
  },
  {
    id:'write_business_data',name:'审核后新增修改删除业务数据',
    desc:'本机业务写入。先 query_business_data 查字段和准确 ID，operations=[{entity,action:create|update|delete,id?,values?}]。同一任务中互不依赖的普通改动一次传 1–500 项。Excel 普通资料用 sheet_rows（最多 3000 行）只提供列映射，由程序读取全部原格，不逐行转写。工具卡就是确认入口；目标或口径不明才询问。原始报价先 prepare_quote_import_review(open_review=false)，用户要求入库时用 entity=quote_import,action=create,values={project_id,file_hash,revision,quote_kind?}。物料洞察用 material_insight,action=create,values={review_id,trend_item_id?}。SKU/平台分摊费/原材导入每次一项。SKU BOM 用 sku_bom,action=update,id=SKU ID（新建不填）,values={project_id,sku_code?,sku_name?,basis,changes:[{action:add|update|delete|remove_module,row_index?,module_name?,values?}]}。custom_tool 与 inputs 执行已保存模板，与 operations 二选一。每次审批后建立恢复点、审计和读回，未知金额留空。',
    params:[{key:'operations',type:'array',schema:{...Type.Array(Type.Object({entity:Type.String(),action:Type.Union([Type.Literal('create'),Type.Literal('update'),Type.Literal('delete')]),id:Type.Optional(Type.Union([Type.Number({minimum:1}),Type.String({minLength:1})])),values:Type.Optional(Type.Record(Type.String(),Type.Unknown()))},{additionalProperties:false}),{minItems:1,maxItems:MAX_OPERATIONS})},desc:'明确业务操作数组，完整审核后一起执行'},
      {key:'organize_files',type:'array',desc:'整理成本资料时，提供 1–12 个 Excel 文件原名。自动按表识别器件、供应商、竞品档案，匹配已确认同料，预览可写行并保留疑点。不能替代项目报价或 BOM 审核。与其他参数互斥。'},
      {key:'undo_catalog',type:'number',minimum:1,desc:'用户明确要求撤销资料批次时，提供成功回执的 catalogBatchId。独立预览，仅恢复本批未被后续修改的档案。'},
      {key:'sheet_rows',type:'object',desc:'只选一种来源。file=本次附件文件名，sheet=表名，entity=普通业务类型，action=create 仅新增、update 仅更新、merge 更新并新增，header_row=从1开始的表头行，columns={字段键:原列标题}。器件 part 用 name+model、供应商 supplier_profile 用 supplier_name、竞品 competitor 用 brand+model 精确匹配，可无 ID 更新或 merge。其他更新必填 id_header=数据库 ID 列标题。可选 project_id。空格不改，公式需转成值，整批一次确认。',schema:{...Type.Object({file:Type.String(),sheet:Type.String(),entity:Type.String(),action:Type.Union([Type.Literal('create'),Type.Literal('update'),Type.Literal('merge')]),header_row:Type.Integer({minimum:1}),columns:Type.Record(Type.String(),Type.String()),id_header:Type.Optional(Type.String()),project_id:Type.Optional(Type.Integer({minimum:1}))},{additionalProperties:false})}},{key:'custom_tool',type:'string',desc:'已保存的准确自定义工具代号'},{key:'inputs',type:'object',desc:'自定义工具声明的输入；按原事实填写'}],
    execute:async()=> '由受控结构化业务适配器执行。',
  },
  {
    id:'save_business_tool',name:'创建可复用的本地业务工具',
    desc:'AI 可自行编排已开放业务动作，保存为以后可重复使用的工具。action=create|update|delete；name 小写英文代号，description 用途，operations 是 write_business_data 的业务操作模板，可用 {$input:"price"} 绑定将来真实输入。先查 catalog/schema 与已有 custom_tools；不得执行脚本、加载插件、写任意表或改变授权。保存定义本身需审批、审计、恢复点；不会执行模板。以后经 write_business_data(custom_tool=name,inputs=实际值) 调用，每次均重新展开并审核。',
    params:[{key:'action',type:'string',required:true,enum:['create','update','delete'],desc:'创建、修改或删除工具定义'},{key:'name',type:'string',required:true,desc:'1–64 位小写英文/数字/下划线代号，字母开头'},{key:'description',type:'string',desc:'具体用途与注意事项，新增或修改必填'},{key:'operations',type:'array',schema:{...Type.Array(Type.Record(Type.String(),Type.Unknown()),{minItems:1,maxItems:MAX_OPERATIONS})},desc:'业务操作模板，新增或修改必填'}],
    execute:async()=> '由受控结构化业务适配器执行。',
  },
  ...[
    ['query_parts','查询器件主档','查询器件 ID、型号、规格、参考价及价格依据日期；修改前先查，不能按模糊名称直接选一个。', [{key:'search',type:'string',desc:'名称或型号搜索'},{key:'main_category',type:'string',desc:'大类筛选'}]],
    ['query_competitors','查询竞品主档','查询竞品 ID、品牌型号、规格与记录价；成本明细和来源使用 query_competitor_bom。',[{key:'search',type:'string',desc:'品牌或型号搜索'}]],
    ['query_project_skus','查询项目 SKU','查询指定父项目的全部配置、人工说明和报价来源；项目由 project_id 或代号定位。有歧义先让用户选候选；没有 SKU 表示尚未建立，不能推断不能使用。问哪些项目适合 SKU 时先 query_projects(include_configurations=true)；完整 BOM 使用 query_project_bom 的 sku_code。',[{key:'project_code',type:'string',required:true,desc:'唯一父项目代号或名称'}]],
    ['query_project_followups','查询项目降本跟进','查询项目跟进、预计机会、生效/采购证据与负责人；不把预计机会当实际收益。',[{key:'project_code',type:'string',required:true,desc:'唯一项目代号或名称'}]],
    ['query_quote_versions','查询冻结报价轮次','查询项目冻结版本、真实报价日期、记录成本及来源；未知日期不按冻结时间补造。',[{key:'project_code',type:'string',required:true,desc:'唯一项目代号或名称'}]],
  ].map(([id,name,desc,params])=>({id:id as string,name:name as string,desc:desc as string,params:params as AiToolParam[],execute:async()=> '由结构化本机读取执行。'})),
  structuredWriteTool('save_project_sku','修改 SKU 信息','按父项目和当前准确 SKU 代号修改名称、规格说明、备注，或用 new_sku_code 更改代号。工作表名不需要与 SKU 代号/名称相同。必须人工批准，代号重复会阻止；配置 BOM 使用可编辑审核。',[
    {key:'project_code',type:'string',required:true,desc:'唯一父项目代号或名称'},{key:'sku_code',type:'string',required:true,desc:'准确 SKU 代号'},
    {key:'new_sku_code',type:'string',desc:'新的 SKU 代号，可与原 Excel 工作表名不同；不填保持原代号'},
    ...['sku_name','spec_desc','remark'].map(key=>({key,type:'string' as const,desc:key})),
  ]),
  {
    id:'prepare_competitor_import_review',name:'准备竞品 Excel 协同审核',
    desc:'从本次原始 Excel 准备竞品审核。新品与竞品并排的粗拆解表用 comparison_layouts 指定双方原列与范围，由程序读原格、核算并生成图表预览；模块或关键物料层级均可，汇总与明细只选一层，缺价留未知。保存分析快照由用户一次核对范围与金额确认。完整竞品 BOM 沿用原审核；通用硬件归属待研发。先 query_competitors 获取 ID，未建档可用 write_business_data 新建，未知售价/BOM估值留 null。',
    params:[{key:'competitor_id',type:'number',required:true,minimum:1,desc:'准确竞品 ID'},{key:'file_path',type:'string',desc:'本次原附件的完整文件名'},{key:'project_code',type:'string',desc:'我方参考项目准确代号（可选）'},{key:'sku_code',type:'string',desc:'关联该项目的准确 SKU 代号，可选'},{key:'comparison_layouts',type:'array',desc:'对照表区域。每项 {sheet,header_row,start_row,end_row,module_column?,granularity:module/detail,exclude_rows?,our?:{columns:{name?,model?,specs?,quantity?,price?,amount?,remark?},amount_basis:unit_price/per_machine},competitor?:同结构}。原行从1、列从0开始。只传位置，不传价格。单价模式须有用量，单台金额须有原表口径依据。可用多个区域分别读两边或不同模块。排除合计及重复层级。'},{key:'resume',type:'boolean',desc:'继续已保存草稿'},{key:'supplement_file',type:'string',desc:'本次研发清单原附件名（与 resume 配合）'},{key:'column_suggestions',type:'array',desc:'列候选数组 {sheet,header_row,columns:{name?,model?,specs?,module?,quantity?,unitPrice?,lineTotal?,remark?}}，列从0开始，用户采用后才重读原表'},{key:'suggestions',type:'array',desc:'候选数组，每项 sheet,row,module?,note?'}],
    execute:async a=>{
      const db=await import('./db'),cid=Number(a.competitor_id);
      if(!Number.isSafeInteger(cid) || !await db.getCompetitor(cid))throw new Error('请指定已存在的准确竞品 ID');
      const projects=await getProjects(),project=a.project_code?projects.find(p=>p.code===a.project_code):null;
      if(a.project_code && !project)throw new Error('参考项目不存在');
      const {prepareCompetitorDraft,requestCompetitorReview,validateCompetitorColumnSuggestions}=await import('./competitorImportReview');
      const attachments=(window as any).__costhub_attachment_data || [];
      const originalFile=(name:string)=>{const source=attachments.find((r:any)=>r.name===name);if(!source?.sourceBase64)throw new Error('未找到本次原附件，请重新附加 Excel');const base64=String(source.sourceBase64).split(',').pop() || '';if(base64.length>14*1024*1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64))throw new Error('原附件无效或超过 10MB');return new File([Uint8Array.from(atob(base64),c=>c.charCodeAt(0))],source.name);};
      const current=(window as any).__costhub_competitor_review_draft || (window as any).__costhub_pending_competitor_draft;
      let draft:import('./competitorImportReview').CompetitorReviewDraft|null=a.resume?(current?.competitorId===cid?current:await db.getCompetitorReviewDraft(cid)):await prepareCompetitorDraft(originalFile(a.file_path),cid,project?.id || null);
      if(!draft)throw new Error('没有已保存审核稿');
      const columns=a.column_suggestions?parseToolArray(a.column_suggestions,'column_suggestions'):[];validateCompetitorColumnSuggestions(draft.workbook,columns);
      const suggestions=a.suggestions?parseToolArray(a.suggestions,'suggestions'):[],observedLines=draft.lines;
      if(suggestions.length>200 || suggestions.some((s:any)=>typeof s.sheet!=='string' || !Number.isSafeInteger(s.row) || !observedLines.some(l=>l.source_sheet===s.sheet && l.source_row===s.row) || s.module!=null && (typeof s.module!=='string' || s.module.length>200) || s.note!=null && (typeof s.note!=='string' || s.note.length>2000) || Object.keys(s).some(k=>!['sheet','row','module','note'].includes(k))))throw new Error('AI 建议须绑定真实工作表与原行，仅允许模块候选及说明');
      const prior=await db.getCompetitorReviewDraft(cid);
      if(!a.resume && prior){if(prior.workbook.hash!==draft.workbook.hash && !prior.importedReviewId)throw new Error('已有未完成竞品草稿，请先继续审核并处理，再导入另一文件');if(prior.workbook.hash===draft.workbook.hash)draft=prior;}
      if(a.sku_code){if(!project || !(await db.getSkus(project.id)).some(s=>s.sku_code===a.sku_code))throw new Error('请先选择 SKU 所属的准确项目和代号');draft={...draft,skuCode:a.sku_code};}
      if(a.comparison_layouts){
        const {readSheetComparison}=await import('./competitorSheetComparison');
        const comparison=readSheetComparison(draft.workbook,parseToolArray(a.comparison_layouts,'comparison_layouts'));
        draft={...draft,projectId:project?.id ?? draft.projectId,comparison,importedReviewId:undefined,
          selectedSheets:[...new Set(comparison.layouts.map(l=>l.sheet))],sheetsConfirmed:false};
      }
      if(!a.resume && prior?.workbook.hash!==draft.workbook.hash || a.comparison_layouts || a.sku_code)draft=await db.saveCompetitorReviewDraft(draft,prior?.revision || '');
      requestCompetitorReview({competitorId:cid,projectId:project?.id || draft.projectId || undefined,draft,resume:!!a.resume,suggestions,columnSuggestions:columns,researchFile:a.supplement_file?originalFile(a.supplement_file):undefined});
      return JSON.stringify({competitorId:cid,file:draft.workbook.name,hash:draft.workbook.hash,status:draft.comparison?'对照分析与图表已准备，等待用户核对范围与金额保存':'已准备人工审核，未写竞品 BOM；使用 query_competitor_review_draft 分页读取疑点',comparison:draft.comparison?(await import('./competitorSheetComparison')).summarizeSheetComparison(draft.comparison):undefined,sheets:draft.workbook.sheets.map(s=>({name:s.name,rows:s.rows.length,header:s.mapping.row+1,columns:s.mapping.map,formulaGaps:s.formulaGaps.length})),suggestionCount:suggestions.length});
    },
  },
  {
    id:'query_competitor_review_draft',name:'分页读取竞品审核稿',desc:'只读本机当前或已保存审核稿，按原文件哈希、sheet/row 读取事实和疑点。优先 issues_only=true，只让模型处理疑点；金额由程序计算。',
    params:[{key:'competitor_id',type:'number',required:true,minimum:1,desc:'竞品 ID'},{key:'issues_only',type:'boolean',desc:'仅返回纳入范围的疑点行'},{key:'sheet',type:'string',desc:'只读某张原表'}],execute:async a=>{const result=await executeStructuredToolAdapter({name:'query_competitor_review_draft',args:a});if(!result.ok)throw new Error(result.summary);return JSON.stringify(result.data);},
  },
  {
    id:'compare_project_competitor',name:'计算项目或 SKU 与竞品模块差异',desc:'source=excel 读取本项目/SKU已保存的 Excel 双方对照快照及程序核算的模块成本、差额、缺口；用于粗拆解表分析。默认 current_bom 计算现行完整 BOM，读取人工确认模块对应与口径。未知不补零，模型解释计算结果，不把差额当已实现降本。',
    params:[{key:'project_code',type:'string',required:true,desc:'我方准确项目代号'},{key:'competitor_id',type:'number',required:true,minimum:1,desc:'竞品 ID'},{key:'sku_code',type:'string',desc:'准确子 SKU 代号，空为基础 BOM'},{key:'source',type:'string',enum:['current_bom','excel'],desc:'excel 读取该项目/SKU已保存的原表对照分析，current_bom 计算现行 BOM'}],execute:async a=>{const result=await executeStructuredToolAdapter({name:'compare_project_competitor',args:a});if(!result.ok)throw new Error(result.summary);return JSON.stringify(result.data);},
  },
  {
    id:'query_sku_merge_candidates',name:'扫描已有项目的 SKU 合并候选',
    desc:'按真实父项目扫描同品类已有完整 BOM，程序标出共同器件、新增、移除及型号/规格/数量/价格差异。歧义和缺价停止合并，不凭相似自动认定配置关系；结果分页，确认关系后用 prepare_sku_bom_review 准备人工审核。',
    params:[{key:'project_code',type:'string',required:true,desc:'父项目准确代号，先 query_projects 查实际项目'},{key:'source_project_code',type:'string',desc:'可只对比一个已有项目'},{key:'offset',type:'number',minimum:0,desc:'默认 0'},{key:'limit',type:'number',minimum:1,maximum:50,desc:'每页默认 20'}],
    execute:async a=>{const parent=await exactProject(a.project_code),source=a.source_project_code?await exactProject(a.source_project_code):null;const {getSkuMergeCandidates}=await import('./db/tender');return JSON.stringify(await getSkuMergeCandidates(parent.id,source?.id,a.offset ?? 0,a.limit ?? 20));},
  },
  {
    id:'prepare_sku_bom_review',name:'准备已有项目完整 BOM 的 SKU 审核',
    desc:'准备人工 SKU 审核，不写业务库。提供 source_project_code：读取已有项目完整 BOM，由程序核对差异，新建或更新 SKU。省略来源项目：针对已有 SKU 用 remove_modules/remove_items/add_items 准备模块/单器件增删；金额须来自用户明确数据，不能转录整份附件，最多100项。父项目与原项目保留，人工保存前建恢复点和并发核验，保存后逐项核对。Excel 用 prepare_quote_import_review(import_target=sku/modules)。',
    params:[{key:'project_code',type:'string',required:true,desc:'父项目准确代号'},{key:'source_project_code',type:'string',desc:'完整 BOM 来源项目；与器件增删参数二选一'},{key:'sku_code',type:'string',required:true,desc:'要创建或更新的 SKU 代号，与 sheet 名无需相同'},{key:'sku_name',type:'string',desc:'人工名称，默认来源项目名称'},{key:'remove_modules',type:'array',desc:'完全移除现有模块名数组'},{key:'remove_items',type:'array',desc:'唯一实际器件数组 {module,name,model?}，须先读取当前 SKU 身份'},{key:'add_items',type:'array',desc:'用户明确的新增器件 {module,name,model?,specs?,quantity,unit_price,main_category?,sub_category?}；人民币未税单价和单台数量，不猜未知'}],
    execute:async a=>{
      const parent=await exactProject(a.project_code),db=await import('./db/tender');
      if(!a.source_project_code){
        const state=await db.getSkuBomBasis(parent.id),matches=state.skus.filter(s=>s.sku_code===a.sku_code);if(matches.length!==1)throw new Error('请先读取已有 SKU 并使用准确代号，增删不得猜归属');
        const editor=(window as any).__costhub_sku_editor_state;if(editor?.projectId===parent.id&&editor.skuId===matches[0].id&&editor.dirty)throw new Error('当前 SKU 有人工未保存编辑，请先保存或撤销；AI 不覆盖工作稿');
        const basis=await db.getSkuBomBasis(parent.id,matches[0].id),edits={remove_modules:a.remove_modules?parseToolArray(a.remove_modules,'remove_modules'):[],remove_items:a.remove_items?parseToolArray(a.remove_items,'remove_items'):[],add_items:a.add_items?parseToolArray(a.add_items,'add_items'):[]};
        const {prepareSkuBomEdits,planSkuBom,skuDiffChanges}=await import('./quoteImportReview'),boms=prepareSkuBomEdits(basis.boms,edits),plan=planSkuBom(basis.base,boms);
        const detail={projectId:parent.id,skuId:basis.sku.id,boms,expectedBOM:basis.expectedBOM,expectedSku:basis.expectedSku};
        (window as any).__costhub_pending_sku_edit=detail;window.dispatchEvent(new CustomEvent('costhub-open-project',{detail:{pid:parent.id,tab:'sku',skuId:basis.sku.id}}));window.dispatchEvent(new CustomEvent('costhub-sku-edit-request',{detail}));
        return JSON.stringify({projectId:parent.id,skuId:basis.sku.id,skuCode:basis.sku.sku_code,status:'SKU 增删编辑稿已准备，等待人工保存；未写业务数据',total:plan.total,changes:plan.diffs.map(d=>({...d,change:skuDiffChanges(basis.base,d)}))});
      }
      if(a.remove_modules||a.remove_items||a.add_items)throw new Error('完整来源项目与器件增删不能同时使用');
      const source=await exactProject(a.source_project_code);
      const compared=await db.getSkuMergeCandidates(parent.id,source.id),candidate=compared.rows[0];if(!candidate)throw new Error('无法读取来源完整 BOM');
      const basis=await db.getSkuBomBasis(parent.id),existing=basis.skus.filter(s=>s.sku_code.trim().toLowerCase()===String(a.sku_code).trim().toLowerCase());if(existing.length>1)throw new Error('SKU 代号不能唯一定位');
      const detail={projectId:parent.id,sourceProjectId:source.id,skuId:existing[0]?.id,code:String(a.sku_code).trim(),name:String(a.sku_name || existing[0]?.sku_name || source.name).trim()};
      (window as any).__costhub_pending_sku_review=detail;window.dispatchEvent(new CustomEvent('costhub-open-project',{detail:{pid:parent.id,tab:'sku'}}));window.dispatchEvent(new CustomEvent('costhub-sku-review-request',{detail}));
      return JSON.stringify({projectId:parent.id,sourceProjectId:source.id,skuCode:detail.code,skuName:detail.name,status:'SKU 完整 BOM 差异已准备人工审核，未写业务数据',comparison:candidate});
    },
  },
  {
    id:'prepare_quote_import_review',name:'生成可编辑报价审核稿',
    desc:'从 Excel 原附件准备人工审核，不写业务 BOM。一个完整 SKU 用 import_target=sku；只替换包装等模块用 modules 和 replace_modules；目标 sku_code/sku_name 独立于原 sheet 名，source_config 选择原稿配置。程序按 Excel 核对重复和差异，SKU 模式保留父项目 BOM。整份多配置建立父项基础与子 SKU 才用 project、base_config 和 sheet_relationships。resume=true 可继续指定 file_hash 草稿，修正名称/来源配置/工作表建议；人工改过的价格保留。历史报价不可当 SKU、差异表不可当完整 BOM。硬件模块不猜，待研发可保留，器件歧义须人工处理。研发清单用 supplement_file。金额和原稿均留本机。',
    params:[{key:'open_review',type:'boolean',desc:'默认 true 打开审核页；只需先生成复核 Excel 时用 false，准备并保存本机草稿后导出。入库仍需稍后打开审核页人工确认。'},{key:'import_target',type:'string',enum:['quote','project','sku','modules'],desc:'导入目标：完整 SKU BOM 用 sku；只替换指定模块用 modules。SKU 模式不替换父项目基础 BOM。'},{key:'sku_code',type:'string',desc:'SKU 模式必填目标代号；不要求与 sheet 同名，已有代号表示更新'},{key:'sku_name',type:'string',desc:'目标 SKU 显示名称，可以单独指定'},{key:'source_config',type:'string',desc:'本次原表中的来源配置，原 sheet 名保持不变，多配置时明确选择一个'},{key:'replace_modules',type:'array',desc:'modules 模式必填要完全替换的模块名数组；其他模块沿用当前 SKU'}, { key:'project_code',type:'string',required:true,desc:'用户选择的目标项目代号' },{ key:'file_path',type:'string',desc:'首次导入必填，本次会话 Excel 原附件完整文件名' },{key:'resume',type:'boolean',desc:'继续已保存草稿或已导入报价的模块补充'},{key:'file_hash',type:'string',desc:'指定报价草稿原文件 hash，多份草稿时必填'}, {key:'supplement_file',type:'string',desc:'研发填写后的导出清单附件名，仅按原文件哈希/工作表/原行回填'}, {key:'reference_project_code',type:'string',desc:'指定已有项目参考模块，仅明确匹配的模组/整件作待确认建议'}, { key:'suggestions',type:'string',desc:'JSON 数组 [{sheet:工作表名,row:原始行号,module:建议模块,config:配置代号,main_category:建议分类,note:依据}]；原行标识不可猜造' },{key:'sheet_relationships',type:'string',desc:'首次导入可选 JSON 数组 [{sheet:原表名,kind:configuration/history/reference/pending,config:配置代号,note:依据}]；仅为待人工确认建议'}, {key:'base_config',type:'string',desc:'首次导入建议的基础配置代号，必须对应实际纳入配置，用户可以修改'}],
    execute:async (a,options) => {
      const project=await exactProject(a.project_code);
      const referenceCode=a.reference_project_code?(await exactProject(a.reference_project_code)).code:'';
      const {requestQuoteReview}=await import('./quoteImportReview');
      let skuIntent:import('./quoteImportReview').SkuImportIntent|undefined;
      if(a.import_target==='sku' || a.import_target==='modules'){
        if(typeof a.sku_code!=='string' || !a.sku_code.trim() || a.sku_code.length>160)throw new Error('请指定目标 SKU 代号，与原工作表名无需相同');
        const {getSkuBomBasis}=await import('./db/tender'),basis=await getSkuBomBasis(project.id),existing=basis.skus.filter(s=>s.sku_code.trim().toLowerCase()===a.sku_code.trim().toLowerCase());
        if(existing.length>1)throw new Error('同一父项目的 SKU 代号重复，请人工区分');
        const modules=a.import_target==='modules'?parseToolArray(a.replace_modules,'replace_modules'):undefined;
        if(modules && (!modules.length || modules.length>100 || modules.some(m=>typeof m!=='string' || !m.trim() || m.length>200) || new Set(modules).size!==modules.length))throw new Error('请明确要完全替换的模块名数组，不能猜模块归属');
        skuIntent={skuId:existing[0]?.id,code:a.sku_code.trim(),name:String(a.sku_name || existing[0]?.sku_name || a.sku_code).trim(),sourceConfig:a.source_config,replaceModules:modules};
      }else if(a.sku_code || a.replace_modules)throw new Error('请明确 import_target=sku 或 modules，避免误替换父项目基础 BOM');
      const suggestions=a.suggestions ? parseToolArray(a.suggestions,'suggestions') : [];
      const relationships=a.sheet_relationships ? parseToolArray(a.sheet_relationships,'sheet_relationships') : [];
      if(relationships.length>100 || new Set(relationships.map((s:any)=>s.sheet)).size!==relationships.length || relationships.some((s:any)=>typeof s.sheet!=='string' || !['configuration','history','reference','pending'].includes(s.kind) || (s.config!=null && typeof s.config!=='string') || (s.note!=null && (typeof s.note!=='string' || s.note.length>2000))))throw new Error('工作表关系建议须使用唯一原表名和明确去向');
      if(suggestions.length>10000 || suggestions.some((s:any) => typeof s.sheet!=='string' || !Number.isInteger(s.row) || s.row<1 || (s.module!=null && typeof s.module!=='string') || (s.config!=null && typeof s.config!=='string') || (s.main_category!=null && typeof s.main_category!=='string'))) throw new Error('模块建议须使用真实工作表名和原始行号');
      if(a.resume){
        const {getQuoteReviewDraft,getQuoteReviewDraftSummaries}=await import('./db/tender');
        const drafts=await getQuoteReviewDraftSummaries(project.id);
        if(!a.file_hash && drafts.length>1)throw new Error('本项目有多份报价草稿，请先读取 query_quote_review_draft 的草稿列表，再指定 file_hash');
        const draft=await getQuoteReviewDraft(project.id,a.file_hash);
        if(!draft?.book) throw new Error('没有已保存审核稿，请先附加原始 Excel 生成审核稿并保存草稿');
        const researchAssignments:any[]=[];
        if(a.supplement_file){
          const source=((window as any).__costhub_attachment_data || []).find((r:any)=>r.name===a.supplement_file);
          if(!source?.sourceBase64) throw new Error('未找到研发清单原附件，请重新附加');
          const binary=atob(String(source.sourceBase64).split(',').pop() || '');
          const {readQuoteWorkbook,readModuleAssignments}=await import('./quoteImportReview');
          const book=await readQuoteWorkbook(new File([Uint8Array.from(binary,ch=>ch.charCodeAt(0))],source.name));
          researchAssignments.push(...book.sheets.flatMap(s=>readModuleAssignments(s.rows,draft.lines,draft.book.hash)));
          await archiveExcelAttachment(source,{projectId:project.id,kind:'research',stage:'研发续补待人工审核'});
        }
        const detail={projectId:project.id,resume:true,hash:draft.book.hash,suggestions,researchAssignments,referenceCode,sheetRelationships:relationships,baseConfig:a.base_config || '',skuIntent,importTarget:a.import_target,openReview:a.open_review!==false};
        await requestQuoteReview(detail,options?.signal);
        const ready=await getQuoteReviewDraft(project.id,draft.book.hash);
        if(!ready?.revision)throw new Error('审核稿未完成保存，请查看审核页；未提交业务 BOM');
        return JSON.stringify({projectId:project.id,project:project.code,file:draft.book.name,fileHash:draft.book.hash,hash:draft.book.hash,batchId:ready.batchId || null,status:'审核稿已补充并保存，等待人工核对入库；未提交业务 BOM',revision:ready.revision,ready:true,reviewOpened:a.open_review!==false,skuTarget:ready.skuIntent || null,suggestionCount:suggestions.length,researchAssignmentCount:researchAssignments.length});
      }
      const source=((window as any).__costhub_attachment_data || []).find((r:any) => r.name===a.file_path);
      if(!source?.sourceBase64) throw new Error('未找到本次会话附件的原文件；请重新附加 Excel，不会从模型生成的行伪造原稿');
      const encoded=String(source.sourceBase64).split(',').pop() || '';
      if(encoded.length>14*1024*1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw new Error('原文件无效或超过 10MB');
      const binary=atob(encoded);const bytes=Uint8Array.from(binary,ch => ch.charCodeAt(0));
      const file=new File([bytes],source.name);
      const {readQuoteWorkbook,analyzeQuoteSheets}=await import('./quoteImportReview');
      const workbook=await readQuoteWorkbook(file),analysis=analyzeQuoteSheets(workbook.sheets);
      if(relationships.some((s:any)=>!workbook.sheets.some(w=>w.name===s.sheet)))throw new Error('工作表关系建议引用了不存在的原稿工作表');
      if(suggestions.some((s:any)=>!workbook.sheets.some(w=>w.name===s.sheet && s.row<=w.rows.length)))throw new Error('配置/模块建议引用了不存在的原稿位置');
      const archived=await archiveExcelAttachment(source,{projectId:project.id,kind:'quote',stage:'报价原稿待人工审核'});
      const detail={ projectId:project.id,file,suggestions,referenceCode,sheetRelationships:relationships,baseConfig:a.base_config || '',retainForResume:true,skuIntent,importTarget:a.import_target,openReview:a.open_review!==false };
      await requestQuoteReview(detail,options?.signal);
      const {getQuoteReviewDraft}=await import('./db/tender'),ready=await getQuoteReviewDraft(project.id,workbook.hash);
      if(!ready?.revision)throw new Error('审核稿未完成保存，请查看审核页；未提交业务 BOM');
      return JSON.stringify({ projectId:project.id,project:project.code,file:source.name,fileHash:workbook.hash,hash:workbook.hash,revision:ready.revision,ready:true,reviewOpened:a.open_review!==false,status:'审核稿已保存，等待人工核对入库；未提交业务 BOM',archivePath:archived?.path,skuTarget:ready.skuIntent || null,suggestionCount:suggestions.length,baseCandidate:ready.baseConfig || analysis.baseConfig,baseReason:ready.baseReason || analysis.reason,sheets:ready.sheetChoices || analysis.choices });
    },
  },
  {
    id:'query_quote_review_draft',name:'读取待补模块审核稿',
    desc:'读取本机指定项目的已保存报价工作草稿，返回原工作表/原行、配置、器件名称型号规格、模块和依据。用于续补与研发回填；不得仅凭相同通用硬件电子料型号推断板卡归属。超过 200 行需继续分页，不外发。',
    params:[{key:'project_code',type:'string',required:true,desc:'项目代号'},{key:'file_hash',type:'string',desc:'准确原文件 hash；多份草稿时先不填获取列表，再指定'},{key:'offset',type:'number',minimum:0,desc:'分页起点，默认 0'},{key:'limit',type:'number',minimum:1,maximum:200,desc:'每页最多 200 行'}],
    execute:async a=>{
      const project=await exactProject(a.project_code);
      const {getQuoteReviewDraft,getQuoteReviewDraftSummaries}=await import('./db/tender');const drafts=await getQuoteReviewDraftSummaries(project.id);
      if(!a.file_hash && drafts.length>1)return JSON.stringify({projectId:project.id,project:project.code,status:'有多份报价草稿，请按 hash 指定 file_hash 后分页读取原行',drafts});
      const draft=await getQuoteReviewDraft(project.id,a.file_hash);
      if(!draft?.book) throw new Error('没有审核草稿，请先上传原始报价并保存草稿');
      const offset=a.offset ?? 0,limit=a.limit ?? 200;
      if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>200)throw new Error('分页参数无效');
      const rows=draft.lines.filter((l:any)=>l.included),nextOffset=offset+limit<rows.length?offset+limit:null;
      const {importReviewIssues,reviewIssueRows,PENDING_MODULE}=await import('./quoteImportReview'),issues=importReviewIssues(draft.lines,draft.book.sheets);
      const scope=draft.skuIntent?rows.filter((line:any)=>line.config===draft.skuIntent.sourceConfig):rows;
      return JSON.stringify({projectId:project.id,project:project.code,file:draft.book.name,fileHash:draft.book.hash,hash:draft.book.hash,revision:draft.revision,batchId:draft.batchId || null,skuTarget:draft.skuIntent || null,baseConfig:draft.baseConfig || '',sheetRelationships:draft.sheetChoices || [],totalRows:rows.length,pendingModuleRows:scope.filter((l:any)=>!l.module_name || l.module_name===PENDING_MODULE).length,unconfirmedIssueRows:reviewIssueRows(scope,issues,!!(draft.applyBOM || draft.skuIntent)).pending.length,nextOffset,rows:rows.slice(offset,offset+limit).map((l:any)=>({sheet:l.source_sheet,row:l.source_row,config:l.config,name:l.raw_name,model:l.raw_model,specs:l.raw_specs,module:l.module_name,main_category:l.main_category,sub_category:l.sub_category,origin:l.module_origin,note:l.ai_note,quantity:l.quantity,unitPrice:l.unit_price,lineTotal:l.line_total}))});
    },
  },
  {
    id:'query_cost_decision_summary',name:'成本经理决策摘要',
    desc:'读取项目优先事项、原始报价审核摘要、BOM变化分解及分阶段谈价成果，固定公式计算金额。本机敏感数据，不可外发；规格伴随价差和旧估值不能当作已证实降本。',
    params:[{ key:'project_code',type:'string',required:true,desc:'项目代号' }],
    execute:async a => {
      const project=(await getProjects()).find(p => p.code===a.project_code);
      if(!project) throw new Error('项目不存在');
      const db=await import('./db');
      const [boms,summary,versions,quotes,measures]=await Promise.all([getProjectBOMs(project.id),db.getCostLayerSummary(project.id),db.getProjectBOMVersions(project.id),db.getTenderQuoteBatches(project.id),db.getMeasures(project.id)]);
      const reference=versions.find(v => ['frozen','superseded'].includes(v.status));
      const referenceLines=reference ? await db.getProjectBOMVersionLines(reference.id) : null;
      const { explainQuoteChange }=await import('./quoteComparison');
      const { projectDecisionQueue }=await import('./projectDecisionQueue');
      const { savingDetail,savingAmounts }=await import('./savingConfirmation');
      const change=explainQuoteChange(summary.rows,referenceLines,Number(project.platform_fee_rate || 0),Number(reference?.platform_fee_rate || 0));
      return JSON.stringify({ project:project.code,product:{category:project.category || '未分类',specs:[...(project.category === '显示器' ? [project.screen_size,project.resolution,project.refresh_rate,project.panel_type] : []),project.category_specs,project.specs].filter(Boolean).join(' / ')},standardCost:summary.standardCost,targetCost:project.financial_target_cost || null,expectedQuantity:project.expected_quantity,
        priority:projectDecisionQueue(project,boms,summary.missingCostRows,quotes,measures),referenceVersion:reference?.id || null,
        quoteChanges:{ ...change,rows:change.rows.slice(0,20),totalRows:change.rows.length },
        quotes:quotes.map(q => ({ supplier:q.supplierName,currency:q.currency,terms:q.terms_confirmed,total:q.totalAmount,review:q.reviewSummary })),
        measures:measures.slice(0,20).map(m => { const detail=savingDetail(m.saving_detail_json);return { id:m.id,title:m.measure,status:m.status,source:m.realized_evidence,detail,amounts:detail ? savingAmounts(detail) : null }; }),
        caution:'不同规格/商业条件需核对，变化金额不是可降承诺；仅 purchased 且具备实际采购依据的记录代表人工确认采购收益。' });
    },
  },
  structuredWriteTool('save_part', '新增或修改器件', '管理器件库单条记录。action=create 时提供 name、cost；action=update 时提供 part_id 和需要变更的字段。支持型号、分类、规格、项目和备注。', [
    { key: 'action', type: 'string', required: true, enum: ['create', 'update'], desc: 'create 新建；update 修改指定器件' }, { key: 'part_id', type: 'number', minimum: 1, desc: '修改时必填的器件 ID' },
    { key: 'name', type: 'string', desc: '器件名称（新建必填）' }, { key: 'model', type: 'string', desc: '型号' }, { key: 'cost', type: 'number', minimum: 0, desc: '单价（新建必填）' },
    {key:'price_date',type:'string',desc:'用户提供的价格依据日期 YYYY-MM-DD，改价时不沿用旧日期'}, ...['main_category', 'sub_category', 'category', 'specs', 'projects', 'remark'].map(key => ({ key, type: 'string' as const, desc: key })),
  ]),
  structuredWriteTool('save_project', '新增或修改项目', '管理任意产品品类的项目。category 填实际产品品类（可自定义），specs 填用户明确提供的关键规格；screen_size/resolution/refresh_rate/panel_type 为显示器专用兼容字段，其他产品不要混用，未知规格不猜测。action=create 时提供唯一 code 和 name；action=update 时提供 project_id，只修改明确传入的字段。', [
    { key: 'action', type: 'string', required: true, enum: ['create', 'update'], desc: 'create 新建；update 修改指定项目' }, { key: 'project_id', type: 'number', minimum: 1, desc: '修改时必填的项目 ID' },
    ...['code', 'name', 'project_type', 'stage', 'tier', 'status', 'category', 'screen_size', 'resolution', 'refresh_rate', 'panel_type', 'specs', 'charter_assumptions'].map(key => ({ key, type: 'string' as const, desc: `${key}（新建时 code/name 必填）` })),
    ...['target_price', 'financial_target_cost', 'reference_project_id', 'platform_fee_rate', 'profit_rate'].map(key => ({ key, type: 'number' as const, minimum: 0, desc: key })),
  ]),
  structuredWriteTool('save_project_bom_item', '新增或修改项目 BOM 单项', '在显式项目范围内添加器件或更新单条 BOM 的数量、模块、备注；不批量改写其他 BOM 行。', [
    { key: 'action', type: 'string', required: true, enum: ['add', 'update'], desc: 'add 新增；update 修改' }, { key: 'project_code', type: 'string', required: true, desc: '唯一项目代号或名称' },
    { key: 'part_id', type: 'number', minimum: 1, desc: '新增时的器件 ID' }, { key: 'bom_id', type: 'number', minimum: 1, desc: '修改时的 BOM 行 ID' },
    { key: 'quantity', type: 'number', minimum: 0.000001, desc: '数量，必须大于零' }, { key: 'module_name', type: 'string', desc: '模块名称' }, { key: 'remark', type: 'string', desc: '备注' },
  ]),
  structuredWriteTool('save_project_target', '保存项目目标成本', '在唯一项目范围内新增目标，或按 target_id 修改已有目标。', [
    { key: 'action', type: 'string', required: true, enum: ['create', 'update'], desc: 'create 新建；update 修改' }, { key: 'project_code', type: 'string', required: true, desc: '唯一项目代号或名称' },
    { key: 'target_id', type: 'number', minimum: 1, desc: '修改时必填的目标 ID' }, { key: 'domain', type: 'string', required: true, desc: '目标领域' }, { key: 'target_cost', type: 'number', minimum: 0, required: true, desc: '目标成本' }, { key: 'remark', type: 'string', desc: '备注' },
  ]),
  structuredWriteTool('save_project_measure', '保存项目降本措施', '在唯一项目范围内新增或修改单条降本措施；填写已实现降本时必须同时提供依据。', [
    { key: 'action', type: 'string', required: true, enum: ['create', 'update'], desc: 'create 新建；update 修改' }, { key: 'project_code', type: 'string', required: true, desc: '唯一项目代号或名称' }, { key: 'measure_id', type: 'number', minimum: 1, desc: '修改时必填的措施 ID' },
    ...['main_category', 'measure', 'status', 'due_date', 'owner', 'remark', 'realized_evidence'].map(key => ({ key, type: 'string' as const, desc: key })),
    ...['forecast_saving', 'realized_saving'].map(key => ({ key, type: 'number' as const, minimum: 0, desc: key })),
  ]),
  structuredWriteTool('save_worklog', '新增或修改项目手账', '在唯一项目范围内新增或修改一条工作记录。修改必须提供 worklog_id；不得跨项目修改。', [
    { key: 'action', type: 'string', required: true, enum: ['create', 'update'], desc: 'create 新建；update 修改' }, { key: 'project_code', type: 'string', required: true, desc: '唯一项目代号或名称' }, { key: 'worklog_id', type: 'number', minimum: 1, desc: '修改时必填的手账 ID' },
    ...['log_date', 'title', 'content', 'category', 'tags', 'stage', 'record_type', 'impact', 'next_action', 'importance', 'due_at'].map(key => ({ key, type: 'string' as const, desc: key })),
    ...['is_todo', 'done'].map(key => ({ key, type: 'boolean' as const, desc: key })),
  ]),
  structuredWriteTool('save_quote_review', '保存 AI 审价记录', '将已完成的审价输入和结论保存到 AI 审价历史。只保存用户确认过的内容，不会触发新的分析。', [
    { key: 'action', type: 'string', required: true, enum: ['create'], desc: '固定为 create' },
    { key: 'quote_input', type: 'string', required: true, desc: '已审价的报价原文，最多 2000 字' },
    { key: 'verdict_summary', type: 'string', required: true, desc: '审价结论摘要，最多 4000 字' },
  ]),
  structuredWriteTool('save_competitor', '新增或修改竞品', '管理竞品单条记录。新建须提供品牌、型号和明确的市场售价/BOM 估价；价格未知时先在界面补证据。修改时指定竞品 ID。', [
    { key: 'action', type: 'string', required: true, enum: ['create', 'update'], desc: 'create 新建；update 修改' }, { key: 'competitor_id', type: 'number', minimum: 1, desc: '修改时必填的竞品 ID' },
    ...['brand', 'model', 'tier', 'category', 'screen_size', 'resolution', 'refresh_rate', 'panel_type', 'specs', 'remark'].map(key => ({ key, type: 'string' as const, desc: key })),
    ...['market_price', 'bom_cost', 'platform_fee_rate'].map(key => ({ key, type: 'number' as const, minimum: 0, desc: key })),
  ]),
  structuredWriteTool('save_supplier_profile', '保存供应商档案', '新增或修改供应商档案单条记录；按准确名称定位，修改时仅变更明确传入字段。', [
    { key: 'action', type: 'string', required: true, enum: ['create', 'update'], desc: 'create 新建；update 修改' },
    { key: 'supplier_name', type: 'string', required: true, desc: '供应商准确名称；修改时用于唯一定位，不允许改名' },
    ...['category', 'contact', 'phone', 'remark', 'address', 'province', 'city'].map(key => ({ key, type: 'string' as const, desc: key })),
    { key: 'rating', type: 'number', minimum: 0, maximum: 5, desc: '0–5 整数；没有明确评级时不要传' },
  ]),
  {
    id: 'query_projects',
    name: '查询项目列表',
    desc: '读取本机全部项目的 ID、代号、名称、品类、规格、基础配置和 BOM 概览。问哪些项目适合 SKU/多配置管理时先用 include_configurations=true，返回已有 SKU、同原稿已审多配置和待审草稿依据；不能凭产品名称/品类猜 SKU，也不把供应商/报价轮次当配置。',
    params: [{ key: 'project_type', type: 'string', desc: '项目类型：在研 或 已完成，可空' }, { key: 'search', type: 'string', desc: '代号或名称关键词，可空；定位失败时查真实候选' }, { key: 'include_configurations', type: 'boolean', desc: 'SKU/多配置分析必传 true；程序读取实际配置来源，默认每页 20 个项目' }],
    execute: async (a) => {
      const rows = await getProjects('', '', '');
      const alive = rows.filter((p: any) => !p.is_deleted);
      const list = alive.filter((p: any) => !a.project_type || (p.project_type || '') === a.project_type);
      if (list.length === 0) return '没有找到项目（类型：' + (a.project_type || '全部') + '）';
      return list.map((p: any) => (p.code || '-') + '｜' + (p.name || '') + '｜' + (p.project_type || '') + '｜' + (p.tier || '') + '｜' + (p.status || '') + '｜品类：' + (p.category || '未分类')).join('\n');
    },
  },
  {
    id: 'query_project_bom',
    name: '查询与统计项目 BOM',
    desc: '项目 BOM 的全量统计和明细。最贵/最便宜/前N名用 view=rank、metric=unit_cost或extended_cost、order=desc或asc、limit=N；总额/均价/极值用 summary；模块/类别占比用 group。工具先全量计算后截取，勿逐页查明细口算。单价与数量×单价小计是不同口径。仅查看明细用 details。可直接给项目名称或代号，无需先列全部项目。',
    params: [
      { key: 'project_code', type: 'string', required: true, desc: '项目完整代号或名称，忽略大小写及分隔符；歧义需澄清' },
      {key:'sku_code',type:'string',desc:'可选，读取该父项目下的指定 SKU 完整 BOM 与统计；不传则为基础 BOM'},
      { key: 'view', type: 'string', enum: ['details','summary','rank','group'], desc: 'summary汇总/极值/均价；rank排名；group分组；details明细' },
      { key: 'metric', type: 'string', enum: ['unit_cost','extended_cost'], desc: '排名/极值/均价口径：unit_cost单价（默认），extended_cost数量×单价' },
      { key: 'order', type: 'string', enum: ['desc','asc'], desc: 'desc最高优先（默认）；asc最低优先' },
      { key: 'group_by', type: 'string', enum: ['module','category','sub_category'], desc: 'group时按模块（默认）、大类、子类分组，按组总成本排序' },
      { key: 'module', type: 'string', desc: '只统计此模块，精确名称，可空' },
      { key: 'category', type: 'string', desc: '只统计此大类或子类，精确名称，可空' },
      { key: 'keyword', type: 'string', desc: '统计时筛选器件名称/型号包含此关键词，可空' },
    ],
    execute: async (a) => {
      const projects = await getProjects('', '', '');
      const p = projects.find((x: any) => !x.is_deleted && x.code === a.project_code);
      if (!p) return '未找到项目代号：' + a.project_code;
      let boms = (await getProjectBOMs(p.id)).filter((b: any) => !b.is_deleted);
      if(a.sku_code){const {getSkus,getSkuDiffs}=await import('./db/projects');const {effectiveSkuBom,calcSkuCost}=await import('./skuCalc');const matches=(await getSkus(p.id)).filter(s=>s.sku_code.trim().toLowerCase()===String(a.sku_code).trim().toLowerCase());if(matches.length!==1)throw new Error('SKU 不存在或代号不唯一');const sku=matches[0];if(sku.bom_state==='planned')return `SKU ${sku.sku_code} BOM 待录入；规格：${sku.spec_desc || '未填写'}；目标成本：${sku.target_cost ?? '未设置'}；当前实际成本未知。`;const diffs=await getSkuDiffs(sku.id),check=calcSkuCost(boms,diffs,sumBomCostStrict(boms).total,sku);if(check.issues.length)throw new Error(check.issues.join('；'));boms=effectiveSkuBom(boms,diffs,sku);}
      if (boms.length === 0) return '项目 ' + a.project_code + ' 暂无 BOM 器件';
      const costing = sumBomCostStrict(boms);
      const lines2 = boms.map((b: any) => { const value = bomExtendedCostStrict(b); return '[' + (b.module_name || '未分模块') + '] ' + (b.part_name || '') + ' ' + (b.part_model || '') + ' ×' + (b.quantity ?? 1) + ' @' + (bomExtendedCostStrict({ ...b, quantity: 1 }) == null ? '待补证据' : fmtMoney(b.part_cost ?? b.cost)) + ' =' + (value == null ? '待补证据' : fmtMoney(value)); });
      return '项目 ' + a.project_code + ' BOM 共 ' + boms.length + ' 项，合计 ' + (costing.missing.length ? '待补证据（' + costing.missing.length + ' 项）' : fmtMoney(costing.total)) + '\n' + lines2.join('\n');
    },
  },
  {
    id: 'query_project_cost',
    name: '查询项目成本结构',
    desc: '查某项目的成本汇总：按模块分组的成本与占比 + 总 BOM 成本（不含费率）。参数 project_code 必填。',
    params: [{ key: 'project_code', type: 'string', required: true, desc: '项目代号，如 M270' }],
    execute: async (a) => {
      const projects = await getProjects('', '', '');
      const p = projects.find((x: any) => !x.is_deleted && x.code === a.project_code);
      if (!p) return '未找到项目代号：' + a.project_code;
      const boms = (await getProjectBOMs(p.id)).filter((b: any) => !b.is_deleted);
      if (boms.length === 0) return '项目 ' + a.project_code + ' 暂无 BOM 器件';
      const costing = sumBomCostStrict(boms);
      if (costing.missing.length) return '项目 ' + a.project_code + ' BOM 总成本待补证据（' + costing.missing.length + ' 项未确认），暂不生成模块占比';
      const modMap = new Map<string, number>();
      for (const b of boms) {
        const m = b.module_name || '未分模块';
        modMap.set(m, (modMap.get(m) || 0) + (bomExtendedCostStrict(b) ?? 0));
      }
      const modLines = [...modMap.entries()].sort((x, y) => y[1] - x[1]).map(([m, c]) => m + '：' + fmtMoney(c) + '（' + Math.round((c / costing.total) * 100) + '%）');
      return '项目 ' + a.project_code + ' BOM 总成本 ' + fmtMoney(costing.total) + '\n' + modLines.join('\n');
    },
  },
  {
    id: 'query_part_suppliers',
    name: '查询器件供应商报价',
    desc: '查某器件的全部供应商报价/份额/状态。参数 part_name 必填（器件名称，模糊匹配）。',
    params: [{ key: 'part_name', type: 'string', required: true, desc: '器件名称' }],
    execute: async (a) => {
      const parts = await getParts();
      const matches = parts.filter((p: any) => (p.name || '').includes(a.part_name));
      if (matches.length === 0) return '器件库未找到包含「' + a.part_name + '」的器件';
      const all = await getAllPartSuppliers();
      const out: string[] = [];
      for (const part of matches.slice(0, 5)) {
        const sups = all.filter((s: any) => s.part_id === part.id);
        out.push('器件「' + part.name + '」(' + (part.model || '') + ') 成本 ' + fmtMoney(part.cost) + (sups.length === 0 ? '，暂无供应商报价' : ''));
        for (const s of sups) {
          out.push('  - ' + s.supplier_name + '：' + fmtMoney(s.price) + '，份额 ' + (s.share_ratio ?? 0) + '%，' + (s.is_active ? '启用' : '停用'));
        }
      }
      return out.join('\n');
    },
  },
  {
    id: 'query_supplier_trend',
    name: '查询供应商价格趋势',
    desc: '查某器件某供应商的价格历史趋势（涨/降/波动 + 累计幅度 + 最近原因）。参数 part_name 必填，supplier_name 可选。',
    params: [
      { key: 'part_name', type: 'string', required: true, desc: '器件名称' },
      { key: 'supplier_name', type: 'string', desc: '供应商名称，可空' },
    ],
    execute: async (a) => {
      const parts = await getParts();
      const part = parts.find((p: any) => (p.name || '').includes(a.part_name));
      if (!part) return '器件库未找到「' + a.part_name + '」';
      const history = await getSupplierPriceHistory(part.id, a.supplier_name || '');
      if (history.length === 0) return '「' + part.name + '」无供应商价格变动记录';
      return '「' + part.name + '」供应商价格趋势：' + supplierTrendText(history);
    },
  },
  {
    id: 'query_target_status',
    name: '查询目标成本达成',
    desc: '查项目目标成本达成情况（领域/目标/实际/达成率）。参数 project_code 可选，空=全部在研项目。',
    params: [{ key: 'project_code', type: 'string', desc: '项目代号，可空' }],
    execute: async (a) => {
      const projects = (await getProjects('', '', '')).filter((p: any) => !p.is_deleted && (p.project_type || '') === '在研');
      const list = projects.filter((p: any) => !a.project_code || p.code === a.project_code);
      if (list.length === 0) return '没有符合条件的在研项目';
      const bomsBy: Record<number, any[]> = {};
      const targetsBy: Record<number, any[]> = {};
      for (const p of list) {
        try { bomsBy[p.id] = (await getProjectBOMs(p.id)).filter((b: any) => !b.is_deleted); } catch { bomsBy[p.id] = []; }
        try { targetsBy[p.id] = await getTargets(p.id); } catch { targetsBy[p.id] = []; }
      }
      const statuses = computeTargetStatuses(list, targetsBy, bomsBy);
      if (statuses.length === 0) return '所选项目未设定目标成本（需先在项目 → 成本分析设定）';
      return statuses.map((s: any) => (s.projectCode || '') + '｜' + (s.domain || '') + '：目标 ' + fmtMoney(s.target) + '，实际 ' + fmtMoney(s.actual) + '，达成率 ' + (s.achieveRate != null ? Math.round(s.achieveRate) + '%' : '-') + (s.missed ? ' ⚠️未达标' : ' ✓')).join('\n');
    },
  },
  {
    id: 'query_cost_snapshots',
    name: '查询成本快照与异动',
    desc: '查项目最近成本快照（时间/BOM 成本/变动）与最近异动。参数 project_code 可选，limit 默认 5。',
    params: [
      { key: 'project_code', type: 'string', desc: '项目代号，可空' },
      { key: 'limit', type: 'number', desc: '最近快照条数，默认 5' },
    ],
    execute: async (a) => {
      const projects = (await getProjects('', '', '')).filter((p: any) => !p.is_deleted);
      const list = projects.filter((p: any) => !a.project_code || p.code === a.project_code);
      const out: string[] = [];
      for (const p of list.slice(0, 3)) {
        const snaps = await getProjectCostSnapshots(p.id);
        if (snaps.length === 0) { out.push('项目 ' + p.code + ' 无成本快照'); continue; }
        const top = snaps.slice(0, Math.max(1, Math.min(Number(a.limit) || 5, 10)));
        out.push('项目 ' + p.code + ' 最近 ' + top.length + ' 条快照：');
        top.forEach((s: any, i: number) => {
          const diff = i === 0 ? 0 : Number(s.bom_cost) - Number(snaps[i - 1].bom_cost);
          out.push('  ' + fmtDate(s.created_at) + ' BOM ' + fmtMoney(s.bom_cost) + (i > 0 ? (diff >= 0 ? ' +' : ' ') + formatMoney(diff) : '') + (s.manual ? '（手动）' : ''));
        });
      }
      return out.join('\n');
    },
  },
  {
    id: 'query_price_insights',
    name: '查询报价情报',
    desc: '查未读报价情报（同物料跨项目价差）。无参数。',
    params: [],
    execute: async () => {
      const rows = await getInsights();
      const unread = rows.filter((i: any) => i.status === 'unread');
      if (unread.length === 0) return '当前没有未读报价情报';
      return unread.slice(0, 10).map((i: any) => '[' + (i.category || '') + '] ' + (i.title || i.summary || '').slice(0, 80) + (i.detail ? '｜' + String(i.detail).slice(0, 100) : '')).join('\n');
    },
  },
  {
    id: 'query_advisor_insights',
    name: '查询历史 AI 建议',
    desc: '自主巡查已取消；只读取以前保存的分析建议，不代表当前待办或新发现。参数 status 可选：open（原待处理，默认）/ done / dismissed。',
    params: [{ key: 'status', type: 'string', desc: 'open/done/dismissed，默认 open' }],
    execute: async (a) => {
      const rows = await getAdvisorInsights(a.status || 'open');
      if (rows.length === 0) return '没有对应状态的历史 AI 建议（自主巡查已取消）';
      return '历史记录，自主巡查已取消，使用前请重新核对当前数据：\n' + rows.slice(0, 10).map((i: any) => (i.title || '') + '：' + String(i.detail || '').slice(0, 100)).join('\n');
    },
  },
  {
    id: 'query_worklog',
    name: '查询工作手账',
    desc: '查工作手账记录。参数 project 可选（项目标签），days 可选（最近 N 天，默认 30）。',
    params: [
      { key: 'project', type: 'string', desc: '项目标签，可空' },
      { key: 'days', type: 'number', desc: '最近 N 天，默认 30' },
    ],
    execute: async (a) => {
      const days = Math.max(1, Math.min(Number(a.days) || 30, 365));
      const start = new Date(Date.now() - days * 86400000);
      const startStr = start.getFullYear() + '-' + String(start.getMonth() + 1).padStart(2, '0') + '-' + String(start.getDate()).padStart(2, '0');
      const rows = await getWorkLogs('', '', startStr, '', a.project || '');
      const notes = rows.filter((r: any) => !r.is_todo);
      if (notes.length === 0) return '最近 ' + days + ' 天无工作手账记录';
      return notes.slice(0, 20).map((r: any) => fmtDate(r.log_date) + (r.work_project ? '【' + r.work_project + '】' : '') + ' ' + (r.title || r.content || '').slice(0, 80)).join('\n');
    },
  },
  {
    id: 'query_todos',
    name: '查询待办事项',
    desc: '查未完成的工作待办。参数 project 可选（项目标签）。',
    params: [{ key: 'project', type: 'string', desc: '项目标签，可空' }],
    execute: async (a) => {
      const rows = (await getWorkLogs('', '', '', '', a.project || '')).filter((r: any) => r.is_todo === 1 && r.done === 0);
      if (rows.length === 0) return '没有未完成的待办';
      return rows.slice(0, 15).map((r: any) => fmtDate(r.log_date) + (r.work_project ? '【' + r.work_project + '】' : '') + ' ' + String(r.content || '').slice(0, 80)).join('\n');
    },
  },
  {
    id: 'compare_subcategory_cost',
    name: '子类成本跨项目对比',
    desc: '对比同一子类（物料通用名称，如"液晶面板"）在各项目的成本：列出每个项目中该子类的成本、占项目 BOM 比例，并标注最高与最低。参数 sub_category 必填（用子类通用名，不是型号）。',
    params: [{ key: 'sub_category', type: 'string', required: true, desc: '子类通用名称，如 液晶面板' }],
    execute: async (a) => {
      const projects = (await getProjects('', '', '')).filter((p: any) => !p.is_deleted);
      const rows: { code: string; sub: number; total: number }[] = [];
      for (const p of projects) {
        const boms = (await getProjectBOMs(p.id)).filter((b: any) => !b.is_deleted);
        if (boms.length === 0) continue;
        const costing = sumBomCostStrict(boms);
        if (costing.missing.length) continue;
        const total = costing.total;
        const sub = boms.filter((b: any) => String(b.sub_category || '').trim() === a.sub_category)
          .reduce((s: number, b: any) => s + (bomExtendedCostStrict(b) ?? 0), 0);
        if (sub > 0) rows.push({ code: p.code || '', sub, total });
      }
      if (rows.length === 0) return '没有项目使用子类「' + a.sub_category + '」（子类需与 BOM 中 sub_category 完全一致，可用 query_project_bom 先确认写法）';
      const lines = rows.map(r => r.code + '：' + fmtMoney(r.sub) + '（占 ' + Math.round((r.sub / r.total) * 100) + '%）');
      const max = rows.reduce((m, r) => (r.sub > m.sub ? r : m), rows[0]);
      const min = rows.reduce((m, r) => (r.sub < m.sub ? r : m), rows[0]);
      return '子类「' + a.sub_category + '」跨项目成本对比（' + rows.length + ' 个项目）：\n'
        + lines.join('\n')
        + '\n成本最高：' + max.code + ' ' + fmtMoney(max.sub)
        + '；最低：' + min.code + ' ' + fmtMoney(min.sub)
        + '（差 ' + fmtMoney(max.sub - min.sub) + '）';
    },
  },
  {
    id: 'insight_material_trend',
    name: '物料行情洞察',
    desc: '对某物料/品类做行情洞察（联网搜索 + 分析，返回趋势方向/置信度/幅度/建议和真实 review_id）。完成后可用 write_business_data 的 material_insight 保存结论与来源，缺少物料会自动新增。BOM 导入和模块划分优先用原表与本地历史，没有公开行情需求时不用此工具；用户忽略外发后继续本地任务。参数 material_name 必填（物料通用名称，如"液晶面板"），category 可选；search_question 仅在前次结果存在明确证据缺口时填写不同且聚焦的公开问题，每轮最多两个不同问题。',
    params: [
      { key: 'material_name', type: 'string', required: true, desc: '物料通用名称，如 液晶面板' },
      { key: 'category', type: 'string', desc: '品类，如 硬件类，可空' },
      { key: 'search_question', type: 'string', desc: '可选：仅用于明确证据缺口的一次定向补充检索；必须是公开问题，不得包含本地报价、供应商、项目或 BOM 信息；最多 200 字' },
    ],
    execute: async (a, options) => {
      const { PUBLIC_TREND_QUESTION, agentSearchLoop } = await import('./trendService');
      const searchQuestion = String(a.search_question || '').trim() || PUBLIC_TREND_QUESTION;
      // 搜索循环共用等待型审批：拒绝/30 天忽略直接回执，不把它误报为“没有审批卡”再申请。
      const r = await agentSearchLoop(a.material_name, a.category || '', 'price-trend', undefined, options?.networkTrace, { ...options?.approvalContext, signal: options?.signal }, searchQuestion);
      const { prepareMaterialInsightSave } = await import('./ai/materialInsightWrite');
      const save = await prepareMaterialInsightSave(String(a.material_name), String(a.category || ''), r, options?.signal);
      return JSON.stringify({ ...save, ...r, allSources:r.allSources.map(source=>({title:source.title,url:source.url,publishedDate:source.publishedDate || '未知',weak:Boolean(source.weak),snippet:String(source.snippet || '').slice(0,200)})), status:'洞察完成，已准备保存；业务物料尚未写入，按上述 save 操作确认保存即可' });
    },
  },
  {
    id: 'cloud_abstract_analysis',
    name: 'C2 脱敏抽象分析',
    desc: '仅将抽象领域、区间/等级特征和公开问题发送到受控云端。参数 domain 必填；features 必须是 JSON 对象，键只能是 size_band/resolution_band/refresh_band/panel_band/tier_band/module_band/supply_signal/demand_signal/availability_signal，值只能是 low/medium/high/unknown。首次需预览批准；30 分钟内相同脱敏正文和端点不重复打扰。云端回答只作建议，必须与本地证据核对。',
    params: [
      { key: 'domain', type: 'string', required: true, desc: '不含编号和业务标识的抽象领域，如 显示器产品' },
      { key: 'features', type: 'string', required: true, desc: '抽象特征 JSON，如 {"size_band":"medium","refresh_band":"high"}' },
      { key: 'question', type: 'string', required: true, desc: '不含编号、金额和业务标识的公开问题' },
    ],
    execute: async (a, options) => {
      let features: unknown;
      try { features = JSON.parse(String(a.features || '{}')); } catch { throw Object.assign(new Error('C2 参数错误：features 必须是 JSON 对象'), { failureKind: 'blocked' }); }
      const checked = sanitizeC2Payload({ domain: String(a.domain || ''), features: features as Record<string, any>, question: String(a.question || '') });
      if (!checked.ok) throw Object.assign(new Error('C2 已拦截：' + checked.reason), { failureKind: 'blocked' });
      const { runC2AbstractAnalysis } = await import('./trendService');
      const answer = await runC2AbstractAnalysis(checked.payload, options?.networkTrace, options?.signal);
      return `云端抽象建议（未核验，不能代替本地来源或业务记录）：${answer}`;
    },
  },
  {
    id: 'quote_review',
    name: 'AI 审价',
    desc: '对供应商报价逐项审价（合理/偏高/虚高 + 合理价 + 议价要点），对照器件库参考价与品类常识。参数 quote 必填（报价文本，每行一项含 器件名/型号/单价）。',
    params: [{ key: 'quote', type: 'string', required: true, desc: '供应商报价文本' }],
    execute: async (a, options) => {
      const base2 = (await (await import('./db')).getSetting('local_ai_base_url', 'http://localhost:11434')).replace(/\/$/, '');
      const model = await (await import('./db')).getSetting('local_ai_model', '');
      if (!model) return '未配置本地模型（设置 → 连接设置）';
      let context = '';
      try {
        const parts = await getParts();
        const suppliers = await getAllPartSuppliers();
        const byPart: Record<number, string[]> = {};
        (suppliers || []).forEach((s: any) => { (byPart[s.part_id] = byPart[s.part_id] || []).push(s.supplier_name + ' ¥' + (Number(s.price) || 0)); });
        const lines: string[] = [];
        for (const p of parts.slice(0, 50)) { const sups = byPart[p.id] || []; if (sups.length) lines.push(p.name + (p.model ? '(' + p.model + ')' : '') + '：' + sups.join('；')); }
        context = lines.slice(0, 50).join('\n');
      } catch { }
      const { system, user } = buildQuoteReviewPrompt(String(a.quote || ''), context);
      let full = '';
      await new Promise<void>((resolve, reject) => {
        startOllamaStream(base2, model, [{ role: 'system', content: system }, { role: 'user', content: user }],
          t => { full += t; }, () => {}, () => resolve(), e => reject(new Error(e)),
          { endpoint: 'native', think: false, json: false, num_predict: 16384, signal: options?.signal });
      });
      await logLocalAICall({ request_type: 'quote_review', system_prompt: system, user_prompt: user, response_summary: full.slice(0, 200), success: true, model_name: model });
      const items = parseQuoteReview(full);
      if (items.length === 0) return '审价未识别出结果（模型输出：' + full.slice(0, 120) + '）';
      return items.map(i => '[' + i.index + '] ' + i.item + '：' + i.verdict + (i.fair_price ? '，合理价 ' + i.fair_price : '') + (i.reason ? '（' + i.reason + '）' : '') + (i.negotiate ? '；议价：' + i.negotiate : '')).join('\n') + '\n审价分析已完成；如需保留到历史，请单独调用“保存 AI 审价记录”并确认。';
    },
  },
  {
    id: 'query_modules',
    name: '查询模块库',
    desc: '从当前 CostHub 读取基础配置和各 SKU 的实际模块、差异、器件数及 BOM 成本；可按项目、SKU 代号或模块名筛选。缺失单价/数量时成本保持待补，不按零计算。',
    params: [
      { key: 'project_code', type: 'string', desc: '项目代号，可空' },
      { key: 'module_name', type: 'string', desc: '模块名关键词，可空' },
      { key: 'sku_code', type: 'string', desc: 'SKU 代号，可空；不填返回基础配置及各 SKU 的模块差异' },
    ],
    execute: async (a) => {
      const modules = (await getLibraryModules(true)).filter((module: any) =>
        (!a.project_code || String(module.project_code || '').toLowerCase() === String(a.project_code).toLowerCase())
        && (!a.sku_code || String(module.sku_code || '').toLowerCase() === String(a.sku_code).toLowerCase())
        && (!a.module_name || String(module.module_name || '').includes(String(a.module_name))));
      if (!modules.length) return '模块库没有匹配的模块';
      const shown = modules.slice(0, 20);
      const lines = shown.map((module: any) => {
        const items = (module.items || []).filter((item: any) => !item.is_deleted);
        const cost = sumBomCostStrict(items);
        return `${module.project_code}｜${module.sku_code || '基础配置'}｜${module.module_name}｜${({added:"新增",removed:"移除",modified:"调整",unchanged:"与基础一致"} as Record<string,string>)[module.status]}｜${items.length} 项器件｜成本 ${module.issues?.length || cost.missing.length ? '待补证据：'+(module.issues || []).join('；') : fmtMoney(cost.total)}｜较基础 ${module.delta===null?'未知':fmtMoney(module.delta)}`;
      });
      return `${lines.join('\n')}${modules.length > shown.length ? `\n仅显示前 20/${modules.length} 个模块；请指定项目代号、SKU 代号或模块名缩小范围。` : ''}`;
    },
  },
  {
    id: 'query_project_module_value',
    name: '查询模块级价值分析',
    desc: '查某项目（上代产品）的模块级价值分析：每个模块的成本/声量/好评率/类型（好又便宜/好但贵/做得差/花得不值/次要），声量来自用户原声。参数 project_code 必填。需该项目已在「用户原声分析」页做过卖点分析与原声归纳。',
    params: [{ key: 'project_code', type: 'string', required: true, desc: '项目代号' }],
    execute: async (a) => {
      const projects = await getProjects('', '', '');
      const p = projects.find((x: any) => !x.is_deleted && x.code === a.project_code);
      if (!p) return '未找到项目代号：' + a.project_code;
      const sps = await getSellingPoints(p.id);
      if (sps.length === 0) return '项目 ' + a.project_code + ' 还没有卖点分析。请先在「用户原声分析」页的卖点价值分析中完成 AI 智能分析和归纳原声，再来查模块价值。';
      const maps = await getSellingPointMaps(p.id);
      const boms = (await getProjectBOMs(p.id)).filter((b: any) => !b.is_deleted);
      const costState = sumBomCostStrict(boms);
      if (costState.missing.length) return `项目 ${a.project_code} 有 ${costState.missing.length} 行成本或数量证据缺口，模块价值成本待补证据`;
      const moduleCosts: Record<string, number> = {};
      boms.forEach((b: any) => { const m = b.module_name || '未归类'; moduleCosts[m] = (moduleCosts[m] || 0) + (bomExtendedCostStrict(b) ?? 0); });
      const rows = computeSellingPointRows({ sps: sps.map((s: any) => ({ id: s.id, name: s.name, positive: s.positive, negative: s.negative })), modules: maps.modules, moduleCosts });
      const modRows = computeModuleValueRows(rows, moduleCosts);
      if (modRows.length === 0) return '项目 ' + a.project_code + ' 没有模块关联到卖点（请先给卖点关联 BOM 模块）';
      const kindLabel: Record<string, string> = { cheap_good: '好又便宜', good_expensive: '好但贵', bad: '做得差', waste: '花得不值', minor: '次要' };
      return modRows.map(m => m.module + '：成本 ¥' + m.cost.toFixed(0) + '、声量 ' + m.count + '、好评率 ' + Math.round(m.quality * 100) + '%、类型「' + (kindLabel[m.kind] || m.kind) + '」、支撑卖点：' + (m.sellingPoints.join('、') || '无')).join('\n');
    },
  },
  {
    id: 'query_project_health',
    name: '查询项目深度体检数据',
    desc: '查某项目的体检原始数据（BOM 成本结构/目标达成/成本快照异动），供综合分析"为什么贵、哪里贵、怎么降"。参数 project_code 必填。',
    params: [{ key: 'project_code', type: 'string', required: true, desc: '项目代号' }],
    execute: async (a) => {
      const projects = await getProjects('', '', '');
      const p = projects.find((x: any) => !x.is_deleted && x.code === a.project_code);
      if (!p) return '未找到项目代号：' + a.project_code;
      const out: string[] = [];
      out.push('项目 ' + a.project_code + '（' + (p.name || '') + '，' + (p.tier || '') + ' ' + (p.category || '') + '）');
      const boms = (await getProjectBOMs(p.id)).filter((b: any) => !b.is_deleted);
      const costState = sumBomCostStrict(boms);
      if (costState.missing.length) out.push('BOM 总成本 待补证据（' + costState.missing.length + ' 行成本或数量未确认），共 ' + boms.length + ' 项');
      else {
        const total = costState.total;
        out.push('BOM 总成本 ' + fmtMoney(total) + '，共 ' + boms.length + ' 项');
        const modMap = new Map<string, number>();
        for (const b of boms) { const m = b.module_name || '未分模块'; modMap.set(m, (modMap.get(m) || 0) + (bomExtendedCostStrict(b) ?? 0)); }
        out.push('模块成本（降序）：' + [...modMap.entries()].sort((x, y) => y[1] - x[1]).map(([m, c]) => m + ' ' + fmtMoney(c) + (total ? '(' + Math.round((c / total) * 100) + '%)' : '')).join('、'));
      }
      try {
        const targets = await getTargets(p.id);
        if (targets.length) out.push('目标成本：' + targets.map((t: any) => t.domain + ' 目标 ' + fmtMoney(t.target_cost)).join('、'));
      } catch { }
      try {
        const snaps = await getProjectCostSnapshots(p.id);
        if (snaps.length) out.push('最近成本快照：' + snaps.slice(0, 3).map((s: any) => fmtDate(s.created_at) + ' ' + fmtMoney(s.bom_cost)).join(' → '));
      } catch { }
      return out.join('\n');
    },
  },
  {
    id: 'read_excel',
    name: '读取附件与工作表',
    desc: '读取已附加的 Excel/CSV、PPTX 各页文字/表格/备注、PDF 和文本。按 sheet/offset/max_rows 返回原始行（默认 8 行），同时列出全部工作表及原件哈希。汇总/筛选/核对/对比优先 analyze_spreadsheet，修改原 Excel 用 write_excel.edit_source，保留原件另存副本。file_path 指定准确附件名，不会改读其他文件；未附加才选择 Excel 文件。',
    params: [
      { key: 'file_path', type: 'string', desc: '任务附件名/相对路径；指定后按该文件读取，不会忽略此参数' },
      { key: 'sheet', type: 'string', desc: '工作表名称，可空，默认第一个工作表' },
      { key: 'offset', type: 'number', minimum: 0, desc: '分页起点，从 0 开始' },
      { key: 'max_rows', type: 'number', minimum: 1, maximum: 200, desc: '最多返回行数，默认 8' },
    ],
    execute: async (a) => {
      const maxRows = Math.max(1, Math.min(Number(a.max_rows) || 8, 200));
      const offset = Math.max(0, Math.floor(Number(a.offset) || 0));
      const file = await pickExcelFile();
      if (!file) return '用户取消选择文件';
      return await readExcelText(file, maxRows, offset, String(a.sheet || ''));
    },
  },
  {
    id: 'calc',
    name: '可靠计算',
    desc: '做算术计算（加减乘除/括号/百分比），返回结果。用于核验成本数字（BOM 合计、占比、单价×数量、加费率等），避免自己口算错。参数 expression 必填（如 (520*1+185*2)*1.05 或 45/300*100）。',
    params: [{ key: 'expression', type: 'string', required: true, desc: '算术表达式' }],
    execute: async (a) => {
      const expr = String(a.expression || '').trim();
      if (!expr) throw new Error('表达式为空或不合法（只支持数字和 + - * / ( ) . %）');
      try {
        return expr + ' = ' + evaluateExpression(expr);
      } catch (error: any) { throw new Error('表达式无法解析：' + String(error?.message || error)); }
    },
  },
  {
    id: 'now',
    name: '当前时间',
    desc: '返回当前本地日期时间（YYYY-MM-DD HH:MM），供报告落款/判断时效用。无参数。',
    params: [],
    execute: async () => {
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    },
  },
  {
    id: 'create_todo',
    name: '创建待办事项',
    desc: '在工作手账创建一条待办（如 AI 分析后发现的跟进事项：该去谈价的物料、该降本的项目）。参数 content 必填（待办内容），project 可选（关联项目标签）。',
    params: [
      { key: 'content', type: 'string', required: true, desc: '待办内容' },
      { key: 'project', type: 'string', desc: '关联项目标签，可空' },
    ],
    execute: async (a) => {
      const { saveWorkLog } = await import('./db/worklog');
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const date = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
      const content = String(a.content || '').trim();
      if (!content) throw new Error('待办内容不能为空');
      const id = await saveWorkLog({ log_date: date, title: '', content, category: '其他', tags: '', work_project: a.project || '', is_todo: 1, done: 0 });
      return '已创建待办：' + content + (a.project ? '（项目 ' + a.project + '）' : '') + '（id ' + id + '）';
    },
  },
  {
    id: 'add_goal',
    name: '记录工作目标',
    desc: '保存用户明确要求记录的工作目标，只记录，不启动后台任务。分析与跟进需用户在 AI 对话中发起。参数 text 必填（目标内容），linked_project 可选（关联项目代号）。',
    params: [
      { key: 'text', type: 'string', required: true, desc: '目标内容' },
      { key: 'linked_project', type: 'string', desc: '关联项目代号，可空' },
    ],
    execute: async (a) => {
      const { saveGoal } = await import('./db/goals');
      const text = String(a.text || '').trim();
      if (!text) throw new Error('目标内容不能为空');
      const id = await saveGoal(text, a.linked_project || '');
      return '已记录工作目标：' + text + '（id ' + id + '）。自主巡查已取消；需要分析时请在 AI 对话中发起。';
    },
  },
  {
    id: 'query_voice_dims',
    name: '查询原声维度',
    desc: '查某产品的用户原声提炼维度（特性名/声量/好评率/正负），了解用户最在意什么。参数 product 必填（产品名，与「用户原声分析」页的产品一致）。',
    params: [{ key: 'product', type: 'string', required: true, desc: '产品名' }],
    execute: async (a) => {
      const { getVoiceDimensions } = await import('./db');
      const dims = await getVoiceDimensions(String(a.product || '').trim());
      if (dims.length === 0) return '产品「' + a.product + '」还没有原声分析结果（请先在「用户原声分析」页导入原声并分析）';
      return dims.slice(0, 20).map((d: any) => d.name + '：声量 ' + d.count + '、好评率 ' + Math.round((d.count > 0 ? d.positive / d.count : 0) * 100) + '%（正 ' + d.positive + '/负 ' + d.negative + '）').join('\n');
    },
  },
  {
    id: 'query_competitor_bom',
    name: '查询竞品 BOM 对标数据',
    desc: '分页读取一个准确竞品的当前或指定历史 BOM、规格、用量、成本区间及原稿坐标，完整汇总不受分页影响。优先 competitor_id，或用品牌与型号唯一匹配；先用 query_competitors 查 ID。金额由程序计算，来源不明保持待核验。',
    params: [
      { key:'competitor_id',type:'number',minimum:1,desc:'准确竞品 ID，优先指定' },
      { key:'review_id',type:'number',minimum:1,desc:'读取指定历史审核版本，空为当前 BOM' },
      { key: 'brand', type: 'string', desc: '竞品品牌，可空' },
      { key: 'model', type: 'string', desc: '竞品型号，可空' },
    ],
    execute:async a=>{const result=await executeStructuredToolAdapter({name:'query_competitor_bom',args:a});if(!result.ok)throw new Error(result.summary);return JSON.stringify(result.data);},
  },
  {
    id: 'query_data_readiness',
    name: '数据就绪度诊断',
    desc: '扫描用户全部数据（本地模型/项目BOM/器件与供应商报价/用户原声/目标成本/竞品/规格分类），逐项给出 有/缺/半 状态、现在能做什么、缺了影响什么、建议补什么。用户问"我该补什么数据/现在能做哪些分析"或刚上手想了解能做什么时调用。无参数。',
    params: [],
    execute: async () => {
      return readinessToText(await getDataReadiness());
    },
  },
  {
    id: 'query_material_insight',
    name: '查询物料洞察历史',
    desc: '查某物料是否洞察过及最近洞察结论（趋势方向/置信度/摘要/时间/来源：免分解/分解/自动）。参数 material_name 必填（物料通用名，如 Scaler IC、液晶面板）。先查历史洞察再决定是否需要查最新行情。',
    params: [{ key: 'material_name', type: 'string', required: true, desc: '物料通用名' }],
    execute: async (a) => {
      const { getDb } = await import('./db');
      const db = await getDb();
      const name = String(a.material_name || '').trim();
      if (!name) return '物料名不能为空';
      const items = await db.select<any[]>('SELECT * FROM trend_items WHERE query_category LIKE ? ORDER BY last_queried_at DESC, id DESC', ['%' + name + '%']);
      if (items.length === 0) return '「' + name + '」还没有洞察记录（可在物料趋势洞察页洞察，或告诉我用 insight_material_trend 查最新行情）';
      const lines: string[] = [];
      for (const it of items.slice(0, 5)) {
        const src = it.source_type === 'quick' ? '免分解' : it.source_type === 'auto' ? '自动洞察' : '分解洞察';
        const snaps = await db.select<any[]>('SELECT * FROM trend_snapshots WHERE trend_item_id = ? ORDER BY query_time DESC, id DESC LIMIT 1', [it.id]);
        if (snaps.length === 0) { lines.push('「' + it.query_category + '」（' + src + '）有物料但暂无洞察结论' + (it.last_queried_at ? '，上次查询 ' + String(it.last_queried_at || '').slice(0, 16) : '')); continue; }
        const s = snaps[0];
        // 2026-08-19：附关联器件型号（用户：不知道是什么型号——Scaler IC 是品类，库内可能有关联具体型号）
        let modelLine = '';
        try {
          const mp = await db.select<any[]>('SELECT p.name, p.model FROM parts p JOIN trend_part_mapping tpm ON p.id = tpm.part_id WHERE tpm.trend_item_id = ? LIMIT 6', [it.id]);
          if (mp.length) modelLine = '。关联器件型号：' + mp.map((x: any) => (x.model || x.name || '')).filter(Boolean).join('、');
        } catch { }
        lines.push('「' + it.query_category + '」（' + src + '）最近洞察 ' + String(s.query_time || '').slice(0, 16) + '：趋势 ' + (s.direction || '-') + '，置信度 ' + (s.confidence_level || '-') + (s.summary ? '。摘要：' + String(s.summary || '').slice(0, 150) : '') + modelLine);
      }
      return lines.join('\n');
    },
  },
  {
    id:'prepare_material_price_review',name:'识别原材 Excel 并准备审核',
    desc:'敏感本机：公司历史大宗原材、月度价格 Excel 专用，不是供应商 BOM。inspect 一次返回各表头尾、行数和候选列；指定 sheet/offset/limit 补查任意原行，AI 判断小范围提取规则，prepare 由程序批量读取真实日期价格、生成可编辑审核稿和图表，无业务写入。支持日期纵向、月份横向、多个不连续区域和多层表头。字段规范值必须有原单元格依据，缺失留空待确认，不猜单位、币种、税口径、年份或价格。prepare 返回疑点可修正规则，draft 读取当前人工稿；人工已改内容禁止重提取覆盖。人工确认导入后自动保存原稿、历史和完整恢复点。',
    params:[{key:'action',type:'string',enum:['inspect','prepare','draft'],required:true,desc:'inspect检查原表；prepare生成审核；draft读取当前审核稿'},{key:'file_path',type:'string',desc:'inspect/prepare 必填当前会话完整原附件名'},{key:'sheet',type:'string',desc:'inspect 可指定准确工作表，按 offset/limit 补查原行'},{key:'regions',type:'array',desc:'可选提取区域数组；每项 {sheet,startRow,endRow?,layout:long/wide/matrix,dateColumn?,dateRow?,priceColumn?,priceColumns?,yearCell?,frequency?,name?,spec?,unit?,currency?,basis?}。纵向long用dateColumn/priceColumn，wide用dateColumn/priceColumns；横向matrix用dateRow/priceColumns。字段引用 {cell:实际A1或sheet,value?:原文提取值}、{column:A} 或 {row:2}；列用A/B，行从1开始。未知字段不填，价格不逐行传模型。'},{key:'offset',type:'number',minimum:0,desc:'inspect 指定工作表或 draft 分页起点0'},{key:'limit',type:'number',minimum:1,maximum:200,desc:'inspect 指定工作表或 draft 每页默认20'}],
    execute:async a=>JSON.stringify(await (await import('./materialPriceReview')).prepareMaterialPriceReview(a)),
  },
  {
    id: 'query_material_price_history',
    name: '读取公司原材价格历史',
    desc: '敏感本机只读：查询已人工审核的公司原材历史，先 summary 取得程序计算的变化和关联项目影响（用 offset 分页，每页最多20项）；关联按各自人工参照及完整最新记录计算，独立于图表期间筛选。缺用量/占比或旧依据变化则金额待核实，不累加重叠范围。chart 返回最多40个真实日期点及采样说明，points 分页读取原稿文件/工作表/原行。规格、单位、币种、口径、频率分开，不混价，不补缺价。未指定 series_id 时列出候选序列，请选择正确口径。不调用云端或搜索，不将原材涨跌当作ODM整机可实现降本。',
    params: [
      { key: 'series_id', type: 'number', desc: '准确原材序列ID；有多个口径时先选择' },
      { key: 'material_name', type: 'string', desc: '按名称查找候选序列' },
      { key: 'view', type: 'string', desc: 'summary / chart / points，默认summary', schema: { enum: ['summary', 'chart', 'points'] } },
      { key: 'from', type: 'string', desc: '可选开始期间，与序列频率一致，或YYYY' },
      { key: 'to', type: 'string', desc: '可选结束期间，与序列频率一致，或YYYY' },
      { key: 'offset', type: 'number', desc: '候选或明细分页起点，默认0' },
      { key: 'limit', type: 'number', desc: '明细页1–200条，默认100；候选最多20条' },
    ],
    execute: async a => {
      const { getMaterialPriceSeries, getMaterialPricePoints, getMaterialProjectImpacts } = await import('./db/materialPrices');
      const offset = a.offset == null ? 0 : Number(a.offset), limit = a.limit == null ? 100 : Number(a.limit), view = String(a.view || 'summary');
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !['summary', 'chart', 'points'].includes(view)) throw new Error('视图或分页参数无效');
      const list = await getMaterialPriceSeries();
      if (a.series_id == null) {
        const name = String(a.material_name || '').trim();
        if (name.length > 120) throw new Error('物料名称过长');
        const matches = list.filter(item => !name || item.name.includes(name)), page = matches.slice(offset, offset + Math.min(limit, 20));
        return JSON.stringify({ scope: '公司数据 · 敏感本机只读', series: page, total: matches.length, nextOffset: offset + page.length < matches.length ? offset + page.length : null, instruction: '选择正确规格、单位、币种、价格口径及频率的series_id再读历史' });
      }
      const id = Number(a.series_id), series = list.find(item => item.id === id);
      if (!Number.isSafeInteger(id) || id <= 0 || !series) throw new Error('原材序列不存在');
      for (const key of ['from', 'to']) if (a[key] != null) {
        const text = String(a[key]), parsed = parsePricePeriod(text);
        if (!parsed || parsed.period !== text || (parsed.frequency !== 'year' && parsed.frequency !== series.frequency)) throw new Error('范围期间须与序列频率一致，或使用YYYY');
      }
      if (a.from && a.to && String(a.from) > String(a.to) + '\uffff') throw new Error('开始期间不能晚于结束期间');
      const points = (await getMaterialPricePoints(id)).filter(point => (!a.from || point.period >= String(a.from)) && (!a.to || point.period <= String(a.to) + '\uffff'));
      const known = points.filter(point => point.price != null), summary = { ...priceSummary(points), min: known.length ? Math.min(...known.map(point => point.price!)) : null, max: known.length ? Math.max(...known.map(point => point.price!)) : null };
      const sample = view === 'chart' ? priceChartSample(points) : { points: view === 'points' ? points.slice(offset, offset + limit) : [], sampling: '原始记录', truncated: false };
      const linked = view === 'summary' ? (await getMaterialProjectImpacts(id)).items : [], impactPage = linked.slice(offset, offset + Math.min(limit, 20));
      return JSON.stringify({ scope: '公司数据 · 敏感本机只读', series, total: points.length, summary, points: sample.points, sampling: sample.sampling, truncated: sample.truncated, nextOffset: view === 'points' && offset + sample.points.length < points.length ? offset + sample.points.length : null,
        ...(view === 'summary' ? { projectImpactTotal: linked.length, nextImpactOffset: offset + impactPage.length < linked.length ? offset + impactPage.length : null, projectImpacts: impactPage.map(item => ({ project: item.project, scope: item.scopeLabel, method: item.link.method, baseline: item.baseline, latest: item.latest, change: item.change, range: item.range, direction: item.direction, gaps: item.gaps, evidence: item.link.evidence, assumptions: { min: item.link.min, max: item.link.max, basisCost: item.link.basisCost }, note: item.note })) } : {}),
        notes: '原日期；缺价为null，零/负基数不算百分比。采样点不是均价；统计按完整范围计算。关联影响按各自参照和最新原始记录计算；不可混币或累加重叠范围。价格变动不代表ODM可实现降本，不对外发送原稿或价格。' });
    },
  },
  {
    id: 'save_selling_analysis',
    name: '保存卖点价值分析结论',
    desc: '把 AI 对某项目卖点/模块价值的分析结论写回系统（卖点价值分析面板显示「最近 AI 分析结论」）。参数 project_code 必填（项目代号），conclusion 必填（分析结论要点，如哪个卖点值得保留/哪个模块该降本减配）。只记录 AI 结论，不覆盖用户编辑的卖点数据。',
    params: [
      { key: 'project_code', type: 'string', required: true, desc: '项目代号' },
      { key: 'conclusion', type: 'string', required: true, desc: '分析结论要点' },
    ],
    execute: async (a) => {
      const { getProjects } = await import('./db');
      const projs = (await getProjects('', '', '')).filter((p: any) => !p.is_deleted);
      const p = projs.find((x: any) => x.code === a.project_code);
      if (!p) throw new Error('未找到项目代号：' + a.project_code);
      const conclusion = String(a.conclusion || '').trim();
      if (!conclusion) throw new Error('结论内容不能为空');
      const { saveSellingAnalysis } = await import('./db/selling');
      const id = await saveSellingAnalysis(p.id, p.code || '', conclusion);
      try { const W = window as any; W.__costhub_undo = { toolId: 'save_selling_analysis', inserts: { selling_point_analysis: [id] } }; } catch { }
      try { window.dispatchEvent(new CustomEvent('costhub-selling-updated')); } catch { /* 非浏览器忽略 */ }
      return '已保存项目 ' + a.project_code + ' 的卖点价值分析结论（id ' + id + '），卖点价值分析面板已更新「最近 AI 分析结论」。';
    },
  },
  {
    id: 'save_project_analysis',
    name: '保存项目分析结论',
    desc: '把 AI 对某项目的分析结论（降本建议/体检结论/价值判断等）写回系统，驾驶舱「最近 AI 分析结论」展示。参数 project_code 必填（项目代号），conclusion 必填（结论要点）。只记录 AI 结论，不修改项目数据。',
    params: [
      { key: 'project_code', type: 'string', required: true, desc: '项目代号' },
      { key: 'conclusion', type: 'string', required: true, desc: '分析结论要点' },
    ],
    execute: async (a) => {
      const { getProjects } = await import('./db');
      const projs = (await getProjects('', '', '')).filter((p: any) => !p.is_deleted);
      const p = projs.find((x: any) => x.code === a.project_code);
      if (!p) throw new Error('未找到项目代号：' + a.project_code);
      const conclusion = String(a.conclusion || '').trim();
      if (!conclusion) throw new Error('结论内容不能为空');
      const { saveProjectAnalysis } = await import('./db');
      const id2 = await saveProjectAnalysis(p.id, p.code || '', conclusion);
      try { const W = window as any; W.__costhub_undo = { toolId: 'save_project_analysis', inserts: { project_analysis_logs: [id2] } }; } catch { }
      try { window.dispatchEvent(new CustomEvent('costhub-project-analysis-updated')); } catch { }
      return '已保存项目 ' + a.project_code + ' 的分析结论，驾驶舱「最近 AI 分析结论」已更新。';
    },
  },
  {
    id: 'import_bom_to_project',
    name: 'BOM 拆解入库',
    desc: '将用户已确认的器件清单追加到项目 BOM，按唯一的名称+型号复用器件。原始 Open BOM、RFP 或报价 Excel 应优先调用 prepare_quote_import_review，由用户核对工作表、SKU、价格和模块；不要用本工具代替报价审核。items 为 JSON 数组字符串，每项 {name, model?, quantity?, cost?, module?, mainCat?, sub?}。硬件类不得凭名称猜板卡归属；模块未知保持待研发。执行前必须确认本次完整清单。',
    params: [
      { key: 'project_code', type: 'string', required: true, desc: '目标项目代号' },
      { key: 'items', type: 'string', required: true, desc: 'JSON 数组字符串' },
    ],
    execute: async (a) => {
      const { getProjects } = await import('./db');
      const projs = (await getProjects('', '', '')).filter((p: any) => !p.is_deleted);
      const p = projs.find((x: any) => x.code === a.project_code);
      if (!p) throw new Error('未找到项目代号：' + a.project_code);
      let items: any[] = [];
      items = parseToolArray(a.items, 'items');
      if (!Array.isArray(items) || items.length === 0) {
        // 2026-08-19 智能附件：未传 items → 从附加的 BOM 表自动读取（列名映射）
        const att = attachmentRows('bom');
        if (att) {
          items = mapColumns(att.rows, [
            { names: ['名称', '器件名称', '器件名', '物料名称', '物料', 'name'], out: 'name' },
            { names: ['型号', 'model'], out: 'model' },
            { names: ['数量', 'quantity', 'qty'], out: 'quantity' },
            { names: ['单价', '成本', '价格', 'cost', 'price'], out: 'cost' },
            { names: ['模块', 'module'], out: 'module' },
          ]).map((x: any) => ({ name: String(x.name || '').trim(), model: String(x.model || '').trim(), quantity: x.quantity === '' || x.quantity == null ? undefined : Number(x.quantity), cost: x.cost === '' || x.cost == null ? undefined : Number(x.cost), module: String(x.module || '').trim() })).filter((x: any) => x.name);
        }
      }
      if (items.length === 0) throw new Error('items 为空（可传 JSON 数组，或在输入区附加 BOM Excel 后重试）');
      const { classifyByModule } = await import('./moduleRules');
      const norm = items.map((it: any) => {
        const cls = classifyByModule(String(it.name || ''));
        return {
          name: String(it.name || '').trim(), model: String(it.model || '').trim(),
          quantity: it.quantity === '' || it.quantity == null ? undefined : Number(it.quantity), cost: it.cost === '' || it.cost == null ? undefined : Number(it.cost),
          module: String(it.module || '').trim() || '待研发分模块',
          mainCat: String(it.mainCat || '').trim() || cls?.mainCat || '硬件类',
          sub: String(it.sub || '').trim() || cls?.sub || '',
        };
      }).filter((x: any) => x.name);
      const { importProjectBom } = await import('./db');
      const st = await importProjectBom(p.id, norm);
      try { window.dispatchEvent(new CustomEvent('costhub-project-bom-updated', {detail:{projectId:p.id}})); } catch { }
      const modLine = Object.entries(st.byModule).map(([m, c]) => m + '×' + c).join('、');
      return '已导入项目 ' + a.project_code + '：共 ' + st.total + ' 项，新建器件 ' + st.created + ' 个、复用已有 ' + st.reused + ' 个、跳过重复/无效 ' + st.skipped + ' 项。模块分布：' + (modLine || '无') + '。项目 BOM 已更新（项目管理页可见）。';
    },
  },
  {
    id: 'import_supplier_quote',
    name: '供应商报价入库',
    desc: '把供应商报价表录入供应商管理：按器件名+型号匹配已有器件，写入该器件的供应商报价（价格/份额）。参数 rows 必填（JSON 数组字符串，每项 {name:器件名, model?:型号, supplier:供应商名, price:报价, share?:份额%}）。未匹配到器件的会列出，提示先入器件库。',
    params: [{ key: 'rows', type: 'string', required: true, desc: 'JSON 数组字符串' }],
    execute: async (a) => {
      let rows: any[] = [];
      rows = parseToolArray(a.rows, 'rows');
      if (!Array.isArray(rows) || rows.length === 0) {
        const att = attachmentRows('supplier');
        if (att) {
          rows = mapColumns(att.rows, [
            { names: ['名称', '器件名称', '器件名', '物料', 'name'], out: 'name' },
            { names: ['型号', 'model'], out: 'model' },
            { names: ['供应商', '供应商名称', 'supplier'], out: 'supplier' },
            { names: ['价格', '单价', '报价', 'price'], out: 'price' },
            { names: ['份额', '占比', 'share'], out: 'share' },
          ]).map((x: any) => ({ name: String(x.name || '').trim(), model: String(x.model || '').trim(), supplier: String(x.supplier || '').trim(), price: x.price === '' || x.price == null ? undefined : Number(x.price), share: x.share === '' || x.share == null ? undefined : Number(x.share) })).filter((x: any) => x.name && x.supplier);
        }
      }
      if (rows.length === 0) throw new Error('rows 为空（可传 JSON 数组，或在输入区附加供应商报价 Excel 后重试）');
      const { importSupplierQuotes } = await import('./db');
      const st = await importSupplierQuotes(rows);
      try { window.dispatchEvent(new CustomEvent('costhub-supplier-updated')); } catch { }
      return '供应商报价入库：共 ' + st.total + ' 条，匹配器件 ' + st.matched + ' 个、写入 ' + st.added + ' 条报价' + (st.invalid ? '，跳过无效数据 ' + st.invalid + ' 条' : '') + (st.unmatched > 0 ? '，未匹配器件 ' + st.unmatched + ' 个：' + st.unmatchedNames.slice(0, 10).join('、') + '（需先入器件库）' : '') + '。';
    },
  },
  {
    id: 'import_competitor_bom',
    name: '竞品 BOM 入库',
    desc: '原始竞品 Excel 优先使用 prepare_competitor_import_review 的原稿审核。本工具仅追加用户已明确核对的手工清单，需完整预览与逐次确认，不接受空清单从附件猜数据。把竞品 BOM（拆解估算清单）录入竞品管理：按品牌+型号定位竞品，写入 BOM 估算明细（器件/估算成本/数量/模块）。参数 brand 必填、model 必填（定位竞品），rows 必填（JSON 数组，每项 {name, model?, cost, quantity?, module?}）。',
    params: [
      { key: 'brand', type: 'string', required: true, desc: '竞品品牌' },
      { key: 'model', type: 'string', required: true, desc: '竞品型号' },
      { key: 'rows', type: 'string', required: true, desc: 'JSON 数组字符串' },
    ],
    execute: async (a) => {
      const { getCompetitors } = await import('./db');
      const comps = await getCompetitors();
      const matches=comps.filter((x:any)=>String(x.brand || '').trim()===String(a.brand || '').trim() && String(x.model || '').trim()===String(a.model || '').trim());
      if(matches.length>1)throw new Error('品牌和型号对应多个竞品，请先区分后再录入');
      const c=matches[0];
      if (!c) throw new Error('未找到竞品：' + a.brand + ' ' + a.model + '（可在竞品管理页先录入）');
      let rows: any[] = [];
      rows = parseToolArray(a.rows, 'rows');
      if (!rows.length) throw new Error('原始竞品附件请使用 prepare_competitor_import_review，不从附件预览猜列或导入部分行');
      const norm = rows.map((it: any) => {
        return { name: String(it.name || '').trim(), model: String(it.model || '').trim(), cost: it.cost === '' || it.cost == null ? undefined : Number(it.cost), quantity: it.quantity === '' || it.quantity == null ? undefined : Number(it.quantity), module: String(it.module || '').trim() || '待研发分模块' };
      }).filter((x: any) => x.name);
      const { importCompetitorBom } = await import('./db');
      const st = await importCompetitorBom(c.id, norm);
      try { window.dispatchEvent(new CustomEvent('costhub-competitor-updated')); } catch { }
      return '竞品 ' + c.brand + ' ' + c.model + ' BOM 入库完成：共 ' + st.total + ' 项，写入 ' + st.added + ' 项' + (st.skipped ? '，跳过无效数据 ' + st.skipped + ' 项' : '') + '（竞品管理页可见）。';
    },
  },
  {
    id: 'import_voice_items',
    name: '原声批量导入',
    desc: '把用户原声（评价/评论/反馈文本）批量导入指定产品（用户原声分析页数据源，供 AI 提炼维度/卖点分析）。参数 product 必填（产品名/项目代号），items 必填（JSON 数组字符串，元素为文本或 {content/text}）。重复内容自动跳过。',
    params: [
      { key: 'product', type: 'string', required: true, desc: '产品名/项目代号' },
      { key: 'items', type: 'string', required: true, desc: 'JSON 数组字符串' },
    ],
    execute: async (a) => {
      let contents = resolveVoiceItems(a.items);
      if (contents.length === 0) {
        const att = attachmentRows('voice');
        if (att) {
          contents = detectVoiceSheet([{ name: att.name, rows: att.rows }]).contents;
        }
      }
      if (contents.length === 0) throw new Error('没有有效原声内容（附件也未识别到正文列）');
      if (!String(a.product || '').trim()) throw new Error('无法可靠识别产品归属，请明确产品名后再导入');
      const { importVoiceItems } = await import('./db');
      const st = await importVoiceItems(String(a.product || '').trim(), contents);
      try { window.dispatchEvent(new CustomEvent('costhub-voice-updated')); } catch { }
      return '原声导入产品「' + a.product + '」：共 ' + st.total + ' 条，新增 ' + st.added + ' 条、跳过重复 ' + st.dup + ' 条（用户原声分析页可见）。';
    },
  },
  {
    id: 'generate_report',
    name: '生成报告（HTML/PPTX）',
    desc: '把分析结论生成一份报告（HTML 网页报告 或 PPTX 演示），保存到 AI 工作文件夹。参数 title 必填（报告标题），slides 必填（JSON 数组 [{heading:小节标题, points:[要点数组]}]——把结论组织成 3-6 节，每节 2-5 个要点），format 可选（html/pptx，默认 html），subtitle 可选。用于"生成一份XX报告/演示"。',
    params: [
      { key: 'title', type: 'string', required: true, desc: '报告标题' },
      { key: 'slides', type: 'string', required: true, desc: 'JSON 数组 [{heading,points}]' },
      { key: 'format', type: 'string', enum:['html','pptx'], desc: 'PPT/PowerPoint 用 pptx，网页用 html；默认 html' },
      { key: 'subtitle', type: 'string', desc: '副标题，可空' },
      { key: 'project_code', type: 'string', desc: '可选，保存到已绑定的真实项目文件夹。缺省使用 AI 工作文件夹。' },
    ],
    execute: async (a) => {
      const title = String(a.title || '').trim();
      if (!title) throw new Error('报告标题不能为空');
      let slides: any[];
      slides = parseToolArray(a.slides, 'slides');
      if (!Array.isArray(slides) || slides.length === 0) throw new Error('slides 为空（至少一节）');
      const format = String(a.format || '').toLowerCase() === 'pptx' ? 'pptx' : 'html';
      const subtitle = String(a.subtitle || '');
      const { buildHtmlReportBase64, buildPptxBase64 } = await import('./aiReport');
      const b64 = format === 'html' ? buildHtmlReportBase64(title, slides, subtitle) : await buildPptxBase64(title, slides, subtitle);
      const safe = title.replace(/[\\/:*?"<>|]/g, '_');
      const name = '报告-' + safe + '-' + new Date().toISOString().slice(0, 10) + '.' + format;
      const {saveProjectFile}=await import('./projectFiles');
      const saved=await saveProjectFile(name,b64,a.project_code ? (await exactProject(a.project_code)).id : undefined);
      return '✅ 已生成报告：' + saved.name + '（' + format + ' 格式，文件位置：' + saved.dir + '）';
    },
  },
  {
    id: 'write_excel',
    name: '生成或编辑 Excel 副本',
    desc: '生成真实 .xlsx 交付件。按原始附件比价或缺价估算使用 quote_analysis，由程序计算、导出并标明来源；用户授权积累时可保存描述、型号、单价、币种。修改已有 Excel 用 edit_source，CostHub 报价审稿导出用 quote_review，普通新表用 sheets，四种模式选一个。project_code 仅作为保存目录的真实项目依据。',
    params: [
      { key: 'file_name', type: 'string', required: true, desc: '文件名' },
      { key: 'project_code', type: 'string', desc: '可选，保存到已绑定的准确项目文件夹。' },
      { key: 'quote_analysis', type: 'object', desc: '原表业务分析 {mode:compare 或 estimate,files:[真实附件名],currency?:明确指定的币种,collect?:明确授权将比价原行积累为历史成本}。本工具直接读取原表、计算并出表，保留原币种和来源。' },
      { key: 'sheets', type: 'string', desc: '普通分析表数组 [{name,rows}]，与 quote_review 二选一' },
      { key: 'quote_review', type: 'object', desc: '复核 BOM 模板 {project_code:准确目标项目代号,file_hash:原附件SHA256,revision:实际草稿版本}；先准备或读取审核稿，版本变化需重读，不猜造' },
      { key: 'edit_source', type: 'object', desc: '编辑原xlsx副本 {file_name:准确附件名,sha256:读取工具给的原件哈希,patches:[{sheet:准确工作表,range:"B2:C3",values:[[数字或文字,null],[{formula:"SUM(B2:C2)"},0]]}]}；null清空单元格。先读取真实范围和公式，不凭摘要重建整表。与 sheets/quote_review 互斥。' },
    ],
    execute: async (a) => {
      let sheets: any[] = [], edited: Awaited<ReturnType<typeof import('./ai/spreadsheetEdit').editAttachedWorkbook>> | undefined;
      let projectId=a.project_code ? (await exactProject(a.project_code)).id : undefined;
      if (a.edit_source) {
        if (a.sheets !== undefined || a.quote_review !== undefined) throw new Error('edit_source、sheets 与 quote_review 只能提供一个；原文件未改');
        const { editAttachedWorkbook } = await import('./ai/spreadsheetEdit');
        edited = await editAttachedWorkbook((window as any).__costhub_attachment_data || [], a.edit_source);
      } else if(a.quote_review){
        if(a.sheets!==undefined)throw new Error('sheets 与 quote_review 只能提供一个，报价模板不得混入模型抄写的行');
        const project=await exactProject(a.quote_review.project_code),{getQuoteReviewDraft}=await import('./db/tender'),draft=await getQuoteReviewDraft(project.id,a.quote_review.file_hash);
        if(projectId && projectId!==project.id)throw new Error('审核稿项目与交付项目不一致，请重新选择');
        projectId=project.id;
        if(!draft?.book)throw new Error('未找到这份真实审核稿，请先准备报价审核');
        if(draft.revision!==a.quote_review.revision)throw new Error('审核稿已有修改，请重新读取当前版本后生成；未生成旧版文件');
        const {quoteReviewWorkbookSheets}=await import('./quoteImportReview');
        sheets=quoteReviewWorkbookSheets(draft.book,draft.lines,draft.revision);
      }else{
        if(a.sheets===undefined)throw new Error('请提供普通表格 sheets，或真实审核稿 quote_review');
        sheets = parseToolArray(a.sheets, 'sheets');
      }
      if (!edited && !sheets.length) throw new Error('sheets 为空');
      const { buildWorkbookBase64 } = await import('./aiReport');
      const b64 = edited?.base64 || buildWorkbookBase64(sheets);
      const raw = String(a.file_name || '').trim().replace(/[\\/:*?"<>|]/g, '_') || ('导出-' + new Date().toISOString().slice(0, 10));
      // write_excel always emits XLSX; avoid confusing names such as source.csv.xlsx
      // when a small model echoes the attached source filename.
      const withoutSourceExtension = raw.replace(/\.(?:csv|xls|xlsm)$/i, '');
      const name = withoutSourceExtension.toLowerCase().endsWith('.xlsx') ? withoutSourceExtension : withoutSourceExtension + '.xlsx';
      const {saveProjectFile}=await import('./projectFiles');
      const saved=await saveProjectFile(name,b64,projectId);
      const rowsTotal = edited ? edited.changedCells : sheets.reduce((s: number, sh: any) => s + ((sh.rows || []).length - 1), 0);
      return '✅ 已生成 Excel：' + saved.name + '（' + (edited?.sheetCount || sheets.length) + ' 个工作表，' + Math.max(0, rowsTotal) + (edited ? ' 处修改' : ' 行数据') + '，文件位置：' + saved.dir + '）' + (edited ? `\n已按原件 SHA-256 ${edited.sourceSha256} 另存副本；修改 ${edited.changedCells} 个单元格。${edited.instruction}` : '');
    },
  },
  {
    id: 'ask_user',
    name: '询问用户确认',
    desc: '缺少安全继续所需的关键信息时调用，等待真实用户回答再继续，不要猜测。question 是完整问题；options 给 2—3 个具体方案（最多 12 个），推荐项可标明推荐；只能由用户提供的信息可给空数组让其填写。用户可选方案并补充文字，也可直接回答；以工具返回的实际答案继续，并简短说明接下来如何处理。提问答案不替代写库、联网或脚本审批。',
    params: [
      { key: 'question', type: 'string', required: true, desc: '要问用户的问题' },
      { key: 'options', type: 'string', required: true, desc: 'JSON 数组字符串，具体可选方案；无合适选项时传空数组，等待文字回答' },
    ],
    execute: async (_a) => {
      // AiPanel 会拦截本工具渲染选项并等待用户点击；这里只是兜底（正常情况下不执行到这里）
      return '已向用户提问，等待选择…';
    },
  },
  {
    id: 'query_supplier_profile',
    name: '查询供应商画像',
    desc: '查已保存的供应商档案和报价画像（覆盖器件数/平均价/价格水平）；独立档案没有报价时也能查到。参数 supplier 可选（供应商名，不填列出全部）。',
    params: [{ key: 'supplier', type: 'string', desc: '供应商名，可空（空则全部）' }],
    execute: async (_a) => {
      const { getSupplierPriceProfiles } = await import('./db');
      const [rows, profiles] = await Promise.all([getSupplierPriceProfiles(), getSupplierProfiles()]);
      const nameFilter = String(_a.supplier || '').trim();
      const list = (rows || []).filter((r: any) => !nameFilter || String(r.supplier_name || '').includes(nameFilter));
      const saved = profiles.filter((r: any) => !nameFilter || String(r.supplier_name || '').includes(nameFilter));
      if (!list.length && !saved.length) return '未找到匹配的供应商档案或报价数据';
      const lines = saved.slice(0, 15).map((r: any) => `档案 #${r.id} ${r.supplier_name}：品类 ${r.category || '未填写'}，联系人 ${r.contact || '未填写'}，评级 ${Number(r.rating) > 0 ? r.rating : '未评级'}，备注 ${r.remark || '无'}`);
      lines.push(...list.slice(0, 15).map((r: any) => (r.supplier_name || '') + '：覆盖 ' + r.part_count + ' 个器件，平均价 ¥' + r.avg_price + '，价格水平 ' + (r.level > 0 ? '偏高 ' + r.level + '%' : r.level < 0 ? '偏低 ' + (-r.level) + '%' : '持平') + (r.max_share > 0 ? '，最大份额 ' + r.max_share + '%' : '')));
      if (saved.length > 15 || list.length > 15) lines.push('结果已截取前 15 条，请指定供应商名称缩小范围。');
      return lines.join('\n');
    },
  },
  {
    id: 'canonicalize_project',
    name: '规范化项目物料',
    desc: '把某项目 BOM 的全部物料用 AI 批量规范成统一标准名（品类+规格+型号，一套通用规则套所有物料；笼统物料如"支架/底座"只归类不编造规格）。结果写入器件库的 canonical 影子字段（原名/模块库不动），匹配/统计/检索将更准。注意：导入新器件时会自动规范化（隐线），本工具仅用于存量项目一次性补录；这是写操作，必须在用户明确指定要规范哪个项目（参数 project_code）后才能调用；用户没指定项目时先调 ask_user 让用户选择，不要擅自选一个项目。',
    params: [{ key: 'project_code', type: 'string', required: true, desc: '项目代号' }],
    execute: async (a, options) => {
      const { getProjects } = await import('./db');
      const projs = (await getProjects('', '', '')).filter((p: any) => !p.is_deleted);
      const p = projs.find((x: any) => x.code === a.project_code);
      if (!p) throw new Error('未找到项目代号：' + a.project_code);
      // 模型未就绪时按当前后端报错，避免空跑。
      const pre = await detectOllama();
      if (!pre.connected) return '规范化需要本地模型，但 ' + (pre.reason === 'model-missing' ? (pre.backend !== 'ollama' ? '本地 API 未提供已选模型（请核对模型 ID）' : '模型未下载（请先在 Ollama 拉取模型）') : (pre.backend !== 'ollama' ? '本地 API 未连接' : 'Ollama 未连接')) + '。本次未修改任何数据。';
      const { canonicalizeProject } = await import('./canonicalize');
      const st = await canonicalizeProject(p.id, undefined, options?.signal);
      let msg = '项目 ' + a.project_code + ' 物料规范化结束：共 ' + st.total + ' 条，已规范 ' + st.done + ' 条、保持原状 ' + st.kept + ' 条、失败 ' + st.failed + ' 条。结果写入器件库标准名（原名/模块库不变）。';
      if (st.errors && st.errors.length) msg += '\n失败原因：' + st.errors.join('；');
      return msg;
    },
  },
  {
    id: 'query_tender_analysis',
    name: '分析招标报价矩阵',
    desc: '读取指定项目当前轮次、对应配置的供应商 BOM 比价。结合已核实的物料身份与对应关系，返回同口径低价、待核对项及理论组合底价。只读，参数 project_code 必填。',
    params: [{ key: 'project_code', type: 'string', required: true, desc: '项目代号，如 M270' }],
    execute: async (a) => {
      const project = (await getProjects('', '', '')).find((item: any) => !item.is_deleted && item.code === a.project_code);
      if (!project) return '未找到项目代号：' + a.project_code;
      const comparison = await getTenderComparison(project.id, String(a.config || '').trim() || undefined);
      const { matrix } = comparison;
      const overview = await getTenderOverview(project.id, comparison);
      if (!matrix.length) return '项目 ' + a.project_code + ' 尚无招标报价批次，请先在项目详情→招标工作台导入供应商报价。';
      const summary = overview.summary;
      const lines = matrix.slice().sort((x, y) => y.opportunity - x.opportunity).slice(0, 80).map(row => {
        const offers = Object.values(row.offers).map(offer => offer.supplierName + ' ' + formatQuoteMoney(offer.lineTotal, offer.terms.currency) + '[' + (offer.comparisonIssues.length ? offer.comparisonIssues.join('；') : offer.relationType || 'unmatched') + ']').join('；');
        return '[' + (row.moduleName || '未归类') + '] ' + row.materialName + ' ' + (row.model || '') + '｜' + row.conditionSummary + '｜' + offers + '｜最低 ' + (row.comparableLow ? row.comparableLow.supplierName + ' ' + formatQuoteMoney(row.comparableLow.lineTotal, Object.values(row.offers)[0]?.terms.currency) : '待确认') + '｜机会 ' + formatQuoteMoney(row.opportunity, Object.values(row.offers)[0]?.terms.currency);
      });
      return '项目 ' + a.project_code + ' 招标分析（当前轮次 · ' + comparison.config + '）\n供应商 ' + summary.supplierCount + ' 家，明细 ' + summary.lineCount + ' 行，可比覆盖率 ' + Math.round(summary.comparableCoverage * 100) + '%，理论组合底价 ' + formatQuoteMoney(summary.theoreticalLow, comparison.suppliers[0]?.currency) + '（谈判锚点，不是实际采购篮子），最佳整机报价 ' + (summary.bestFullQuote != null ? formatQuoteMoney(summary.bestFullQuote, comparison.suppliers[0]?.currency) : '未填写') + '，可谈机会 ' + formatQuoteMoney(summary.opportunity, comparison.suppliers[0]?.currency) + '\n' + lines.join('\n');
    },
  },
  {
    id: 'visualize_cost_analysis',
    name: '生成成本分析图表',
    desc: '基于数据库真实 BOM 生成成本图表。project_codes 必填（项目代号，多个用逗号分隔）；dimension 可选 module/main_category/sub_category；chart_type 可选 auto/pie/bar/pareto。单项目构成默认饼图，多项目对比默认柱状图，找成本大头用 pareto。只读，不接受模型自带数据。',
    params: [
      { key: 'project_codes', type: 'string', required: true, desc: '项目代号，多个用逗号分隔，如 M270,M320' },
      { key: 'dimension', type: 'string', desc: 'module/main_category/sub_category，默认 module' },
      { key: 'chart_type', type: 'string', desc: 'auto/pie/bar/pareto，默认 auto' },
    ],
    execute: async (a) => {
      const codes = String(a.project_codes || '').split(/[,，]/).map((x: string) => x.trim()).filter(Boolean).slice(0, 8);
      const dimension = ['module', 'main_category', 'sub_category'].includes(String(a.dimension)) ? String(a.dimension) : 'module';
      const projects = (await getProjects('', '', '')).filter((p: any) => !p.is_deleted && codes.includes(String(p.code || '')));
      if (!projects.length) return '未找到项目：' + codes.join('、');
      const out: string[] = [];
      for (const p of projects) {
        const boms = (await getProjectBOMs(p.id)).filter((b: any) => !b.is_deleted);
        const groups = new Map<string, number>();
        for (const b of boms) {
          const key = dimension === 'module' ? (b.module_name || '未分模块') : (b[dimension] || '未分类');
          const value = bomExtendedCostStrict(b);
          if (value === null) continue;
          groups.set(key, (groups.get(key) || 0) + value);
        }
        const rows = [...groups.entries()].sort((x, y) => y[1] - x[1]);
        const missing = sumBomCostStrict(boms).missing.length;
        out.push(p.code + '｜' + (missing ? '待补证据' : rows.map(([k, v]) => k + ' ¥' + formatMoney(v)).join('；')));
      }
      return '图表数据已从本地 BOM 按 ' + dimension + ' 聚合（前端将直接渲染，不采用模型生成数字）：\n' + out.join('\n');
    },
  },
  {
    id: 'estimate_similar_projects',
    name: '类似项目预估',
    desc: '基于本地历史项目规格和 BOM 成本，找最多 3 个可比项目并给出成本区间、匹配字段和数据缺口。参数 project_code 必填；项目必须能唯一解析。',
    params: [{ key: 'project_code', type: 'string', required: true, desc: '目标项目代号或名称' }, { key: 'limit', type: 'number', desc: '最多返回 3 个，默认 3' }],
    execute: async () => '该工具由结构化 Skill 适配器执行。',
  },
  {
    id: 'rank_quote_negotiations',
    name: '报价议价排序',
    desc: '读取项目当前报价轮次，只按 exact/equivalent 可比关系计算可争取金额，并按议价空间排序；reference/unmatched 不计入理论底价。参数 project_code 必填。',
    params: [{ key: 'project_code', type: 'string', required: true, desc: '项目代号或名称' }, { key: 'limit', type: 'number', desc: '最多返回行数，默认 20' }],
    execute: async () => '该工具由结构化 Skill 适配器执行。',
  },
  {
    id: 'explain_quote_change',
    name: '报价变化归因',
    desc: '比较项目最近两个报价批次，把总价变化拆分为数量/单价变化、新增和删除物料，并提示规格基线独立核对。参数 project_code 必填。',
    params: [{ key: 'project_code', type: 'string', required: true, desc: '项目代号或名称' }],
    execute: async () => '该工具由结构化 Skill 适配器执行。',
  },
];

export function listTools(): AiTool[] {
  return tools.map(tool => getTool(tool.id)!);
}

export function getToolManifest(id: string): AiToolManifest | undefined { return resolveToolManifest(id); }

async function prepareQuoteFileDelivery(args: Record<string, unknown>) {
  const input = args.quote_analysis as {mode:'compare'|'estimate'; files:string[]; currency?:string; collect?:boolean};
  if (args.sheets!==undefined || args.quote_review!==undefined || args.edit_source!==undefined) throw new Error('原表比价、普通表格、审核稿和编辑副本四种模式只能选一种');
  if (input.collect && input.mode!=='compare') throw new Error('历史成本只积累比价时能够核对的原表单价');
  if (input.collect && (await getDataSafety()).mode==='read_only') throw new Error('AI处于只读模式；请选择只生成比价文件');
  const {readPriceTaskFiles,planPriceTask}=await import('./quoteFileTask');
  const {exportFileDirectory}=await import('./projectFiles');
  const attached=(window as any).__costhub_attachment_data || [];
  const files=input.files.map(name=>{
    const list=attached.filter((item:any)=>item.name===name && item.sourceBase64);
    if(list.length!==1)throw new Error(`附件「${name}」不能唯一定位，请重新选择原文件`);
    return list[0] as import('./quoteFileTask').UploadedQuote;
  });
  const project=args.project_code ? await exactProject(args.project_code) : null;
  const {books,errors}=await readPriceTaskFiles(files);
  if(errors.length)throw new Error(errors.join('。'));
  const choices=Object.fromEntries(books.flatMap(book=>book.sheets.map(sheet=>[
    JSON.stringify([book.hash,sheet.name]),{currency:input.currency}
  ])));
  const plan=await planPriceTask(books,choices,input.mode,input.currency);
  const dir=await exportFileDirectory(project?.id);
  const after={文件名:args.file_name,目标目录:dir,
    可积累历史单价:input.collect && plan.mode==='compare'?`${plan.priced.length} 行原表单价，按原格去重`:undefined,
    项目:project?.code || '独立任务',
    原稿:books.map(b=>({文件:b.name,SHA256:b.hash})),原表行数:plan.lines.length,
    可比组:plan.mode==='compare'?plan.comparable.length:undefined,
    有依据的缺价行:plan.mode==='estimate'?plan.estimates.filter(r=>r.ranges.length).length:undefined};
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify({args,after,plan})));
  const token=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
  return {plan,books,projectId:project?.id,collect:!!input.collect,dir,
    preview:{token,before:null,after,summary:`${input.mode==='compare'?'原表比价':'缺价 BOM 估算'}${input.collect?'与历史单价积累':''} · ${after.项目}\n工作簿保存到 ${dir}`,
      projectIds:project?[project.id]:[],targets:[project? `${project.code} · ${project.name}`:'独立任务']}};
}

export async function previewStructuredWrite(id: string, args: Record<string, unknown>) {
  const tool = getTool(id);
  if (!tool || resolveToolManifest(id)?.kind !== 'write') throw new Error('该工具不是受控写工具');
  args = prepareBusinessArgs(id, args);
  const error = validateArgs(tool,args); if(error)throw new Error(error);
  validateNestedArgs(tool,args);
  if (id==='write_excel' && args.quote_analysis) return (await prepareQuoteFileDelivery(args)).preview;
  if (id === 'write_excel' && args.edit_source) {
    if (args.sheets !== undefined || args.quote_review !== undefined) throw new Error('鉴于要另存副本，请只提供一个 Excel 任务');
    const { editAttachedWorkbook } = await import('./ai/spreadsheetEdit');
    const edited = await editAttachedWorkbook((window as any).__costhub_attachment_data || [], args.edit_source as import('./ai/spreadsheetEdit').SpreadsheetEditSource);
    return { summary: `另存 Excel 修改副本：${String(args.file_name)}\n原件：${edited.sourceName}\n原件 SHA-256：${edited.sourceSha256}\n修改 ${edited.changedCells} 个单元格；原件、其他工作表与样式保留。\n${edited.instruction}\n完整修改参数：${JSON.stringify(args,null,2)}`, token: JSON.stringify({id,args}), before: edited.before, after: edited.after, targets: [`原件 ${edited.sourceName} → 修改副本 ${String(args.file_name)}`] };
  }
  if (!FILE_WRITE_TOOLS.includes(id) && (await getDataSafety()).mode === 'read_only') throw new Error('AI 已设为只读；可分析和准备审核稿，请在数据管理切回逐次审核后再写库');
  if ((STRUCTURED_TOOL_IDS as readonly string[]).includes(id)) return previewStructuredWriteAdapter(id, args);
  const payload=JSON.stringify(args,null,2);
  if(payload.length>32000)throw new Error('本次直接写入过大，无法在对话内完整审核；请使用原 Excel 的可编辑审核入口，或明确分批提交');
  const token=JSON.stringify({id,args});
  return { summary: `${tool.name} · ${FILE_WRITE_TOOLS.includes(id)?'生成本机文件':'经确认后建立恢复点并写入数据库'}\n请核对以下完整内容：\n${payload}`,token,before:null,after:args };
}

export function getTool(id: string): AiTool | undefined {
  const tool = tools.find(t => t.id === id);
  return tool ? withNativeSchema({ ...tool, manifest: resolveToolManifest(tool.id),execute:async(args,options)=>{
    const result=await executeTool(id,args,options);if(!result.ok)throw new Error(result.text);return result.text;
  } }) : undefined;
}

/** 参数校验：返回错误信息或 null */
export function validateArgs(tool: AiTool, args: any): string | null {
  if (!args || typeof args!=='object' || Array.isArray(args)) return '参数必须为对象';
  const a = args || {};
  if (tool.params.some(param => param.key === 'project_code') && tool.params.some(param => param.key === 'project_id') && !String(a.project_code ?? '').trim() && (a.project_id === undefined || a.project_id === null || a.project_id === '')) return '缺少必填参数 project_code 或 project_id（请先查询项目列表）';
  const batchKey=({import_bom_to_project:'items',import_supplier_quote:'rows',import_competitor_bom:'rows',import_voice_items:'items'} as Record<string,string>)[tool.id];
  if(batchKey && Array.isArray(a[batchKey]) && !a[batchKey].length)return '批量写入内容为空；请先读取真实附件并准备完整审核内容';
  if(Object.keys(a).some(key=>!tool.params.some(p=>p.key===key)))return '包含工具未声明的参数，已拒绝';
  for (const p of tool.params) {
    const v = a[p.key];
    if (p.required && (v === undefined || v === null || v === '')) return '缺少必填参数 ' + p.key + '（' + p.desc + '）';
    if (v !== undefined && v !== null && v !== '') {
      if (p.type === 'number' && !Number.isFinite(Number(v))) return '参数 ' + p.key + ' 应为数字（有限值）';
      if (p.type === 'string' && typeof v !== 'string' && typeof v !== 'number') return '参数 ' + p.key + ' 应为文本';
      if (p.type === 'boolean' && typeof v !== 'boolean') return '参数 ' + p.key + ' 应为布尔值';
      if (p.type === 'array' && !Array.isArray(v)) return '参数 ' + p.key + ' 应为数组';
      if (p.type === 'object' && (typeof v !== 'object' || Array.isArray(v))) return '参数 ' + p.key + ' 应为对象';
      if (p.enum?.length && !p.enum.includes(String(v))) return '参数 ' + p.key + ' 必须是：' + p.enum.join('、');
      if (p.type === 'number' && p.minimum !== undefined && Number(v) < p.minimum) return '参数 ' + p.key + ' 不能小于 ' + p.minimum;
      if (p.type === 'number' && p.maximum !== undefined && Number(v) > p.maximum) return '参数 ' + p.key + ' 不能大于 ' + p.maximum;
      if (p.type === 'array' && p.items && v.some((item: unknown) => typeof item !== p.items)) return '参数 ' + p.key + ' 的元素类型应为 ' + p.items;
    }
  }
  return null;
}

export async function executeStructuredTool(call: ToolCall, context: RunContext = {}): Promise<AiToolResult<unknown>> {
  return executeStructuredToolAdapter(call, context);
}

/** 把 write_excel / generate_report 的文本回执转成可渲染的文件卡片元数据。 */
function generatedFileToolResult(id: string, text: string): AiToolResult<unknown> | undefined {
  if (id !== 'write_excel' && id !== 'generate_report') return undefined;
  const match = /已生成(?:报告| excel)：(.+)（(?:\d+ 个工作表，\d+ (?:行数据|处修改)|(?:html|pptx) 格式)，文件位置：(.+)）(?:\n|$)/i.exec(text);
  if (!match) return undefined;
  const name = match[1].trim();
  const dir = match[2].trim().replace(/[\\/]+$/, '');
  const separator = dir.includes('\\') ? '\\' : '/';
  const type = (name.split('.').pop() || (id === 'write_excel' ? 'xlsx' : 'html')).toLowerCase();
  return {
    ok: true,
    summary: text,
    data: { file: { name, type, dir, path: `${dir}${separator}${name}` } },
    evidence: [],
    warnings: [],
    freshness: '',
  };
}

/** 执行单个工具：风险门禁 + 参数校验 + 执行 + 结果截断 */
export async function executeTool(id: string, args: any, options: ExecuteToolOptions = {}): Promise<{ ok: boolean; text: string; result?: AiToolResult<unknown>; requiresConfirmation?: boolean; failureKind?: 'cancelled' | 'blocked' | 'failed' | 'unknown' }> {
  if (options.signal?.aborted) return { ok: false, failureKind: 'cancelled', text: '本轮已取消；工具未执行。' };
  args = prepareBusinessArgs(id, args);
  const tool = getTool(id);
  if (!tool) return { ok: false, failureKind: 'blocked', text: '未知工具：' + id };
  const manifest = resolveToolManifest(id);
  if (!manifest) return { ok: false, failureKind: 'blocked', text: '工具未声明风险，已拒绝执行：' + id };
  if (manifest.kind === 'write' && manifest.requiresConfirmation && !options.confirmed) {
    return { ok: false, failureKind: 'blocked', text: '写工具「' + tool.name + '」必须先取得用户确认，未执行任何写入。', requiresConfirmation: true };
  }
  const err = validateArgs(tool, args);
  if (err) return { ok: false, failureKind: 'blocked', text: '参数错误：' + err };
  try {
    validateNestedArgs(tool, args);
    if (id === 'delegate_readonly_task') return options.delegateTask
      ? await options.delegateTask(args, options.signal)
      : { ok: false, failureKind: 'blocked', text: '当前入口没有本地子任务运行上下文；请在右侧本地 AI 对话使用。' };
    if (STRUCTURED_TOOL_IDS.some(toolId => toolId === id)) {
      const structured = await executeStructuredTool({ name: id, args: args || {} }, { confirmed: options.confirmed, actionId: options.actionId, previewToken: options.previewToken, signal: options.signal });
      if (options.signal?.aborted) {
        const writeStatus = structured.data && typeof structured.data === 'object' ? (structured.data as any).writeStatus : undefined;
        const writeUnknown = manifest.kind === 'write' && (writeStatus === 'unknown' || writeStatus === 'succeeded');
        return { ok: false, failureKind: writeUnknown ? 'unknown' : 'cancelled', text: writeUnknown ? '工具在取消到达时写入结果未知；请核对动作记录。' : '本轮已取消；工具未完成。', result: structured };
      }
      const writeStatus=(structured.data as any)?.writeStatus;
      return { ok: structured.ok, text: structured.summary, result: structured, ...(!structured.ok ? { failureKind: writeStatus==='unknown'?'unknown' as const:writeStatus==='blocked'?'blocked' as const:'failed' as const } : {}) };
    }
    const rawTool=tools.find(t=>t.id===id)!;
    let text:string;
    if(id==='write_excel' && args.quote_analysis){
      const chosen=await prepareQuoteFileDelivery(args);
      if(!options.actionId || chosen.preview.token!==options.previewToken)return {ok:false,failureKind:'blocked',text:'附件、历史估价依据或保存目录发生变化，请重新核对文件预览。'};
      const {deliverPriceTask}=await import('./quoteFileTask');
      const run=async()=>{
        if(options.signal?.aborted)throw new Error('本轮已取消');
        return deliverPriceTask(chosen.plan,chosen.books,chosen.projectId,chosen.collect,String(args.file_name || ''),chosen.dir);
      };
      const out=chosen.collect
        ? await protectAiWrite(id,args,options,chosen.preview,run,value=>({ok:!!value.history,text:`Excel ${value.file.name} · 新增历史价格 ${value.history?.added || 0} 条`,unknown:!value.history}))
        : await run();
      const comparison=chosen.plan.mode==='compare' ?
        `，同料可比 ${chosen.plan.comparable.length} 组，待核对 ${chosen.plan.checks.sheets} 张表、${chosen.plan.checks.rows} 行、${chosen.plan.checks.groups} 组` : '';
      text=`已生成 Excel：${out.file.name}。原表 ${chosen.plan.lines.length} 行${comparison}${out.history?`，新增历史价格 ${out.history.added} 条，已经存在 ${out.history.duplicates} 条`:''}。`;
      const warnings=out.archiveErrors || [];
      if (warnings.length) text+=` 历史记录提示：${warnings.join('。')}`;
      return {ok:true,text,result:{ok:true,summary:text,data:{file:out.file,history:out.history},evidence:[],warnings,freshness:''}};
    }
    if(manifest.kind==='write'){
      const preview=await previewStructuredWrite(id,args);
      if(!options.actionId || preview.token!==options.previewToken)return {ok:false,failureKind:'blocked',text:'确认后写入内容发生变化或缺少本次预览凭据；未执行'};
      text=FILE_WRITE_TOOLS.includes(id) ? await rawTool.execute(args,options)
        : await protectAiWrite(id,args,options,preview,()=>rawTool.execute(args,options),text=>({ok:true,text}));
    }else text=await rawTool.execute(args || {}, options);
    if (options.signal?.aborted) return { ok: false, failureKind: manifest.kind === 'write' || manifest.kind === 'cloud' ? 'unknown' : 'cancelled', text: manifest.kind === 'write' || manifest.kind === 'cloud' ? '工具在取消到达时已返回；外部或写入结果需核对。' : '本轮已取消；工具未完成。' };
    // 2026-08-18 单路深挖：结果放宽到 4000 字（thinkEngine 有 compressMessages 兜底上下文），关键数据尽量完整给模型
    return { ok: true, text, result: generatedFileToolResult(id, text) };
  } catch (e: any) {
    const failureKind = options.signal?.aborted
      ? (e?.failureKind === 'unknown' ? 'unknown' : 'cancelled')
      : (['blocked', 'failed', 'unknown'].includes(e?.failureKind) ? e.failureKind : e?.name === 'CloudApprovalValidationError' ? 'blocked' : e?.name === 'CloudApprovalError' ? 'cancelled' : 'failed');
    return { ok: false, failureKind, text: (e?.reasonCode === 'CLOUD_IGNORED_30D' ? '' : '工具执行失败：') + String(e?.message || e).slice(0, 200) };
  }
}
