import { formatMoney } from './formatMoney';
// 自主分析引擎：后台规则发现成本机会点/风险点 → 本地 AI 润色建议 → 建议卡片（驾驶舱待处理事项展示）
// 触发：App 级空闲轮询（与 runAutoCompare 同机制，见 App.tsx scheduleAppAdvisor）
// 数据边界：只读本地库；AI 润色仅本地 Ollama（logLocalAICall 全程留痕）

import { getSetting, setSetting } from './db/settings';
import { getProjects, getProjectBOMs, getTargets, getMeasures } from './db/projects';
import { getParts, getAllPartSuppliers } from './db/parts';
import { computeTargetStatuses } from './targetInsight';
import { findAdvisorByFingerprint, upsertAdvisorInsight, updateAdvisorStatus, getAdvisorInsights } from './db/advisor';
import { getDb } from './db/core';
import { logLocalAICall } from './ollama';
import { auditPromptStrict } from './ai/security';
import { saveRecommendation } from './db/ai';
import { bomExtendedCostStrict, bomQuantity } from './ai/contracts';
import { priceDate } from './priceDate';

// ==================== 纯规则层（可 vitest） ====================
export interface RuleInput {
  projects: { id: number; code: string; name: string; category?: string; project_type?: string; stage?: string; quote_date?: string; created_at?: string }[];
  bomsByProject: Record<number, { part_id?: number; part_name: string; part_model?: string; part_specs?: string; part_cost?: number; quantity?: number; price_state?: string; main_category?: string }[]>;
  parts: { id: number; name: string; model?: string; cost?: number; price_date?: string; updated_at?: string; main_category?: string; projects?: string }[];
  suppliersByPart: Record<number, { supplier_name: string; price?: number; is_active?: number }[]>;
  targetsByProject: Record<number, { project_id: number; domain: string; target_cost: number }[]>;
  baselineByKey?: Record<string, number>;
  measuresByProject?: Record<number, { id: number; measure: string; status?: string; due_date?: string }[]>;
  marketDownParts?: { id: number; name: string; trend: string }[];
  now: Date;
}
export interface AdvisorCandidate {
  insight_type: string;
  title: string;
  detail: string;
  ref_type: string;
  ref_id: number;
  ref_name: string;
  prompt: string;
  fingerprint: string;
  issue_key: string;
  evidence_fingerprint: string;
  impact_amount?: number;
  severity?: string;
}

const DAY = 86400000;
const STALE_PROJECT_DAYS = 90;   // 整机报价距今 N 天 → 复核
const BIG_PART_MIN = 10;         // 大额物料阈值（元）
const TARGET_GAP_MIN = 5;        // 超目标 ≥ 5% 才提醒

export function daysBetween(now: Date, t?: string): number | null {
  if (!t) return null;
  const d = new Date(t.replace('T', ' '));
  if (isNaN(d.getTime())) return null;
  return Math.max(0, Math.floor((now.getTime() - d.getTime()) / DAY));
}

