import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Select, Space, Table, Tag } from 'antd';
import { Alert, message } from '../uiFeedback';
import { getProjectBOMs, getSkus, getAllSkuDiffs, getSkuBomBasis, getTenderQuoteBatches, bomImportFingerprint, supplementBomClassification } from '../db';
import { classificationBasis, classificationRowLabel, classificationPatches, planBomClassification, CLASSIFICATION_FIELDS,type ClassificationDraft } from '../bomClassification';
import { skuImportFingerprint, type QuoteWorkbook, type ReviewLine } from '../quoteImportReview';
import type { BomRow } from '../skuCalc';
import BomUndoButton from './BomUndoButton';

export default function BomClassificationReview({ projectId, skuId, book, lines, onSaved,onSavingChange,onCompleted,draft,onDraftChange }: { projectId: number; skuId?: number; book: QuoteWorkbook; lines: ReviewLine[]; onSaved: () => void | Promise<void>;onSavingChange?:(saving:boolean)=>void;onCompleted?:()=>void|Promise<void>;draft?:ClassificationDraft;onDraftChange?:(draft:ClassificationDraft)=>void }) {
  const [targetId, setTargetId] = useState(draft?.skuId ?? skuId ?? 0), [config, setConfig] = useState(draft?.config ?? lines.find(row => row.included)?.config ?? '');
  const initialDraft=useRef(draft);
  const [skus, setSkus] = useState<any[]>([]), [boms, setBoms] = useState<BomRow[]>([]), [basis, setBasis] = useState({ bom: '', skus: '',targetId:-1 }), [bindings, setBindings] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [receipt, setReceipt] = useState('');
  const [revision,setRevision]=useState(0);
  useEffect(() => {
    let active = true; setBusy(true);onSavingChange?.(true); setError(''); setBindings({}); setBoms([]); setBasis({ bom: '', skus: '',targetId:-1 });
    void (async () => {
      const [base,allSkus,quotes]=await Promise.all([getProjectBOMs(projectId),getSkus(projectId),getTenderQuoteBatches(projectId)]), diffs = await getAllSkuDiffs(allSkus.map(s => s.id));
      if(active)setSkus(allSkus);
      const rows = targetId ? (await getSkuBomBasis(projectId, targetId)).boms : base;
      if (active) { const next={ bom: bomImportFingerprint(base), skus: skuImportFingerprint(allSkus, diffs),targetId },saved=initialDraft.current;initialDraft.current=undefined;setBoms(classificationBasis(rows,quotes)); setBasis(next);if(saved?.skuId===targetId){if(saved.bom===next.bom && saved.skus===next.skus)setBindings(saved.bindings);else setError('当前 BOM 或 SKU 已变化，已保留分类草稿并清除旧行对应；请重新核对上表。');} }
    })().catch(e => { if (active) setError(String(e)); }).finally(() => { if (active){setBusy(false);onSavingChange?.(false);} });
    return () => { active = false; };
  }, [projectId, targetId, revision,onSavingChange]);
  useEffect(()=>{if(basis.bom && basis.targetId===targetId)onDraftChange?.({skuId:targetId,config,bindings,bom:basis.bom,skus:basis.skus});},[targetId,config,bindings,basis,onDraftChange]);
  const scope = useMemo(() => lines.filter(row => row.included && row.config === config), [lines, config]);
  const basisReady=!!basis.bom && basis.targetId===targetId;
  let plan: ReturnType<typeof planBomClassification> | null = null, planError = '';
  if(basisReady)try { plan = planBomClassification(boms, classificationPatches(book, scope), bindings); } catch (e) { planError = String(e); }
  return <section className="bom-classification-review" aria-label="仅补分类预览" data-quote-step="classification" aria-busy={busy}>
    <Alert type="info" showIcon message="仅补大类、子类和模块；价格、数量、正式报价、其他 SKU 的完整 BOM 保留" description="空格不清空分类。按原行来源或唯一名称、型号、规格对应；同料多行分别保留，有歧义请在下表选择原行。" />
    <Space wrap style={{ margin: '12px 0' }}>
      <label>目标配置 <Select aria-label="补分类目标" disabled={busy} placeholder={busy?'正在读取配置…':'请选择配置'} value={targetId && !skus.some(s=>s.id===targetId)?undefined:targetId} onChange={setTargetId} style={{ minWidth: 190 }} options={[{ value: 0, label: '基础配置' }, ...skus.map(s => ({ value: s.id, label: `${s.sku_code} · ${s.sku_name || ''}` }))]} /></label>
      <label>来源配置 <Select aria-label="补分类来源配置" disabled={busy} value={config} onChange={value => { setConfig(value); setBindings({}); }} options={[...new Set(lines.filter(row => row.included).map(row => row.config || ''))].map(value => ({ value, label: value || '默认配置' }))} style={{ minWidth: 180 }} /></label>
      <span role="status">{!basisReady?busy?'正在读取当前配置…':'当前配置尚未读取成功':`当前 ${boms.length} 行 · 本次 ${plan?.changed || 0} 行分类变化`}</span>
    </Space>
    {(error || planError) && <Alert type="error" role="alert" showIcon message={receipt?'分类已保存，请重新读取页面':'本次尚未保存'} description={error || planError} />}
    <Table aria-label="分类对应与变化" size="small" rowKey="id" loading={busy} scroll={{ x: 780 }} rowClassName={row => row.issue ? 'costhub-row-error' : ''} dataSource={plan?.changes || []} pagination={{ pageSize: 10 }} columns={[
      { title: '原表', render: (_, row) => `${row.sheet} · ${row.row} 行` }, { title: '器件', dataIndex: 'name' },
      { title: '对应当前 BOM', width: 250, render: (_, row) => <><Select disabled={busy} aria-label={`${row.id} 对应原行`} status={row.issue ? 'error' : undefined} value={row.index ?? undefined} placeholder="选择对应原行" style={{ width: '100%' }} onChange={value => setBindings(prior => ({ ...prior, [row.id]: value }))} options={row.candidates.map(index => ({ value: index, label: classificationRowLabel(boms[index],index),title:boms[index]._classificationSource?.sourceFileName }))} />{row.issue && <small className="costhub-field-help">{row.issue}</small>}</> },
      { title: '只改变以下分类', render: (_, row) => Object.entries(row.patch).map(([field, value]) => <div key={field}>{CLASSIFICATION_FIELDS[field as keyof typeof CLASSIFICATION_FIELDS]}：{String(row.before?.[field] || '空')} → {value}</div>) },
      { title: '核对', render: (_, row) => <Tag color={row.issue ? 'error' : row.changed ? 'blue' : 'default'}>{row.issue ? '待对应' : row.changed ? '将更新' : '一致'}</Tag> },
    ]} locale={{ emptyText: !basisReady?busy?'正在读取当前 BOM…':'请核对上方读取提示，再重新选择配置。':'没有读取到实际分类列；可切回完整报价，展开原表／列映射后再试。' }} />
    <Space wrap className="workflow-sticky-actions"><Button type="primary" loading={busy} disabled={!basisReady || !!receipt} onClick={async () => {
      if (!plan?.changes.length || plan.issues.length || planError) { setError(planError || (plan?.issues.length ? '请处理上表标红的对应行。' : '请映射实际分类列；空格与模型建议不会自动补入。')); return; }
      setBusy(true); setError('');onSavingChange?.(true);
      try { const result = await supplementBomClassification({ projectId, skuId: targetId || undefined, book, lines: scope, expectedBOM: basis.bom, expectedSkus: basis.skus, bindings }); setReceipt(result.operationId || 'unchanged'); message.success(`已补充 ${result.changed} 行分类；价格和数量保留`);try{await onSaved();await onCompleted?.();}catch(e){setError(`分类已保存，页面刷新或草稿收尾未完成，请重新打开项目；不需要重复导入。${String(e)}`);} } catch (e) { setError(String(e)); } finally { setBusy(false);onSavingChange?.(false); }
    }}>{receipt ? '分类已保存' : '确认分类变化，保存一次'}</Button><BomUndoButton projectId={projectId} skuId={targetId || undefined} onUndone={async()=>{setReceipt('');setRevision(value=>value+1);await onSaved();}} /></Space>
  </section>;
}
