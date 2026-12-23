import { getDb, isDataLocked, logDataChange, localNow } from '../db/core';
import { saveTrendItem, saveTrendSnapshot, saveTrendSource } from '../db/trend';
import { parseMaterialInsightResult, safeHttpUrl } from '../materialInsight';
import type { AgentSearchResult } from '../trendService';

const prefix = 'material_insight_review:';
type Draft = { id: string; material: string; category: string; at: string; research: AgentSearchResult; saved?: { trendItemId: number; snapshotId: number } };
const normalized = (text: unknown) => String(text || '').normalize('NFKC').trim().toLocaleLowerCase();

/** A draft references the actual tool result, never model-supplied replacement evidence. */
export async function prepareMaterialInsightSave(material: string, category: string, research: AgentSearchResult, signal?: AbortSignal) {
  if (isDataLocked() || signal?.aborted) throw new Error('洞察已取消或尚未登录，未保存审核稿');
  if (!material.trim() || !research.summary.trim() || !Array.isArray(research.allSources)) throw new Error('洞察结果不完整，不能准备保存');
  const draft: Draft = { id: crypto.randomUUID(), material: material.trim(), category: category.trim() || '直接查询', at: localNow(), research };
  const value = JSON.stringify(draft);
  if (value.length > 40 * 1024 * 1024) throw new Error('洞察依据过大，请分次研究；原工具记录保留');
  await (await getDb()).execute('INSERT INTO settings(key,value) VALUES(?,?)', [prefix + draft.id, value]);
  return { review_id: draft.id, material: draft.material, category: draft.category,
    save: 'write_business_data operations=[{entity:"material_insight",action:"create",values:{review_id:"' + draft.id + '"}}]；保存本次真实洞察，缺少物料时自动新增。多个同名目标时先 query_business_data(action=read,entity=material_insight,id=review_id) 读取候选，values.trend_item_id 指定准确目标。' };
}

