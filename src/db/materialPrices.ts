import { invoke } from '@tauri-apps/api/core';
import { getDb, isDataLocked, logDataChange } from './core';
import { getSetting } from './settings';
import { getProject, getProjects, getProjectBOMs, getSkus, getSkuDiffs, getAllSkus, getAllSkuDiffs } from './projects';
import { buildSkuBom, calcSkuCost, effectiveSkuBom } from '../skuCalc';
import { materialClue, monthlyMove } from '../materialProjectImpact';
import { sumBomCostStrict } from '../ai/contracts';
import { materialProjectImpact, materialScopeFingerprint, materialBomKey, validateMaterialLink, type MaterialProjectLink, type MaterialScope } from '../materialProjectImpact';
import { readQuoteWorkbook } from '../quoteImportReview';
import { priceSeriesKey, reviewedPrices, type PriceDraft, type MaterialPriceSeries, type MaterialPricePoint } from '../materialPrices';

export async function getMaterialPriceSeries(): Promise<(MaterialPriceSeries & { point_count: number })[]> {
  return (await getDb()).select(`SELECT s.*,COUNT(DISTINCT p.period) AS point_count FROM material_price_series s LEFT JOIN material_price_points p ON p.series_id=s.id AND p.import_id IN(SELECT id FROM material_price_imports WHERE status='active') GROUP BY s.id ORDER BY s.pinned DESC,s.name,s.id`);
}
export async function getMaterialPricePoints(seriesId: number, limit = 0): Promise<MaterialPricePoint[]> {
  if (!Number.isSafeInteger(seriesId) || seriesId <= 0 || !Number.isSafeInteger(limit) || limit < 0 || limit > 50000) throw new Error('原材或条数参数无效');
  const rows = await (await getDb()).select<MaterialPricePoint[]>(`SELECT p.*,i.source_file_name FROM material_price_points p JOIN material_price_imports i ON i.id=p.import_id AND i.status='active' WHERE p.series_id=? AND NOT EXISTS(SELECT 1 FROM material_price_points newer JOIN material_price_imports ni ON ni.id=newer.import_id AND ni.status='active' WHERE newer.series_id=p.series_id AND newer.period=p.period AND newer.id>p.id) ORDER BY p.period DESC${limit ? ' LIMIT ?' : ''}`, limit ? [seriesId, limit] : [seriesId]);
  return rows.reverse();
}
const revision = async () => JSON.stringify(await (await getDb()).select('SELECT id,status FROM material_price_imports ORDER BY id'));

export type MaterialCandidate = {
  projectId:number; skuId:number|null; label:string; part:string; bomKey:string; quoteMonth:string;
  reason:string; duplicate:boolean;
};

/** One pass over effective configurations for all moving series. Never write inferred links. */
export async function getMaterialCandidates(series:MaterialPriceSeries[], projects?:Awaited<ReturnType<typeof getProjects>>) {
  const found = new Map(series.map(s=>[s.id, [] as MaterialCandidate[]]));
  if (!series.length) return found;
  const skus = await getAllSkus(), diffs = await getAllSkuDiffs(skus.map(s=>s.id));
  for (const project of projects ?? await getProjects()) {
    if (['已归档','已取消','已停产','archived','cancelled'].includes(project.status)) continue;
    const base = await getProjectBOMs(project.id);
    for (const sku of [null,...skus.filter(s=>s.project_id===project.id)]) {
      const changes = sku ? diffs[sku.id] || [] : [];
      if (sku && (sku.bom_state==='planned' || buildSkuBom(base,changes,sku).issues.length)) continue;
      const rows = sku ? effectiveSkuBom(base,changes,sku) : base;
      const counts = new Map<string,number>();
      for (const row of rows) {
        const key = materialBomKey(row);
        counts.set(key,(counts.get(key)||0)+1);
      }
      const config = sku || project;
      const quoteMonth = String(config.current_quote?.date || config.quote_date || '').slice(0,7);
      for (const row of rows) {
        const bomKey = materialBomKey(row);
        for (const s of series) {
          const reason = materialClue(s.name,row);
          if (!reason) continue;
          const list = found.get(s.id)!;
          const duplicate = counts.get(bomKey)! > 1;
          if (duplicate && list.some(c=>c.projectId===project.id && c.skuId===(sku?.id ?? null) && c.bomKey===bomKey)) continue;
          list.push({projectId:project.id, skuId:sku?.id ?? null, bomKey, duplicate, quoteMonth, reason,
            label:[project.code,sku?.sku_code || '基础配置',row.module_name,config.current_quote?.supplier || config.supplier_name].filter(Boolean).join(' · '),
            part:[row.part_name,row.part_model].filter(Boolean).join(' ')});
        }
      }
    }
  }
  return found;
}