export function buildRuleCandidates(input: RuleInput): AdvisorCandidate[] {
  const out: AdvisorCandidate[] = [];
  const now = input.now;

  // ---- 1) 每个整机统一报价日期，只生成一条时间复核提醒 ----
  for (const p of input.projects) {
    let date: string;
    try { date = priceDate(p.quote_date, now); } catch { continue; }
    const days = daysBetween(now, date ? `${date}T00:00:00` : '');
    if (days === null || days < STALE_PROJECT_DAYS) continue;
    const boms = input.bomsByProject[p.id] || [];
    if (boms.length === 0) continue;
    const costs = boms.map(bomExtendedCostStrict);
    if (costs.some(value => value === null)) continue;
    const total = costs.reduce<number>((s, value) => s + (value ?? 0), 0);
    if (total <= 0) continue;
    // 大额物料 top3（金额占比）
    const ranked = boms.map((bom, index) => ({ bom, cost: costs[index] as number })).sort((a, b) => b.cost - a.cost).slice(0, 3);
    const top3 = ranked.map(({ bom, cost }) => `${bom.part_name} ¥${formatMoney(cost)}`).join('、');
    const fp = `spc|${p.id}|${date}|${total.toFixed(4)}|whole-quote-date-v4`;
    out.push({
      insight_type: 'stale_project_cost',
      title: `项目「${p.code}」整机报价距今 ${days} 天`,
      detail: `整机 BOM 成本 ¥${formatMoney(total)}，统一报价日期 ${date}，此日期不证明期间未调价。大额物料：${top3}。时间只触发资料复核，不代表价格偏高或存在降本空间；请检查报价有效期与最近确认依据。`,
      ref_type: 'project', ref_id: p.id, ref_name: p.code,
      prompt: `你是资深成本经理。项目「${p.code}」整机报价日期较早，请先复核报价有效期和来源。没有可比报价或已核验行情时，只列出补询价、核对规格与税运条件的动作，不给价格区间、砍价幅度或节省金额。`,
      fingerprint: fp,
      issue_key: `stale_project_cost|project|${p.id}`,
      evidence_fingerprint: fp,
    });
  }

  // 不再逐项按时间催降价；关键物料的供应商/可比价格风险仍按实际证据检查。
  const usageOf = (partId: number) => Object.entries(input.bomsByProject).flatMap(([pid, boms]) => {
    const qty = boms.filter(b => b.part_id === partId).reduce((sum, b) => sum + (b.quantity || 0), 0);
    return qty > 0 ? [`${input.projects.find(p => p.id === Number(pid))?.code || pid}(${qty}件)`] : [];
  }).join('、');
  const bigParts = input.parts.filter(p => (p.cost || 0) >= BIG_PART_MIN);

  // ---- 3) 项目领域超目标 ----
  const statuses = computeTargetStatuses(
    input.projects.map(p => ({ id: p.id, code: p.code, project_type: p.project_type })),
    input.targetsByProject,
    input.bomsByProject
  );
  for (const s of statuses) {
    if (s.diff == null || s.actual == null) continue;
    if (!(s.diff > 0)) continue;
    const rate = s.rate ?? 100;
    if (rate >= 100 - TARGET_GAP_MIN) continue; // 超支不足 5% 不打扰
    out.push({
      insight_type: 'target_gap',
      title: `项目「${s.code}」${s.domain} 超目标 ¥${formatMoney(s.diff)}`,
      detail: `目标 ¥${formatMoney((s.target || 0))}，实际 ¥${formatMoney(s.actual)}，超支 ${formatMoney(s.diff)}（达成率 ${rate}%）。需要降本措施把成本压回目标线。`,
      ref_type: 'project', ref_id: s.projectId, ref_name: s.code,
      prompt: `你是资深成本经理。项目「${s.code}」的「${s.domain}」领域成本超目标，请给出降本建议：1) 该领域最可能压缩成本的子项方向；2) 建议节奏；3) 优先级排序。`,
      fingerprint: `tg|${s.projectId}|${s.domain}|${s.actual.toFixed(4)}|${(s.target || 0).toFixed(4)}`,
      issue_key: `target_gap|project|${s.projectId}|domain|${s.domain}`,
      evidence_fingerprint: `tg|${s.projectId}|${s.domain}|${s.actual.toFixed(4)}|${(s.target || 0).toFixed(4)}`,
      impact_amount: s.diff,
      severity: s.diff >= 100 ? 'high' : 'warning',
    });
  }

  // ---- 4) 大额物料单一供应商 ----
  for (const p of bigParts) {
    const sups = (input.suppliersByPart[p.id] || []).filter(s => s.is_active !== 0);
    if (sups.length !== 1) continue;
    const s = sups[0];
    out.push({
      insight_type: 'single_supplier',
      title: `物料「${p.name}」仅单一供应商${s.supplier_name}`,
      detail: `型号 ${p.model || '—'} 成本 ¥${formatMoney((p.cost || 0))}（≥¥${BIG_PART_MIN} 大额），仅 ${s.supplier_name} 一家供货。${(() => { const u = usageOf(p.id); return u ? `使用：${u}。` : ''; })()}供应中断风险集中，且议价筹码有限，建议评估引入二供。`,
      ref_type: 'part', ref_id: p.id, ref_name: p.name,
      prompt: `你是资深成本经理。评估「${p.name}」品类物料的供应风险管理：只针对已经维护的关键供应关系核对替代方案和供应风险；未录入供应商不视为缺失。没有可比价格证据不判断议价空间，评估由 ODM 验证二供的动作。`,
      fingerprint: `ss|${p.id}|${s.supplier_name}|${Number(p.cost || 0).toFixed(4)}`,
      issue_key: `single_supplier|part|${p.id}`,
      evidence_fingerprint: `ss|${p.id}|${s.supplier_name}|${Number(p.cost || 0).toFixed(4)}`,
    });
  }

  // ---- 3) 新报价高于已确认基线 / 同规格跨项目价差 ----
  for (const [pid, boms] of Object.entries(input.bomsByProject)) {
    for (const bom of boms) {
      const key = `${bom.part_name}|${bom.part_model || ''}`;
      const baseline = input.baselineByKey?.[`part:${bom.part_id}`] ?? input.baselineByKey?.[key];
      const currentLine = bomExtendedCostStrict(bom);
      const quantity = bomQuantity(bom);
      const current = currentLine === null || quantity === 0 ? null : currentLine / quantity;
      if (current === null || !baseline || current <= baseline * 1.05) continue;
      const project = input.projects.find(item => item.id === Number(pid));
      const impact = (current - baseline) * quantity;
      out.push({ insight_type: 'price_above_baseline', title: `项目「${project?.code || pid}」${bom.part_name} 高于已确认基线`, detail: `当前单价 ¥${formatMoney(current)}，已确认基线 ¥${formatMoney(baseline)}，单价高出 ¥${formatMoney((current - baseline))}，按当前用量影响 ¥${formatMoney(impact)}。请先核对规格和报价来源，再决定是否转议价措施。`, ref_type: 'project', ref_id: Number(pid), ref_name: project?.code || String(pid), prompt: `请检查该领域物料报价与历史确认基线的差异，给出核价和议价动作。`, fingerprint: `pab|${pid}|${key}|${current.toFixed(4)}|${baseline.toFixed(4)}`, issue_key: `price_above_baseline|project|${pid}|${key}`, evidence_fingerprint: `pab|${pid}|${key}|${current.toFixed(4)}|${baseline.toFixed(4)}`, impact_amount: impact, severity: impact >= 100 ? 'high' : 'warning' });
    }
  }
  const comparablePrices = new Map<string, { name: string; model: string; values: Array<{ pid: number; price: number; quantity: number }> }>();
  for (const [pid, boms] of Object.entries(input.bomsByProject)) for (const bom of boms) {
    const key = bom.part_id ? `part:${bom.part_id}` : `${bom.part_name}|${bom.part_model || ''}|${bom.part_specs || ''}`; const item = comparablePrices.get(key) || { name: bom.part_name, model: bom.part_model || '', values: [] };
    const line = bomExtendedCostStrict(bom);
    const quantity = bomQuantity(bom);
    const price = line === null || quantity === 0 ? null : line / quantity;
    if (price === null) continue;
    item.values.push({ pid: Number(pid), price, quantity }); comparablePrices.set(key, item);
  }
  for (const [key, item] of comparablePrices) {
    const values = item.values.filter(value => value.price > 0); const projectIds = new Set(values.map(value => value.pid)); if (projectIds.size < 2) continue;
    const low = Math.min(...values.map(value => value.price)); const high = Math.max(...values.map(value => value.price)); if (high - low < 1 || high <= low * 1.05) continue;
    const project = input.projects.find(row => row.id === values.find(value => value.price === high)?.pid);
    const highValue = values.find(value => value.price === high)!;
    out.push({ insight_type: 'cross_project_price_gap', title: `同规格物料「${item.name}」跨项目单价不一致`, detail: `同名同型号单价区间 ¥${formatMoney(low)} ~ ¥${formatMoney(high)}，单价差异 ¥${formatMoney((high - low))}，高价项目按用量影响 ¥${formatMoney(((high - low) * highValue.quantity))}。数量不同不会被误判为价格差异。`, ref_type: 'project', ref_id: project?.id || values[0].pid, ref_name: project?.code || String(values[0].pid), prompt: '请核对同规格物料的跨项目价格差异，并列出需要人工确认的可比条件。', fingerprint: `cpg|${key}|${low.toFixed(4)}|${high.toFixed(4)}`, issue_key: `cross_project_price_gap|part|${key}`, evidence_fingerprint: `cpg|${key}|${low.toFixed(4)}|${high.toFixed(4)}`, impact_amount: high - low, severity: high - low >= 100 ? 'high' : 'warning' });
  }

  // ---- 4) 行情下行但现价未调整 / 措施逾期 ----
  for (const part of input.marketDownParts || []) {
    const current = input.parts.find(row => row.id === part.id); if (!current) continue;
    out.push({ insight_type: 'market_down_unadjusted', title: `物料「${part.name}」行情下行但现价未调整`, detail: `本地行情记录显示“${part.trend}”，器件库现价 ¥${formatMoney(Number(current.cost || 0))}。请核对供应商报价是否同步。`, ref_type: 'part', ref_id: part.id, ref_name: part.name, prompt: '请根据公开行情下行信号，制定一次供应商复核和价格更新动作。', fingerprint: `mdu|${part.id}|${part.trend}|${current.updated_at || ''}`, issue_key: `market_down_unadjusted|part|${part.id}`, evidence_fingerprint: `mdu|${part.id}|${part.trend}|${current.updated_at || ''}` });
  }
  for (const [pid, measures] of Object.entries(input.measuresByProject || {})) {
    const overdue = measures.filter(item => item.due_date && new Date(item.due_date.replace(' ', 'T')).getTime() < now.getTime() && !['已完成', '已关闭', '已实现'].includes(item.status || ''));
    if (!overdue.length) continue;
    const project = input.projects.find(item => item.id === Number(pid));
    out.push({ insight_type: 'overdue_measure', title: `项目「${project?.code || pid}」有 ${overdue.length} 项降本措施逾期`, detail: overdue.slice(0, 3).map(item => `${item.measure}（截止 ${item.due_date}）`).join('、'), ref_type: 'project', ref_id: Number(pid), ref_name: project?.code || String(pid), prompt: '请按措施逾期情况给出责任人确认、供应商跟进或关闭原因的下一步动作。', fingerprint: `om|${pid}|${overdue.map(item => `${item.id}:${item.due_date}`).join(',')}`, issue_key: `overdue_measure|project|${pid}`, evidence_fingerprint: `om|${pid}|${overdue.map(item => `${item.id}:${item.due_date}`).join(',')}` });
  }

  return out;
}

