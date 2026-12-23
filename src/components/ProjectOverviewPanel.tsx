import { formatMoney } from '../formatMoney';
import { Alert, message } from '../uiFeedback';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Card, Empty, Select, Spin, Tag } from 'antd';
import { freezeProjectStage, getCostLayerSummary, getProjectBOMVersions, getProjectTargetVersions, getTenderDecision, getTenderOverview, getWorkLogs } from '../db';
import { bomExtendedCostStrict } from '../ai/contracts';
import ReactECharts from './InteractiveChart';
import echarts from '../echartsSetup';
import { projectDecisionQueue } from '../projectDecisionQueue';
import { savingAmounts, savingDetail } from '../savingConfirmation';
import {usePageActivity} from '../pageActivity';

type Props = {
  project: any;
  boms: any[];
  targets: any[];
  measures: any[];
  reviews: any[];
  snapshots: any[];
  suppliers?: any[];
  referenceProject?: any;
  referenceBoms?: any[];
  compact?: boolean;
  configurationBasis?: string;
  onOpen?: (tab: string) => void;
};

const LAYER_LABELS: Record<string, string> = { material: '物料', packaging: '包材', odm_processing: 'ODM加工费' };
const STAGES = ['Charter', 'CDCP', 'PDCP', 'ADCP', '量产后降本'];

function money(value: unknown) {
  if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) return '待补证据';
  return `¥${formatMoney(Number(value))}`;
}

function stageOf(project: any) {
  if (STAGES.includes(project?.stage)) return project.stage;
  if (STAGES.includes(project?.project_stage)) return project.project_stage;
  return project?.status === '已完成' ? '量产后降本' : 'Charter';
}

