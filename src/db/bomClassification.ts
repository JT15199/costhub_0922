import { getDb, isDataLocked, logDataChange } from './core';
import { getProjectBOMs, getSkus, getAllSkuDiffs } from './projects';
import { bomImportFingerprint, getSkuBomBasis, getTenderQuoteBatches } from './tender';
import { captureBomOperation, recordBomOperation } from './bomOperations';
import { classificationBasis, classificationPatches, planBomClassification } from '../bomClassification';
import { readQuoteWorkbook, planSkuBom, skuBomFacts, skuImportFingerprint, type QuoteWorkbook, type ReviewLine } from '../quoteImportReview';
import { effectiveSkuBom, calcSkuCost } from '../skuCalc';

export async function supplementBomClassification(input: { projectId: number; skuId?: number; book: QuoteWorkbook; lines: ReviewLine[]; expectedBOM: string; expectedSkus: string; bindings?: Record<string, number> }) {
  if (isDataLocked()) throw new Error('请先登录再补分类');
  if (!input.book?.base64 || input.book.base64.length > 14 * 1024 * 1024 || !Array.isArray(input.lines) || input.lines.length > 10000) throw new Error('分类原稿无效或超过限制');
  const bytes = Uint8Array.from(atob(input.book.base64), ch => ch.charCodeAt(0));
  const source = await readQuoteWorkbook(new File([bytes], input.book.name));
  if (source.hash !== input.book.hash) throw new Error('分类原稿哈希不一致，请重新选择 Excel');
  // 允许用户校正列映射；原始单元格、合并范围必须来自重新读取的文件。
  const book = { ...source, sheets: source.sheets.map(sheet => ({ ...sheet, mapping: input.book.sheets.find(s => s.name === sheet.name)?.mapping || sheet.mapping })) };
  const patches = classificationPatches(book, input.lines);
  if (!patches.length) throw new Error('未找到实际大类、子类或模块；请展开列映射，指定分类列。空格不清除已有分类。');
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('create_database_backup', { description: `仅补分类前 · 项目 #${input.projectId} · ${input.book.name}` });
  const d = await getDb(); await d.execute('BEGIN');
  try {
    const before = await captureBomOperation(input.projectId), base = await getProjectBOMs(input.projectId), skus = await getSkus(input.projectId), diffs = await getAllSkuDiffs(skus.map(s => s.id));
    if (bomImportFingerprint(base) !== input.expectedBOM || skuImportFingerprint(skus, diffs) !== input.expectedSkus) throw new Error('BOM 或 SKU 已变化，请重新读取分类预览；本次未保存');
    const target = input.skuId ? (await getSkuBomBasis(input.projectId, input.skuId)).boms : base;
    const plan = planBomClassification(classificationBasis(target,await getTenderQuoteBatches(input.projectId)), patches, input.bindings);
    if (plan.issues.length) throw new Error(plan.issues.map(row => `${row.sheet} 第 ${row.row} 行「${row.name}」：${row.issue}`).join('\n'));
    if (!plan.changed) { await d.execute('ROLLBACK'); return { changed: 0, operationId: undefined }; }
    const replaceDiffs = async (skuId: number, rows: typeof base) => {
      const planned = planSkuBom(input.skuId ? base : plan.rows, rows);
      await d.execute('DELETE FROM sku_diffs WHERE sku_id=?', [skuId]);
      for (const diff of planned.diffs) await d.execute('INSERT INTO sku_diffs(sku_id,diff_type,module_name,part_name,part_model,new_model,quantity,unit_cost,remark,new_specs,main_category,sub_category) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', [skuId, diff.diff_type, diff.module_name, diff.part_name, diff.part_model, diff.new_model, diff.quantity, diff.unit_cost, diff.remark, diff.new_specs, diff.main_category, diff.sub_category ?? null]);
    };
    if (input.skuId) await replaceDiffs(input.skuId, plan.rows as typeof base);
    else {
      const preserved = skus.filter(s => s.bom_state !== 'planned').map(sku => {
        const check = calcSkuCost(base, diffs[sku.id] || [], 0);
        if (check.issues.length) throw new Error(`SKU「${sku.sku_code}」原差异失效，请先修正 SKU；本次未保存`);
        return { sku, rows: effectiveSkuBom(base, diffs[sku.id] || [], sku) };
      });
      for (const row of plan.changes.filter(row => row.changed)) {
        const current = plan.rows[row.index!];
        let metadata: any = {}; try { metadata = JSON.parse(current.custom_data || '{}'); } catch { /* 保留有效来源 */ }
        await d.execute('UPDATE project_boms SET main_category=?,sub_category=?,module_name=?,custom_data=? WHERE id=? AND project_id=? AND COALESCE(is_deleted,0)=0', [current.main_category || '', current.sub_category || '', current.module_name || '', JSON.stringify({ ...metadata, category_snapshot: true }), current.id, input.projectId]);
      }
      // 基础分类改变时，其他 SKU 保留原完整 BOM，不能悄悄继承成另一种模块划分。
      for (const item of preserved) { await replaceDiffs(item.sku.id, item.rows as typeof base); if (skuBomFacts((await getSkuBomBasis(input.projectId, item.sku.id)).boms) !== skuBomFacts(item.rows)) throw new Error(`${item.sku.sku_code} 保留原 BOM 校验失败，修改已回滚`); }
    }
    const saved = input.skuId ? (await getSkuBomBasis(input.projectId, input.skuId)).boms : await getProjectBOMs(input.projectId);
    if (skuBomFacts(saved) !== skuBomFacts(plan.rows)) throw new Error('分类保存逐项读回不一致，修改已回滚，请保留原稿重试');
    const operationId = await recordBomOperation(before, { projectId: input.projectId, skuId: input.skuId, label: `${book.name} · 仅补分类／模块` });
    if (operationId) await d.execute('INSERT INTO settings(key,value) VALUES(?,?)', [`bom_classification_source:${operationId}`, JSON.stringify({ book, lines: input.lines, bindings: input.bindings || {}, changes: plan.changes.map(change=>({id:change.id,sheet:change.sheet,row:change.row,name:change.name,index:change.index,patch:change.patch,changed:change.changed,before:{main_category:change.before?.main_category,sub_category:change.before?.sub_category,module_name:change.before?.module_name}})) })]);
    await logDataChange({ entityType: 'project', entityId: input.projectId, projectId: input.projectId, fieldKey: 'classification_supplement', fieldLabel: '仅补分类／模块', oldValue: '', newValue: JSON.stringify({ hash: source.hash, file: source.name, changed: plan.changed, operationId }), source: 'excel' });
    if (isDataLocked()) throw new Error('登录状态已变化，本次未保存');
    await d.execute('COMMIT');
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('costhub-project-bom-updated', { detail: { projectId: input.projectId } }));
    return { changed: plan.changed, operationId };
  } catch (error) { await d.execute('ROLLBACK').catch(() => {}); throw error; }
}
