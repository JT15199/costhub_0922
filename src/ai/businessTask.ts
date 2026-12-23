import type { AiToolManifest, AiToolResult } from './contracts';

export type BusinessTaskState = { version: 1; runId: string; outcome: 'running' | 'completed' | 'failed' | 'cancelled' | 'incomplete' };
export type BusinessStep = { name: string; toolId?: string; ok: boolean; detail: string; args?: Record<string, unknown>; result?: AiToolResult<unknown>; status?: 'running' | 'ok' | 'fail' | 'blocked' | 'unknown'; callId?: string };
type ToolMeta = { id: string; name: string; manifest?: AiToolManifest };
export type BusinessReview = { projectId?: number; projectCode?: string; competitorId?: number; material?:boolean;fileHash?: string; batchId?:number; label: string };
export const businessReviewKey = (review: BusinessReview) => `${review.material?'m':review.competitorId ? 'c' : 'p'}:${review.competitorId || review.projectId || review.projectCode || ''}:${review.fileHash || 'legacy'}${review.batchId?`:batch-${review.batchId}`:''}`;
const fileTools = new Set(['write_excel', 'generate_report', 'write', 'edit', 'present_file', 'render_analysis_chart']);
const stages: Record<string, string> = {
  read_excel: '核对附件', analyze_spreadsheet: '核对附件', read: '读取任务资料', search_files: '查找任务资料',
  prepare_quote_import_review: '准备报价审核', query_quote_review_draft: '核对报价草稿',
  query_sku_merge_candidates: '核对 SKU 共同部分与差异', prepare_sku_bom_review: '准备 SKU 人工审核',
  prepare_competitor_import_review: '准备竞品审核', query_competitor_review_draft: '核对竞品草稿',
  query_material_price_history: '核对原材与项目影响', insight_material_trend: '检索公开物料资料',
  prepare_material_price_review:'识别原材并准备审核',
  render_analysis_chart: '生成图表', visualize_cost_analysis: '生成图表', write_excel: '生成 Excel', generate_report: '生成报告',
  result_read: '读取分析结果', list_skills: '选择分析方法', read_skill: '读取分析方法', write: '整理任务文件', edit: '修改任务文件', present_file: '交付任务文件',
};
const dataFor = (step: BusinessStep): Record<string, unknown> | null => {
  const data = step.result?.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>;
  try { const parsed = JSON.parse(step.detail); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null; } catch { return null; }
};
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** Only trusted tool receipts produce facts and actions; assistant prose cannot claim a database write. */
export function businessTaskProgress(steps: BusinessStep[], tools: ToolMeta[]) {
  const observed = steps.flatMap(step => {
    const id = step.toolId || tools.find(tool => tool.id === step.name || tool.name === step.name)?.id || step.name;
    const tool = tools.find(tool => tool.id === id);
    if (!tool && !stages[id]) return [];
    return [{ step, id, tool, stage: stages[id] || (tool?.manifest?.kind === 'write' ? '保存已确认业务数据' : tool?.manifest?.kind === 'cloud' ? '处理获批公开请求' : '核对业务数据') }];
  });
  const actual = [...new Map(observed.map((item, index) => [
    `${item.id}:${dataFor(item.step)?.actionId || item.step.callId || `receipt-${index}`}`, item,
  ])).values()];
  const facts = new Map<string, string>(), reviews: BusinessReview[] = [], materials: number[] = [];
  let writes = 0, unknown = 0;
  for (const { step, id, tool } of actual) {
    const data = dataFor(step), status = step.status === 'unknown' ? 'unknown' : data?.writeStatus || step.status;
    if (status === 'unknown' && tool?.manifest?.kind === 'write' && !fileTools.has(id)) unknown++;
    if (!step.ok || step.status === 'running' || status === 'unknown') continue;
    if (tool?.manifest?.kind === 'write' && !fileTools.has(id) && !['cancelled', 'blocked'].includes(String(status))) {
      // Old cancellation receipts used ok:true; never count those as writes.
      if (!/用户取消了本次写入|尚未访问或修改业务数据/.test(step.detail)) writes++;
    }
    if (id === 'prepare_quote_import_review' || id === 'query_quote_review_draft') {
      const subject = String(data?.project || step.args?.project_code || data?.projectId || '报价');
      const fact = (key: string, text: string) => facts.set(`quote:${subject}:${key}`, `${subject} · ${text}`);
      const sheets = Array.isArray(data?.sheets) ? data.sheets as Record<string, unknown>[] : null;
      if (sheets) { fact('sheets', `识别 ${sheets.length} 个工作表`); const pending = sheets.filter(sheet => sheet.kind === 'pending').length; fact('relations', `${pending} 张表关系待确认`); }
      if (typeof data?.baseCandidate === 'string' && data.baseCandidate) fact('base', `基础候选：${data.baseCandidate}`);
      if (count(data?.totalRows) != null) fact('rows', `审核稿 ${data!.totalRows} 行`);
      if (count(data?.pendingModuleRows) != null) fact('modules', `${data!.pendingModuleRows} 行模块待研发`);
      if (count(data?.unconfirmedIssueRows) != null) fact('issues', `${data!.unconfirmedIssueRows} 行疑点待确认`);
      const projectId = count(data?.projectId) || undefined, projectCode = typeof data?.project === 'string' ? data.project : typeof step.args?.project_code === 'string' ? step.args.project_code : undefined;
       const fileHash = typeof data?.fileHash === 'string' ? data.fileHash : typeof data?.hash === 'string' ? data.hash : undefined;
       if (projectId || projectCode) reviews.push({ projectId, projectCode, fileHash, ...(count(data?.batchId)?{batchId:Number(data?.batchId)}:{}), label: '继续报价审核' });
    } else if (id === 'prepare_sku_bom_review') {
      facts.set(`sku:${data?.projectId}:${data?.skuId || data?.skuCode}`,`SKU ${data?.skuCode || step.args?.sku_code || ''} · 编辑稿已准备，等待人工核对保存`);
    } else if (id === 'prepare_competitor_import_review' || id === 'query_competitor_review_draft') {
      const competitorId = count(data?.competitorId) || count(step.args?.competitor_id);
      if (Array.isArray(data?.sheets)) facts.set(`competitor:${competitorId}:sheets`, `竞品 #${competitorId} · 原稿 ${data.sheets.length} 个工作表`);
       const fileHash = typeof data?.fileHash === 'string' ? data.fileHash : typeof data?.hash === 'string' ? data.hash : undefined;
       if (competitorId) reviews.push({ competitorId, fileHash, label: '继续竞品审核' });
    } else if (id === 'prepare_material_price_review' && data?.status) {
      if(typeof data.hash==='string'){facts.set(`material-review:${data.hash}`,`${data.file || '原材附件'} · 提取 ${data.records || 0} 条，${data.issues || 0} 行待核对`);reviews.push({material:true,fileHash:data.hash,label:'继续原材审核'});}
    } else if (id === 'query_material_price_history') {
      const series = data?.series as { id?: unknown } | undefined;
      if (series && count(series.id)) materials.push(series.id as number);
      if (count(data?.total) != null) facts.set(`material:${series?.id}:points`, `原材 #${series?.id || '候选'} · 读取 ${data!.total} 个记录点`);
      if (count(data?.projectImpactTotal) != null) facts.set(`material:${series?.id}:projects`, `关联 ${data!.projectImpactTotal} 个项目范围`);
      const impacts = Array.isArray(data?.projectImpacts) ? data.projectImpacts as { gaps?: unknown[] }[] : [];
      const uncertain = impacts.filter(item => item.gaps?.length).length;
      if (impacts.length) facts.set(`material:${series?.id}:gaps`, `本页 ${uncertain} 个关联依据待核对`);
    }
  }
  const active = [...actual].reverse().find(({ step }) => step.status === 'running');
  const reviewMap = new Map<string, typeof reviews[number]>();
  for (const review of reviews) {
    const ownerIds = review.projectId || !review.projectCode ? [] : [...new Set(reviews.filter(row=>row.projectCode===review.projectCode && row.projectId).map(row=>row.projectId))];
    const projectId=review.projectId || (ownerIds.length===1?ownerIds[0]:undefined);
    const key=businessReviewKey({...review,projectId}), prior=reviewMap.get(key);
    reviewMap.set(key,{...prior,...review,projectId,projectCode:review.projectCode || prior?.projectCode});
  }
  return { stages: [...new Set(actual.map(item => item.stage))], activeStage: active?.stage, facts: [...facts.values()],
    reviews: [...reviewMap.values()],
    materials: [...new Set(materials)], writes, unknown, failed: actual.filter(({ step }) => !step.ok || step.status === 'fail' || step.status === 'blocked').length,
    hasProgress: actual.length > 0 };
}
export function readBusinessTaskState(artifacts: unknown): BusinessTaskState | undefined {
  if (!Array.isArray(artifacts)) return;
  const saved = artifacts.find(item => item && typeof item === 'object' && 'businessTask' in item)?.businessTask;
  return saved?.version === 1 && typeof saved.runId === 'string' && ['running', 'completed', 'failed', 'cancelled', 'incomplete'].includes(saved.outcome) ? saved : undefined;
}
