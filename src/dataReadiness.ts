// 数据就绪度诊断（v2.3.19，2026-08-18 用户：引导客户如何使用——发现缺什么数据、缺了能做到什么样、建议是什么）
// 输出：每个能力 有/缺/半 + 现在有什么 + 缺了的影响 + 建议
import { getDb } from './db/core';
import { detectOllama } from './aiStatus';
import { getLocalBackend } from './localBackend';

export interface ReadinessItem {
  key: string;
  name: string;
  level: 'ok' | 'partial' | 'missing' | 'unknown';
  have: string;
  impact: string;
  suggestion: string;
}

/** 纯函数：就绪度 → 给模型的文本（工具 query_data_readiness 返回体） */
export function readinessToText(items: ReadinessItem[]): string {
  const levelLabel: Record<string, string> = { ok: '✅ 有', partial: '⚠️ 半', missing: '❌ 缺', unknown: '❓待检查' };
  return items.map(it => {
    const prefix = it.level === 'ok' ? '现在能：' : it.level === 'unknown' ? '检查状态：' : '缺了会：';
    return '【' + it.name + '】' + (levelLabel[it.level] || it.level) + '（' + it.have + '）\n- ' + prefix + it.impact + (it.suggestion ? '\n- 建议：' + it.suggestion : '');
  }).join('\n\n');
}

