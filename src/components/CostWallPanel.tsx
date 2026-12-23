import { openNegotiationEvidence } from '../negotiationPackage';
import { formatMoney } from '../formatMoney';
import { Alert, message } from '../uiFeedback';
import { useEffect, useMemo, useState } from 'react';
import { Button, Card, Collapse, Empty, Input, InputNumber, Modal, Select, Space, Table, Tag } from 'antd';
import { PlusOutlined, SettingOutlined } from '@ant-design/icons';
import ReactECharts from './InteractiveChart';
import echarts from '../echartsSetup';
import {
  createProjectCompetitiveDimension,
  getCompetitorBOMs,
  getCompetitors,
  getProjectCompetitiveDimensions,
  getProjectModuleFeatureLinks,
  getScores,
  saveScore,
  setProjectModuleFeatureLinks,
  updateProjectCompetitiveDimension,
  compareProjectCompetitor,
} from '../db';
import { bomPriceState, bomQuantityState } from '../ai/contracts';
import { competitorCostRange, costEvidence, EVIDENCE_KINDS } from '../competitorEvidence';
import { requestCompetitorReview } from '../competitorImportReview';
import CompetitorCostEvidenceModal from './CompetitorCostEvidenceModal';
import MeasureFollowUpModal from './MeasureFollowUpModal';
import AnalysisChartCard from './AnalysisChartCard';
import { competitorRangeChart } from '../ai/businessCharts';

function money(value: unknown) {
  return value === null || value === undefined || !Number.isFinite(Number(value)) ? '待补证据' : `¥${formatMoney(Number(value))}`;
}

