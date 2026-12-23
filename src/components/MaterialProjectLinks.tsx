import { openNegotiationEvidence } from '../negotiationPackage';
import { Alert, message } from '../uiFeedback';
import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Empty, Input, InputNumber, Modal, Popconfirm, Select, Spin } from 'antd';
import { ArrowRightOutlined, LinkOutlined, PlusOutlined } from '@ant-design/icons';
import { getProjects, getSkus } from '../db/projects';
import { getMaterialCandidates, type MaterialCandidate } from '../db/materialPrices';
import { monthlyMove } from '../materialProjectImpact';
import { getMaterialProjectImpacts, getMaterialProjectScope, removeMaterialProjectLink, saveMaterialProjectLink } from '../db/materialPrices';
import { materialBomKey, materialProjectImpact, materialScopeFingerprint, validateMaterialLink, type MaterialProjectLink, type MaterialScope } from '../materialProjectImpact';
import { priceSeriesKey, type MaterialPricePoint, type MaterialPriceSeries } from '../materialPrices';
import { sumBomCostStrict } from '../ai/contracts';
import MeasureFollowUpModal from './MeasureFollowUpModal';
import AnalysisChartCard from './AnalysisChartCard';
import { materialAdjustmentChart } from '../ai/businessCharts';
import type { AnalysisChart } from '../ai/analysisChart';

type Draft = Pick<MaterialProjectLink, 'id' | 'projectId' | 'skuId' | 'bomKey' | 'baselinePeriod' | 'method' | 'min' | 'max' | 'basisCost' | 'evidence'>;
const newDraft = (): Draft => ({ id: crypto.randomUUID(), projectId: 0, skuId: null, bomKey: null, baselinePeriod: '', method: 'direction', min: null, max: null, basisCost: null, evidence: '' });
const money = (value: number) => value.toLocaleString('zh-CN', { maximumFractionDigits: 4 });
const sourceLabel = (point: MaterialPricePoint | undefined) => point ? `${point.period} · ${point.source_file_name} / ${point.source_sheet} / 第${point.source_row}行` : '价格待核实';
const openProject = (id: number, skuId?: number | null) => window.dispatchEvent(new CustomEvent('costhub-open-project', { detail: { pid: id, ...(skuId ? { skuId } : {}), tab: 'analysis' } }));

