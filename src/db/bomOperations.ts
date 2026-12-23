import { getDb, isDataLocked, localNow, logDataChange } from './core';

type Row = Record<string, any>;
export interface BomOperationState { project: Row; boms: Row[]; skus: Row[]; diffs: Row[]; sources: Row[]; versions: Row[]; dependencies: Record<string, Row[]>; }
export interface BomOperation { id: string; projectId: number; label: string; batchId?: number; skuId?: number; createdAt: string; status: 'saved' | 'reverted'; before: BomOperationState; after: BomOperationState; }
const prefix = 'bom_operation:';
const dependencyTables = ['project_measures', 'negotiation_items', 'tender_decisions', 'project_change_packages', 'project_cost_reviews', 'project_cost_snapshots', 'project_targets'];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const changed = (before: BomOperationState, after: BomOperationState) => ['project', 'boms', 'skus', 'diffs', 'sources'].some(key => !same(before[key as keyof BomOperationState], after[key as keyof BomOperationState]));

// 只捕获本项目的可恢复对象。报价原件、版本内容、器件主档和审计一直留档。
export async function captureBomOperation(projectId: number): Promise<BomOperationState> {
  if (!Number.isSafeInteger(projectId) || projectId <= 0) throw new Error('BOM 操作项目无效');
  const d = await getDb();
  const project = (await d.select<Row[]>('SELECT id,quote_date,base_config FROM projects WHERE id=? AND COALESCE(is_deleted,0)=0', [projectId]))[0];
  if (!project) throw new Error('项目不存在，请重新打开项目');
  const boms = await d.select<Row[]>('SELECT * FROM project_boms WHERE project_id=? AND COALESCE(is_deleted,0)=0 ORDER BY id', [projectId]);
  const skus = await d.select<Row[]>('SELECT * FROM project_skus WHERE project_id=? ORDER BY id', [projectId]);
  const diffs = await d.select<Row[]>('SELECT sd.* FROM sku_diffs sd JOIN project_skus s ON s.id=sd.sku_id WHERE s.project_id=? ORDER BY sd.id', [projectId]);
  const sources = await d.select<Row[]>(`SELECT key,value FROM settings WHERE key=? OR key IN (SELECT 'sku_current_source:'||id FROM project_skus WHERE project_id=?) OR (key LIKE 'sku_project_link:%' AND CASE WHEN json_valid(value) THEN json_extract(value,'$.projectId') END=?) ORDER BY key`, [`project_bid_quote:${projectId}`, projectId, projectId]);
  const versions = await d.select<Row[]>("SELECT id,status FROM project_bom_versions WHERE project_id=? AND status<>'withdrawn' ORDER BY id", [projectId]);
  const dependencies: Record<string, Row[]> = {};
  for (const table of dependencyTables) {
    const columns = await d.select<Row[]>(`PRAGMA table_info(${table})`);
    if (columns.some(c => c.name === 'project_id')) dependencies[table] = await d.select<Row[]>(`SELECT * FROM ${table} WHERE project_id=? ORDER BY id`, [projectId]);
  }
  // SKU 对标的依据保存在 settings；后续新增/修改映射同样阻止倒放。
  dependencies.mappings = await d.select<Row[]>('SELECT key,value FROM settings WHERE key LIKE ? ORDER BY key', [`competitor_module_map:%:${projectId}`]);
  dependencies.materialLinks = await d.select<Row[]>(`SELECT s.key,l.value FROM settings s,json_each(CASE WHEN json_valid(s.value) AND json_type(s.value,'$.links')='array' THEN json_extract(s.value,'$.links') ELSE '[]' END) l WHERE s.key LIKE 'material_price_project_links_v1:%' AND CASE WHEN json_valid(l.value) THEN json_extract(l.value,'$.projectId') END=? ORDER BY s.key,json_extract(l.value,'$.id')`, [projectId]);
  dependencies.parts = await d.select<Row[]>(`SELECT DISTINCT p.id,p.name,p.model,p.specs,p.cost,p.main_category,p.sub_category FROM parts p JOIN project_boms b ON b.part_id=p.id WHERE b.project_id=? AND COALESCE(b.is_deleted,0)=0 ORDER BY p.id`, [projectId]);
  return { project, boms, skus, diffs, sources, versions, dependencies };
}