export async function getDataReadiness(): Promise<ReadinessItem[]> {
  const out: ReadinessItem[] = [];

  // 1) AI 大脑（本地模型）
  const st = await detectOllama();
  const backend = st.backend || await getLocalBackend();
  const backendName = backend === 'openai-compatible' ? '自定义本地 API' : backend === 'llama.cpp' ? 'llama.cpp' : 'Ollama';
  const brainOk = st.connected;
  const brainUnknown = st.reason === 'error';
  const brainHave = brainOk ? `已连接 ${backendName}：${st.model || '模型'}`
    : st.reason === 'offline' ? `${backendName} 服务未连接`
    : st.reason === 'model-missing' ? `${backendName} 中找不到已选模型：${st.model || '未知模型'}`
    : st.reason === 'no-model' ? `${backendName} 尚无可用模型`
    : '本地模型状态检查失败';
  out.push({
    key: 'brain', name: 'AI 大脑（本地模型）',
    level: brainOk ? 'ok' : brainUnknown ? 'unknown' : 'missing',
    have: brainHave,
    impact: brainOk ? '审价/原声/体检/建议等 AI 分析可用' : brainUnknown ? '暂无法判断本地 AI 能力是否可用' : '本地 AI 分析暂不可用，仍可手动查表',
    suggestion: brainOk ? '' : backend === 'llama.cpp'
      ? '检查手动启动的 llama-server、地址及模型；再到设置 → 本地 AI 检测，需要时运行 DSH 全链路自检'
      : backend === 'openai-compatible' ? '检查 Strata 等本地 API 的地址及模型；再到设置 → 本地 AI 检测，需要时运行 DSH 全链路自检'
      : '检查 Ollama 服务及模型；再到设置 → 本地 AI 检测，需要时运行 DSH 全链路自检',
  });

  // 两次固定查询替代按项目/竞品逐条读取；可选的原声与规格表尚未创建时计为 0。
  const d = await getDb();
  const tables = new Set((await d.select<{ name: string }[]>("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('voice_item','project_spec_templates')")).map(row => row.name));
  const [counts] = await d.select<{
    projects: number; with_bom: number; multi_categories: number; parts: number; parts_with_supplier: number;
    voice: number; target_projects: number; competitors: number; competitors_with_bom: number; specs: number;
  }[]>(`
    WITH active_projects AS (SELECT id, category FROM projects WHERE COALESCE(is_deleted, 0) = 0)
    SELECT
      (SELECT COUNT(*) FROM active_projects) AS projects,
      (SELECT COUNT(DISTINCT b.project_id) FROM project_boms b JOIN active_projects p ON p.id = b.project_id WHERE COALESCE(b.is_deleted, 0) = 0) AS with_bom,
      (SELECT COUNT(*) FROM (
        SELECT p.category FROM active_projects p
        LEFT JOIN project_boms b ON b.project_id = p.id AND COALESCE(b.is_deleted, 0) = 0
        WHERE COALESCE(p.category, '') <> ''
        GROUP BY p.category HAVING COUNT(DISTINCT p.id) >= 2 AND COUNT(b.id) > 0
      )) AS multi_categories,
      (SELECT COUNT(*) FROM parts) AS parts,
      (SELECT COUNT(DISTINCT part_id) FROM part_suppliers) AS parts_with_supplier,
      ${tables.has('voice_item') ? '(SELECT COUNT(*) FROM voice_item)' : '0'} AS voice,
      (SELECT COUNT(DISTINCT t.project_id) FROM project_targets t JOIN active_projects p ON p.id = t.project_id WHERE COALESCE(t.status, 'draft') <> 'superseded') AS target_projects,
      (SELECT COUNT(*) FROM competitors) AS competitors,
      (SELECT COUNT(DISTINCT b.competitor_id) FROM competitor_boms b JOIN competitors c ON c.id = b.competitor_id) AS competitors_with_bom,
      ${tables.has('project_spec_templates') ? '(SELECT COUNT(*) FROM project_spec_templates s JOIN active_projects p ON p.id = s.project_id)' : '0'} AS specs
  `);
  if (!counts) throw new Error('数据就绪度统计读取失败');

  // 2) 项目 + BOM（成本分析）
  const withBom = counts.with_bom;
  out.push({
    key: 'cost', name: '项目成本分析',
    level: withBom === 0 ? 'missing' : 'ok',
    have: '项目 ' + counts.projects + ' 个，其中有 BOM 的 ' + withBom + ' 个',
    impact: withBom === 0 ? '看不到任何成本结构/成本构成/报价差异' : '可看成本结构、模块占比、跨项目比价、成本快照',
    suggestion: withBom === 0 ? '项目 → 选择项目 → 导入报价，核对数量与总价后保存；也可先建空 BOM 的计划 SKU' : (counts.projects < 2 ? '想做跨项目比价：再录入一个可比项目；已有 SKU 可先做配置对照' : ''),
  });

  // 3) 报价情报（跨项目比价）
  const multiCats = counts.multi_categories;
  out.push({
    key: 'compare', name: '报价情报（跨项目比价）',
    level: multiCats > 0 ? 'ok' : 'missing',
    have: '有 ' + multiCats + ' 个品类有 ≥2 个项目',
    impact: multiCats > 0 ? '可按可比规格、数量和商务条件查询价差；数据变更时只检查受影响品类，不做自主巡查' : '跨项目比价缺少可比项目；仍可分析单项目和已有 SKU 差异',
    suggestion: multiCats > 0 ? '' : '再建/录入同品类项目，或用「AI 对话」让我先做单项目成本结构分析',
  });

  // 4) 器件库 + 供应商报价（审价参考）
  const partsWithSup = counts.parts_with_supplier;
  out.push({
    key: 'review', name: '审价参考（器件成本基线与供应商报价）',
    level: partsWithSup === 0 ? (counts.parts === 0 ? 'missing' : 'partial') : 'ok',
    have: '器件 ' + counts.parts + ' 种，有供应商报价的 ' + partsWithSup + ' 种',
    impact: partsWithSup > 0 ? '审价可对照本地参考价，判断更准' : '审价只能靠模型品类常识，无本地价格参考（虚高/偏高判断偏主观）',
    suggestion: partsWithSup === 0 ? '资料库 → 器件成本基线 → 补充关键器件的供应商报价与日期；不必给所有小料补供应商' : '',
  });

  // 5) 用户原声（原声分析/卖点价值）
  const voiceCount = counts.voice;
  out.push({
    key: 'voice', name: '用户原声（关注度/声量来源）',
    level: voiceCount === 0 ? 'missing' : 'ok',
    have: '已导入原声 ' + voiceCount + ' 条',
    impact: voiceCount > 0 ? '可分析用户最在意什么、做得好不好（声量/好评率）' : '看不到用户在乎什么——卖点价值分析只剩成本视角（无声量与市场反响）',
    suggestion: voiceCount === 0 ? '把评价／口碑 Excel 交给 AI 协作窗，说明所属产品，让 AI 准备导入内容并核对' : '',
  });

  // 6) 目标成本（超支预警）
  const targetProjects = counts.target_projects;
  out.push({
    key: 'target', name: '目标成本（超支预警）',
    level: targetProjects === 0 ? 'missing' : 'ok',
    have: targetProjects + ' 个项目设了目标成本',
    impact: targetProjects > 0 ? '可对照领域目标检查超支，并据真实数据分析差距' : '未设领域目标；仍可对照已填的整机／SKU 目标与历史报价',
    suggestion: targetProjects === 0 ? '需要模块等领域目标时，在项目 → 报价与成本中设定；整机和 SKU 目标可在创建／编辑时填写' : '',
  });

  // 7) 竞品（对标）
  const compWithBom = counts.competitors_with_bom;
  out.push({
    key: 'bench', name: '竞品对标',
    level: counts.competitors === 0 ? 'missing' : (compWithBom === 0 ? 'partial' : 'ok'),
    have: '竞品 ' + counts.competitors + ' 个，有 BOM 估算的 ' + compWithBom + ' 个',
    impact: compWithBom > 0 ? '可逐模块对比竞品成本、找差距' : '只能比整机售价，无法看"贵在哪"（需要竞品 BOM 估算）',
    suggestion: counts.competitors === 0 ? '资料库 → 竞品，录入竞品资料或导入拆解 BOM' : (compWithBom === 0 ? '资料库 → 竞品，补充 BOM 与估值依据，再在项目中对标' : ''),
  });

  // 8) 规格分类（卖点分析靠齐）
  const specCount = counts.specs;
  out.push({
    key: 'spec', name: '规格分类（卖点分析靠齐目标）',
    level: specCount === 0 ? 'partial' : 'ok',
    have: specCount > 0 ? '已设 ' + specCount + ' 个规格分类' : '未设规格分类',
    impact: specCount > 0 ? 'AI 卖点分析严格按你的规格分类走，结论更贴近你的产品定义' : 'AI 会自由提炼卖点，可能与你的产品语言不一致（可随时补）',
    suggestion: specCount === 0 ? '分析时告诉 AI 该品类应关注哪些规格，例如鼠标的重量／连接方式，或显示器的分辨率／刷新率' : '',
  });

  return out;
}
