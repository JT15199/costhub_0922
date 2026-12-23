import { useEffect, useRef, useState } from 'react';
import { Button, Input, Select, Space, Table } from 'antd';
import { Alert, message } from '../uiFeedback';
import { getCompetitors } from '../db/competitors';
import { getMaterialPriceSeries } from '../db/materialPrices';
import { getSetting } from '../db/settings';
import { saveAnalysisArtifact } from '../db/artifacts';
import GeneratedFileCard, {type GeneratedFileMeta} from './GeneratedFileCard';
import { negotiationOptions, negotiationQuoteDefaults, loadNegotiationPackage, orderNegotiationFacts, negotiationSlides, type NegotiationPackage as Package, type NegotiationSelection, type NegotiationEvidence } from '../negotiationPackage';

export default function NegotiationPackage({ projectId, skuId, evidence }: { projectId: number; skuId?: number; evidence?: NegotiationEvidence }) {
  const [options, setOptions] = useState<Awaited<ReturnType<typeof negotiationOptions>>>(), [selection, setSelection] = useState<NegotiationSelection>({ projectId, skuId, config: '', supplier: '', beforeId: 0, afterId: 0, materialIds: [] });
  const [competitors, setCompetitors] = useState<any[]>([]), [materials, setMaterials] = useState<any[]>([]), [snapshot, setSnapshot] = useState<Package | null>(null);
  const [format, setFormat] = useState<'xlsx' | 'pptx'>('xlsx'), [busy, setBusy] = useState(false), [error, setError] = useState(''), [order, setOrder] = useState<string[]>([]), [note, setNote] = useState('');
  const abort = useRef<AbortController | null>(null), generation = useRef(0);
  const [aiRunning,setAiRunning]=useState(false);
  const [files,setFiles]=useState<GeneratedFileMeta[]>([]);
  useEffect(() => {
    const seq = ++generation.current; setBusy(true); setSnapshot(null); setOptions(undefined); setError(''); setOrder([]); setNote('');setFiles([]);
    void (async () => {
      const value = await negotiationOptions(projectId, skuId), [comps, mats] = await Promise.all([getCompetitors(value.project.category || ''), getMaterialPriceSeries()]);
      if (seq !== generation.current) return;
      const config = value.config;
      const supplier = value.supplier || value.history.find(row => row.configs.includes(config))?.supplierName || '';
      const quotes = value.history.filter(row => row.supplierName === supplier && row.configs.includes(config));
      if (evidence && ('competitorId' in evidence ? !comps.some(row=>row.id===evidence.competitorId) : !mats.some(row=>row.id===evidence.materialId))) throw new Error('所选依据已不存在，请回原记录重新选择');
      setOptions(value); setCompetitors(comps); setMaterials(mats); setSelection({ projectId, skuId, config, supplier, ...negotiationQuoteDefaults(quotes,value.currentBatchId), evidence, competitorId:evidence && 'competitorId' in evidence ? evidence.competitorId : undefined, materialIds:evidence && 'materialId' in evidence ? [evidence.materialId] : [] });
    })().catch(e => { if (seq === generation.current) setError(String(e)); }).finally(() => { if (seq === generation.current) setBusy(false); });
    return () => { generation.current++; abort.current?.abort(); };
  }, [projectId, skuId, evidence]);
  const patch = (next: Partial<NegotiationSelection>) => { abort.current?.abort(); setSelection(prior => ({ ...prior, ...next })); setSnapshot(null); setOrder([]); setError(''); };
  const eligible = (options?.history || []).filter(row => row.supplierName === selection.supplier && row.configs.includes(selection.config));
  const chooseScope = (next: Partial<NegotiationSelection>) => { const value = { ...selection, ...next }, quotes = (options?.history || []).filter(row => row.supplierName === value.supplier && row.configs.includes(value.config)); patch({ ...next,...negotiationQuoteDefaults(quotes,options?.currentBatchId || 0) }); };
  const preview = async () => { setBusy(true); setError(''); try { const fresh = await loadNegotiationPackage(selection); setSnapshot(fresh); setOrder([]); return fresh; } catch (e) { setError(String(e)); return null; } finally { setBusy(false); } };
  const sortedFacts = snapshot ? [...snapshot.facts].sort((a, b) => (order.indexOf(a.id) < 0 ? 100000 : order.indexOf(a.id)) - (order.indexOf(b.id) < 0 ? 100000 : order.indexOf(b.id))) : [];
  return <section className="negotiation-package-workspace" aria-label="谈价材料范围">
    <p>当前 {options?.project.code || projectId} · {options?.skus.find(s => s.id === skuId)?.sku_code || '基础配置'}。选择同一配置、同一供应商的两份报价，预览后生成可编辑文件。</p>
    {selection.evidence && <p>选定依据 · {'module' in selection.evidence ? selection.evidence.module : `${selection.evidence.from} 至 ${selection.evidence.to}`}</p>}
    <Space wrap>
      <label>来源配置 <Select aria-label="谈价配置" disabled value={selection.config || undefined} onChange={config => chooseScope({ config })} style={{ minWidth: 160 }} options={[...new Set(options?.history.flatMap(row => row.configs) || [])].map(value => ({ value, label: value }))} /></label>
      <label>供应商 <Select aria-label="谈价供应商" disabled={busy} value={selection.supplier || undefined} onChange={supplier => chooseScope({ supplier })} style={{ minWidth: 160 }} options={[...new Set((options?.history || []).filter(row => row.configs.includes(selection.config)).map(row => row.supplierName))].map(value => ({ value, label: value }))} /></label>
      {(['beforeId', 'afterId'] as const).map((field, index) => <label key={field}>{index ? '本轮' : '前轮'} <Select aria-label={index ? '谈价本轮报价' : '谈价前轮报价'} disabled={busy} status={error && !selection[field] ? 'error' : undefined} value={selection[field] || undefined} onChange={value => patch({ [field]: value })} style={{ minWidth: 230 }} options={eligible.map(q => ({ value: q.id, label: `#${q.id} · ${q.quotedDate || '日期待补'} · ${q.sourceFileName}` }))} /></label>)}
      <label>竞品依据 <Select aria-label="谈价竞品依据" allowClear disabled={busy} value={selection.competitorId} onChange={competitorId => patch({ competitorId, evidence:selection.evidence && 'competitorId' in selection.evidence ? undefined : selection.evidence })} style={{ minWidth: 200 }} placeholder="按需选择" options={competitors.map(row => ({ value: row.id, label: `${row.brand} ${row.model}` }))} /></label>
      <label>原材依据 <Select aria-label="谈价原材依据" mode="multiple" disabled={busy} value={selection.materialIds} onChange={materialIds => patch({ materialIds, evidence:selection.evidence && 'materialId' in selection.evidence && !materialIds.includes(selection.evidence.materialId) ? undefined : selection.evidence })} style={{ minWidth: 240, maxWidth: '100%' }} placeholder="只导出明确选择的原材" options={materials.map(row => ({ value: row.id, label: `${row.name} · ${row.unit}` }))} /></label>
      <Button loading={busy && !aiRunning} onClick={() => void preview()}>核对并预览</Button>
    </Space>
    {error && <Alert style={{ marginTop: 12 }} role="alert" type="error" showIcon message={error.startsWith('文件已生成')?'文件已生成，成果登记未完成':'材料尚未生成'} description={error} />}
    {snapshot && <>
      <Alert style={{ marginTop: 12 }} type="info" showIcon message={`${snapshot.title} · 本次只导出所选范围`} description="金额、变动及来源由程序读取；原材影响、竞品估值和报价差额不计为实际收益。原行与重复项保留在 Excel。" />
      <div className="cost-package-preview">{snapshot.slides.slice(0, 1).map(slide => <section key={slide.heading}><strong>{slide.heading}</strong><ul>{slide.points.map(point => <li key={point}>{point}</li>)}</ul></section>)}</div>
      <Table size="small" rowKey="id" dataSource={sortedFacts} pagination={{ pageSize: 6 }} columns={[{ title: '主要变化（完整原行见 Excel）', dataIndex: 'text' }]} />
      <details><summary>竞品、原材依据与待核实问题</summary>{snapshot.sheets.find(s => s.name === '竞品与原材依据')?.rows.slice(1).map((row, index) => <p key={index}>{row.join(' · ')}</p>)}<ul>{snapshot.questions.map(row => <li key={row.id}>{row.text}</li>)}</ul></details>
      <label>补充谈价说明（人工填写，原样加入文件）<Input.TextArea aria-label="谈价补充说明" maxLength={4000} rows={2} value={note} disabled={busy} onChange={event => setNote(event.target.value)} /></label>
      <Space wrap className="workflow-sticky-actions">
        <Button disabled={!snapshot.facts.length || busy && !aiRunning} onClick={async () => {
          if (abort.current) { abort.current.abort(); return; }
          const controller = new AbortController(); abort.current = controller; setBusy(true);setAiRunning(true); setError('');
          try { const fresh = await loadNegotiationPackage(selection); if (fresh.fingerprint !== snapshot.fingerprint) { setSnapshot(fresh); setOrder([]); throw new Error('报价或依据已有变化，预览已刷新；请重新核对后整理。'); } const ids = await orderNegotiationFacts(snapshot.facts.slice(0, 12), controller.signal); if (!controller.signal.aborted) setOrder(ids); }
          catch (e) { setError(controller.signal.aborted ? '已取消整理；程序核验预览保留。' : String(e)); }
          finally { if (abort.current === controller) { abort.current = null; setBusy(false);setAiRunning(false); } }
        }}>{!snapshot.facts.length ? '暂无变动，无需 AI 整理' : aiRunning ? '取消整理' : order.length ? '本地 AI 已整理重点，可重新整理' : '本地 AI 整理重点'}</Button>
        <small>只调整前 12 个主要变动的顺序，金额和来源不由模型改写。</small>
        <Select aria-label="谈价文件格式" disabled={busy} value={format} onChange={setFormat} options={[{ value: 'xlsx', label: 'Excel · 完整原行' }, { value: 'pptx', label: 'PPT · 会议讨论' }]} />
        <Button type="primary" disabled={busy} onClick={async () => {
          setBusy(true); setError('');
          try {
            const fresh = await loadNegotiationPackage(selection); if (fresh.fingerprint !== snapshot.fingerprint) { setSnapshot(fresh); setOrder([]); throw new Error('报价或依据已有变化，预览已刷新；请重新核对再生成。'); }
            const { buildWorkbookBase64, buildPptxBase64 } = await import('../aiReport');
            const sheets = [...fresh.sheets, { name: '谈价重点与补充', rows: [['重点顺序', '内容'], ...sortedFacts.map((row, index) => [index + 1, row.text]), ['人工说明', note]] }];
            const slides = [...fresh.slides.filter(slide => !slide.heading.startsWith('主要变动')), ...negotiationSlides('主要变动', sortedFacts.slice(0, 12).map(row => row.text)), ...negotiationSlides('人工补充', note ? [note] : [])];
            const base64 = format === 'xlsx' ? buildWorkbookBase64(sheets) : await buildPptxBase64(fresh.title, slides, `同一配置两轮报价 · ${new Date().toLocaleDateString('zh-CN')}`);
            const fileName = `${fresh.title.replace(/[\\/:*?"<>|]/g, '_').replace(/\.{2,}/g,'_').slice(0,170)}-${Date.now()}.${format}`;
            const {invoke}=await import('@tauri-apps/api/core'),targetDir=(await getSetting('ai_work_folder', '')).trim() || await invoke<string>('get_default_ai_work_folder');
            const savedName = await invoke<string>('save_export_file', { fileName, base64Data: base64, targetDir });
            const file={name:savedName,type:format,dir:targetDir,path:`${targetDir.replace(/[\\/]+$/,'')}\\${savedName}`};setFiles(prior=>[...prior,file]);
            try{await saveAnalysisArtifact({ type: 'phase_cost_package', title: fresh.title, summary: '两轮报价谈价材料 · 不记实际收益', data: { projectId, sheets, slides, generatedFile: file, aiOrder: order }, dataFingerprint: fresh.fingerprint, source: fresh.source });}catch(e){setError(`文件已生成：${savedName}；成果登记失败，可以直接打开下方文件，不必重复生成。${String(e)}`);return;}
            window.dispatchEvent(new Event('costhub-analysis-artifact-saved')); message.success(`已生成 ${savedName}；未发送给供应商`);
          } catch (e) { setError(String(e)); } finally { setBusy(false); }
        }}>生成谈价材料</Button>
      </Space>
      {!!files.length && <section aria-label="谈价交付件"><strong>已生成文件（可打开或定位）</strong>{files.map(file=><GeneratedFileCard key={file.path} file={file} />)}</section>}
    </>}
  </section>;
}
