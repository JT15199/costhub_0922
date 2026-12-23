// AI 数据工程导入层（v2.3.19，2026-08-18 用户：丢 BOM/报价表，AI 拆解后自动入库）
// 设计：AI 解析文件 → 传结构化条目 → 本层做 校验/去重/匹配 后写库 → 返回统计报告
// 安全：只写用户自己的库；器件去重=名称+型号完全相等才复用（铁律）；不覆盖用户手工编辑
import { getDb } from './core';
import { ensureVoiceTables } from './voice';

export interface BomImportItem { name: string; model?: string; quantity?: number; cost?: number; module?: string; mainCat?: string; sub?: string; remark?: string; }

const finite = (value: unknown) => value === undefined || value === null || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : undefined;

/** BOM 拆解入库：器件去重（name+model 完全相等复用已有 parts）→ 写 parts + project_boms */
export async function importProjectBom(projectId: number, items: BomImportItem[]) {
  const d = await getDb();
  const stats: any = { total: items.length, created: 0, reused: 0, skipped: 0, byModule: {} };
  const undoParts: number[] = [];
  const undoBoms: number[] = [];
  await d.execute('BEGIN');
  try {
  for (const it of items) {
    const name = String(it.name || '').trim();
    const model = String(it.model || '').trim();
    const qty = finite(it.quantity);
    const cost = finite(it.cost);
    if (!name || qty == null || qty <= 0 || cost === undefined || (cost != null && cost < 0)) { stats.skipped++; continue; }
    const matches=await d.select<any[]>('SELECT id FROM parts WHERE name=? AND model=?',[name,model]);
    if(matches.length>1)throw new Error(`${name} / ${model} 存在多个器件，不能自动选一个录入 BOM`);
    const part=matches[0];
    let partId: number;
    if (part) { partId = part.id; stats.reused++; }
    else {
      const r = await d.execute('INSERT INTO parts (main_category, sub_category, category, name, model, cost, specs, projects, remark) VALUES (?,?,?,?,?,?,?,?,?)',
        [it.mainCat || '硬件类', it.sub || '', it.mainCat || '硬件类', name, model, cost ?? 0, '', '', it.remark || '']);
      partId = Number(r.lastInsertId) || 0; stats.created++; undoParts.push(partId);
    }
    const ex = await d.select<any[]>('SELECT id FROM project_boms WHERE project_id=? AND part_id=? AND COALESCE(is_deleted,0)=0', [projectId, partId]);
    if (ex.length) { stats.skipped++; continue; }
    const module = it.module || '未归类';
    const rb = await d.execute('INSERT INTO project_boms (project_id, part_id, module_name, quantity, remark, part_name, part_model, part_cost, price_state, main_category, sub_category) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [projectId, partId, module, qty, it.remark || '', name, model, cost, cost == null ? 'unknown' : 'confirmed', it.mainCat || '硬件类', it.sub || '']);
    undoBoms.push(Number(rb.lastInsertId) || 0);
    stats.byModule[module] = (stats.byModule[module] || 0) + 1;
  }
  await d.execute('COMMIT');
  } catch (error) { await d.execute('ROLLBACK').catch(() => {}); throw error; }
  try { const W = window as any; W.__costhub_undo = { toolId: 'import_bom_to_project', inserts: { parts: undoParts, project_boms: undoBoms } }; } catch { }
  // 隐线规范化（2026-08-27 用户：规范化是被动触发的隐线——导入新器件自动规范，无需用户主动操作；失败静默不阻塞导入）
  try {
    const ids = undoParts.filter((x: any) => Number(x) > 0);
    if (ids.length) {
      const { canonicalizePartBatch } = await import('../canonicalize');
      const parts = await d.select<any[]>('SELECT id, name, model FROM parts WHERE id IN (' + ids.join(',') + ')');
      const st = await canonicalizePartBatch(parts);
      if (st.done > 0) stats.autoCanonical = st.done;
    }
  } catch { }
  return stats;
}

/** 供应商报价入库：按 name+model 匹配已有器件 → part_suppliers（未匹配的返回，提示先入器件库） */
export async function importSupplierQuotes(rows: { name: string; model?: string; supplier: string; price: number; share?: number; remark?: string }[]) {
  const d=await getDb();
  const stats:any={total:rows.length,matched:0,unmatched:0,added:0,unmatchedNames:[]};
  const affected=new Set<number>();
  await d.execute('BEGIN');
  try{
    for(const row of rows){
      const name=String(row.name || '').trim(),model=String(row.model || '').trim(),supplier=String(row.supplier || '').trim();
      const price=finite(row.price),share=finite(row.share);
      if(!name || !supplier || price==null || price<0 || share===undefined || (share!=null && (share<0 || share>100)))throw new Error('供应商报价包含无效名称、价格或份额；未提交');
      const matches=await d.select<any[]>('SELECT id FROM parts WHERE name=? AND model=?',[name,model]);
      if(matches.length>1)throw new Error(`${name} / ${model} 对应多个器件，请先区分规格，不能自动挑一个改价`);
      if(!matches.length){stats.unmatched++;stats.unmatchedNames.push(name);continue;}
      stats.matched++;
      await d.execute('INSERT INTO part_suppliers (part_id,supplier_name,price,share_ratio,is_active,remark) VALUES (?,?,?,?,?,?)',[matches[0].id,supplier,price,share ?? 0,1,row.remark || '']);
      affected.add(Number(matches[0].id));stats.added++;
    }
    const {updatePartWeightedCost}=await import('./parts');
    for(const id of affected)await updatePartWeightedCost(id);
    await d.execute('COMMIT');
  }catch(error){await d.execute('ROLLBACK').catch(()=>{});throw error;}
  return stats;
}

/** User-approved manual rows; original Excel uses the source-bound reviewer. */
export async function importCompetitorBom(competitorId: number, rows: { name: string; model?: string; cost?: number; quantity?: number; module?: string }[]) {
  const d=await getDb();
  if(!(await d.select<any[]>('SELECT id FROM competitors WHERE id=?',[competitorId])).length)throw new Error('竞品不存在');
  if(!Array.isArray(rows) || !rows.length || rows.length>10000)throw new Error('器件清单为空或超过 10000 行');
  const checked=rows.map(r=>{
    const name=String(r.name || '').trim(),cost=finite(r.cost),quantity=finite(r.quantity);
    if(!name || cost===undefined || cost!=null && cost<0 || quantity===undefined || quantity!=null && quantity<=0)throw new Error('器件名称、价格或数量无效；未知请留空');
    return {name,model:String(r.model || '').trim(),cost,quantity,module:String(r.module || '').trim() || '待研发分模块'};
  });
  await d.execute('BEGIN');
  try{
    for(const r of checked)await d.execute('INSERT INTO competitor_boms(competitor_id,part_name,part_model,estimated_cost,quantity,price_state,quantity_state,module_name,module_origin) VALUES(?,?,?,?,?,?,?,?,?)',[competitorId,r.name,r.model,r.cost,r.quantity,r.cost==null?'unknown':'confirmed',r.quantity==null?'unknown':'confirmed',r.module,'人工确认清单']);
    await d.execute('COMMIT');return {total:rows.length,added:checked.length,skipped:0};
  }catch(e){await d.execute('ROLLBACK').catch(()=>{});throw e;}
}

/** 原声批量导入（content+product 去重；来源字段随记录保存） */
export async function importVoiceItems(product: string, contents: string[], meta: { projectId?: number; source?: string; sourcePlatform?: string; sourceProduct?: string; collectedAt?: string } = {}) {
  const d = await getDb();
  const normalizedProduct = String(product || '').trim();
  if (!normalizedProduct) throw new Error('产品名不能为空，无法可靠归属原声');
  await ensureVoiceTables();
  let added = 0, dup = 0;
  const undoIds: number[] = [];
  const existing = new Set((await d.select<{ content: string }[]>('SELECT content FROM voice_item WHERE product = ?', [normalizedProduct])).map(r => String(r.content || '')));
  const inputSeen = new Set<string>();
  await d.execute('BEGIN');
  try {
    for (const c of contents) {
      const content = String(c || '').trim(); if (!content) continue;
      if (existing.has(content) || inputSeen.has(content)) { dup++; continue; }
      const rv = await d.execute('INSERT INTO voice_item (content, source, product, project_id, source_platform, source_product, collected_at) VALUES (?,?,?,?,?,?,?)', [content, meta.source || 'ai_import', normalizedProduct, Number(meta.projectId || 0), meta.sourcePlatform || '', meta.sourceProduct || normalizedProduct, meta.collectedAt || '']);
      undoIds.push(Number(rv.lastInsertId) || 0); inputSeen.add(content); existing.add(content); added++;
    }
    await d.execute('COMMIT');
  } catch (error) { try { await d.execute('ROLLBACK'); } catch { } throw error; }
  try { const W = window as any; W.__costhub_undo = { toolId: 'import_voice_items', inserts: { voice_item: undoIds } }; } catch { }
  return { total: contents.length, added, dup };
}


// ===== 写操作审计（2026-08-19 用户：防止工具乱改数据库——每次 AI 写入留痕可追溯） =====
let auditDb: Awaited<ReturnType<typeof getDb>> | undefined;
let auditReady: Promise<void> | undefined;
async function ensureAuditTable() {
  const db = await getDb();
  if (auditDb !== db) {
    auditDb = db;
    auditReady = (async () => {
      await db.execute(`CREATE TABLE IF NOT EXISTS write_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tool_id TEXT NOT NULL,
      args_summary TEXT DEFAULT '',
      result_summary TEXT DEFAULT '',
      source TEXT DEFAULT 'ai_panel',
      undo_json TEXT DEFAULT '',
      actor TEXT DEFAULT '',
      action_id TEXT DEFAULT '',
      before_json TEXT DEFAULT '',
      after_json TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now','localtime'))
      )`);
      for (const column of [
        "undo_json TEXT DEFAULT ''",
        "actor TEXT DEFAULT ''",
        "action_id TEXT DEFAULT ''",
        "before_json TEXT DEFAULT ''",
        "after_json TEXT DEFAULT ''",
      ]) {
        try { await db.execute(`ALTER TABLE write_audit_logs ADD COLUMN ${column}`); } catch { }
      }
    })().catch(error => { if (auditDb === db) { auditDb = undefined; auditReady = undefined; } throw error; });
  }
  return auditReady;
}
export async function logWriteAudit(toolId: string, argsSummary: string, resultSummary: string, undoJson = '', details: { source?: string; actor?: string; actionId?: string; before?: unknown; after?: unknown } = {}) {
  try {
    await ensureAuditTable();
    await (await getDb()).execute('INSERT INTO write_audit_logs (tool_id, args_summary, result_summary, undo_json, source, actor, action_id, before_json, after_json) VALUES (?,?,?,?,?,?,?,?,?)',
      [toolId, String(argsSummary || '').slice(0, 500), String(resultSummary || '').slice(0, 1000), String(undoJson || '').slice(0, 2000), details.source || 'ai_panel', details.actor || '', details.actionId || '', details.before === undefined ? '' : JSON.stringify(details.before).slice(0, 12000), details.after === undefined ? '' : JSON.stringify(details.after).slice(0, 12000)]);
    return true;
  } catch { return false; }
}
/** 撤销一次 AI 写入：按 undo_json（{表: [id]}）删除对应行，返回删除的条目数 */
export async function undoWriteAudit(_id: number): Promise<number> {
  // Old insert-only undo cannot verify subsequent edits/references. Use a validated database recovery point.
  return -1;
}
export async function getWriteAuditLogs(limit = 20): Promise<any[]> {
  try { await ensureAuditTable(); return (await getDb()).select<any[]>('SELECT * FROM write_audit_logs ORDER BY id DESC LIMIT ?', [limit]); } catch { return []; }
}


// ===== 供应商画像（2026-08-19：每个供应商的价格水平/覆盖/份额——AI 审价参考"这家好不好压价"） =====
export async function getSupplierPriceProfiles(): Promise<any[]> {
  const d = await getDb();
  const rows = await d.select<any[]>(
    "SELECT ps.supplier_name, COUNT(DISTINCT ps.part_id) as part_count, ROUND(AVG(ps.price), 2) as avg_price, SUM(CASE WHEN ps.is_active = 1 THEN 1 ELSE 0 END) as active_count, ROUND(MAX(COALESCE(ps.share_ratio,0)), 1) as max_share FROM part_suppliers ps GROUP BY ps.supplier_name ORDER BY part_count DESC"
  );
  let allAvg = 0;
  try { const r = await d.select<{ c: number }[]>("SELECT AVG(price) as c FROM part_suppliers"); allAvg = Number(r[0]?.c) || 0; } catch { }
  return (rows || []).map((r: any) => ({
    supplier_name: r.supplier_name || "",
    part_count: r.part_count || 0,
    avg_price: Number(r.avg_price) || 0,
    active_count: r.active_count || 0,
    max_share: Number(r.max_share) || 0,
    level: allAvg > 0 ? Math.round(((Number(r.avg_price) || 0) / allAvg - 1) * 100) : 0, // 正=高于均价(贵) 负=低于(便宜)
  }));
}