export default function ProjectOverviewPanel({ project, boms, targets, measures, reviews, snapshots, suppliers = [], referenceProject, referenceBoms = [], compact=false, configurationBasis, onOpen }: Props) {
  const pageActive=usePageActivity();
  const [summary, setSummary] = useState<any>(null);
  const [versions, setVersions] = useState<any[]>([]);
  const [targetVersions, setTargetVersions] = useState<any[]>([]);
  const [tenderOverview, setTenderOverview] = useState<any>(null);
  const [tenderDecision, setTenderDecision] = useState<any>(null);
  const [workLogs, setWorkLogs] = useState<any[]>([]);
  const [timelineSnapshots, setTimelineSnapshots] = useState<any[]>(snapshots);
  const [stage, setStage] = useState('Charter');
  const [freezingStage, setFreezingStage] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const loadSeq = useRef(0);

  useEffect(() => {
    if (!pageActive || !project?.id) return;
    const seq = ++loadSeq.current;
    setLoading(true);
    setError('');
    setStage(stageOf(project));
    setTimelineSnapshots(snapshots);
    Promise.all([getCostLayerSummary(project.id), getProjectBOMVersions(project.id), compact ? Promise.resolve([]) : getProjectTargetVersions(project.id), getTenderOverview(project.id), getTenderDecision(project.id), compact ? Promise.resolve([]) : getWorkLogs('', '', '', '', Number(project.id))])
      .then(([nextSummary, nextVersions, nextTargetVersions, nextTenderOverview, nextTenderDecision, nextWorkLogs]) => {
        if (seq !== loadSeq.current) return;
        setSummary(nextSummary);
        setVersions(nextVersions);
        setTargetVersions(nextTargetVersions);
        setTenderOverview(nextTenderOverview);
        setTenderDecision(nextTenderDecision);
        setWorkLogs(nextWorkLogs);
      })
      .catch((reason: any) => { if (seq === loadSeq.current) setError(String(reason?.message || reason || '项目总览载入失败')); })
      .finally(() => { if (seq === loadSeq.current) setLoading(false); });
    return () => { loadSeq.current++; };
  }, [project, project?.id, project?.stage, project?.project_stage, project?.status, boms, snapshots, compact,pageActive]);

  const latestFrozen = versions.find(version => version.status === 'frozen');
  const latestTarget = targetVersions.find(version => version.status === 'frozen') || targetVersions[0];
  const targetCost = Number(latestTarget?.target_cost || project.financial_target_cost || targets.reduce((sum, row) => sum + Number(row.target_cost || 0), 0));
  const openMeasures = measures.filter(row => !['已完成', '已实现', '已取消', '未实现', '放弃', '完成', 'closed'].includes(row.status));
  const realizedSaving = measures.reduce((sum,row) => { const detail=savingDetail(row.saving_detail_json);return sum+(detail ? savingAmounts(detail).actual ?? 0 : 0); },0);
  const priorityTasks = projectDecisionQueue(project,boms,summary?.missingCostRows || [],tenderOverview?.batches || [],measures);
  const lowestQuote = Number(tenderOverview?.summary?.bestFullQuote || 0) > 0 ? { quoted_price: tenderOverview.summary.bestFullQuote, supplier_name: '当前轮最低可比报价' } : suppliers.filter(row => Number(row.quoted_price) > 0).sort((a, b) => Number(a.quoted_price) - Number(b.quoted_price))[0];
  const currentStage = stage;
  const nextStage = STAGES[Math.min(STAGES.indexOf(currentStage) + 1, STAGES.length - 1)];
  const domainRows = useMemo(() => {
    const costs = new Map<string, { value: number; unknown: boolean }>();
    (summary?.rows || boms).forEach((row: any) => {
      const domain = String(row.main_category || '其他');
      const current = costs.get(domain) || { value: 0, unknown: false };
      const lineTotal = bomExtendedCostStrict(row);
      if (lineTotal === null) current.unknown = true;
      else current.value += lineTotal;
      costs.set(domain, current);
    });
    const targetMap = new Map(targets.map(row => [String(row.domain || '其他'), Number(row.target_cost || 0)]));
    return [...costs.entries()].map(([domain, current]) => ({ domain, current: current.unknown ? null : current.value, unknown: current.unknown, target: targetMap.get(domain) || 0, gap: current.unknown ? null : current.value - (targetMap.get(domain) || 0) })).sort((a, b) => (b.current || 0) - (a.current || 0));
  }, [summary, boms, targets]);
  const layerChartRows = useMemo(() => summary?.missingCostRows?.length ? [] : Object.entries(LAYER_LABELS).map(([key, name]) => ({ name, value: Number(summary?.layers?.[key] || 0) })).filter(row => row.value > 0), [summary]);
  const layerChartOption = useMemo(() => ({
    animationDuration: 500,
    color: ['#2f6fed', '#7ec8a1', '#f2b861', '#9daec3'],
    tooltip: { trigger: 'item', formatter: (params: any) => `${params.name}<br/>${money(params.value)}（${params.percent}%）` },
    legend: { orient: 'vertical', left: '2%', top: 'middle', textStyle: { fontSize: 10, color: '#718198' } },
    series: [{ type: 'pie', radius: ['56%', '76%'], center: ['68%', '50%'], label: { show: false }, labelLine: { show: false }, data: layerChartRows }],
  }), [layerChartRows]);
  const domainChartRows = useMemo(() => domainRows.slice(0, 6).reverse(), [domainRows]);
  const domainChartOption = useMemo(() => ({
    animationDuration: 500,
    color: ['#2f6fed', '#c6d4e6'],
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, valueFormatter: (value: number) => money(value) },
    legend: { top: 0, right: 0, textStyle: { fontSize: 10, color: '#718198' } },
    grid: { left: 78, right: 16, top: 28, bottom: 22 },
    xAxis: { type: 'value', axisLabel: { fontSize: 10, color: '#8a9bb0', formatter: (value: number) => `¥${value}` }, splitLine: { lineStyle: { color: '#edf1f6' } } },
    yAxis: { type: 'category', data: domainChartRows.map(row => row.domain), axisLabel: { fontSize: 10, color: '#52667d' }, axisTick: { show: false } },
    series: [{ name: '当前成本', type: 'bar', barMaxWidth: 12, data: domainChartRows.map(row => row.current) }, { name: '目标成本', type: 'bar', barMaxWidth: 12, data: domainChartRows.map(row => row.target) }],
  }), [domainChartRows]);
  const trendChartRows = useMemo(() => [...timelineSnapshots].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || ''))), [timelineSnapshots]);
  const trendChartOption = useMemo(() => ({
    animationDuration: 500,
    color: ['#2f6fed'],
    tooltip: { trigger: 'axis', valueFormatter: (value: number) => money(value) },
    grid: { left: 52, right: 16, top: 18, bottom: 28 },
    xAxis: { type: 'category', boundaryGap: false, data: trendChartRows.map(row => String(row.created_at || '')), axisLabel: { fontSize: 10, color: '#8a9bb0', formatter: (value: string) => value.slice(5, 10) }, axisLine: { lineStyle: { color: '#dbe3ed' } } },
    yAxis: { type: 'value', axisLabel: { fontSize: 10, color: '#8a9bb0', formatter: (value: number) => `¥${value}` }, splitLine: { lineStyle: { color: '#edf1f6' } } },
    series: [{ name: '标准成本', type: 'line', smooth: true, showSymbol: true, symbolSize: 7, data: trendChartRows.map(row => row.cost_status === 'unknown' || row.total_cost == null || row.total_cost === '' || !Number.isFinite(Number(row.total_cost)) || Number(row.total_cost) < 0 ? null : Number(row.total_cost)), lineStyle: { width: 3 }, areaStyle: { opacity: 0.12 } }],
  }), [trendChartRows]);
  const specDiffCount = referenceProject ? ['category', ...(project?.category === '显示器' ? ['screen_size', 'resolution', 'refresh_rate', 'panel_type'] : []), 'category_specs', 'specs'].filter(key => String(project?.[key] || '') !== String(referenceProject?.[key] || '')).length : null;
  const completeness = useMemo(() => {
    const checks = [boms.length > 0, !summary?.missingCostRows?.length, boms.every(row => Boolean(row.module_name)), Boolean(targetCost), Boolean(latestFrozen), Boolean(tenderOverview?.batches?.length)];
    return Math.round(checks.filter(Boolean).length / checks.length * 100);
  }, [boms, summary, targetCost, latestFrozen, tenderOverview]);
  const latestDataAt = [project.updated_at, ...snapshots.map(row => row.created_at), ...versions.map(row => row.frozen_at || row.created_at), ...targetVersions.map(row => row.frozen_at || row.created_at), tenderDecision?.updatedAt, tenderOverview?.currentRound?.createdAt].filter(Boolean).sort().at(-1) || '—';
  const timeline = useMemo(() => [
    ...timelineSnapshots.map(row => ({ at: row.created_at, label: row.change_reason || '成本快照', detail: `标准成本 ${money(row.total_cost)}`, tone: 'blue' })),
    ...versions.map(row => ({ at: row.frozen_at || row.created_at, label: `冻结 ${row.version_name || `BOM v${row.version_no}`}`, detail: `版本成本 ${money(row.total_cost)}`, tone: 'green' })),
    ...targetVersions.map(row => ({ at: row.frozen_at || row.created_at, label: `冻结目标 v${row.version_no}`, detail: `目标 ${money(row.target_cost)}`, tone: 'orange' })),
    ...reviews.map(row => ({ at: row.reviewed_at, label: `${row.stage || '阶段'}评审`, detail: `评审成本 ${money(row.reviewed_cost)}`, tone: 'purple' })),
    ...(tenderOverview?.events || []).map((row: any) => ({ at: row.createdAt, label: `报价 · ${row.summary}`, detail: row.actor || '报价工作台', tone: 'gold' })),
    ...workLogs.map(row => ({ at: row.log_date || row.created_at, label: row.title || '工作记录', detail: `${row.stage ? `${row.stage} · ` : ''}${row.content || ''}`, tone: row.record_type === 'risk' ? 'red' : 'gray' })),
  ].filter(row => row.at).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 12), [timelineSnapshots, versions, targetVersions, reviews, tenderOverview, workLogs]);

  const freezeStage = async () => {
    setFreezingStage(true);
    try { await freezeProjectStage(Number(project.id), stage); message.success(`已冻结阶段：${stage}`); const [nextSnapshots, nextWorkLogs] = await Promise.all([import('../db').then(db => db.getProjectCostSnapshots(Number(project.id))), getWorkLogs('', '', '', '', Number(project.id))]); setTimelineSnapshots(nextSnapshots); setWorkLogs(nextWorkLogs); window.dispatchEvent(new CustomEvent('costhub-project-saved', { detail: { projectId: project.id } })); window.dispatchEvent(new CustomEvent('costhub-project-bom-updated')); }
    catch (reason: any) { message.error(`阶段冻结失败：${String(reason?.message || reason)}`); }
    finally { setFreezingStage(false); }
  };

  if (!project?.id) return <Empty description="请选择项目" />;
  if (loading && !summary) return <div className={compact ? 'project-brief-loading' : 'project-overview-loading'}><Spin /></div>;
  if (error && !summary) return <Alert type="error" showIcon message="项目总览载入失败" description={error} />;
  const layers = summary?.missingCostRows?.length ? {} : (summary?.layers || { material: 0, packaging: 0, odm_processing: 0 });
  const gap = targetCost > 0 && summary?.standardCost != null ? Number(summary.standardCost) - targetCost : null;

  if (compact) return <section className="project-brief" aria-label="项目当前成本与待办">
    <dl className="project-brief-facts">
      <div><dt>报价记录</dt><dd>{tenderOverview?.batches?.length || 0} 批报价</dd></div>
      <div><dt>BOM 依据</dt><dd>{configurationBasis || `${boms.length} 行当前 BOM`}</dd></div>
    </dl>
    {error && <Alert type="warning" message="项目摘要刷新失败，以下为上次读取的数据" description={error} />}
    {priorityTasks.length > 0 && <div className="project-priority-list" aria-label="优先处理"><strong>待处理</strong>{priorityTasks.slice(0,3).map(task => <button type="button" key={task.key} title={task.detail} onClick={() => { if(onOpen)onOpen(task.tab);else window.dispatchEvent(new CustomEvent('costhub-open-project',{detail:{pid:project.id,tab:task.tab}})); }}><span>{task.title}</span><b aria-hidden="true">→</b></button>)}{priorityTasks.length > 3 && <small>另有 {priorityTasks.length - 3} 项</small>}</div>}
  </section>;

  return (
    <section className="project-overview-panel" aria-labelledby="project-overview-title">
      <div className="project-overview-heading">
        <div><span className="eyebrow">项目决策摘要</span><h2 id="project-overview-title">当前阶段：{currentStage}</h2><p>下一节点：{nextStage} · 数据以当前 BOM、冻结版本和已确认目标为准</p></div>
        <div className="project-overview-stage-actions"><Select size="small" value={stage} onChange={setStage} options={STAGES.map(value => ({ value, label: value }))} aria-label="项目阶段" /><Button size="small" type="primary" loading={freezingStage} onClick={() => void freezeStage()}>冻结阶段</Button>{latestFrozen ? <Tag color="green">已冻结 {latestFrozen.version_name || `BOM v${latestFrozen.version_no}`}</Tag> : <Tag color="orange">尚未冻结 BOM</Tag>}</div>
      </div>
      <Card size="small" title="本项目优先处理">
        {priorityTasks.length ? <div className="overview-layer-list">{priorityTasks.slice(0,5).map(task => <div className="overview-layer-row" key={task.key}><div><strong>{task.title}</strong><p>{task.detail}</p></div><Button onClick={() => window.dispatchEvent(new CustomEvent('costhub-open-project',{ detail:{ pid:project.id,tab:task.tab } }))}>去处理</Button></div>)}</div> : <p>暂无阻断事项，可进入报价审核对照历史轮次，或用成本长城核对竞品投入。</p>}
      </Card>
      <div className="project-overview-kpi-grid">
        <Card size="small"><span className="overview-kpi-label">标准成本</span><strong className="overview-kpi-value">{money(summary?.standardCost)}</strong><small>可分解 {money(summary?.decomposable)} + 平台费 {money(summary?.platformFee)}</small></Card>
        <Card size="small"><span className="overview-kpi-label">目标差距</span><strong className={`overview-kpi-value ${gap !== null && gap > 0 ? 'is-danger' : gap === null ? '' : 'is-good'}`}>{targetCost ? money(gap) : '未设目标'}</strong><small>{targetCost ? (gap === null ? '成本证据未完整' : gap > 0 ? '高于当前冻结目标' : '已达目标') : '先确认基线和目标版本'}</small></Card>
        <Card size="small"><span className="overview-kpi-label">开放措施</span><strong className="overview-kpi-value">{openMeasures.length}</strong><small>人工确认实际采购收益 {money(realizedSaving)}；需核对措施是否重叠</small></Card>
        <Card size="small"><span className="overview-kpi-label">最低整机报价</span><strong className="overview-kpi-value">{lowestQuote ? money(lowestQuote.quoted_price) : '暂无'}</strong><small>{lowestQuote?.supplier_name || '等待供应商报价'}</small></Card>
      </div>
      <div className="overview-visual-grid">
        <Card size="small" title="成本结构占比">
          {layerChartRows.length ? <ReactECharts echarts={echarts} option={layerChartOption} notMerge style={{ height: 210 }} /> : <div className="overview-chart-empty">暂无成本结构数据</div>}
        </Card>
        <Card size="small" title="领域成本 vs 目标">
          {domainChartRows.length ? <ReactECharts echarts={echarts} option={domainChartOption} notMerge style={{ height: 210 }} /> : <div className="overview-chart-empty">暂无领域成本数据</div>}
        </Card>
        <Card size="small" title="标准成本版本趋势" className="overview-chart-wide">
          {trendChartRows.length > 1 ? <ReactECharts aria-label="标准成本版本趋势" echarts={echarts} option={trendChartOption} notMerge style={{ height: 210 }} /> : <div className="overview-chart-empty">冻结多个成本版本后显示趋势</div>}
        </Card>
      </div>
      <div className="overview-detail-grid">
        <Card size="small" title="四层成本结构"><div className="overview-layer-list">{Object.entries(layers).map(([key, value]) => <div className="overview-layer-row" key={key}><span>{LAYER_LABELS[key] || key}</span><b>{money(value)}</b><em>{summary?.decomposable ? `${(Number(value) / summary.decomposable * 100).toFixed(1)}%` : '—'}</em></div>)}<div className="overview-layer-row overview-layer-total"><span>平台费</span><b>{money(summary?.platformFee)}</b><em>{Number(project.platform_fee_rate || 0)}%</em></div></div>{summary?.missingCostRows?.length > 0 && <Alert className="overview-alert" type="warning" showIcon message={`${summary.missingCostRows.length} 行缺少有效成本，未按 0 元当作已完成`} />}</Card>
        <Card size="small" className="overview-reference-card" title="项目参照、版本与完整性"><div className="overview-check-grid"><span>BOM当前行数 <b>{boms.length}</b></span><span>冻结BOM版本 <b>{versions.length}</b></span><span>目标版本 <b>{targetVersions.length}</b></span><span>报价批次 <b>{tenderOverview?.batches?.length || 0}</b></span><span>阶段评审 <b>{reviews.length}</b></span><span>数据完整度 <b>{completeness}%</b></span></div><div className="overview-reference-row"><span>主要参照项目</span><b>{referenceProject ? `${referenceProject.code || ''} ${referenceProject.name || ''}` : '未选择'}</b><em>{referenceProject ? `规格差异 ${specDiffCount} 项 · 参照 BOM ${referenceBoms.length} 行` : '成本策划中可选择已冻结参照项目'}</em></div><div className="overview-reference-row"><span>最低报价 / 定点 ODM</span><b>{lowestQuote ? `${lowestQuote.supplier_name || '待确认'} · ${money(lowestQuote.quoted_price)}` : '暂无报价'}</b><em>{tenderDecision?.status === 'selected' ? '已定点' : tenderDecision?.status === 'cancelled' ? '已取消' : '未定点'}</em></div>{!latestFrozen && <Alert className="overview-alert" type="info" showIcon message="建议先在成本策划中冻结当前 BOM，后续目标、Charter 和成本报告才能追溯。" />}{latestTarget && <div className="overview-version-note">最新目标版本 v{latestTarget.version_no}：目标 {money(latestTarget.target_cost)}，挑战缺口 {money(latestTarget.challenge_gap)}。</div>}{tenderOverview?.currentRound && <div className="overview-version-note">当前报价：第{tenderOverview.currentRound.roundNo}轮 · {tenderOverview.currentRound.name} · 可比覆盖 {Math.round((tenderOverview.summary?.comparableCoverage || 0) * 100)}%。</div>}</Card>
        <Card size="small" title="领域目标达成"><div className="overview-domain-list">{domainRows.length ? domainRows.slice(0, 8).map(row => <div className="overview-domain-row" key={row.domain}><span>{row.domain}</span><b>{money(row.current)}</b><small>{row.unknown ? '待补证据，无法判断' : row.target ? `目标 ${money(row.target)} · ${row.gap !== null && row.gap <= 0 ? '达成' : `超支 ${money(row.gap)}`}` : '未设目标'}</small></div>) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无有效 BOM 成本" />}</div></Card>
        <Card size="small" title="数据新鲜度"><div className="overview-freshness"><strong>{latestDataAt}</strong><span>最近一次项目数据更新</span><span>{summary?.missingCostRows?.length ? `缺少成本 ${summary.missingCostRows.length} 行` : '成本字段完整'}</span><span>{openMeasures.length ? `待处理措施 ${openMeasures.length} 条` : '暂无开放措施'}</span></div></Card>
      </div>
      <Card size="small" title="不可变时间线" className="overview-timeline-card">{timeline.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无快照、版本或评审记录" /> : <div className="overview-timeline">{timeline.map((row, index) => <div className="overview-timeline-row" key={`${row.at}-${row.label}-${index}`}><i className={`timeline-dot ${row.tone}`} /><time>{row.at}</time><div><b>{row.label}</b><span>{row.detail}</span></div></div>)}</div>}</Card>
    </section>
  );
}