export async function materialInsightSavePlan(reviewId: unknown, targetId?: unknown, signal?: AbortSignal) {
  if (isDataLocked()) throw new Error('请先登录，未读取洞察');
  if (typeof reviewId !== 'string' || !/^[\da-f-]{36}$/i.test(reviewId)) throw new Error('review_id 必须为洞察工具返回的真实审核稿 ID');
  if (targetId !== undefined && (typeof targetId !== 'number' || !Number.isSafeInteger(targetId) || targetId <= 0)) throw new Error('物料 ID 须为读取返回的准确正整数');
  const d = await getDb(), stored = (await d.select<{ value: string }[]>('SELECT value FROM settings WHERE key=?', [prefix + reviewId]))[0];
  if (!stored) throw new Error('洞察审核稿不存在，请使用物料行情洞察工具准备真实结果');
  const draft: Draft = JSON.parse(stored.value);
  const candidates = (await d.select<any[]>('SELECT * FROM trend_items ORDER BY id')).filter(row => normalized(row.query_category) === normalized(draft.material));
  const matches = candidates.filter(row => normalized(row.category_type) === normalized(draft.category));
  if (targetId === undefined && (matches.length > 1 || !matches.length && candidates.length > 1)) throw new Error('同名同品类洞察有多个对象，请先读取候选并指定 trend_item_id；未保存');
  const target = targetId === undefined ? matches[0] || candidates[0] : candidates.find(row => row.id === targetId);
  if (targetId !== undefined && !target) throw new Error('目标物料名称与本次洞察不一致，请核对准确物料 ID；未保存');
  const latest = target ? (await d.select<any[]>('SELECT * FROM trend_snapshots WHERE trend_item_id=? ORDER BY id DESC LIMIT 1', [target.id]))[0] || null : null;
  const basis = JSON.stringify([stored.value,target || null,latest]);
  const before = { item: target ? {id:target.id,material:target.query_category,category:target.category_type,summary:target.summary,direction:target.trend_direction,confidence:target.confidence_level} : null,
    latest: latest ? {id:latest.id,at:latest.query_time,summary:latest.summary,direction:latest.direction,confidence:latest.confidence_level} : null, saved: draft.saved || null };
  const after = { material: draft.material, category: target?.category_type || draft.category, trendItemId: target?.id || null, asOf: draft.at,
    direction: draft.research.trend_direction, confidence: draft.research.confidence_level, summary: draft.research.summary,
    action: draft.research.suggested_action, sourceCount: draft.research.allSources.length, completeEvidence: `全部 ${draft.research.allSources.length} 条原始来源随真实审核稿 ${reviewId} 保存，以下仅预览前 8 条`, sources: draft.research.allSources.slice(0,8).map(source=>({title:source.title,url:source.url,publishedDate:source.publishedDate || null,snippet:source.snippet.slice(0,300)})) };
  return { before, after, candidates: candidates.map(row => ({ id: row.id, material: row.query_category, category: row.category_type, source: row.source_type })), basis, run: async () => {
    if (draft.saved) {
      if (!(await d.select('SELECT id FROM trend_snapshots WHERE id=? AND trend_item_id=?',[draft.saved.snapshotId,draft.saved.trendItemId])).length) throw new Error('原洞察记录已删除，请重新洞察；不能冒充已保存');
      return { ...draft.saved, duplicate: true };
    }
    let transaction = false;
    try {
      await d.execute('BEGIN IMMEDIATE'); transaction = true;
      const current = await materialInsightSavePlan(reviewId, targetId);
      if (current.basis !== basis || JSON.stringify(current.before) !== JSON.stringify(before)) throw new Error('洞察或目标已变化，请重新预览，未覆盖历史结果');
      if (signal?.aborted || isDataLocked()) throw new Error('已取消或登录状态改变，未保存洞察');
      const r = draft.research;
      const trendItemId = await saveTrendItem({ ...target, query_category: draft.material, category_type: after.category,
        source_type: target?.source_type || 'quick', trend_direction: r.trend_direction, confidence_level: r.confidence_level,
        summary: r.summary, suggested_action: r.suggested_action, raw_search_results: JSON.stringify(r.allSources), last_updated_at: draft.at, last_queried_at: draft.at,
        magnitude_min: r.magnitude_min ?? null, magnitude_max: r.magnitude_max ?? null, magnitude_reference: r.magnitude_reference || '' });
      if (!Number.isSafeInteger(trendItemId) || !trendItemId) throw new Error('物料保存未返回有效 ID');
      const evidenceIds: number[] = [];
      for (const source of r.allSources) {
        if (!safeHttpUrl(source.url)) continue;
        const id = await saveTrendSource({ trend_item_id: trendItemId, source_title: source.title, source_url: source.url, excerpt: source.snippet });
        if (id) evidenceIds.push(id);
      }
      const result = { ...parseMaterialInsightResult(r, { mode: 'direct', asOf: draft.at, rawText: r.summary, evidenceIds }), search_sources: r.allSources, research: r };
      const snapshotId = await saveTrendSnapshot({ trend_item_id: trendItemId, query_time: draft.at, source_type: 'ai_panel', skill_used: 'insight_material_trend',
        direction: r.trend_direction, confidence_level: r.confidence_level, summary: r.summary, suggested_action: r.suggested_action,
        magnitude_min: r.magnitude_min ?? null, magnitude_max: r.magnitude_max ?? null, magnitude_reference: r.magnitude_reference || '', result });
      const [item] = await d.select<any[]>('SELECT * FROM trend_items WHERE id=?', [trendItemId]);
      const [snapshot] = await d.select<any[]>('SELECT * FROM trend_snapshots WHERE id=?', [snapshotId]);
      const sources = await d.select<any[]>('SELECT * FROM trend_sources WHERE trend_item_id=? ORDER BY id', [trendItemId]);
      const itemFields={category_type:after.category,source_type:target?.source_type || 'quick',suggested_action:r.suggested_action,last_updated_at:draft.at,last_queried_at:draft.at,magnitude_min:r.magnitude_min ?? null,magnitude_max:r.magnitude_max ?? null,magnitude_reference:r.magnitude_reference || ''};
      const snapshotFields={direction:r.trend_direction,confidence:r.confidence_level,confidence_level:r.confidence_level,suggested_action:r.suggested_action,source_type:'ai_panel',skill_used:'insight_material_trend',magnitude_min:r.magnitude_min ?? null,magnitude_max:r.magnitude_max ?? null,magnitude_reference:r.magnitude_reference || ''};
      if (Object.entries(itemFields).some(([key,value])=>item?.[key]!==value) || Object.entries(snapshotFields).some(([key,value])=>snapshot?.[key]!==value) || item?.query_category !== draft.material || item?.summary !== r.summary || item?.trend_direction !== r.trend_direction || item?.confidence_level !== r.confidence_level || item?.raw_search_results !== JSON.stringify(r.allSources)
        || snapshot?.trend_item_id !== trendItemId || snapshot?.result_json !== JSON.stringify(result) || snapshot?.summary !== r.summary || snapshot?.query_time !== draft.at
        || evidenceIds.some((id, index) => { const saved = sources.find(row => row.id === id), original = r.allSources.filter(row => safeHttpUrl(row.url))[index]; return !saved || saved.source_title !== original.title || saved.source_url !== original.url || saved.excerpt !== original.snippet; })) throw new Error('洞察保存读回不一致，本次修改已回滚，请核对物料洞察记录');
      await d.execute("UPDATE decomposition_tree SET insight_status='queried',updated_at=datetime('now','localtime') WHERE trend_item_id=?",[trendItemId]);
      draft.saved = { trendItemId, snapshotId: snapshotId! };
      await d.execute('UPDATE settings SET value=? WHERE key=?', [JSON.stringify(draft), prefix + reviewId]);
      await logDataChange({ entityType: 'trend_snapshots', entityId: snapshotId!, fieldKey: 'material_insight', fieldLabel: 'AI 保存物料洞察', oldValue: JSON.stringify(before), newValue: JSON.stringify({ ...after, ...draft.saved }), source: 'ai_business_review' });
      if (signal?.aborted || isDataLocked()) throw new Error('保存前已取消，洞察未提交');
      await d.execute('COMMIT'); transaction = false;
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('costhub-trend-updated'));
      return { ...draft.saved, duplicate: false };
    } catch (error) {
      if (transaction) {
        await d.execute('ROLLBACK');
        throw Object.assign(error instanceof Error ? error : new Error(String(error)),{transactionRolledBack:true});
      }
      throw error;
    }
  } };
}