function scoreValue(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export default function CostWallPanel({ projectId, project, boms, skuId, skuCode = '', isActive = true, fixedCompetitor }: { projectId: number; project?: any; boms: any[]; skuId?:number; skuCode?: string; isActive?: boolean; fixedCompetitor?: any }) {
  const [refreshKey,setRefreshKey]=useState(0);
  useEffect(()=>{const h=()=>setRefreshKey(k=>k+1);window.addEventListener('costhub-competitor-updated',h);return()=>window.removeEventListener('costhub-competitor-updated',h);},[]);
  const [competitors, setCompetitors] = useState<any[]>([]);
  const [selectedCompetitorId, setCompetitorId] = useState<number>();
  const competitorId=fixedCompetitor?.id ?? selectedCompetitorId;
  const [competitorBOM, setCompetitorBOM] = useState<any[]>([]);
  const [costComparison,setCostComparison]=useState<any>(null);
  const moduleChart = useMemo(() => costComparison ? competitorRangeChart(costComparison, competitorBOM) : undefined, [costComparison, competitorBOM]);
  const [features, setFeatures] = useState<any[]>([]);
  const [links, setLinks] = useState<Record<string, number[]>>({});
  const [ourScores, setOurScores] = useState<Record<number, number | null>>({});
  const [theirScores, setTheirScores] = useState<Record<number, number | null>>({});
  const [loading, setLoading] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [gapModule,setGapModule]=useState<string>();
  const [evidenceOpen,setEvidenceOpen] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [draftDimensions, setDraftDimensions] = useState<any[]>([]);
  const [draftLinks, setDraftLinks] = useState<Record<string, number[]>>({});
  const [newDimension, setNewDimension] = useState('');
  const [selectedDimension, setSelectedDimension] = useState<number>();
  const [follow,setFollow] = useState<Record<string,unknown>>();
  useEffect(() => {setSelectedDimension(undefined);setFollow(undefined);setGapModule(undefined);}, [projectId, competitorId,skuCode]);

  useEffect(() => {
    if (!isActive) return;
    let active = true;
    setCompetitors([]);
    setLoading(true);
    (async () => {
      try {
        const [cs, dimensions, projectLinks] = await Promise.all([
          fixedCompetitor ? Promise.resolve([fixedCompetitor]) : getCompetitors(project?.category || ''),
          getProjectCompetitiveDimensions(projectId),
          getProjectModuleFeatureLinks(projectId),
        ]);
        if (!active) return;
        setCompetitors(cs);
        setFeatures(dimensions.filter((row: any) => Number(row.enabled) !== 0));
        setLinks(projectLinks);
        setCompetitorId(current=>cs.some(row=>row.id===current)?current:cs[0]?.id);
      } catch (error: any) {
        if (!active) return;
        message.error(`成本长城加载失败：${String(error?.message || error)}`);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [isActive, project?.category, projectId,refreshKey,fixedCompetitor]);

  useEffect(() => {
    let active = true;
    setCompetitorBOM([]); setOurScores({}); setTheirScores({});setCostComparison(null);
    if (!isActive || !competitorId) return;
    (async () => {
      setLoading(true);
      try {
        const [cb, os, ts,comparison] = await Promise.all([
          getCompetitorBOMs(competitorId),
          getScores('project', projectId),
          getScores('competitor', competitorId),
          compareProjectCompetitor(projectId,competitorId,skuCode),
        ]);
        if (!active) return;
        setCompetitorBOM(cb); setOurScores(os); setTheirScores(ts);setCostComparison(comparison);
      } catch (error: any) {
        if (active) { setCompetitorBOM([]); setOurScores({}); setTheirScores({}); message.error(`竞品资料加载失败：${String(error?.message || error)}`); }
      } finally { if (active) setLoading(false); }
    })();
    return () => { active = false; };
  }, [isActive, competitorId, projectId,refreshKey,boms,skuCode]);

  const ownTotal = useMemo(() => boms.length && boms.every(row => bomPriceState(row) === 'confirmed' && bomQuantityState(row) === 'confirmed') ? boms.reduce((sum, row) => sum + Number(row.part_cost) * Number(row.quantity), 0) : null, [boms]);
  const theirRange = useMemo(() => competitorCostRange(competitorBOM),[competitorBOM]);
  const selectedCompetitor=fixedCompetitor || competitors.find(c => c.id===competitorId);
  const contextMatches = costComparison?.project?.id===projectId && costComparison?.project?.skuCode===skuCode && costComparison?.competitor?.id===competitorId;
  const trackComparison = (row: any) => {
    if (!contextMatches) return;
    const sources = competitorBOM.filter(line=>costComparison.mapping[line.module_name]===row.module);
    const evidence = sources.slice(0,10).map(line=>{const detail=costEvidence(line.cost_evidence_json);return `${line.part_name || ''} ${line.part_model || ''} · ${detail?EVIDENCE_KINDS[detail.kind]:'来源待补'} · ${detail?.source || '来源待补'} · ${detail?.date || '日期待补'}${line.source_review_id?` · 原稿 #${line.source_review_id} / ${line.source_sheet} / 第${line.source_row}行`:''}${detail?.assumption?` · 假设 ${detail.assumption}`:''}`;}).join('\n');
    setFollow({opportunitySource:JSON.stringify(['competitor',skuId || 0,competitorId,row.module]),main_category:row.module,measure:`复核${row.module}与${selectedCompetitor?.brand || ''} ${selectedCompetitor?.model || ''}的成本差异`,use_confirmation:false,
      remark:`项目 ${project?.code || projectId}${skuCode?` / SKU ${skuCode}`:' / 基础配置'}；竞品 #${competitorId} ${selectedCompetitor?.brand || ''} ${selectedCompetitor?.model || ''}\n我方模块成本 ${money(row.ourCost)}；竞品 ${money(row.competitorMin)}～${money(row.competitorMax)}；我方减竞品 ${money(row.deltaMin)}～${money(row.deltaMax)}。\n${costComparison.warning || ''} 未对应 ${costComparison.gaps?.unmapped || 0} 行，竞品未知 ${costComparison.gaps?.competitorUnknown || 0} 行。\n${evidence}${sources.length>10?`\n其余 ${sources.length-10} 行请在竞品原稿中追溯。`:''}\n此差额是复核依据；研发确认功能与规格后再与供应商谈价，收益保持待核实。`});
  };
  let marketEvidence: any={}; try { marketEvidence=JSON.parse(selectedCompetitor?.market_evidence_json || '{}'); } catch { /* old metadata remains unknown */ }
  const moduleOptions = useMemo(() => Array.from(new Set([
    ...boms.map(row => row.module_name),
    ...competitorBOM.map(row => row.module_name),
    ...Object.keys(links),
  ].filter(Boolean))) as string[], [boms, competitorBOM, links]);
  const rows = useMemo(() => features.map(feature => {
    const featureId = Number(feature.feature_id || feature.id);
    const modules = Object.entries(links).filter(([, ids]) => ids.includes(featureId)).map(([name]) => name);
    const ownRows = boms.filter(row => modules.includes(row.module_name));
    const theirRows = competitorBOM.filter(row => modules.includes(costComparison?.mapping[row.module_name]));
    const own = modules.length && ownRows.length && ownRows.every(row => bomPriceState(row) === 'confirmed' && bomQuantityState(row) === 'confirmed') ? ownRows.reduce((sum, row) => sum + Number(row.part_cost) * Number(row.quantity), 0) : null;
    const theirs = modules.length ? competitorCostRange(theirRows) : null;
    const ourScore = scoreValue(ourScores[featureId]);
    const theirScore = scoreValue(theirScores[featureId]);
    const specDiff = ourScore === null || theirScore === null ? null : ourScore - theirScore;
    const low=!costComparison?.basisConfirmed || own === null || theirs === null ? null : own-theirs.max;
    const high=!costComparison?.basisConfirmed || own === null || theirs === null ? null : own-theirs.min;
    const action=low == null || specDiff == null ? '补模块、来源或评分' : low>0 && specDiff<=0 ? '成本较高、评分未占优：核实功能与替代方案' : high!<0 && specDiff>=0 ? '可能具备成本/规格优势：核实证据' : low<=0 && high!>=0 ? '区间交叠，暂不能判断成本高低' : '核对增量成本对应的用户价值';
    return { key: featureId, feature: feature.name, ourScore, theirScore, specDiff, costDiff:low==null ? null : (low+high!)/2, low,high,action,weak:theirs?.weak || 0,mapped: modules.length ? modules.join('、') : '未配置模块映射' };
  }), [features, links, boms, competitorBOM, ourScores, theirScores,costComparison]);
  const costAxis = Math.max(1, ...rows.filter(row => row.costDiff !== null).map(row => Math.abs(row.costDiff!)));
  const scoreAxis = Math.max(2, ...rows.map(row => row.specDiff === null ? 0 : Math.abs(Number(row.specDiff.toFixed(1)))));

  const openConfig = async () => {
    try {
      const [dimensions, projectLinks] = await Promise.all([getProjectCompetitiveDimensions(projectId), getProjectModuleFeatureLinks(projectId)]);
      setDraftDimensions(dimensions.map(row => ({ ...row })));
      setDraftLinks(projectLinks);
      setNewDimension('');
      setConfigOpen(true);
    } catch (error: any) { message.error(`配置读取失败：${String(error?.message || error)}`); }
  };

  const saveConfig = async () => {
    setSavingConfig(true);
    try {
      const ids = new Map<number, number>();
      const names = new Set<string>();
      for (const row of draftDimensions) {
        const name = String(row.name || '').trim();
        if (!name) throw new Error('维度名称不能为空');
        if (names.has(name)) throw new Error(`维度“${name}”重复`);
        names.add(name);
        const id = Number(row.feature_id);
        const savedId = id > 0 ? id : Number(await createProjectCompetitiveDimension(projectId, name));
        if (id > 0) await updateProjectCompetitiveDimension(projectId, id, name, Number(row.enabled) !== 0 ? 1 : 0);
        ids.set(id, savedId);
      }
      const modules = new Set([...moduleOptions, ...Object.keys(draftLinks)]);
      await Promise.all([...modules].map(module => setProjectModuleFeatureLinks(projectId, module, (draftLinks[module] || []).map(id => ids.get(id) || id).filter(id => id > 0))));
      const dimensions = await getProjectCompetitiveDimensions(projectId);
      setFeatures(dimensions.filter((row: any) => Number(row.enabled) !== 0));
      setLinks(await getProjectModuleFeatureLinks(projectId));
      setConfigOpen(false);
      message.success('已保存当前项目的成本长城配置');
    } catch (error: any) { message.error(String(error?.message || error)); }
    finally { setSavingConfig(false); }
  };

  const addDraftDimension = () => {
    const name = newDimension.trim();
    if (!name) return;
    setDraftDimensions(list => [...list, { feature_id: -Date.now(), name, sort_order: list.length + 1, enabled: 1 }]);
    setNewDimension('');
  };

  const chart = {
    tooltip: {
      trigger: 'axis',
      formatter: (params: any[]) => {
        const items = Array.isArray(params) ? params : [params];
          return items.length ? [`${items[0]?.axisValue || ''}`, ...items.filter(item => item.value !== null).map(item => {
          const value = Number(item.value || 0);
          return `${item.marker || ''}${item.seriesName}：${item.seriesName.includes('成本') ? money(value) : `${value > 0 ? '+' : ''}${value.toFixed(1)} 分`}`;
        })].join('<br/>') : '';
      },
    },
    legend: { type: 'scroll', top: 0, left: 'center', itemWidth: 14, itemHeight: 8, textStyle: { fontSize: 10, color: '#718198' }, data: ['规格差异（我方−竞品）', '成本差异（我方−竞品）'] },
    grid: { left: 50, right: 68, top: 44, bottom: rows.length > 5 ? 70 : 52 },
    xAxis: { type: 'category', data: rows.map(row => row.feature), axisLabel: { interval: 0, rotate: rows.length > 5 ? 24 : 0, width: 58, overflow: 'truncate', fontSize: 10, color: '#718198' }, axisTick: { alignWithLabel: true } },
    yAxis: [{ type: 'value', name: '规格分', min: -scoreAxis, max: scoreAxis, nameTextStyle: { fontSize: 10 }, axisLabel: { fontSize: 10, formatter: (value: number) => Number(value).toFixed(0) } }, { type: 'value', name: '成本差额', min: -costAxis, max: costAxis, nameTextStyle: { fontSize: 10 }, axisLabel: { fontSize: 10, formatter: (value: number) => money(value) } }],
    series: [{ name: '规格差异（我方−竞品）', type: 'bar', data: rows.map(row => row.specDiff === null ? null : Number(row.specDiff.toFixed(1))), barMaxWidth: 22, label: { show: true, position: 'top', formatter: (p: any) => p.value === null ? '' : `${Number(p.value) > 0 ? '+' : ''}${Number(p.value).toFixed(1)}`, fontSize: 10 }, itemStyle: { color: (params: any) => Number(params.value) >= 0 ? '#5B8FF9' : '#2A9D8F' } }, { name: '成本差异（我方−竞品）', type: 'line', yAxisIndex: 1, data: rows.map(row => row.costDiff === null ? null : row.costDiff), showSymbol: true, symbolSize: 6, label: { show: false }, itemStyle: { color: (params: any) => Number(params.value) >= 0 ? '#E76F51' : '#2A9D8F' }, lineStyle: { width: 2 } }],
  };

  return <>
    <Card className="cost-wall-panel" size="small" title="成本长城" extra={<Space size={6} wrap><Button size="small" onClick={()=>requestCompetitorReview({competitorId,projectId,skuCode})}>导入竞品 Excel</Button><Button size="small" disabled={!competitorId} onClick={()=>requestCompetitorReview({competitorId,projectId,skuCode,tab:'compare'})}>模块成本对照</Button>{fixedCompetitor?<Tag aria-label="当前对比竞品">{fixedCompetitor.brand} {fixedCompetitor.model}</Tag>:<Select aria-label="成本长城竞品" size="small" value={competitorId} loading={loading} placeholder="选择一个竞品" onChange={setCompetitorId} options={competitors.map(row => ({ value: row.id, label: `${row.brand} ${row.model}` }))} style={{ width: 210 }} />}<Button size="small" disabled={!competitorId} onClick={() => setEvidenceOpen(true)}>成本来源与区间</Button></Space>}>
      {competitorId ? <>
        <Button size="small" onClick={() => { const competitor=competitors.find(c => c.id===competitorId);localStorage.setItem('costhub-ai-prompt-pending',JSON.stringify({ prompt:`请只读分析项目 ${project?.code || projectId} 与竞品 ${competitor?.brand || ''} ${competitor?.model || ''} 的规格、模块投入和成本来源区间。先调用 compare_project_competitor（project_code=${project?.code || ''}，competitor_id=${competitorId}${skuCode?`，sku_code=${skuCode}`:''}）读取程序计算的模块差异，必要时 query_competitor_bom 分页追溯来源。读取本机资料，区分报价、拆机与假设，不将市场售价推算成制造成本，不累加重复支撑模块。列出最多五项需核实的问题、可能替代方案与缺口；缺失信息保持未知，内部 BOM 和价格不能上传云端。` }));window.dispatchEvent(new Event('costhub-ai-focus'));window.dispatchEvent(new Event('costhub-open-ai-prompt')); }}>让 AI 核对投入与替代方案</Button>
        <div className="cost-wall-howto"><strong>怎么用</strong><span>① 选择同档竞品</span><span>② 导入拆机 Excel，核对模块与成本依据</span><span>③ 读差异，记录需要研发 / 供应商核实的事项</span></div>
        <div className="planning-note">竞品市场售价 {money(selectedCompetitor?.market_price)} · 资料日期 {marketEvidence.date || '待补'} · 来源 {marketEvidence.source || '待补'}。售价与制造成本分开核对。</div>
        <Table size="small" pagination={false} rowKey="field" dataSource={(project?.category === '显示器' ? ['screen_size','resolution','refresh_rate','panel_type','specs'] : ['specs']).map((field) => ({ field,label:({ screen_size:'尺寸', resolution:'分辨率', refresh_rate:'刷新率', panel_type:'面板类型', specs:project?.category === '显示器' ? '补充规格' : '关键规格' } as Record<string,string>)[field],ours:(field === 'specs' ? [project?.category_specs,project?.specs].filter(Boolean).join(' / ') : project?.[field]) || '待补',theirs:selectedCompetitor?.[field] || '待补' }))} columns={[{ title:'规格事实',dataIndex:'label' },{ title:'我方',dataIndex:'ours' },{ title:'竞品（资料需核验）',dataIndex:'theirs' }]} />
        {contextMatches && <><Alert type={costComparison.basisConfirmed?'info':'warning'} message={`${project?.code || projectId}${skuCode?' / '+skuCode:' / 基础配置'} · 我方 ${money(costComparison.ourTotal)} · 竞品 ${costComparison.competitorRange?`${money(costComparison.competitorRange.min)}～${money(costComparison.competitorRange.max)}`:'待补证据'}`} description={`${costComparison.warning || ''} 未对应 ${costComparison.gaps?.unmapped || 0} 行；竞品成本未知 ${costComparison.gaps?.competitorUnknown || 0} 行`} /><Table aria-label="竞品模块成本事实" size="small" pagination={false} rowKey="module" scroll={{x:720}} dataSource={costComparison.rows} columns={[{title:'我方模块',dataIndex:'module',width:120},{title:'我方成本',render:(_:unknown,row:any)=>money(row.ourCost),width:110},{title:'竞品区间',render:(_:unknown,row:any)=>`${money(row.competitorMin)}～${money(row.competitorMax)}`,width:150},{title:'我方减竞品',render:(_:unknown,row:any)=>row.deltaMin==null?'待核对':`${money(row.deltaMin)}～${money(row.deltaMax)}`,width:160},{title:'下一步',render:(_:unknown,row:any)=><Space size={0} wrap>{costComparison.basisConfirmed && !costComparison.basisStale && row.deltaMin!=null && row.deltaMax!=null ? <Button type="link" onClick={()=>openNegotiationEvidence(projectId,skuId,{competitorId:competitorId!,module:row.module})}>准备谈价</Button> : <Button type="link" onClick={()=>setGapModule(row.module)}>查看缺口</Button>}<Button type="link" onClick={()=>trackComparison(row)}>记录谈价跟进</Button></Space>,width:190}]} /></>}
        {contextMatches && gapModule && <Alert type="warning" closable onClose={()=>setGapModule(undefined)} message={`${gapModule} · 谈价依据待补`} description={costComparison.basisStale?'产品规格或成本已变，请重新核对模块对应。':!costComparison.basisConfirmed?'请在模块成本对照中确认我方与竞品的模块及可比口径。':'请核对我方模块的数量、价格和竞品拆机成本区间。'} action={<Space wrap><Button size="small" onClick={()=>requestCompetitorReview({competitorId,projectId,skuCode,tab:'compare'})}>核对模块对应</Button><Button size="small" onClick={()=>setEvidenceOpen(true)}>核对拆机来源</Button></Space>} />}
        {contextMatches && moduleChart && <AnalysisChartCard key={`${projectId}:${competitorId}:${skuCode}`} chart={moduleChart} />}
        <Collapse defaultActiveKey={fixedCompetitor?['value']:[]} items={[{key:'value',label:'产品价值与规格评分（可选）',children:<><p className="planning-note">需要讨论产品取舍时，再配置维度、支撑模块并给双方评分；评分不影响上面的真实模块成本。</p><Button size="small" icon={<SettingOutlined />} onClick={() => void openConfig()}>编辑维度与支撑模块</Button>
        <div className="planning-note">规格差异 = 我方分 − 竞品分；成本差异按竞品成本区间计算，图中线条是区间中点。竞品 BOM {theirRange ? `${money(theirRange.min)}～${money(theirRange.max)}` : '待补证据'}，我方 {money(ownTotal)}。估算及旧数据来源待核验；同一模块可支撑多个维度，各维度金额不能相加。</div>
        <ReactECharts aria-label="成本长城" echarts={echarts} option={chart} style={{ height: 300 }} onEvents={{ click: (event: any) => { const row = rows[event.dataIndex]; if (row) setSelectedDimension(row.key); } }} />
        <Space style={{ margin: '6px 0' }} wrap><Select aria-label="筛选成本长城维度" allowClear placeholder="全部维度 · 点击图表查看支撑模块" value={selectedDimension} onChange={setSelectedDimension} options={rows.map(row => ({ value: row.key, label: row.feature }))} style={{ minWidth: 240 }} /></Space>
        <Table size="small" pagination={false} rowKey="key" scroll={{x:880}} dataSource={selectedDimension == null ? rows : rows.filter(row => row.key === selectedDimension)} columns={[
          { title: '维度', dataIndex: 'feature' },
          { title: '我方分', dataIndex: 'ourScore', render: (v: number | null, row: any) => <InputNumber size="small" min={0} max={10} step={0.5} placeholder="待评分" value={v ?? undefined} onChange={value => { const next = scoreValue(value); setOurScores(scores => ({ ...scores, [row.key]: next })); void saveScore('project', projectId, row.key, next); }} /> },
          { title: '竞品分', dataIndex: 'theirScore', render: (v: number | null, row: any) => <InputNumber size="small" min={0} max={10} step={0.5} placeholder="待评分" value={v ?? undefined} onChange={value => { const next = scoreValue(value); setTheirScores(scores => ({ ...scores, [row.key]: next })); if (competitorId) void saveScore('competitor', competitorId, row.key, next); }} /> },
          { title: '规格差异', dataIndex: 'specDiff', render: (v: number | null) => v === null ? <Tag>待评分</Tag> : <Tag color={v > 0 ? 'green' : v < 0 ? 'red' : 'default'}>{v > 0 ? '+' : ''}{v.toFixed(1)}</Tag> },
          { title: '成本差异区间', render: (_:unknown,row:any) => row.low === null ? <Tag>待补证据</Tag> : <span>{money(row.low)}～{money(row.high)}{row.weak>0 && <small>（含估算/待核验来源）</small>}</span> },
          { title: '支撑模块', dataIndex: 'mapped', ellipsis: true },
          { title:'下一步',dataIndex:'action' },
        ]} />
        </>}]} />
      </> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="先选择同品类竞品，导入拆机资料后核对成本" />}
    </Card>
    {follow && <MeasureFollowUpModal projectId={projectId} value={follow} onClose={()=>setFollow(undefined)} onSaved={()=>setFollow(undefined)} />}
    {competitorId && <CompetitorCostEvidenceModal competitorId={competitorId} open={evidenceOpen} onClose={() => setEvidenceOpen(false)} onSaved={async () => setCompetitorBOM(await getCompetitorBOMs(competitorId))} />}
    <Modal title={`编辑成本长城 · ${project?.name || '当前项目'}`} open={configOpen} width={820} confirmLoading={savingConfig} okText="保存本项目配置" cancelText="取消" onCancel={() => setConfigOpen(false)} onOk={() => void saveConfig()}>
      <div className="cost-wall-config-help">维度名称、启用状态和支撑模块只保存到当前项目。支撑模块用于把该维度的成本差异下钻到对应模块；未配置时成本差异留空。</div>
      <div className="cost-wall-config-list">
        {draftDimensions.map(row => {
          const featureId = Number(row.feature_id);
          const selected = moduleOptions.filter(module => (draftLinks[module] || []).includes(featureId));
          return <div className="cost-wall-config-row" key={`${featureId}-${row.sort_order}`}>
            <Input size="small" value={row.name} onChange={event => setDraftDimensions(list => list.map(item => item.feature_id === row.feature_id ? { ...item, name: event.target.value } : item))} aria-label="维度名称" />
            <Select size="small" mode="multiple" showSearch maxTagCount="responsive" value={selected} placeholder="选择支撑模块" options={moduleOptions.map(module => ({ value: module, label: module }))} onChange={modules => setDraftLinks(current => { const next = { ...current }; moduleOptions.forEach(module => { const ids = (next[module] || []).filter(id => id !== featureId); if (modules.includes(module)) ids.push(featureId); next[module] = ids; }); return next; })} />
            <Button size="small" type="text" danger={Number(row.enabled) !== 0} onClick={() => setDraftDimensions(list => list.map(item => item.feature_id === row.feature_id ? { ...item, enabled: Number(item.enabled) === 0 ? 1 : 0 } : item))}>{Number(row.enabled) !== 0 ? '停用' : '启用'}</Button>
          </div>;
        })}
      </div>
      <Space.Compact block className="cost-wall-config-add"><Input size="small" value={newDimension} onChange={event => setNewDimension(event.target.value)} placeholder="新增维度，例如：接口稳定性" onPressEnter={addDraftDimension} /><Button size="small" icon={<PlusOutlined />} onClick={addDraftDimension}>新增维度</Button></Space.Compact>
    </Modal>
  </>;
}