export default function MaterialProjectLinks({ series, points }: { series: MaterialPriceSeries; points: MaterialPricePoint[] }) {
  const [chartProject,setChartProject] = useState<number>();
  const [suggestions,setSuggestions]=useState<MaterialCandidate[]>([]);
  const [candidateError,setCandidateError]=useState(false);
  const [showAll,setShowAll]=useState(false);
  const [adjustment,setAdjustment] = useState<{ projectId:number; chart?:AnalysisChart; error?:string }>();
  const [record, setRecord] = useState<Awaited<ReturnType<typeof getMaterialProjectImpacts>>>(), [error, setError] = useState(''), [loading, setLoading] = useState(true), [refresh, setRefresh] = useState(0);
  const [draft, setDraft] = useState<Draft>(), [expected, setExpected] = useState(''), [projects, setProjects] = useState<{ id: number; code: string; name: string }[]>([]), [skus, setSkus] = useState<{ id: number; sku_code: string; sku_name: string }[]>([]);
  const [scope, setScope] = useState<MaterialScope | null>(null), [scopeLoading, setScopeLoading] = useState(false), [scopeError, setScopeError] = useState(''), [confirmed, setConfirmed] = useState(false), [saving, setSaving] = useState(false), [follow, setFollow] = useState<{ projectId: number; value: Record<string, unknown> }>();
  const locked = useRef(false);
  useEffect(() => {
    const update = () => setRefresh(value => value + 1), events = ['costhub-material-prices-updated', 'costhub-project-bom-updated', 'costhub-project-saved', 'costhub-quote-review-updated'];
    const active = (event: Event) => { if (['intelligence', 'decomposition'].includes((event as CustomEvent).detail?.page)) update(); };
    events.forEach(event => window.addEventListener(event, update)); window.addEventListener('app-page-active', active);
    return () => { events.forEach(event => window.removeEventListener(event, update)); window.removeEventListener('app-page-active', active); };
  }, []);
  useEffect(() => {
    let active = true; setLoading(true);
    setSuggestions([]); setCandidateError(false);
    Promise.all([getMaterialProjectImpacts(series.id), getProjects()]).then(([next, projects]) => {
      if (!active) return;
      setRecord(next); setProjects(projects); setError('');
      void getMaterialCandidates([series],projects).then(matches=>{
        if (active) setSuggestions((matches.get(series.id)||[]).filter(c=>!next.links.some(l=>l.projectId===c.projectId && l.skuId===c.skuId && l.bomKey===c.bomKey)));
      }).catch(()=>{if(active)setCandidateError(true);});
    }).catch(error => { if (active) { setRecord(undefined); setError(String(error)); } }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [series.id, refresh, points]);
  const projectId = draft?.projectId, skuId = draft?.skuId;
  const chartProjects = [...new Map((record?.items || []).flatMap(({ link, project }) => project
    ? [[link.projectId, { value:link.projectId, label:`${project.code} · ${project.name}` }] as const]
    : [])).values()];
  const currentChartProject = chartProjects.some(option=>option.value===chartProject) ? chartProject : undefined;
  useEffect(() => {
    if (!currentChartProject) return;
    let active = true;
    setAdjustment(undefined);
    materialAdjustmentChart(series.id,currentChartProject).then(chart=>{if(active)setAdjustment({projectId:currentChartProject,chart});}).catch(error=>{if(active)setAdjustment({projectId:currentChartProject,error:String(error)});});
    return () => { active = false; };
  }, [series.id,currentChartProject,points,record]);
  useEffect(() => {
    let active = true; setScope(null); setSkus([]); setScopeError(''); setConfirmed(false);
    if (!projectId) return;
    setScopeLoading(true);
    Promise.all([getMaterialProjectScope(projectId, skuId), getSkus(projectId)]).then(([scope, skus]) => { if (active) { setScope(scope); setSkus(skus); if (!scope) setScopeError('项目或 SKU 已不存在，请重新选择'); } }).catch(error => { if (active) setScopeError(String(error)); }).finally(() => { if (active) setScopeLoading(false); });
    return () => { active = false; };
  }, [projectId, skuId, refresh]);
  useEffect(() => { setConfirmed(false); }, [points]);
  const patch = (values: Partial<Draft>) => { if (!locked.current) { setDraft(value => value && ({ ...value, ...values })); setConfirmed(false); } };
  const baseline = points.find(point => point.period === draft?.baselinePeriod);
  const link: MaterialProjectLink | null = draft && scope && scope.projectId===projectId && scope.skuId===skuId && baseline?.price != null ? { ...draft, baselinePointId: baseline.id, baselinePrice: baseline.price, seriesKey: priceSeriesKey(series), scopeFingerprint: materialScopeFingerprint(scope, draft.bomKey), confirmedAt: '' } : null;
  const preview = link ? materialProjectImpact(link, series, points, scope) : null;
  const open = (prior?: MaterialProjectLink) => { if (!record) return; setExpected(record.value); setDraft(prior ? { ...prior } : newDraft()); setConfirmed(false); };
  const save = async () => {
    if (!link || locked.current) return;
    locked.current = true; setSaving(true);
    try { validateMaterialLink(link, series); await saveMaterialProjectLink(series.id, link, expected, confirmed); setDraft(undefined); message.success('关联已保存，后续月份自动更新项目复核结果'); }
    catch (error) { message.error(String(error instanceof Error ? error.message : error)); }
    finally { locked.current = false; setSaving(false); }
  };
  const scopeRows = scope?.rows || [], counts = new Map<string, number>();
  for (const row of scopeRows) { const key = materialBomKey(row); counts.set(key, (counts.get(key) || 0) + 1); }
  const selectedRows = scopeRows.filter(row => draft?.bomKey == null || materialBomKey(row) === draft.bomKey), costing = sumBomCostStrict(selectedRows);
  const referenceCost = selectedRows.length && !costing.missing.length ? costing.total * (draft?.bomKey == null ? 1 + (scope?.platformFee || 0) / 100 : 1) : null;
  const track = (item: NonNullable<typeof record>['items'][number]) => {
    const range = item.range ? `${money(item.range.min)} 至 ${money(item.range.max)} ${item.range.currency}/台（有符号成本影响）` : '金额待核实';
    setFollow({ projectId: item.link.projectId, value: { opportunitySource:JSON.stringify(['material',series.id,item.link.id,item.baseline?.period,item.latest?.period]), main_category: '关键原材', measure: `复核${series.name}对${item.scopeLabel}的报价影响`, use_confirmation: false,
      remark: `原材序列 #${series.id}：${series.name} / ${series.spec} / ${series.currency}/${series.unit} / ${series.basis}\n参照：${sourceLabel(item.baseline)}\n最新：${sourceLabel(item.latest)}\n${item.direction}；${range}。${item.note}。\n依据：${item.link.evidence || '仅人工确认关联，待补用量或占比'}${item.project?.skuCode ? `\nSKU：${item.project.skuCode}` : ''}${item.gaps.length ? `\n待核实：${item.gaps.join('；')}` : ''}` } });
  };
  const move = series.frequency==='month' && monthlyMove(points);
  const suggest = (c:MaterialCandidate) => {
    if (!record) return;
    const quote = series.frequency==='month' && points.find(p=>p.period===c.quoteMonth && p.price!=null && p.price>0);
    setExpected(record.value); setConfirmed(false);
    setDraft({...newDraft(),projectId:c.projectId,skuId:c.skuId,bomKey:c.bomKey,baselinePeriod:quote ? quote.period : ''});
  };
  return <section className="material-project-links" aria-label="原材关联项目">
    {move && <div className="material-move-title"><strong>{move.change<0?'谈价线索':'涨价风险'} · {series.name} {move.change>0?'+':''}{move.change.toFixed(2)}%</strong>　{move.from} → {move.to}</div>}
    {series.frequency==='month' && <p>本月或上月的最新价格单月波动 ≥ 5% 或三个月累计 ≥ 10% 时，工作台提示相关物料。原材变化不等于实际调价。</p>}
    {candidateError && <p>候选物料读取失败，仍可手动关联项目。</p>}
    {!!suggestions.length && <div className="material-suggestions">
      <strong>可能相关的 BOM 物料 · {suggestions.length} 项待核实</strong>
      {(showAll?suggestions:suggestions.slice(0,4)).map(c=><div key={JSON.stringify([c.projectId,c.skuId,c.bomKey])}>
        <span><b>{c.part}</b> · {c.label}<br/>{c.reason} · {c.quoteMonth ? '报价 '+c.quoteMonth : '报价日期待补'}{c.duplicate?' · 多行同名，请先区分位置':''}</span>
        <Button size="small" disabled={saving || loading} onClick={()=>openProject(c.projectId,c.skuId)}>看项目</Button>
        {!c.duplicate && <Button size="small" disabled={saving || loading} onClick={()=>suggest(c)}>核对关联</Button>}
      </div>)}
      {suggestions.length>4 && <Button type="link" onClick={()=>setShowAll(!showAll)}>{showAll?'收起':'查看全部物料'}</Button>}
    </div>}
    {!!chartProjects.length && <Select allowClear aria-label="选择项目查看调价走势" placeholder="选择项目查看调价走势" value={currentChartProject} options={chartProjects} onChange={setChartProject} style={{width:'100%',maxWidth:360}} />}
    {currentChartProject !== undefined && adjustment?.projectId === currentChartProject && (adjustment.chart ? <AnalysisChartCard key={currentChartProject} chart={adjustment.chart} /> : <Alert type="info" message={adjustment.error || '当前序列暂无可绘制数据'} />)}
    <div className="material-project-links-heading"><div><h4><LinkOutlined />关联项目</h4><p>只关联关键原材；按各自参照期间复核，不要求逐件维护</p></div><Button icon={<PlusOutlined />} disabled={loading || !!error || saving} onClick={() => open()}>关联项目</Button></div>
    {error ? <Alert type="error" title="关联读取失败" description={error} action={<Button onClick={() => setRefresh(value => value + 1)}>重试</Button>} /> : loading ? <Spin /> : !record?.items.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择项目或关键物料，并确认参照期间；用量和占比可以稍后补充" /> : <div className="material-project-link-list">{record.items.map(item => <article key={item.link.id} data-link-id={item.link.id}>
      <div className="material-project-link-title"><div><strong>{item.project ? `${item.project.code} · ${item.project.name}` : `项目 #${item.link.projectId}待核对`}</strong><small>{item.project?.skuCode ? `${item.project.skuCode} · ` : ''}{item.scopeLabel} · 参照 {item.link.baselinePeriod} · 报价日期 {item.project?.quoteDate || '待补'}</small></div><span className={item.gaps.length ? 'needs-review' : ''}>{item.direction}</span></div>
      <div className="material-project-link-effect"><b>{item.range ? `${money(item.range.min)} 至 ${money(item.range.max)} ${item.range.currency}/台` : '金额待核实'}</b><span>{item.change == null ? '价格变化待核实' : `${item.change > 0 ? '+' : ''}${item.change.toFixed(2)}% · 较参照期间`}</span></div>
      <p>{[item.note, item.gaps.join('；'), item.range ? '负值表示原材成本下降方向，属于谈价依据，尚待供应商报价核实' : ''].filter(Boolean).join('。')}。</p>
      <details><summary>查看来源和关联依据</summary><p>参照：{sourceLabel(item.baseline)}<br />最新：{sourceLabel(item.latest)}<br />{item.link.method === 'usage' ? `每台整机原材用量 ${item.link.min} 至 ${item.link.max} ${series.unit}/台` : item.link.method === 'share' ? `原材成本占比 ${item.link.min} 至 ${item.link.max}% · 参照成本 ${item.link.basisCost} CNY/台` : '仅关联方向'}<br />依据：{item.link.evidence || '人工确认关联，数值依据待补'}<br />确认时间：{new Date(item.link.confirmedAt).toLocaleString()}</p></details>
      <div className="material-project-link-actions"><Button type="link" disabled={!item.project || saving} onClick={() => openProject(item.link.projectId, item.link.skuId)}>查看项目 <ArrowRightOutlined /></Button>{item.baseline && item.latest && <Button type="link" disabled={!item.project || saving} onClick={()=>openNegotiationEvidence(item.link.projectId,item.link.skuId,{materialId:series.id,from:item.baseline!.period,to:item.latest!.period})}>准备谈价材料</Button>}<Button type="link" disabled={!item.project || saving} onClick={() => track(item)}>记录谈价跟进</Button><Button type="text" disabled={saving} onClick={() => open(item.link)}>编辑依据</Button><Popconfirm title="解除这一项关联？项目、BOM 与原材历史保留" onConfirm={async () => { if (locked.current) return; locked.current = true; setSaving(true); try { await removeMaterialProjectLink(series.id, item.link.id, record.value); } catch (error) { message.error(String(error)); } finally { locked.current = false; setSaving(false); } }}><Button type="text" disabled={saving}>解除关联</Button></Popconfirm></div>
    </article>)}</div>}
    <Modal title={`关联${series.name}与项目`} className="material-project-link-modal" open={!!draft} width={660} style={{ top: 24 }} maskClosable={false} closable={!saving} onCancel={() => !saving && setDraft(undefined)} footer={<><Button disabled={saving} onClick={() => setDraft(undefined)}>取消</Button><Button type="primary" loading={saving} disabled={!link || !confirmed || scopeLoading || !!scopeError || !!error} onClick={() => void save()}>确认保存关联</Button></>} styles={{ body: { maxHeight: 'calc(100dvh - 180px)', overflowY: 'auto' } }}>
      {draft && <div className="material-project-link-form">
        <label>项目<Select aria-label="关联原材项目" showSearch optionFilterProp="label" disabled={saving} value={draft.projectId || undefined} placeholder="选择需要复核的项目" options={projects.map(project => ({ value: project.id, label: `${project.code} · ${project.name}` }))} onChange={projectId => patch({ projectId, skuId: null, bomKey: null, basisCost: null })} /></label>
        {!!skus.length && <label>配置<Select aria-label="关联原材配置" value={draft.skuId || 0} disabled={saving || scopeLoading} options={[{ value: 0, label: '基础配置' }, ...skus.map(sku => ({ value: sku.id, label: `${sku.sku_code} · ${sku.sku_name}` }))]} onChange={id => patch({ skuId: id || null, bomKey: null, basisCost: null })} /></label>}
        {scopeLoading && <Spin />}{scopeError && <Alert type="error" title={scopeError} />}
        <label>关联范围<Select aria-label="关联原材范围" value={draft.bomKey || ''} disabled={saving || scopeLoading || !scope} showSearch optionFilterProp="label" options={[{ value: '', label: '整机 · 每台产品' }, ...[...new Map(scopeRows.map(row => [materialBomKey(row), row])).entries()].map(([value, row]) => ({ value, disabled: counts.get(value) !== 1, label: `${String(row.part_name || '')} · ${String(row.part_model || '型号未注明')} · ${String(row.module_name || '待研发')} ${counts.get(value) !== 1 ? '（多行，需先区分）' : ''}` }))]} onChange={value => patch({ bomKey: value || null, basisCost: null })} /></label>
        <label>参照原材期间<Select aria-label="关联原材参照期间" showSearch disabled={saving} value={draft.baselinePeriod || undefined} placeholder="选择与原报价依据对应的真实期间" options={points.filter(point => point.price != null && point.price > 0).map(point => ({ value: point.period, label: `${point.period} · ${money(point.price!)} ${series.currency}/${series.unit}` }))} onChange={baselinePeriod => patch({ baselinePeriod })} /></label>
        <p className="material-prices-note">当前报价日期：{scope?.quoteDate || '待补'}。请按报价或供应商依据选择参照期间；系统保留原价和来源，后续月份自动对照。</p>
        <label>测算依据<Select aria-label="关联原材测算方式" disabled={saving} value={draft.method} options={[{ value: 'direction', label: '先关联项目 · 数值依据待补' }, { value: 'usage', label: `已知每台整机原材用量（${series.unit}/台）`, disabled: !/^[A-Z]{3}$/.test(series.currency) || series.currency === 'IDX' || /指数|index|点|%/i.test(series.unit) }, { value: 'share', label: '已知原材占参照成本的比例' }]} onChange={method => patch({ method, min: null, max: null, basisCost: null })} /></label>
        {draft.method !== 'direction' && <><div className="material-project-link-inputs"><label>{draft.method === 'usage' ? `用量下限（${series.unit}/台）` : '占比下限（%）'}<InputNumber aria-label="原材影响下限" disabled={saving} min={0} max={draft.method === 'share' ? 100 : undefined} value={draft.min} onChange={min => patch({ min })} /></label><label>{draft.method === 'usage' ? `用量上限（${series.unit}/台）` : '占比上限（%）'}<InputNumber aria-label="原材影响上限" disabled={saving} min={0} max={draft.method === 'share' ? 100 : undefined} value={draft.max} onChange={max => patch({ max })} /></label></div><p className="material-prices-note">确定值可在两栏填相同数值。用量按每台整机合计，包含所选关键物料的实际件数；单位与本序列一致。</p></>}
        {draft.method === 'share' && <label>参照成本（CNY/台）<InputNumber aria-label="原材占比参照成本" disabled={saving} min={0} value={draft.basisCost} onChange={basisCost => patch({ basisCost })} />{referenceCost != null && <Button type="link" disabled={saving} onClick={() => patch({ basisCost: referenceCost })}>采用当前范围 BOM 核算 {money(referenceCost)}，仍需核对口径</Button>}</label>}
        <label>研发 / 供应商依据{draft.method === 'direction' ? '（可稍后补）' : '（数值必填）'}<Input.TextArea aria-label="原材关联依据" rows={2} maxLength={2000} disabled={saving} value={draft.evidence} placeholder="例如：研发称重记录、供应商拆价及报价日期；占比以所选范围的参照成本为分母" onChange={event => patch({ evidence: event.target.value })} /></label>
        {preview && <Alert type={preview.gaps.length ? 'warning' : 'info'} title={preview.range ? `预览：${money(preview.range.min)} 至 ${money(preview.range.max)} ${preview.range.currency}/台` : preview.direction} description={`${preview.note}。${preview.gaps.join('；')}`} />}
        <Checkbox disabled={saving || !link || scopeLoading} checked={confirmed} onChange={event => setConfirmed(event.target.checked)}>已核对范围、参照期间、用量单位 / 占比及依据；金额为理论影响，实际价格需供应商确认</Checkbox>
      </div>}
    </Modal>
    {follow && <MeasureFollowUpModal projectId={follow.projectId} value={follow.value} onClose={() => setFollow(undefined)} onSaved={() => { setFollow(undefined); }} />}
  </section>;
}
