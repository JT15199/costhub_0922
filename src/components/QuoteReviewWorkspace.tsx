import { formatMoney } from '../formatMoney';
import { Alert, message } from '../uiFeedback';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Card, Checkbox, Collapse, Empty, Input, InputNumber, Modal, Select, Spin, Table, Tag } from 'antd';
import { freezeProjectBOMVersion, getCostLayerSummary, getMeasures, getProjectBOMVersionLines, getProjectBOMVersions, getTenderQuoteBatches, getProject, saveProjectExpectedQuantity, saveProjectQuoteDate } from '../db';
import { savingAmounts, savingDetail, SAVING_PHASES } from '../savingConfirmation';
import MeasureFollowUpModal from './MeasureFollowUpModal';
import QuoteImportReviewButton from './QuoteImportReviewButton';
import SavedQuoteChart from './SavedQuoteChart';
import { buildQuoteReviewRows, explainQuoteChange, loadPreviousComparableQuoteVersion } from '../quoteComparison';
import './QuoteReviewWorkspace.css';
import {usePageActivity} from '../pageActivity';

const money = (value: number | null | undefined) => value == null ? '—' : `¥${formatMoney(Number(value))}`;
const statusLabels: Record<string, string> = { '待执行':'待跟进', '执行中':'跟进中' };
export default function QuoteReviewWorkspace({ projectId, project, projects = [], children, showImport=true, showFollowUp=true, onProjectChanged }: { projectId: number; project?: any; projects?: any[]; children: ReactNode; showImport?:boolean; showFollowUp?:boolean; onProjectChanged?:()=>void | Promise<void> }) {
  const pageActive=usePageActivity();
  const savedFields=useRef<{date?:string;quantity?:number|null}>({});
  const [quoteDate, setQuoteDate] = useState('');
  const [savedQuoteDate, setSavedQuoteDate] = useState('');
  const [savingDate, setSavingDate] = useState(false);
  const [expectedQuantity, setExpectedQuantity] = useState<number|null>(null);
  const [summary, setSummary] = useState<any>(null);
  const [versions, setVersions] = useState<any[]>([]);
  const [measures, setMeasures] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const seq = useRef(0);
  const requestedRound = useRef<number | undefined>(undefined);
  const [referenceProject, setReferenceProject] = useState(projectId);
  const [referenceVersions, setReferenceVersions] = useState<any[]>([]);
  const [referenceVersion, setReferenceVersion] = useState<number>();
  const [autoReference,setAutoReference]=useState<number>();
  const [changesOnly,setChangesOnly]=useState(true);
  const [referenceLines, setReferenceLines] = useState<any[] | null>(null);
  const [referenceError, setReferenceError] = useState('');
  const [referenceLoading, setReferenceLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [roundName, setRoundName] = useState<string | null>(null);
  const [editing, setEditing] = useState<any>(null);
  const [advanced, setAdvanced] = useState<string[]>([]);
  const load = useCallback(async () => {
    if(!pageActive)return;
    const request = ++seq.current; setLoading(true); setError('');
    try {
      const [cost, rounds, actions, currentProject,quotes] = await Promise.all([getCostLayerSummary(projectId), getProjectBOMVersions(projectId), getMeasures(projectId), getProject(projectId),getTenderQuoteBatches(projectId)]);
      const previous = await loadPreviousComparableQuoteVersion(rounds,quotes,cost.rows,getProjectBOMVersionLines);
      if (request !== seq.current) return;
      setAutoReference(previous);
      setSummary(cost); setVersions(rounds.filter(row => ['frozen', 'superseded'].includes(row.status))); setMeasures(actions);
      const date=currentProject?.quote_date || '',quantity=currentProject?.expected_quantity ?? null,previousFields=savedFields.current;
      setQuoteDate(value=>previousFields.date===undefined || value===previousFields.date?date:value);setSavedQuoteDate(date);
      setExpectedQuantity(value=>previousFields.quantity===undefined || value===previousFields.quantity?quantity:value);
      savedFields.current={date,quantity};
    } catch (e) { if (request === seq.current) setError(String(e)); }
    finally { if (request === seq.current) setLoading(false); }
  }, [projectId,pageActive]);
  useEffect(() => { void load(); return () => { seq.current++; }; }, [load]);
  useEffect(() => {
    if(!pageActive)return;
    const refresh = (event:Event) => {
      const detail=(event as CustomEvent).detail;
      if (!detail || detail.projectId===projectId || Array.isArray(detail.projectIds) && detail.projectIds.includes(projectId)) void load();
    };
    const events=['costhub-project-bom-updated','costhub-project-saved'];
    events.forEach(name=>window.addEventListener(name,refresh));
    return()=>events.forEach(name=>window.removeEventListener(name,refresh));
  },[load,projectId,pageActive]);
  useEffect(() => {
    if(!pageActive)return;
    let active = true;
    setReferenceLines(null); setReferenceError(''); setReferenceLoading(true); setReferenceVersions([]);
    const rounds = referenceProject === projectId ? Promise.resolve(versions) : getProjectBOMVersions(referenceProject);
    rounds.then(rows => { if (!active) return; const frozen = rows.filter(row => ['frozen', 'superseded'].includes(row.status)),requested=requestedRound.current; setReferenceVersions(frozen); setReferenceVersion(current=>frozen.find(row => row.id === requested)?.id ?? frozen.find(row=>row.id===current)?.id ?? (referenceProject===projectId ? autoReference : undefined)); requestedRound.current = undefined; setReferenceLoading(false); })
      .catch(e => { if (active) { setReferenceError(String(e)); setReferenceLoading(false); } });
    return () => { active = false; };
  }, [referenceProject, projectId, versions,autoReference,pageActive]);
  useEffect(() => {
    if(!pageActive)return;
    let active = true; setReferenceLines(null);
    if (!referenceVersion) return;
    setReferenceLoading(true); setReferenceError('');
    getProjectBOMVersionLines(referenceVersion).then(rows => { if (active) { setReferenceLines(rows); setReferenceLoading(false); } })
      .catch(e => { if (active) { setReferenceError(String(e)); setReferenceLoading(false); } });
    return () => { active = false; };
  }, [referenceVersion,pageActive]);
  const reference = referenceVersions.find(row => row.id === referenceVersion);
  const referenceName = projects.find(row => row.id === referenceProject)?.name || project?.name || '本项目';
  const source = reference ? `${referenceName} / ${reference.version_name || `v${reference.version_no}`} / 报价日期：${reference.quote_date || '日期待补'} · 保存时间：${reference.frozen_at || reference.created_at || ''}` : '';
  const rows = buildQuoteReviewRows(summary?.rows || [], referenceLines);
  const bridge = explainQuoteChange(summary?.rows || [], referenceLines, Number(project?.platform_fee_rate || 0), Number(reference?.platform_fee_rate || 0));
  const openMeasure = (value: any) => setEditing(value);
  const follow = (row: ReturnType<typeof buildQuoteReviewRows>[number]) => openMeasure({
    project_id:projectId, main_category:row.module, measure:row.reference == null ? `补充 ${row.module} 可比报价` : `核对 ${row.module} 报价差异`,
    remark:row.reference == null ? '补充同规格供应商报价或历史报价。' : `参考：${source}\n本轮 ${money(row.current)}；参考 ${money(row.reference)}；差额 ${money(row.difference)}。需核对规格、数量和税运条件。`,
  });
  if (loading && !summary) return <div className="quote-review-loading"><Spin /></div>;
  if (error) return <Alert type="error" showIcon message="报价信息加载失败" description={error} action={<Button onClick={() => void load()}>重试</Button>} />;
  return <div className="quote-review-workspace" aria-label="报价审核工作区" aria-busy={loading}>
    {showImport && <div className="quote-review-reference"><QuoteImportReviewButton key={projectId} projectId={projectId} onImported={load} /><span>上传供应商原表，审核后保存报价或更新项目 BOM。</span></div>}
    <Card size="small" title="当前 BOM 与已保存版本" extra={<Button type="primary" loading={saving} disabled={!summary?.rows?.length || !!summary?.missingCostRows?.length} onClick={() => setRoundName(`BOM v${Math.max(0, ...versions.map(row => Number(row.version_no) || 0)) + 1}`)}>保存 BOM 版本</Button>}>
      <div className="quote-review-total"><div><span>当前 BOM 核算成本（含平台费）</span><strong>{money(summary?.standardCost)}</strong></div><p>{summary?.missingCostRows?.length ? '分项金额待补齐' : <>物料 {money(summary?.layers.material)} · 包装 {money(summary?.layers.packaging)} · ODM 加工 {money(summary?.layers.odm_processing)} · 平台费 {money(summary?.platformFee)}</>}</p></div>
      <div className="quote-review-reference"><span>整机报价日期</span><Input type="date" aria-label="整机报价日期" style={{ width:180 }} value={quoteDate} onChange={e => setQuoteDate(e.target.value)} /><Button loading={savingDate} disabled={saving || quoteDate === savedQuoteDate} onClick={async () => {
        setSavingDate(true);
        try { await saveProjectQuoteDate(projectId, quoteDate);savedFields.current.date=quoteDate; setSavedQuoteDate(quoteDate); await onProjectChanged?.(); message.success('整机报价日期已保存'); }
        catch (e) { message.error(String(e)); }
        finally { setSavingDate(false); }
      }}>保存日期</Button><span>{savedQuoteDate || '日期待补'}</span></div>
      <p className="quote-review-note">填这份整机 BOM 的原报价或生效日期，统一复核整机报价，无需给每个器件填写日期。未知留空，不按导入或编辑时间推算。</p>
      <div className="quote-review-reference"><span>预计采购量（可选，用于测算影响）</span><InputNumber min={0} aria-label="项目预计采购量" value={expectedQuantity} onChange={setExpectedQuantity} /><Button onClick={async () => { try { await saveProjectExpectedQuantity(projectId,expectedQuantity);savedFields.current.quantity=expectedQuantity; message.success('预计采购量已保存'); } catch (e) { message.error(String(e)); } }}>保存采购量</Button></div>
      {summary?.missingCostRows?.length > 0 ? <Alert showIcon type="warning" message={`${summary.missingCostRows.length} 行价格或数量待补齐，暂不能保存 BOM 版本`} /> : <p className="quote-review-note">先在 BOM 中更新供应商报价，再保存这一轮。历史轮次会保留，供应商含税整机报价仍以报价单为准。</p>}
      <div className="quote-review-rounds">{versions.slice(0, 5).map(round => <Button size="small" key={round.id} onClick={() => { if (referenceProject !== projectId) requestedRound.current = round.id; setReferenceProject(projectId); setReferenceVersion(round.id); setReferenceLines(null); }}>{round.version_name || `v${round.version_no}`} · {money(round.total_cost)} · {round.quote_date || '日期待补'}</Button>)}{!versions.length && <span>尚未保存报价轮次</span>}</div>
    </Card>
    <Card size="small" title="报价差异与待核对" extra={<Checkbox checked={changesOnly} onChange={e=>setChangesOnly(e.target.checked)}>只看变化和疑点</Checkbox>}>
      <div className="quote-review-reference"><span>对照报价</span><Select aria-label="参考项目" value={referenceProject} onChange={value => { setReferenceProject(value); setReferenceVersion(undefined); setReferenceLines(null); }} options={[{ value:projectId, label:'本项目历史报价' }, ...projects.filter(row => row.id !== projectId).map(row => ({ value:row.id, label:`${row.code || ''} ${row.name}` }))]} /><Select aria-label="参考报价轮次" placeholder="选择已保存轮次" value={referenceVersion} loading={referenceLoading} onChange={value => { setReferenceVersion(value); setReferenceLines(null); }} options={referenceVersions.map(row => ({ value:row.id, label:row.version_name || `v${row.version_no}` }))} allowClear /></div>
      <p className="quote-review-note">{source ? `来源：${source}。按模块名称对齐；规格、数量、税费和运费条件需另行核对，差额不直接等于可降金额。` : '未找到同供应商、配置、规格与条件的上一份可比报价。可手动选参考轮次并核对依据。'}</p>
      {referenceError && <Alert type="error" message="参考报价读取失败，请重新选择" description={referenceError} />}
      <Table size="small" rowKey="module" loading={referenceLoading || loading} dataSource={changesOnly ? rows.filter(r=>r.status!=='与参考一致') : rows} pagination={{ pageSize:8, hideOnSinglePage:true }} scroll={{ x:750 }} locale={{ emptyText:<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={rows.length ? '没有变化或疑点，可取消筛选查看全部' : '先导入或填写本项目 BOM'} /> }} columns={[
        { title:'模块', dataIndex:'module', width:150 }, { title:'本轮', dataIndex:'current', align:'right', render:money }, { title:'参考', dataIndex:'reference', align:'right', render:money },
        { title:'差额', dataIndex:'difference', align:'right', render:(value: number | null) => value == null ? '—' : `${value > 0 ? '+' : ''}${money(value)}` },
        { title:'核对提示', dataIndex:'status', render:(value: string) => <Tag color={value === '高于参考' ? 'orange' : 'default'}>{value}</Tag> },
        { title:'下一步', width:105, render:(_: unknown, row: ReturnType<typeof buildQuoteReviewRows>[number]) => <Button type="link" size="small" disabled={!!referenceError || referenceLoading} onClick={() => follow(row)}>记入跟进</Button> },
      ]} />
    </Card>
    <Card size="small" title="报价变化解释">
      <SavedQuoteChart key={projectId} projectId={projectId} revision={versions} />
      <p className="quote-review-note">单价影响按原用量计算，用量影响按本轮单价计算；规格变化只是伴随价差，需供应商或技术依据。不同供应商的规格和税运条件仍需核对。</p>
      <div className="quote-review-reference"><span>BOM差额 {money(bridge.difference)}</span><span>单价 {money(bridge.priceEffect)}</span><span>用量 {money(bridge.quantityEffect)}</span><span>新增/移除 {money(bridge.scopeEffect)}</span><span>规格变化伴随 {money(bridge.observedSpecEffect)}</span><span>未解释 {money(bridge.unexplained)}</span><span>平台费差额 {money(bridge.platformEffect)}</span></div>
      <Table size="small" rowKey="key" dataSource={bridge.rows.filter(r => r.status !== '无金额变化')} pagination={{ pageSize:8,hideOnSinglePage:true }} scroll={{ x:900 }} columns={[
        { title:'物料 / 模块',render:(_:unknown,r:any) => `${r.name} · ${r.module}` },{ title:'变化类型',dataIndex:'status' },
        { title:'原小计',dataIndex:'reference',render:money },{ title:'本轮小计',dataIndex:'current',render:money },
        { title:'单价影响',dataIndex:'priceEffect',render:money },{ title:'用量影响',dataIndex:'quantityEffect',render:money },
        { title:'需要核实',dataIndex:'note' },{ title:'下一步',render:(_:unknown,r:any) => <Button type="link" onClick={() => openMeasure({ project_id:projectId, main_category:r.module, measure:`核对 ${r.name} ${r.status}`, remark:`参考：${source}\n本轮 ${money(r.current)}，参考 ${money(r.reference)}。${r.note}；差额仅作核对线索。` })}>记入跟进</Button> },
      ]} locale={{ emptyText:referenceLines === null ? '选择参考报价后显示变化解释' : '无金额变化' }} />
    </Card>
    {showFollowUp && <>
    <Card size="small" title="谈价跟进" extra={<Button onClick={() => openMeasure({ project_id:projectId })}>添加跟进</Button>}>
      <Table size="small" rowKey="id" dataSource={measures} pagination={{ pageSize:5, hideOnSinglePage:true }} scroll={{ x:720 }} locale={{ emptyText:'暂无跟进事项，从上面的报价差异开始。' }} columns={[
        { title:'事项', dataIndex:'measure', render:(value: string, row: any) => <div><strong>{value}</strong><small className="quote-review-feedback">{row.main_category}{row.owner ? ` · ${row.owner}` : ''}{row.due_date ? ` · ${row.due_date}` : ''}</small><small className="quote-review-feedback">{row.remark || '待补供应商反馈'}</small></div> },
        { title:'预计争取', dataIndex:'forecast_saving', width:110, align:'right', render:(value: number) => Number(value) > 0 ? money(value) : '待评估' },
        { title:'成果阶段 / 采购收益', width:180, render:(_:unknown,row:any) => { const d=savingDetail(row.saving_detail_json); return d ? <div>{SAVING_PHASES[d.phase]}<small className="quote-review-feedback">{d.phase === 'purchased' ? `实际收益 ${money(savingAmounts(d).actual)}` : '实际采购未确认'}</small></div> : '历史金额，待核对口径'; } },
        { title:'状态', dataIndex:'status', width:90, render:(value: string) => statusLabels[value] || value },
        { title:'', width:105, render:(_: unknown, row: any) => <Button size="small" type="link" onClick={() => openMeasure(row)}>更新跟进</Button> },
      ]} />
    </Card>
    </>}
    <Collapse activeKey={advanced} onChange={keys => { const next = Array.isArray(keys) ? keys.map(String) : [String(keys)]; setAdvanced(next); if (!next.length) void load(); }} items={[{ key:'advanced', label:'高级策划 · 产品规格、费用参数与目标成本', children }]} />
    <Modal open={roundName !== null} title="保存 BOM 版本" okText="保存版本" cancelText="取消" confirmLoading={saving} onCancel={() => { if (!saving) setRoundName(null); }} onOk={async () => {
      if (!roundName?.trim()) { message.warning('请填写 BOM 版本名称'); return; }
      setSaving(true);
      try { await freezeProjectBOMVersion(projectId, { versionName:roundName.trim(), sourceType:'manual', quoteDate, stage:project?.stage || '报价审核' }); setRoundName(null); await load(); await onProjectChanged?.(); message.success('BOM 版本已保存'); }
      catch (e) { message.error(`保存失败：${String(e)}`); }
      finally { setSaving(false); }
    }}><p className="quote-review-note">保存当前 BOM、SKU 和费用参数，后续修改不会覆盖此版本。供应商正式报价请从“导入报价”保留原表。</p><Input aria-label="BOM 版本名称" placeholder="如：BOM v3 · 研发确认版" value={roundName || ''} onChange={e => setRoundName(e.target.value)} maxLength={120} /><p className="quote-review-note">整机价格依据日期（随 BOM 版本保留）</p><Input type="date" aria-label="BOM 价格依据日期" value={quoteDate} onChange={e => setQuoteDate(e.target.value)} /></Modal>
    <MeasureFollowUpModal projectId={projectId} value={editing} onClose={() => setEditing(null)} onSaved={async()=>{await load();await onProjectChanged?.();}} />
  </div>;
}