/** 必须在业务写入的同一事务内调用。 */
export async function recordBomOperation(before: BomOperationState, input: { projectId: number; label: string; batchId?: number; skuId?: number }) {
  const after = await captureBomOperation(input.projectId);
  if (!changed(before, after)) return undefined;
  const operation: BomOperation = { ...input, id: crypto.randomUUID(), createdAt: localNow(), status: 'saved', before, after };
  const d = await getDb(), value = JSON.stringify(operation);
  await d.execute('INSERT INTO settings(key,value) VALUES(?,?)', [prefix + operation.id, value]);
  if ((await d.select<Row[]>('SELECT value FROM settings WHERE key=?', [prefix + operation.id]))[0]?.value !== value) throw new Error('本次导入撤回记录保存失败，修改已回滚');
  await logDataChange({ entityType: 'project', entityId: input.projectId, projectId: input.projectId, fieldKey: 'bom_operation', fieldLabel: input.label, oldValue: '', newValue: JSON.stringify({ operationId: operation.id, batchId: input.batchId, skuId: input.skuId }), source: 'bom_import' });
  return operation.id;
}

export async function getBomOperations(projectId: number, batchId?: number, skuId?: number): Promise<{ id: string; label: string; status: string; createdAt: string; batchId?: number; skuId?: number }[]> {
  const rows = await (await getDb()).select<Row[]>(`SELECT key, json_extract(value,'$.label') AS label, json_extract(value,'$.batchId') AS batchId, json_extract(value,'$.skuId') AS skuId, json_extract(value,'$.status') AS status, json_extract(value,'$.createdAt') AS createdAt FROM settings WHERE key LIKE ? AND CASE WHEN json_valid(value) THEN json_extract(value,'$.projectId') END=? ORDER BY rowid DESC`, [prefix + '%', projectId]);
  return rows.filter(r => (batchId == null || r.batchId === batchId) && (skuId == null || r.skuId === skuId || r.skuId == null)).map(r => ({ id: String(r.key).slice(prefix.length), label: r.label, status: r.status, createdAt: r.createdAt, batchId: r.batchId, skuId: r.skuId }));
}

async function restoreRows(table: 'project_boms' | 'project_skus' | 'sku_diffs', rows: Row[], projectId: number, skuIds: Set<number>) {
  const d = await getDb(), columns = (await d.select<Row[]>(`PRAGMA table_info(${table})`)).map(c => c.name as string);
  for (const row of rows) {
    if (!Number.isSafeInteger(row.id) || row.id <= 0 || (table === 'sku_diffs' ? !skuIds.has(row.sku_id) : row.project_id !== projectId) || Object.keys(row).some(key => !columns.includes(key))) throw new Error('撤回记录范围或字段无效，请使用数据管理中的恢复点');
    const keys = columns.filter(key => key !== 'id' && Object.hasOwn(row, key));
    const exists = (await d.select<Row[]>(`SELECT id FROM ${table} WHERE id=?`, [row.id])).length;
    if (exists) await d.execute(`UPDATE ${table} SET ${keys.map(key => `"${key}"=?`).join(',')} WHERE id=?`, [...keys.map(key => row[key]), row.id]);
    else await d.execute(`INSERT INTO ${table}(id,${keys.map(key => `"${key}"`).join(',')}) VALUES(${[row.id, ...keys].map(() => '?').join(',')})`, [row.id, ...keys.map(key => row[key])]);
  }
}