// ==================== AI 润色（本地 Ollama，失败静默降级为规则文案） ====================
const AI_INTERVAL_MS = 30 * 60 * 1000; // AI 润色 30 分钟节流

async function enhanceWithAI(cands: AdvisorCandidate[], signal?: AbortSignal): Promise<number> {
  if (signal?.aborted) return 0;
  const model = await getSetting('local_ai_model', '');
  cands = cands.filter(c => c.insight_type !== 'stale_project_cost' && c.insight_type !== 'stale_part_price');
  if (!model || cands.length === 0) return 0;
  const last = await getSetting('advisor_ai_last_run', '');
  if (last && Date.now() - new Date(last).getTime() < AI_INTERVAL_MS) return 0;
  const sys = '证据规则：候选数据是唯一已知依据。时间未更新只触发复核，不能证明偏高、行情变化、砍价幅度或节省金额；不得编造来源或新增数字。涉及价格结论须先核对规格、数量、税运条件和报价有效期；没有依据只输出补证据动作。你是资深成本经理，正在审阅成本管理系统的自动分析候选（JSON 数组，每项含 index/insight_type/title/detail/ref_name）。对每项输出：{ index, title: 更精准的标题, detail: 具体建议含数字依据（200字内）, prompt: 给用户可一键执行的提示词（100字内，可直接粘贴到 AI 助手中执行或用于行业洞察） }。⚠️ prompt 字段必须脱敏：严禁出现任何器件型号、厂家名称、成本金额、供应商名称、项目代号、任何数字——只允许物料通用名称与品类描述。只输出 JSON 数组，不要任何其他文字。';
  const user = JSON.stringify(cands.map((c, i) => ({ index: i, insight_type: c.insight_type, title: c.title, detail: c.detail, ref_name: c.ref_name })));
  const userPrompt = `${user}\n\n请逐项输出优化后的建议。`;
  try {
    const { collectLocalText } = await import('./localAnalysis');
    const content = await collectLocalText(sys, userPrompt, { signal });
    if (signal?.aborted) return 0;
    await logLocalAICall({
      request_type: 'auto_advisor',
      system_prompt: sys,
      user_prompt: userPrompt.slice(0, 3000),
      response_summary: content.slice(0, 800),
      success: true,
      model_name: model,
    });
    const arr = parseJsonArray(content);
    if (!Array.isArray(arr) || arr.length === 0) return 0;
    let enhanced = 0;
    for (const item of arr) {
      if (signal?.aborted) return enhanced;
      const i = Number(item?.index);
      if (!Number.isInteger(i) || i < 0 || i >= cands.length) continue;
      const c = cands[i];
      if (c.insight_type === 'stale_project_cost' || c.insight_type === 'stale_part_price') continue;
      const title = String(item?.title || '').trim();
      const detail = String(item?.detail || '').trim();
      const prompt = String(item?.prompt || '').trim();
      if (!title && !detail && !prompt) continue;
      // 严格审计：润色输出的提示词含型号/金额/厂家 → 丢弃润色（保留规则脱敏模板）
      if (prompt && !auditPromptStrict(prompt).safe) continue;
      const existing = await findAdvisorByFingerprint(c.evidence_fingerprint);
      if (existing) {
        // ⚠️ 不覆盖用户已处理/已忽略的状态（2026-08-16 修复：润色曾把 done 改回 open，导致"已处理"记录消失）
        const cur = await (await getDb()).select<any[]>('SELECT status FROM ai_advisor_insights WHERE id = ?', [existing.id]).catch(() => [] as any[]);
        if (cur?.[0]?.status !== 'open') { enhanced++; continue; }
        await updateAdvisorStatus(existing.id, 'open', {
          detail: detail || c.detail,
          insight: prompt || c.prompt,
        });
        enhanced++;
      }
    }
    await setSetting('advisor_ai_last_run', new Date().toISOString());
    return enhanced;
  } catch (e: any) {
    if (signal?.aborted) return 0;
    await logLocalAICall({
      request_type: 'auto_advisor',
      system_prompt: sys,
      user_prompt: userPrompt.slice(0, 3000),
      response_summary: '',
      success: false,
      error_message: String(e?.message || e).slice(0, 200),
      model_name: model,
    });
    return 0;
  }
}