export async function getMonthlyMaterialAlerts(series:MaterialPriceSeries[], today?:string) {
  const monthly = series.filter(s=>s.frequency==='month');
  if (!monthly.length) return [];
  // 先取各月最后生效的修订，再按月份取最近四期。未关注的月报也能触发提示。
  const rows = await (await getDb()).select<Pick<MaterialPricePoint,'series_id'|'period'|'price'>[]>(`
    WITH active AS (
      SELECT p.series_id,p.period,p.price,ROW_NUMBER() OVER(PARTITION BY p.series_id,p.period ORDER BY p.id DESC) AS revision
      FROM material_price_points p JOIN material_price_imports i ON i.id=p.import_id AND i.status='active'
      JOIN material_price_series s ON s.id=p.series_id AND s.frequency='month'
    ), latest AS (
      SELECT *,ROW_NUMBER() OVER(PARTITION BY series_id ORDER BY period DESC) AS recency FROM active WHERE revision=1
    ) SELECT series_id,period,price FROM latest WHERE recency<=4 ORDER BY period`);
  const moves = monthly.flatMap(s=>{
    const move=monthlyMove(rows.filter(p=>p.series_id===s.id),today);
    return move ? [{series:s,...move}] : [];
  });
  const candidates = await getMaterialCandidates(moves.map(m=>m.series));
  const alerts = [];
  for (const move of moves) {
    const id = move.series.id;
    const confirmed = await getSetting(linkSetting(id)) ? (await getMaterialProjectImpacts(id)).items : [];
    const labels = confirmed.filter(i=>!i.gaps.length && i.change!=null && i.change*move.change>0)
      .map(i=>[i.project?.code,i.project?.skuCode,i.scopeLabel].filter(Boolean).join(' · '));
    const possible = candidates.get(id)!.filter(c=>!c.duplicate && (!c.quoteMonth || c.quoteMonth<move.to)
      && !confirmed.some(i=>i.link.projectId===c.projectId && i.link.skuId===c.skuId && i.link.bomKey===c.bomKey));
    if (labels.length || possible.length) alerts.push({...move, confirmed:!!labels.length,
      example:labels[0] || possible[0].label+' · '+possible[0].part, count:labels.length+possible.length});
  }
  return alerts.sort((a,b)=>a.change-b.change);
}
export async function previewMaterialPriceImport(draft: PriceDraft) {
  const started = await revision(), selected = reviewedPrices(draft), existing = await getMaterialPriceSeries(), old = new Map<string, number | null>(), history: Record<string, Pick<MaterialPricePoint, 'period' | 'price'>[]> = {};
  for (const key of new Set(selected.map(item => priceSeriesKey(item.meta)))) {
    const series = existing.find(series => priceSeriesKey(series) === key);
    if (series) { history[key] = (await getMaterialPricePoints(series.id)).map(({ period, price }) => ({ period, price })); for (const point of history[key]) old.set(`${key}|${point.period}`, point.price); }
  }
  const facts = selected.map(item => ({ ...item, oldPrice: old.get(item.identity), state: !old.has(item.identity) ? 'new' : old.get(item.identity) === item.row.price ? 'same' : item.row.price == null ? 'blank' : 'conflict' }));
  const fingerprint = JSON.stringify(selected.map(item => [item.identity, item.row.price, item.row.source_sheet, item.row.source_row, item.row.source_column]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
  if (await revision() !== started) throw new Error('历史价格正在变化，请重新检查预览');
  const covered = new Set(selected.map(item => item.identity));
  return { revision: started, fingerprint, facts, history, historyRetained: [...old.keys()].filter(key => !covered.has(key)).length, added: facts.filter(item => item.state === 'new').length, same: facts.filter(item => item.state === 'same').length, blanks: facts.filter(item => item.state === 'blank').length, conflicts: facts.filter(item => item.state === 'conflict').length };
}
export type PriceImportPreview = Awaited<ReturnType<typeof previewMaterialPriceImport>>;
export const materialPriceImportWrites = (preview: PriceImportPreview, replaceConflicts: boolean) => preview.facts.filter(item => item.state === 'new' || (replaceConflicts && item.state === 'conflict'));

/** Human review only. Original source and append-only price revisions share one transaction. */
export async function importMaterialPrices(draft: PriceDraft, preview: PriceImportPreview, replaceConflicts: boolean, confirmed: boolean, aiActionId?: string) {
  if (!confirmed || isDataLocked()) throw new Error('请先登录并核对日期、规格、单位、币种、口径及疑点');
  if (draft.workbook.base64.length > 14 * 1024 * 1024) throw new Error('原稿超过允许大小');
  const bytes = Uint8Array.from(atob(draft.workbook.base64), character => character.charCodeAt(0));
  const source = await readQuoteWorkbook(new File([bytes], draft.workbook.name));
  if (source.hash !== draft.workbook.hash) throw new Error('原稿字节校验失败，请重新选择文件');
  const checked = reviewedPrices(draft), sourceKeys = new Set<string>();
  for (const { row } of checked) {
    const sheet = source.sheets.find(sheet => sheet.name === row.source_sheet);
    const sourceKey = `${row.source_sheet}:${row.source_row}:${row.source_column}`;
    if (!sheet || !Number.isInteger(row.source_row) || row.source_row < 1 || row.source_row > sheet.rows.length || !Number.isInteger(row.source_column) || row.source_column < 0 || row.source_column >= (sheet.rows[row.source_row - 1]?.length || 0) || sourceKeys.has(sourceKey)) throw new Error('原稿行列关联无效或重复');
    sourceKeys.add(sourceKey);
  }
  const fresh = await previewMaterialPriceImport(draft);
  if (fresh.revision !== preview.revision || fresh.fingerprint !== preview.fingerprint) throw new Error('审核内容或历史价格已变化，请重新检查预览');
  const writes = materialPriceImportWrites(fresh, replaceConflicts);
  if (!writes.length) throw new Error('没有新价格；相同记录会复用，空白保留历史；更新异价请采用最新版本模式');
  const d = await getDb();
  await invoke('create_database_backup', { description: `公司原材走势导入前 · ${source.name}`, aiActionId });
  await d.execute('BEGIN IMMEDIATE');
  try {
    if(isDataLocked())throw new Error('登录状态已变化，尚未导入');
    if (await revision() !== fresh.revision) throw new Error('历史价格已变化，请重新检查预览');
    const batch = await d.execute('INSERT INTO material_price_imports(source_file_name,source_file_hash,source_file_base64,review_json) VALUES(?,?,?,?)', [source.name, source.hash, source.base64, JSON.stringify({ mappings: draft.mappings, regions:draft.regions,series: draft.series, rows: draft.rows, fingerprint: fresh.fingerprint, replaceConflicts, added: fresh.added, changed: replaceConflicts ? fresh.conflicts : 0, kept: fresh.same + fresh.blanks + (replaceConflicts ? 0 : fresh.conflicts), historyRetained: fresh.historyRetained })]);
    const ids = new Map<string, number>();
    for (const item of writes) {
      const key = priceSeriesKey(item.meta);
      if (ids.has(key)) continue;
      const meta = item.meta, values = [meta.name.trim(), meta.spec.trim(), meta.unit.trim(), meta.currency.trim().toUpperCase(), meta.basis.trim(), meta.frequency];
      await d.execute('INSERT OR IGNORE INTO material_price_series(name,spec,unit,currency,basis,frequency) VALUES(?,?,?,?,?,?)', values);
      ids.set(key, Number((await d.select<{ id: number }[]>('SELECT id FROM material_price_series WHERE name=? AND spec=? AND unit=? AND currency=? AND basis=? AND frequency=?', values))[0].id));
    }
    for (let offset = 0; offset < writes.length; offset += 100) {
      const chunk = writes.slice(offset, offset + 100);
      await d.execute(`INSERT INTO material_price_points(series_id,period,price,import_id,source_sheet,source_row,source_column) VALUES ${chunk.map(() => '(?,?,?,?,?,?,?)').join(',')}`, chunk.flatMap(({ row, meta }) => [ids.get(priceSeriesKey(meta)), row.period, row.price, batch.lastInsertId, row.source_sheet, row.source_row, row.source_column]));
    }
    const actual=await d.select<any[]>('SELECT p.*,s.name,s.spec,s.unit,s.currency,s.basis,s.frequency FROM material_price_points p JOIN material_price_series s ON s.id=p.series_id WHERE p.import_id=?',[batch.lastInsertId]);
    const bySource=new Map(actual.map(a=>[JSON.stringify([a.source_sheet,a.source_row,a.source_column]),a]));
    if(actual.length!==writes.length || writes.some(({row,meta})=>{const a=bySource.get(JSON.stringify([row.source_sheet,row.source_row,row.source_column]));return !a || a.period!==row.period || a.price!==row.price || priceSeriesKey(a)!==priceSeriesKey(meta);}))throw new Error('原材价格保存读回与审核不一致，本次已回滚。请保留原稿核对，不要按异常读回值改价');
    await logDataChange({entityType:'material_price_import',entityId:Number(batch.lastInsertId),fieldKey:'price_observations',fieldLabel:'公司原材走势审核导入',oldValue:JSON.stringify(fresh.facts.map(f=>({identity:f.identity,price:f.oldPrice}))),newValue:JSON.stringify(writes.map(({row,meta})=>({meta,period:row.period,price:row.price,sheet:row.source_sheet,row:row.source_row,column:row.source_column}))),source:'material_price_review'});
    if(isDataLocked())throw new Error('登录状态已变化，尚未导入');
    await d.execute('COMMIT');
    window.dispatchEvent(new Event('costhub-material-prices-updated'));
    return { id: batch.lastInsertId, seriesIds: Object.fromEntries(ids), added: fresh.added, changed: replaceConflicts ? fresh.conflicts : 0, kept: fresh.same + fresh.blanks + (replaceConflicts ? 0 : fresh.conflicts) };
  } catch (error) { await d.execute('ROLLBACK').catch(() => undefined); throw error; }
}
export async function pinMaterialPriceSeries(id: number, pinned: boolean) {
  if (isDataLocked()) throw new Error('请先登录');
  const d = await getDb();
  const result = await d.execute('UPDATE material_price_series SET pinned=? WHERE id=? AND (?=0 OR pinned=1 OR (SELECT COUNT(*) FROM material_price_series WHERE pinned=1)<3)', [pinned ? 1 : 0, id, pinned ? 1 : 0]);
  if (!result.rowsAffected) throw new Error('工作台最多关注 3 项；请先取消一项');
  window.dispatchEvent(new Event('costhub-material-prices-updated'));
}
export async function getMaterialPriceImports() {
  return (await getDb()).select<{ id: number; source_file_name: string; created_at: string; status: string; points: number }[]>('SELECT i.id,i.source_file_name,i.created_at,i.status,COUNT(p.id) AS points FROM material_price_imports i LEFT JOIN material_price_points p ON p.import_id=i.id GROUP BY i.id ORDER BY i.id DESC');
}
export async function getMaterialPriceImportState(hash:string){
  if(typeof hash!=='string' || !hash || hash.length>128)throw new Error('原稿哈希无效');
  return (await (await getDb()).select<{id:number;status:string;points:number}[]>('SELECT i.id,i.status,COUNT(p.id) AS points FROM material_price_imports i LEFT JOIN material_price_points p ON p.import_id=i.id WHERE i.source_file_hash=? GROUP BY i.id ORDER BY i.id DESC LIMIT 1',[hash]))[0];
}
export async function getMaterialPriceSource(id: number) {
  const result = (await (await getDb()).select<{ source_file_name: string; source_file_hash: string; source_file_base64: string; review_json: string }[]>('SELECT source_file_name,source_file_hash,source_file_base64,review_json FROM material_price_imports WHERE id=?', [id]))[0];
  if (!result) throw new Error('原稿不存在');
  return result;
}
export async function withdrawMaterialPriceImport(id: number) {
  if (isDataLocked()) throw new Error('请先登录');
  await invoke('create_database_backup', { description: `撤回原材走势导入前 · #${id}` });
  const result = await (await getDb()).execute("UPDATE material_price_imports SET status='withdrawn' WHERE id=? AND status='active'", [id]);
  if (!result.rowsAffected) throw new Error('该批次不存在或已经撤回');
  window.dispatchEvent(new Event('costhub-material-prices-updated'));
}

const linkSetting = (seriesId: number) => {
  if (!Number.isSafeInteger(seriesId) || seriesId < 1) throw new Error('原材序列参数无效');
  return `material_price_project_links_v1:${seriesId}`;
};
export async function getMaterialProjectLinks(seriesId: number) {
  const value = await getSetting(linkSetting(seriesId));
  if (!value) return { value, links: [] as MaterialProjectLink[] };
  const record = JSON.parse(value), series = (await getMaterialPriceSeries()).find(item => item.id === seriesId);
  if (!series || record.version !== 1 || !Array.isArray(record.links) || record.links.length > 500) throw new Error('关联记录无法读取，请核对数据恢复点');
  record.links.forEach((link: MaterialProjectLink) => validateMaterialLink(link, series));
  if (new Set(record.links.map((link: MaterialProjectLink) => link.id)).size !== record.links.length) throw new Error('关联记录存在重复标识');
  return { value, links: record.links as MaterialProjectLink[] };
}
export async function getMaterialProjectScope(projectId: number, skuId: number | null = null): Promise<MaterialScope | null> {
  if (!Number.isSafeInteger(projectId) || projectId < 1 || (skuId != null && (!Number.isSafeInteger(skuId) || skuId < 1))) throw new Error('项目 / SKU 参数无效');
  const project = await getProject(projectId);
  if (!project) return null;
  let rows = await getProjectBOMs(projectId), skuCode = '', skuSpec = '', quoteDate = project.quote_date || '';
  if (skuId != null) {
    const sku = (await getSkus(projectId)).find(sku => sku.id === skuId);
    if (!sku) return null;
    const diffs = await getSkuDiffs(skuId), check = calcSkuCost(rows, diffs, sumBomCostStrict(rows).total,sku);
    if (!check.planned && check.issues.length) throw new Error(check.issues.join('；'));
    rows = effectiveSkuBom(rows, diffs,sku); skuCode = sku.sku_code; skuSpec = sku.spec_desc || ''; quoteDate = sku.quote_date || '';
  }
  const latestVersion = await (await getDb()).select<{ id: number }[]>('SELECT id FROM project_bom_versions WHERE project_id=? ORDER BY id DESC LIMIT 1', [projectId]);
  const quoteRevision = JSON.stringify([latestVersion[0]?.id || null, project.category, project.category_specs, project.specs, project.base_config, skuSpec, ...(project.category === '显示器' ? [project.screen_size, project.resolution, project.refresh_rate, project.panel_type] : [])]);
  return { projectId, code: project.code, name: project.name, category: project.category || '', skuId, skuCode, quoteDate, quoteRevision, rows, platformFee: Number(project.platform_fee_rate) || 0 };
}
export async function getMaterialProjectImpacts(seriesId: number) {
  const [record, series, points] = await Promise.all([getMaterialProjectLinks(seriesId), getMaterialPriceSeries(), getMaterialPricePoints(seriesId)]);
  const current = series.find(item => item.id === seriesId);
  if (!current) throw new Error('原材序列不存在');
  const scopes = new Map<string, Promise<MaterialScope | null>>();
  const items = await Promise.all(record.links.map(async link => {
    const key = `${link.projectId}:${link.skuId}`;
    if (!scopes.has(key)) scopes.set(key, getMaterialProjectScope(link.projectId, link.skuId));
    const scope = await scopes.get(key)!;
    return { link, project: scope ? { id: scope.projectId, code: scope.code, name: scope.name, category: scope.category, skuId: scope.skuId, skuCode: scope.skuCode, quoteDate: scope.quoteDate } : null,
      scopeLabel: link.bomKey == null ? '整机' : scope?.rows.find(row => materialBomKey(row) === link.bomKey)?.part_name as string || '关键物料待核对',
      ...materialProjectImpact(link, current, points, scope) };
  }));
  return { ...record, items };
}
export async function saveMaterialProjectLink(seriesId: number, input: MaterialProjectLink, expectedValue: string, confirmed: boolean, aiActionId?: string) {
  if (!confirmed || isDataLocked()) throw new Error('请先登录并确认本次关联及测算依据');
  const key = linkSetting(seriesId), d = await getDb();
  const check = async () => {
    const [record, series, points, scope] = await Promise.all([getMaterialProjectLinks(seriesId), getMaterialPriceSeries(), getMaterialPricePoints(seriesId), getMaterialProjectScope(input.projectId, input.skuId)]);
    const current = series.find(item => item.id === seriesId);
    if (!current || !scope) throw new Error('原材、项目或 SKU 已不存在');
    validateMaterialLink(input, current);
    if (record.value !== expectedValue) throw new Error('关联已被修改，请刷新后重新审核');
    const point = points.find(point => point.period === input.baselinePeriod);
    if (!point || point.id !== input.baselinePointId || point.price !== input.baselinePrice || materialScopeFingerprint(scope, input.bomKey) !== input.scopeFingerprint) throw new Error('参照原价或项目报价 / BOM 已变化，请重新审核');
    if (input.bomKey != null && scope.rows.filter(row => materialBomKey(row) === input.bomKey).length !== 1) throw new Error('请选择唯一的关键物料，不凭重复行猜关联');
    if (record.links.some(link => link.id !== input.id && link.projectId === input.projectId && link.skuId === input.skuId && link.bomKey === input.bomKey)) throw new Error('该范围已有关联，请编辑现有记录');
    if (record.links.length >= 500 && !record.links.some(link => link.id === input.id)) throw new Error('单项原材最多关联 500 个范围');
    return record;
  };
  await check();
  await invoke('create_database_backup', { description: '原材项目关联保存前', aiActionId });
  await d.execute('BEGIN');
  try {
    if (isDataLocked()) throw new Error('登录状态已变化，未保存');
    const record = await check(), prior = record.links.find(link => link.id === input.id);
    const link = { ...input, confirmedAt: new Date().toISOString() }, links = prior ? record.links.map(item => item.id === input.id ? link : item) : [...record.links, link];
    await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', [key, JSON.stringify({ version: 1, links })]);
    await logDataChange({ entityType: 'project', entityId: input.projectId, projectId: input.projectId, fieldKey: `material_link:${input.id}`, fieldLabel: '关键原材关联及测算依据', oldValue: prior ? JSON.stringify(prior) : '', newValue: JSON.stringify(link), source: 'material_price_link' });
    await d.execute('COMMIT');
    window.dispatchEvent(new Event('costhub-material-prices-updated')); window.dispatchEvent(new Event('costhub-data-safety-updated'));
  } catch (error) { await d.execute('ROLLBACK').catch(() => undefined); throw error; }
}
export async function removeMaterialProjectLink(seriesId: number, id: string, expectedValue: string, aiActionId?: string) {
  if (isDataLocked()) throw new Error('请先登录');
  const record = await getMaterialProjectLinks(seriesId), prior = record.links.find(link => link.id === id);
  if (!prior || record.value !== expectedValue) throw new Error('关联已变化，请刷新');
  await invoke('create_database_backup', { description: '解除原材项目关联前', aiActionId });
  const d = await getDb();
  await d.execute('BEGIN');
  try {
    if (isDataLocked() || (await getSetting(linkSetting(seriesId))) !== expectedValue) throw new Error('登录或关联已变化，未解除关联');
    await d.execute('UPDATE settings SET value=? WHERE key=?', [JSON.stringify({ version: 1, links: record.links.filter(link => link.id !== id) }), linkSetting(seriesId)]);
    await logDataChange({ entityType: 'project', entityId: prior.projectId, projectId: prior.projectId, fieldKey: `material_link:${id}`, fieldLabel: '关键原材关联及测算依据', oldValue: JSON.stringify(prior), newValue: '', source: 'material_price_link' });
    await d.execute('COMMIT');
    window.dispatchEvent(new Event('costhub-material-prices-updated')); window.dispatchEvent(new Event('costhub-data-safety-updated'));
  } catch (error) { await d.execute('ROLLBACK').catch(() => undefined); throw error; }
}