export async function undoBomOperation(projectId: number, operationId: string) {
  if (isDataLocked()) throw new Error('请先登录再撤回导入');
  if (!/^[a-f0-9-]{36}$/i.test(operationId)) throw new Error('撤回记录标识无效');
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('create_database_backup', { description: `撤回 BOM 导入前 · 项目 #${projectId}` });
  const d = await getDb(); await d.execute('BEGIN');
  try {
    const raw = (await d.select<Row[]>('SELECT value FROM settings WHERE key=?', [prefix + operationId]))[0]?.value;
    if (!raw) throw new Error('未找到该次导入的撤回记录；旧版导入请使用数据管理中的恢复点');
    const op = JSON.parse(raw) as BomOperation;
    if (op.projectId !== projectId || op.id !== operationId || op.status !== 'saved') throw new Error('该次操作不属于当前项目，或已撤回');
    const current = await captureBomOperation(projectId);
    const labels: Record<keyof BomOperationState, string> = { project: '报价日期或基础配置', boms: '基础 BOM', skus: 'SKU 名称、规格或目标', diffs: 'SKU 器件差异', sources: '当前报价或来源', versions: 'BOM 版本', dependencies: '谈价、评审或对标依据' };
    for (const key of Object.keys(labels) as (keyof BomOperationState)[]) if (!same(current[key], op.after[key])) throw new Error(`不能撤回：${labels[key]}在本次导入后又有修改。请先在项目中核对后续记录；本次未改动任何数据。`);
    // 旧 BOM 可能借用器件主档字段；旧行已被替换时也要保护这一依据。
    const oldParts=op.before.dependencies.parts || [];
    for(let offset=0;offset<oldParts.length;offset+=300){const group=oldParts.slice(offset,offset+300),actual=await d.select<Row[]>(`SELECT id,name,model,specs,cost,main_category,sub_category FROM parts WHERE id IN (${group.map(()=>'?').join(',')}) ORDER BY id`,group.map(row=>row.id));if(!same(actual,group))throw new Error('不能撤回：旧 BOM 引用的器件主档已变化。请先核对器件库及原报价，避免恢复后出现不一致金额；本次未改动数据。');}
    const beforeIds = new Set(op.before.boms.map(row => row.id));
    for (const row of op.after.boms) if (!beforeIds.has(row.id)) await d.execute("UPDATE project_boms SET is_deleted=1,deleted_at=?,deleted_by='import_undo' WHERE id=? AND project_id=?", [localNow(), row.id, projectId]);
    const skuIds = new Set(op.before.skus.map(row => row.id));
    await d.execute('DELETE FROM sku_diffs WHERE sku_id IN (SELECT id FROM project_skus WHERE project_id=?)', [projectId]);
    for (const row of op.after.skus) if (!skuIds.has(row.id)) await d.execute('DELETE FROM project_skus WHERE id=? AND project_id=?', [row.id, projectId]);
    await restoreRows('project_boms', op.before.boms, projectId, skuIds);
    await restoreRows('project_skus', op.before.skus, projectId, skuIds);
    await restoreRows('sku_diffs', op.before.diffs, projectId, skuIds);
    for (const row of op.after.sources) await d.execute('DELETE FROM settings WHERE key=?', [row.key]);
    for (const row of op.before.sources) await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', [row.key, row.value]);
    await d.execute('UPDATE projects SET quote_date=?,base_config=? WHERE id=?', [op.before.project.quote_date, op.before.project.base_config, projectId]);
    for (const row of op.after.versions) await d.execute('UPDATE project_bom_versions SET status=? WHERE id=? AND project_id=?', [op.before.versions.find(v => v.id === row.id)?.status || 'withdrawn', row.id, projectId]);
    const restored = await captureBomOperation(projectId);
    if (changed(op.before, restored)) throw new Error('撤回后的 BOM / SKU 逐项读回不一致，撤回已回滚；请查看数据管理恢复点');
    op.status = 'reverted';
    await d.execute('UPDATE settings SET value=? WHERE key=?', [JSON.stringify(op), prefix + operationId]);
    await logDataChange({ entityType: 'project', entityId: projectId, projectId, fieldKey: 'bom_operation_undo', fieldLabel: `撤回 ${op.label}`, oldValue: op.id, newValue: 'reverted', source: 'manual' });
    if (isDataLocked()) throw new Error('登录状态已变化，本次撤回未保存');
    await d.execute('COMMIT');
    if (typeof window !== 'undefined') { window.dispatchEvent(new CustomEvent('costhub-project-bom-updated', { detail: { projectId } })); window.dispatchEvent(new Event('costhub-data-safety-updated')); window.dispatchEvent(new Event('costhub-suppliers-changed')); }
    return { operationId, status: 'reverted' as const, message: '本次 BOM / SKU 修改已撤回；原始报价和审计留档，其他项目保留。' };
  } catch (error) { await d.execute('ROLLBACK').catch(() => {}); throw error; }
}