// 健壮 JSON 数组解析（兼容代码块/中文引号/尾逗号）
function parseJsonArray(text: string): any[] | null {
  let t = text.trim();
  const m = t.match(/\[\s\S]*\]/);
  if (m) t = m[0];
  const attempts = [
    () => JSON.parse(t),
    () => JSON.parse(t.replace(/[\u201c\u201d]/g, '"').replace(/'/g, '"').replace(/,([\s]*[}\]])/g, '$1')),
  ];
  for (const fn of attempts) {
    try { const v = fn(); if (Array.isArray(v)) return v; } catch { /* 下一级 */ }
  }
  return null;
}

// ==================== 主流程 ====================
export interface AdvisorRunResult { found: number; aiEnhanced: number; skipped: number; }

/** 成本巡视仍关注量产后的维护/降本项目；只有明确归档的项目才退出范围。 */
export function isAdvisorProjectInScope(project: { is_deleted?: number; is_archived?: number; archived_at?: string; project_type?: string; stage?: string }): boolean {
  if (project.is_deleted || project.is_archived || project.archived_at) return false;
  return project.project_type !== '已完成' || project.stage === '量产后降本';
}

export async function runAutoAdvisor(onProgress?: (msg: string) => void, signal?: AbortSignal): Promise<AdvisorRunResult | null> {
  if (signal?.aborted) return null;
  // 存量提示词脱敏清理：历史建议若含型号/金额/厂家（旧模板或 AI 润色）→ 清空提示词，防止外传泄露
  try {
    const openList = await getAdvisorInsights('open');
    for (const e of openList) {
      if (e.prompt && !auditPromptStrict(e.prompt).safe) {
        await updateAdvisorStatus(e.id, 'open', { detail: e.detail || '', insight: '' });
      }
    }
  } catch { /* 忽略清理失败 */ }
  onProgress?.('自主分析：读取项目与 BOM…');
  const projects = await getProjects('', '', '');
  const active = projects.filter(isAdvisorProjectInScope);
  if (active.length === 0) { await setSetting('advisor_last_run', new Date().toISOString()); return null; }
  const bomsByProject: Record<number, any[]> = {};
  for (const p of active) {
    if (signal?.aborted) return null;
    const boms = (await getProjectBOMs(p.id)).filter((b: any) => !b.is_deleted);
    bomsByProject[p.id] = boms;
  }
  onProgress?.('自主分析：扫描物料与供应商…');
  const [parts, suppliers] = await Promise.all([getParts(), getAllPartSuppliers()]);
  const measuresByProject: Record<number, any[]> = {};
  for (const p of active) { try { measuresByProject[p.id] = await getMeasures(p.id); } catch { measuresByProject[p.id] = []; } }
  const baselineByKey: Record<string, number> = {};
  try {
    const baselineRows = await (await getDb()).select<any[]>("SELECT scope_key, value FROM cost_baseline_decisions WHERE status='confirmed' AND baseline_type='material'");
    baselineRows.forEach(row => { baselineByKey[String(row.scope_key || '')] = Number(row.value || 0); });
  } catch { }
  let marketDownParts: { id: number; name: string; trend: string }[] = [];
  try {
    const trends = await (await getDb()).select<any[]>('SELECT query_category, trend_direction, summary FROM trend_items');
    marketDownParts = parts.flatMap((part: any) => trends.filter(row => row.query_category && row.query_category === part.trend_query_category && /下降|下行|下跌|降价|down/i.test(`${row.trend_direction || ''}${row.summary || ''}`)).map(row => ({ id: part.id, name: part.name, trend: row.trend_direction || row.summary || '下行' })));
  } catch { }
  const targetRows: any[] = [];
  for (const p of active) {
    try { targetRows.push(...(await getTargets(p.id))); } catch { /* 无目标 */ }
  }
  const suppliersByPart: Record<number, any[]> = {};
  for (const s of suppliers || []) {
    (suppliersByPart[s.part_id] = suppliersByPart[s.part_id] || []).push(s);
  }
  const targetsByProject: Record<number, any[]> = {};
  for (const t of targetRows || []) {
    (targetsByProject[t.project_id] = targetsByProject[t.project_id] || []).push(t);
  }
  const cands = buildRuleCandidates({
    projects: active,
    bomsByProject,
    parts,
    suppliersByPart,
    targetsByProject,
    baselineByKey,
    measuresByProject,
    marketDownParts,
    now: new Date(),
  });
  const currentIssues = new Map(cands.map(c => [c.issue_key, c.evidence_fingerprint]));
  for (const existing of await getAdvisorInsights('open')) {
    if (!['stale_part_price', 'stale_project_cost'].includes(existing.insight_type)) continue;
    const inScope = existing.ref_type === 'part' ? parts.some(p => p.id === existing.ref_id) : active.some(p => p.id === existing.ref_id);
    const legacy = !String(existing.evidence_fingerprint || existing.fingerprint).endsWith('|whole-quote-date-v4');
    if (legacy || (inScope && currentIssues.get(existing.issue_key) !== (existing.evidence_fingerprint || existing.fingerprint))) {
      await updateAdvisorStatus(existing.id, 'dismissed', { detail: `已撤回：${legacy ? '逐项或快照时间提醒已停用，改为整机统一报价日期复核' : '价格依据已变更、缺失或已不满足复核条件'}。原记录：${existing.detail || ''}`, insight: '' });
      await (await getDb()).execute("UPDATE ai_recommendations SET status='dismissed' WHERE status='open' AND source='auto_advisor' AND title=?", [existing.title]);
    }
  }
  // 指纹去重入库（规则文案先行，AI 润色后覆盖）
  let found = 0, skipped = 0;
  const newCandidates: AdvisorCandidate[] = [];
  for (const c of cands) {
    if (signal?.aborted) return null;
    const saved = await upsertAdvisorInsight({ ...c, source: 'rule', impact_amount: c.impact_amount, severity: c.severity });
    if (!saved.created && !saved.reopened) { skipped++; continue; }
    newCandidates.push(c);
    try {
      await saveRecommendation({
        title: c.title,
        conclusion: c.detail,
        evidence: [{ refType: c.ref_type as any, refId: c.ref_id, label: c.ref_name, field: 'source', value: c.ref_name, deepLink: c.ref_type === 'project' ? { page: 'projects', params: { projectId: c.ref_id } } : undefined }],
        confidence: 'medium', assumptions: ['建议来自本地规则扫描，需结合当前报价确认'],
        action: { label: c.ref_type === 'project' ? '打开项目' : '发起议价', type: c.ref_type === 'project' ? 'open' : 'draft' },
        dataGaps: [], risks: ['建议不替代成本经理最终决策'], source: 'auto_advisor',
      });
    } catch { /* 旧库/建议表不可用时不影响原有自主建议 */ }
    found++;
  }
  let aiEnhanced = 0;
  if (found > 0) {
    if (signal?.aborted) return null;
    onProgress?.(`自主分析：发现 ${found} 条机会/风险点，AI 润色中…`);
    aiEnhanced = await enhanceWithAI(newCandidates, signal);
  }
  if (signal?.aborted) return null;
  await setSetting('advisor_last_run', new Date().toISOString());
  window.dispatchEvent(new CustomEvent('costhub-advisor-done'));
  return { found, aiEnhanced, skipped };
}
