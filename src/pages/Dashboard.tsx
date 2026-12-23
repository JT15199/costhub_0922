import { formatMoney } from '../formatMoney';
import {usePageActivity} from '../pageActivity';
import {getProjectOverviews,watchProjectOverviews} from '../projectOverviewData';
import { message, Alert } from '../uiFeedback';
import { openInsightCenter } from '../insightNavigation';
import { useEffect, useRef, useState } from 'react';
import './Dashboard.css';
import { Spin, Tag, Button, Empty, Modal, Input, Table, Select, Popover } from 'antd';
import { BarChartOutlined, AimOutlined, AppstoreOutlined, FolderOutlined, FileSearchOutlined, FallOutlined, ArrowRightOutlined, CheckCircleOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import ReactECharts from '../components/InteractiveChart';
import { getDashboardStats, getProjects, getInsights, getSetting, getProductionCostSavings, getProductionSavingYears, getQuoteReviewDraftSummaries, getPendingTenderQuoteTasks, getDb } from '../db';
import type { DashboardStats, ProductionCostSaving } from '../types';
import { productionSavingBenefit, productionSavingContributions, productionSavingGroup, type SavingDimension } from '../productionSavingInsight';
import { summarizeTargets, type TargetStatus } from '../targetInsight';
import { getRecentPartPriceChanges } from '../auditStore';
import { getDailyCloudUsage } from '../db/settings';
import { costWithPlatformFee } from '../platformFee';
import { MaterialPriceDigest } from '../components/MaterialPriceBoard';

interface DashboardProps {
  onNavigate?: (key: string) => void;
}

// 直达项目页并选中项目
function goProject(onNavigate: ((key: string) => void) | undefined, pid: number,details:Record<string,unknown>={}) {
  onNavigate?.('projects');
  window.dispatchEvent(new CustomEvent('costhub-open-project', { detail: { pid,...details } }));
}
// 打开报价情报中心
function openAiCenter(onNavigate: ((key: string) => void) | undefined) {
  openInsightCenter(onNavigate, 'diff');
}

interface DashboardRedesignProps {
  workflowTasks:{projectId:number;label:string;detail:string;tab:string;hash?:string;measureId?:number;quoteBatchId?:number}[];
  costHistory?: Record<number, any[]>;
  projectSkus: Record<number, any[]>;
  refreshError: string;
  refreshing: boolean;
  stats: DashboardStats;
  projects: any[];
  productionSavings: ProductionCostSaving[];
  productionTarget: number;
  savingYear?: number;
  savingYears?: number[];
  savingsLoading?: boolean;
  onSavingYearChange?: (year: number) => void;
  projCosts: { name: string; cost: number | null; costStatus?: string; projectId?: number }[];
  snapshotChanges: { projectId: number; oldCost: number; newCost: number; pct: number; reason: string; at: string }[];
  missedByProject: { projectId: number; code: string; domains: string[]; worstDomain: string; worstRate: number }[];
  targetedProjectIds: number[];
  unknownTargetCount: number;
  unreadInsights: any[];
  recentPriceChanges: any[];
  cloudUsage: { count: number; tokens: number };
  cloudLimit: number;
  onNavigate?: (key: string) => void;
}

function DashboardRedesign({
  costHistory = {}, projectSkus, refreshError, refreshing, stats, projects, productionSavings, productionTarget, projCosts, snapshotChanges, missedByProject, targetedProjectIds, unknownTargetCount,workflowTasks,
  unreadInsights, recentPriceChanges, cloudUsage, cloudLimit,
  onNavigate, savingYear = new Date().getFullYear(), savingYears = [new Date().getFullYear()], savingsLoading = false, onSavingYearChange,
}: DashboardRedesignProps) {
  const [savingsOpen, setSavingsOpen] = useState(false);
  const [contributionBy, setContributionBy] = useState<SavingDimension>('category');
  const [savingGroup, setSavingGroup] = useState<{ name: string; keys: string[] }>();
  const [hoveredContribution, setHoveredContribution] = useState<{ index: number; chart: boolean }>();
  useEffect(() => { setSavingGroup(undefined); setHoveredContribution(undefined); }, [savingYear]);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [costSearch, setCostSearch] = useState('');
  const [costCategory, setCostCategory] = useState<string>();
  const [historyProject, setHistoryProject] = useState<any>(null);
  const overviewRows = projects.flatMap(project => {
    const bom = projCosts.find(row => row.projectId === project.id)?.cost ?? null;
    const rate = project.platform_fee_rate ?? 0;
    const base = { ...project, projectId: project.id, key: 'project:' + project.id, category: project.category || '未分类', bom, rate,
      total: costWithPlatformFee(bom, rate).total, configuration: project.base_config || '基础配置', difference: '父项目基础 BOM' };
    return [base, ...(projectSkus[project.id] || []).map(sku => ({ ...base, ...sku, key: 'sku:' + sku.id,
      skuId: sku.id, projectId: project.id, code: project.code, name: project.name, configuration: sku.sku_name || sku.sku_code }))];
  });
  const shownCosts = overviewRows.filter(row => (!costCategory || row.category === costCategory) &&
    [row.code, row.name, row.category, row.configuration, row.sku_code, row.difference, row.supplier_name].join(' ').toLowerCase().includes(costSearch.trim().toLowerCase()));
  const money = (value: number | null) => value == null ? '待补充' : `¥${value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const [compactPanel, setCompactPanel] = useState('projects');
  const [showAllTasks,setShowAllTasks]=useState(false);
  const [taskFilter,setTaskFilter]=useState<'all'|'quotes'|'targets'>('all');
  const tasksPanel=useRef<HTMLElement>(null);
  const showTasks=(filter:typeof taskFilter)=>{
    setTaskFilter(filter);setShowAllTasks(true);setCompactPanel('todo');
    requestAnimationFrame(()=>{
      tasksPanel.current?.scrollIntoView({block:'start'});
      tasksPanel.current?.focus({preventScroll:true});
    });
  };
  const projectById = new Map(projects.map(p => [p.id, p]));
  const projectOrder = [...projects]
    .sort((a, b) => Number(b.status === '进行中') - Number(a.status === '进行中'))
    .slice(0, 5);
  const decreasedCosts = snapshotChanges.filter(item => item.newCost < item.oldCost).length;
  const latestChange = [...snapshotChanges].sort((a, b) => b.at.localeCompare(a.at))[0];
  // 项目之间是类别比较，不使用会暗示时间连续性的曲线；改用排序式成本分布展示项目层级。
  const costRows = [...projCosts].filter(row => row.cost != null && Number.isFinite(row.cost)).sort((a, b) => (b.cost || 0) - (a.cost || 0));
  const [costPage, setCostPage] = useState(0);
  const costPages = Math.max(1, Math.ceil(costRows.length / 6));
  const currentCostPage = Math.min(costPage, costPages - 1);
  const visibleCosts = costRows.slice(currentCostPage * 6, currentCostPage * 6 + 6);
  const maxCost = costRows[0]?.cost || 1;
  const tasks: { kind?:'quotes'|'targets'; label: string; action: string; onClick: () => void }[] = [];
  workflowTasks.forEach(task=>tasks.push({kind:task.hash && !task.quoteBatchId?'quotes':undefined,label:task.label,action:task.detail,onClick:()=>{
    const review=task.hash?{projectId:task.projectId,resume:true,hash:task.hash,locateIssues:taskFilter==='quotes'}:null;
    if(review)(window as any).__costhub_pending_quote_review=review;
    goProject(onNavigate,task.projectId,{tab:task.tab,measureId:task.measureId,quoteBatchId:task.hash?undefined:task.quoteBatchId});
    if(review)window.dispatchEvent(new CustomEvent('costhub-quote-review-request',{detail:review}));
  }}));
  (taskFilter==='targets'?missedByProject:missedByProject.slice(0,2)).forEach(item => tasks.push({kind:'targets',
    label: `复核 ${item.code} 的${item.worstDomain || '目标成本'}偏差`, action: '查看项目 →', onClick: () => goProject(onNavigate,item.projectId,{tab:'analysis',targetDomain:item.worstDomain}),
  }));
  const firstInsight = unreadInsights[0];
  if (firstInsight) tasks.push({
    label: `确认报价差异：${firstInsight.module_name || '待审模块'}`, action: '打开情报 →', onClick: () => openInsightCenter(onNavigate,'diff',firstInsight.id),
  });
  const pendingQuoteCount=tasks.filter(task=>task.kind==='quotes').length;
  const matchingTasks=taskFilter==='all'?tasks:tasks.filter(task=>task.kind===taskFilter);
  const visibleTasks=showAllTasks?matchingTasks:matchingTasks.slice(0,3);
  // 优先显示尚未处理的报价差异，再提供历史参考价下降的谈价线索。
  const decisionItems = (() => {
    const insightItems = unreadInsights.flatMap((insight: any) => {
      let rows: any[] = [];
      try { const parsed = JSON.parse(insight.insight_json || '[]'); rows = Array.isArray(parsed) ? parsed : []; } catch { rows = []; }
      return rows.map((row: any) => ({
        title: row.name || row.model || insight.module_name || '待审物料',
        detail: `${insight.module_name || '报价模块'} · ${Array.isArray(row.rows) ? row.rows.length : 0} 条报价`,
        amount: Number(row.diff || row.delta || row.amount || 0),
        action: '打开情报 →',
        onClick: () => openInsightCenter(onNavigate,'diff',insight.id),
      }));
    }).filter((item: any) => item.amount > 0);
    if (insightItems.length > 0) return insightItems.sort((a: any, b: any) => b.amount - a.amount).slice(0, 3);
    return recentPriceChanges
      .map((item: any) => ({
        title: item.name || item.model || '物料参考价变化',
        detail: '历史参考价下降 · 核对报价条件后用于谈价',
        amount: Number(item.old_cost || 0) - Number(item.new_cost || 0),
        action: '查看器件 →',
        onClick: () => window.dispatchEvent(new CustomEvent('costhub-open-part-record',{detail:{id:item.part_id}})),
      }))
      .filter((item: any) => item.amount > 0)
      .sort((a: any, b: any) => b.amount - a.amount)
      .slice(0, 3);
  })();

  const annualBenefit = productionSavings.reduce((sum, row) => sum + productionSavingBenefit(row), 0);
  const targetRate = productionTarget > 0 ? Math.max(0, Math.min(100, annualBenefit / productionTarget * 100)) : 0;
  const remainingTarget = Math.max(0, productionTarget - annualBenefit);
  const coveredProjects = new Set(productionSavings.map(row => row.project_id || row.project_code || row.project_name).filter(Boolean)).size;
  const contributionRows = productionSavingContributions(productionSavings, projectById, contributionBy);
  const contributionTotal = contributionRows.reduce((sum, group) => sum + group.value, 0);
  const moduleColors = ['#4b7de2', '#74a1ec', '#54aca5', '#9eb6d3', '#b5a6cc'];
  const openContribution = (index: number) => {
    if (!contributionRows[index]) return;
    setSavingGroup({ name: contributionRows[index].name, keys: contributionRows[index].keys });
    setHoveredContribution(undefined);
    setSavingsOpen(true);
  };
  const displayedSavings = savingGroup ? productionSavings.filter(row => savingGroup.keys.includes(productionSavingGroup(row, projectById, contributionBy))) : productionSavings;
  const contributionPreview = (group: typeof contributionRows[number] | undefined) => group && <div className="dashboard-contribution-preview">
    <p><strong>{group.name}</strong><b>{money(group.value)}</b></p>
    <ul>{group.projects.map(project => <li key={`${project.id}:${project.code}:${project.name}`}><span>{project.code && <strong>{project.code}</strong>}{project.name}</span><b>{money(project.value)}</b></li>)}</ul>
    <small>{group.projects.length} 个项目 · 年度测算贡献 · 点击查看完整明细</small>
  </div>;
  const moduleOption = {
    tooltip: { show: false },
    series: [{ name: contributionBy === 'category' ? '品类降本贡献' : '项目降本贡献', type: 'pie', radius: ['72%', '87%'], center: ['50%', '50%'], padAngle: 3, itemStyle: { borderRadius: 5 }, label: { show: false }, emphasis: { scaleSize: 4 },
      data: contributionRows.map(({ name, value }, index) => ({ id: String(index), name, value, itemStyle: { color: moduleColors[index % moduleColors.length] } })) }],
  };
  const projectCostOption = {
    tooltip: { trigger: 'axis', renderMode: 'richText', formatter: (items: any[]) => `${items[0]?.name || ''}\nBOM 成本 ¥${Number(items[0]?.value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}\n点击查看项目` },
    grid: { top: 12, left: 2, right: 86, bottom: 4, containLabel: true },
    xAxis: { type: 'value', max: maxCost, splitNumber: 3, axisLabel: { fontSize: 11, showMaxLabel: false }, splitLine: { lineStyle: { type: 'dashed', opacity: 0.5 } } },
    yAxis: { type: 'category', inverse: true, data: visibleCosts.map(row => row.name), axisLabel: { interval: 0, width: 132, overflow: 'truncate', fontSize: 11, margin: 14 }, axisTick: { show: false }, axisLine: { show: false } },
    series: [{ name: '单台 BOM 成本', type: 'bar', barMaxWidth: 12, showBackground: true, backgroundStyle: { color: 'rgba(128,148,176,0.08)', borderRadius: 6 }, itemStyle: { color: '#5e8ce1', borderRadius: 6 }, label: { show: true, position: 'right', distance: 10, fontSize: 11, formatter: (item: any) => `¥${Number(item.value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` },
      data: visibleCosts.map(row => ({ id: String(row.projectId ?? row.name), name: row.name, value: row.cost })) }],
  };


  return (
    <div className="dashboard-redesign" data-panel={compactPanel}>
      <div className="dashboard-head">
        <div className="dashboard-heading"><span className="dashboard-mark" aria-hidden="true"><AppstoreOutlined /></span><div><h1>今日工作台</h1><p>项目、报价与降本进展，一处掌握</p></div></div>
        <div className="dashboard-head-actions">
          <Button loading={refreshing} aria-label="成本总览" icon={<BarChartOutlined />} onClick={() => setOverviewOpen(true)}>成本总览</Button>
        </div>
      </div>

      {refreshError && <Alert type="warning" showIcon message="主页成本与 SKU 刷新失败，以下保留上次读取结果" description={refreshError} action={<Button onClick={()=>window.dispatchEvent(new CustomEvent('app-page-active',{detail:{page:'dashboard'}}))}>重新读取</Button>} />}
      <Modal title="项目成本总览" open={overviewOpen} onCancel={() => setOverviewOpen(false)} footer={null} width={1120} className="cost-overview-modal">
        <div className="cost-overview-summary"><span>项目 <b>{projects.length}</b><span> · SKU <b>{Object.values(projectSkus).flat().length}</b></span></span><span>成本完整 <b>{shownCosts.filter(row => row.total != null).length}</b></span><span>待补充 <b>{shownCosts.filter(row => row.total == null).length}</b></span><Select aria-label="筛选项目类别" placeholder="全部类别" allowClear value={costCategory} onChange={setCostCategory} options={[...new Set(overviewRows.map(row => row.category))].sort().map(value => ({label:value, value}))} /><Input className="cost-overview-search" aria-label="搜索成本总览" placeholder="搜索项目、SKU、品类或供应商" allowClear value={costSearch} onChange={e => setCostSearch(e.target.value)} /></div>
        <p className="cost-overview-note">人民币 / 台 · 整机成本含平台分摊费 · 基础配置与 SKU 分开核算，价差相对本项目基础配置。</p>
        <Table loading={refreshing} size="small" rowKey="key" dataSource={shownCosts} pagination={{ defaultPageSize: 20, showSizeChanger: true, showTotal: total => `共 ${total} 个配置` }} scroll={{ x: 1030, y: '60vh' }} columns={[
          { title: '项目', key: 'project', width: 180, render: (_, row) => <button type="button" className="cost-overview-project" title={`${row.code} · ${row.name}`} onClick={() => { setOverviewOpen(false); goProject(onNavigate, row.projectId, row.skuId ? {skuId:row.skuId, tab:'sku'} : {}); }}><strong>{row.code || '未命名项目'}</strong><small>{row.name}</small></button> },
          { title: '配置 / 差异', key: 'sku', width: 280, render: (_, row) => <div className="cost-overview-configuration"><strong>{row.skuId ? row.sku_code + ' · ' : ''}{row.configuration}</strong><small title={row.difference}>{row.difference}</small>{row.supplier_name && <small>{row.supplier_name}</small>}</div> },
          { title: '整机成本', dataIndex: 'total', width: 120, align: 'right', render: (value,row) => <strong className={value == null ? '' : 'cost-overview-total'}>{row.bom_state==='planned'?'待录入':money(value)}</strong>, sorter: (a, b) => (a.total ?? -1) - (b.total ?? -1) },
          { title: '类别', dataIndex: 'category', width: 80, sorter: (a, b) => a.category.localeCompare(b.category, 'zh-CN') },
          { title: '状态', dataIndex: 'status', width: 85, filters: [...new Set(projects.map(p => p.status).filter(Boolean))].map(value => ({ text: value, value })), onFilter: (value, row) => row.status === value },
          { title: 'BOM 成本', dataIndex: 'bom', width: 85, align: 'right', render: money, sorter: (a, b) => (a.bom ?? -1) - (b.bom ?? -1) },
          { title: '平台费率', dataIndex: 'rate', width: 110, align: 'right', render: value => value == null ? '待补充' : `${value}%` },
          { title: '较基础', dataIndex: 'delta', width: 100, align: 'right', render: (value, row) => !row.skuId ? '—' : value == null ? '待核对' : (value > 0 ? '+' : value < 0 ? '−' : '') + money(Math.abs(value)) },
          { title: '历史', key: 'history', width: 95, render: (_, row) => row.skuId ? '—' : <button type="button" className="cost-history-link" onClick={() => setHistoryProject(row)}>成本历史</button> },
        ]} />
      </Modal>

      <Modal title={`${historyProject?.code || historyProject?.name || ''} · 成本历史`} open={!!historyProject} onCancel={() => setHistoryProject(null)} footer={null} width={920} className="cost-overview-modal">
        <p className="cost-overview-note">按保存时间倒序，金额及费率沿用当时记录；旧记录的总成本可能包含历史利润口径，未重新计算。</p>
        <Table size="small" rowKey="id" dataSource={costHistory[historyProject?.id] || []} locale={{emptyText:'暂无成本历史，项目保存成本快照后会显示在这里'}} pagination={{defaultPageSize:15}} scroll={{x:780,y:'55vh'}} columns={[
          {title:'记录时间',dataIndex:'created_at',width:165},
          {title:'BOM 成本',dataIndex:'bom_cost',width:125,align:'right',render:(value,row)=>money(row.cost_status === 'unknown' || value == null || !Number.isFinite(Number(value)) ? null : Number(value))},
          {title:'当时总成本',dataIndex:'total_cost',width:125,align:'right',render:(value,row)=>money(row.cost_status === 'unknown' || value == null || !Number.isFinite(Number(value)) ? null : Number(value))},
          {title:'平台费率',dataIndex:'platform_fee_rate',width:85,render:value=>value == null ? '—' : `${value}%`},
          {title:'历史利润率',dataIndex:'profit_rate',width:95,render:value=>value == null ? '—' : `${value}%`},
          {title:'变更说明',key:'reason',width:260,render:(_,row)=>row.change_details || row.change_reason || row.stage || '成本记录'},
        ]}/>
      </Modal>

      <section className="dashboard-metrics">
        <button type="button" className="dashboard-metric" onClick={() => onNavigate?.('projects')}><span><FolderOutlined />进行中项目</span><strong>{stats.active_projects}</strong><em>{projects.length} 个项目总计</em></button>
        <button type="button" className={`dashboard-metric ${missedByProject.length > 0 ? 'is-risk' : ''}`} onClick={() => showTasks('targets')}><span><AimOutlined />目标风险</span><strong>{missedByProject.length}</strong><em>{missedByProject.length > 0 ? '有目标偏差待复核' : unknownTargetCount > 0 ? `${unknownTargetCount} 个领域待补证据` : targetedProjectIds.length === 0 ? '目标待确认' : '已设目标均达标'}</em></button>
        <button type="button" className={`dashboard-metric${pendingQuoteCount?' is-review':''}`} aria-controls="dashboard-workflow-tasks" onClick={() => showTasks('quotes')}><span><FileSearchOutlined />待审报价</span><strong>{pendingQuoteCount}</strong><em>{pendingQuoteCount?'查看待审清单 →':'暂无待审核报价'}</em></button>
        <button type="button" className="dashboard-metric is-good" onClick={() => setOverviewOpen(true)}><span><FallOutlined />成本下降记录</span><strong>{decreasedCosts}</strong><em>{snapshotChanges.length > 0 ? `${snapshotChanges.length} 条近期成本变动` : '等待数据积累'}</em></button>
      </section>

      <div className="dashboard-compact-tabs" role="group" aria-label="工作台内容">{[['projects', '项目进展'], ['todo', '优先处理'], ['cost', '成本分布'], ['opportunities', '报价决策']].map(([key, label]) => <button type="button" key={key} aria-pressed={compactPanel === key} onClick={() => setCompactPanel(key)}>{label}</button>)}</div>
      <MaterialPriceDigest onNavigate={onNavigate} />
      <div className="dashboard-layout">
        <section className="dashboard-panel dashboard-production-board">
          <div className="dashboard-production-head">
            <div>
              <div className="dashboard-production-title-line"><h2>年度降本概览</h2><Tag>测算值</Tag></div>
              <p>确认价差 × 生效期内预计采购量 · 年度测算</p>
            </div>
            <select className="dashboard-production-year" aria-label="收益年份" value={savingYear} onChange={event => onSavingYearChange?.(Number(event.target.value))}>{savingYears.map(year => <option key={year} value={year}>{year} 年</option>)}</select>
          </div>
          <div className="dashboard-production-main">
            <div className="dashboard-production-summary">
              <span className="dashboard-production-label">年度测算收益</span>
              <strong className="dashboard-production-benefit" aria-busy={savingsLoading}>¥{annualBenefit.toLocaleString('zh-CN', { maximumFractionDigits: 0 })}</strong>
              <span className="dashboard-production-target-copy">全年目标 {productionTarget > 0 ? '¥' + productionTarget.toLocaleString('zh-CN', { maximumFractionDigits: 0 }) : '未设定'}</span>
              <div className="dashboard-production-progress" role="progressbar" aria-label="年度成本收益达成率" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(targetRate)}><i style={{ width: targetRate + '%' }} /></div>
              <div className="dashboard-production-rate"><span>目标覆盖</span><b>{productionTarget > 0 ? targetRate.toFixed(1) + '%' : '—'}</b></div>
              <div className="dashboard-production-stats">
                <div><span>距离目标</span><strong>{productionTarget > 0 ? '¥' + remainingTarget.toLocaleString('zh-CN', { maximumFractionDigits: 0 }) : '—'}</strong></div>
                <div><span>覆盖项目</span><strong>{coveredProjects}<small> 个</small></strong></div>
              </div>
            </div>
            <div className="dashboard-production-modules">
              <div className="dashboard-production-module-head"><h3>{contributionBy === 'category' ? '品类贡献' : '项目贡献'}</h3><div className="dashboard-contribution-switch" role="group" aria-label="年度降本贡献维度">{(['category', 'project'] as const).map(dimension => <button type="button" key={dimension} aria-pressed={contributionBy === dimension} onClick={() => { setContributionBy(dimension); setSavingGroup(undefined); setHoveredContribution(undefined); }}>{dimension === 'category' ? '按品类' : '按项目'}</button>)}</div></div>
              <div className="dashboard-production-module-content">
                <Popover trigger={[]} open={!!hoveredContribution?.chart && !!contributionRows[hoveredContribution.index]} content={contributionPreview(hoveredContribution === undefined ? undefined : contributionRows[hoveredContribution.index])} placement="right">
                  <div className="dashboard-production-donut" aria-label={contributionRows.length ? `按${contributionBy === 'category' ? '品类' : '项目'}统计降本贡献` : '暂无贡献数据'} onMouseLeave={() => setHoveredContribution(current => current?.chart ? undefined : current)}>
                    {contributionRows.length > 0 && <ReactECharts controls={false} aria-label={contributionBy === 'category' ? '品类降本贡献' : '项目降本贡献'} option={moduleOption} style={{ height: '100%' }} onEvents={{ click: (event: any) => openContribution(event.dataIndex), mouseover: (event: any) => { if (event.componentType === 'series') setHoveredContribution({ index: event.dataIndex, chart: true }); }, mouseout: () => setHoveredContribution(current => current?.chart ? undefined : current) }} />}
                    <div className="dashboard-module-caption"><strong>贡献合计</strong><span>{contributionRows.length ? '¥' + contributionTotal.toLocaleString('zh-CN', { maximumFractionDigits: 0 }) : '暂无数据'}</span></div>
                  </div>
                </Popover>
                <div className="dashboard-production-legend">
                  {contributionRows.length ? contributionRows.map((group, index) => <Popover key={`${index}-${group.name}`} trigger={['hover', 'focus']} open={hoveredContribution?.chart === false && hoveredContribution.index === index} onOpenChange={open => setHoveredContribution(current => open ? { index, chart: false } : current?.chart === false && current.index === index ? undefined : current)} content={contributionPreview(group)} placement="right"><button type="button" aria-label={`查看${group.name}降本明细`} onClick={() => openContribution(index)}><i style={{ background: moduleColors[index % moduleColors.length] }} /><span>{group.name}</span><b>{Math.round(group.value / contributionTotal * 100)}%</b></button></Popover>) : <span className="dashboard-production-empty">在手账录入关键成本后显示贡献</span>}
                </div>
              </div>
            </div>
          </div>
          <button type="button" className="dashboard-production-details" disabled={savingsLoading} onClick={() => { setSavingGroup(undefined); setHoveredContribution(undefined); setSavingsOpen(true); }}><span>{savingsLoading ? '正在读取年度数据…' : '查看项目明细'}<small>{productionSavings.length} 条记录</small></span><ArrowRightOutlined /></button>
          <Modal title={`${savingYear} 年降本项目明细${savingGroup ? ` · ${savingGroup.name}` : ''}`} open={savingsOpen} onCancel={() => setSavingsOpen(false)} footer={null} width={760} styles={{ body: { maxHeight: '65vh', overflowY: 'auto' } }}>
            {savingGroup && <Button type="text" onClick={() => setSavingGroup(undefined)}>{contributionBy === 'category' ? '查看全部品类' : '查看全部项目'}</Button>}
            <p className="cost-overview-note">按当前项目品类归类，未关联项目保持未分类；金额为确认价差 × 所选年度预计数量，器件按件、整机按台。实际采购收益需另有采购依据。</p>
            {displayedSavings.length ? <div className="dashboard-production-table">{displayedSavings.map(row => { const benefit = productionSavingBenefit(row); const canOpen = Number(row.project_id) > 0 && projectById.has(Number(row.project_id)); const width = Math.max(8, Math.min(100, benefit / Math.max(1, annualBenefit) * 100)); return <div className="dashboard-production-row" key={row.id}><button type="button" disabled={!canOpen} onClick={() => { if (canOpen) { setSavingsOpen(false); goProject(onNavigate, Number(row.project_id),row.source_measure_id?{tab:'measures',measureId:row.source_measure_id}:{}); } }}><strong>{row.project_code || row.project_name || '手写项目'}</strong><small>{row.project_name || '未命名项目'} · {productionSavingGroup(row, projectById, 'category')} · {row.part_name || '项目器件'} · {row.module_name || '其他模块'} · ¥{formatMoney(row.unit_saving)}/{row.quantity_unit || '台'} × {row.annual_shipments.toLocaleString('zh-CN')} {row.quantity_unit || '台'}</small></button><span className="dashboard-production-rail"><i style={{ width: width + '%' }} /></span><b>¥{benefit.toLocaleString('zh-CN', { maximumFractionDigits: 0 })}</b></div>; })}</div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请在手账的关键成本进展中录入" />}
          </Modal>
        </section>
        <section className="dashboard-panel dashboard-projects">
          <div className="dashboard-panel-head"><h2>项目进展</h2><button type="button" className="dashboard-text-action" onClick={() => onNavigate?.('projects')}>查看全部 <ArrowRightOutlined /></button><span>进行中优先 · 整机含平台费</span></div>
          {projectOrder.length === 0 ? <div className="dashboard-empty">还没有项目，先创建一个项目开始成本管理。</div> : projectOrder.map((project) => {
            const risk = missedByProject.find(item => item.projectId === project.id);
            const costRow = projCosts.find(item => item.projectId === project.id);
            const cost = costWithPlatformFee(costRow?.cost ?? null,project.platform_fee_rate).total;
            const phase = project.status === '已完成' ? '已完成' : costRow?.costStatus === 'unknown' ? '待补证据' : risk ? '目标风险' : (project.stage || project.status || '进行中');
            const hasTarget = targetedProjectIds.includes(Number(project.id));
            const deviation = risk ? `-${Math.max(0, 100 - risk.worstRate).toFixed(1)}%` : costRow?.costStatus === 'unknown' ? '待补证据' : hasTarget ? '达标' : '目标待确认';
            return <div className="dashboard-project-group" key={project.id}><button type="button" className="dashboard-project-row" key={project.id} title={`${project.code || ''} · ${project.name || ''}`} onClick={() => goProject(onNavigate, project.id)}>
              <span className="dashboard-project-icon" aria-hidden="true"><FolderOutlined /></span>
              <span className="dashboard-project-name"><strong>{project.code || '未命名项目'}</strong><small>{project.name || '未命名项目'}</small><span className={`dashboard-phase ${risk ? 'phase-active' : phase === '已完成' ? 'phase-done' : ''}`}>{phase}</span></span>
              <span className="dashboard-project-cost"><b>{money(cost ?? null)}</b><span className={`dashboard-deviation ${risk ? 'is-risk' : costRow?.costStatus === 'unknown' || !hasTarget ? '' : 'is-good'}`}>{deviation}</span></span>
            </button>{(projectSkus[project.id] || []).length > 0 && <div className="dashboard-project-skus" aria-label={`${project.code} SKU 概览`}>{(projectSkus[project.id] || []).slice(0,3).map(sku => <button type="button" key={sku.id} title={sku.difference} onClick={()=>goProject(onNavigate, project.id, {skuId:sku.id, tab:'sku'})}><span><strong>{sku.sku_code}</strong><small>{sku.sku_name}</small></span><b>{sku.bom_state==='planned'?'待录入':money(sku.total)}</b>{sku.target_cost!=null && <small>目标 {money(sku.target_cost)}</small>}<small>{sku.difference}</small></button>)}{(projectSkus[project.id] || []).length>3 && <button type="button" className="dashboard-sku-more" onClick={()=>{setCostSearch(project.code || project.name);setCostCategory(undefined);setOverviewOpen(true);}}>查看全部 {(projectSkus[project.id] || []).length} 个 SKU <ArrowRightOutlined /></button>}</div>}</div>;
          })}
        </section>

        <section ref={tasksPanel} id="dashboard-workflow-tasks" tabIndex={-1} aria-label={taskFilter==='quotes'?'待审报价清单':'优先处理清单'} className="dashboard-panel dashboard-todo">
          <div className="dashboard-panel-head"><h2>{taskFilter==='quotes'?'待审报价':taskFilter==='targets'?'目标风险':'优先处理'}</h2><span className="dashboard-count">{matchingTasks.length} 项</span>{taskFilter!=='all' && <Button type="link" size="small" onClick={()=>showTasks('all')}>查看全部待办</Button>}</div>
          {visibleTasks.map((task, index) => <button type="button" className="dashboard-task" key={`${task.label}-${index}`} onClick={task.onClick}><span className="dashboard-task-num">{String(index + 1).padStart(2, '0')}</span><span><strong>{task.label}</strong><small>{task.action.replace(' →', '')}</small></span><ArrowRightOutlined /></button>)}
          {matchingTasks.length>3 && <Button type="text" block onClick={()=>setShowAllTasks(v=>!v)}>{showAllTasks ? '收起待办' : `还有 ${matchingTasks.length-3} 项，展开查看`}</Button>}
          {visibleTasks.length === 0 && <div className="dashboard-empty compact"><CheckCircleOutlined /><strong>{taskFilter==='quotes'?'暂无待审核报价':taskFilter==='targets'?'暂无目标偏差':'暂无优先待办'}</strong><span>待审核报价、报价条件和到期跟进会在这里提示</span></div>}
        </section>

        <section className="dashboard-panel dashboard-cost-distribution">
          <div className="dashboard-panel-head"><h2>项目成本分布</h2><div className="cost-page-controls">{costPages > 1 && <><button type="button" aria-label="上一组项目成本" disabled={currentCostPage === 0} onClick={() => setCostPage(currentCostPage - 1)}>‹</button><span>{currentCostPage + 1}/{costPages}</span><button type="button" aria-label="下一组项目成本" disabled={currentCostPage === costPages - 1} onClick={() => setCostPage(currentCostPage + 1)}>›</button></>}<button type="button" className="dashboard-text-action" onClick={() => setOverviewOpen(true)}>查看明细 <ArrowRightOutlined /></button></div><span>共 {costRows.length} 个项目 · 单台 BOM 成本，人民币{projCosts.length > costRows.length ? ` · ${projCosts.length - costRows.length} 个待补充` : ''}</span></div>
          {costRows.length > 0 ? <ReactECharts aria-label="项目成本分布" option={projectCostOption} style={{ height: Math.max(200, visibleCosts.length * 32 + 36), flex: 1, minHeight: Math.max(200, visibleCosts.length * 32 + 36) }} onEvents={{ click: (event: any) => {
            const row = visibleCosts[event.dataIndex]; if (row?.projectId) goProject(onNavigate, row.projectId); else if (row) onNavigate?.('compare');
          } }} /> : <div className="dashboard-empty">积累项目报价后，这里会出现项目成本分布。</div>}
        </section>

        <section className="dashboard-panel dashboard-opportunities"><div className="dashboard-panel-head"><h2>报价决策线索</h2><button type="button" className="dashboard-text-action" onClick={() => openAiCenter(onNavigate)}>查看情报 <ArrowRightOutlined /></button></div>{decisionItems.length > 0 ? <div className="dashboard-decision-list">{decisionItems.map((item: any, index: number) => <button type="button" className="dashboard-decision-item" key={`${item.title}-${index}`} onClick={item.onClick}><span className="dashboard-decision-rank">{String(index + 1).padStart(2, '0')}</span><span className="dashboard-decision-copy"><strong>{item.title}</strong><small>{item.detail}</small></span><span className="dashboard-decision-amount">价差 {money(item.amount)}</span><ArrowRightOutlined /></button>)}</div> : <div className="dashboard-empty compact">暂无待决报价差异，导入新报价后这里会给出谈价线索。</div>}</section>
      </div>

      <div className="dashboard-activity"><strong>最近成本变动</strong><span className="dashboard-activity-copy">{latestChange ? `${projectById.get(latestChange.projectId)?.code || '项目'} · ${money(latestChange.oldCost)} → ${money(latestChange.newCost)}` : '暂无成本变动记录'}</span>{latestChange?.at && <time>{latestChange.at}</time>}</div>
      <div className="dashboard-security-note"><SafetyCertificateOutlined /> 本地数据受控 · 云端分析需脱敏并经过审批 <span>云端今日 {cloudUsage.count}/{cloudLimit}</span></div>
    </div>
  );
}

export default function Dashboard({ onNavigate }: DashboardProps) {
  const active=usePageActivity();
  const [costHistory, setCostHistory] = useState<Record<number, any[]>>({});
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string>('');
  const [projCosts, setProjCosts] = useState<{ name: string; cost: number | null; costStatus?: string; projectId?: number }[]>([]);
  // 驾驶舱数据
  const [targetStatuses, setTargetStatuses] = useState<TargetStatus[]>([]);
  const [snapshotChanges, setSnapshotChanges] = useState<{ projectId: number; oldCost: number; newCost: number; pct: number; reason: string; at: string }[]>([]);
  const [insights, setInsights] = useState<any[]>([]);
  const [projects, setProjects] = useState<any[]>([]);
  const [projectSkus, setProjectSkus] = useState<Record<number, any[]>>({});
  const [workflowTasks,setWorkflowTasks]=useState<DashboardRedesignProps['workflowTasks']>([]);
  useEffect(()=>{
    if(!active)return;
    let generation=0;
    const refresh=async()=>{const seq=++generation;
      try{const db=await getDb(),[drafts,terms,due]=await Promise.all([
        getQuoteReviewDraftSummaries(),
        getPendingTenderQuoteTasks(),
        db.select<any[]>("SELECT m.id,m.project_id,p.code,m.measure,m.due_date FROM project_measures m JOIN projects p ON p.id=m.project_id WHERE COALESCE(p.is_deleted,0)=0 AND m.due_date<>'' AND m.due_date<=? AND m.status NOT IN ('已完成','已实现','已取消','未实现','放弃','closed') ORDER BY m.due_date,m.id LIMIT 12",[new Date().toLocaleDateString('sv-SE')]),
      ]);if(seq!==generation)return;
      const projectMap=new Map(projects.map(p=>[p.id,p]));
      const draftTasks:DashboardRedesignProps['workflowTasks']=drafts.filter(d=>projectMap.has(d.projectId) && (!d.batchId||d.pendingModuleRows>0)).map(d=>({projectId:d.projectId,label:`${projectMap.get(d.projectId)?.code} · ${d.batchId ? '续补研发模块' : '继续报价审核'}`,detail:`${[d.supplier,d.fileName].filter(Boolean).join(' · ')} · ${d.configs.join(' / ') || '配置待核对'} · ${d.pendingModuleRows ? `待研发 ${d.pendingModuleRows} 行` : '核对原稿与条件'}${!d.batchId && !d.classificationOnly && Number(d.unconfirmedIssueRows)>0?` · ${d.unconfirmedIssueRows} 行待核对`:''}`,tab:'bom',hash:d.hash,quoteBatchId:d.batchId || undefined}));
      const rows:DashboardRedesignProps['workflowTasks']=[
        ...due.map(d=>({projectId:d.project_id,label:`${d.code} · ${d.measure}`,detail:`${d.due_date} 到期 · 更新供应商反馈`,tab:'measures',measureId:d.id})),
        ...draftTasks.filter(t=>!t.quoteBatchId),
        ...terms.map(t=>({projectId:t.projectId,label:`${t.code} · ${t.needsTerms ? '核对报价条件' : '补齐报价价格'}`,detail:`${t.supplier} · ${t.config || '配置待核对'} · 批次 #${t.batchId}`,tab:'tender',quoteBatchId:t.batchId})),
        ...draftTasks.filter(t=>t.quoteBatchId),
      ];
      setWorkflowTasks(rows);
      }catch(e){if(seq===generation)message.error(`优先事项读取失败：${String(e)}`);}
    };
    const onPage=(e:Event)=>{if((e as CustomEvent).detail?.page==='dashboard')void refresh();};
    void refresh();const events=['costhub-quote-review-updated','costhub-project-bom-updated','costhub-production-saving-updated','costhub-project-measures-updated'];events.forEach(e=>window.addEventListener(e,refresh));window.addEventListener('app-page-active',onPage);return()=>{generation++;events.forEach(e=>window.removeEventListener(e,refresh));window.removeEventListener('app-page-active',onPage);};
  },[projects,active]);
  const [productionSavings, setProductionSavings] = useState<ProductionCostSaving[]>([]);
  const [productionTarget, setProductionTarget] = useState(0);
  const [savingYear, setSavingYear] = useState(new Date().getFullYear());
  const [savingYears, setSavingYears] = useState([new Date().getFullYear()]);
  const [savingsLoading, setSavingsLoading] = useState(true);
  const [recentPriceChanges, setRecentPriceChanges] = useState<any[]>([]);
  useEffect(() => {
    if(!active)return;
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      setSavingsLoading(true);
      setProductionSavings([]);
      setProductionTarget(0);
      try {
        const [rows, target, years] = await Promise.all([getProductionCostSavings(savingYear), getSetting(`production_cost_target_${savingYear}`, '0'), getProductionSavingYears()]);
        if (request !== generation) return;
        setProductionSavings(rows);
        setProductionTarget(Number(target) || 0);
        setSavingYears([...new Set([savingYear, new Date().getFullYear(), ...years])].sort((a,b) => b-a));
      } catch { if (request === generation) message.error('年度收益读取失败，请重新选择年份'); }
      finally { if (request === generation) setSavingsLoading(false); }
    };
    void refresh();
    window.addEventListener('costhub-production-saving-updated', refresh);
    window.addEventListener('costhub-production-target-updated', refresh);
    return () => { generation++; window.removeEventListener('costhub-production-saving-updated', refresh); window.removeEventListener('costhub-production-target-updated', refresh); };
  }, [savingYear,active]);
  // 云端用量（今日请求/阈值）
  const [cloudUsage, setCloudUsage] = useState<{ count: number; tokens: number }>({ count: 0, tokens: 0 });
  const [cloudLimit, setCloudLimit] = useState(50);
  // 折叠控制
  // 洞察直达：objects 里匹配项目代号 → 项目页；器件名 → 器件库搜索


  useEffect(() => {
    if(!active)return;
    let generation=0;
    let requestAbort:AbortController|undefined;
    const refresh=async () => {
      const seq=++generation;
      requestAbort?.abort();const abort=new AbortController();requestAbort=abort;
      setLoading(true);
      setLoadError('');
      try {
        const [projs, insights] = await Promise.all([getProjects(), getInsights()]);
        if(seq!==generation)return;
        const summaries=await getProjectOverviews(projs,abort.signal);
        const stats=await getDashboardStats(summaries);
        if(seq!==generation)return;
        setStats(stats);setProjects(projs);setInsights(insights);
        setProjectSkus(Object.fromEntries(summaries.map(row=>[row.projectId,row.skus])));
        setTargetStatuses(summaries.flatMap(row=>row.targets));
        setSnapshotChanges(summaries.flatMap(row=>row.changes).sort((a,b)=>Math.abs(b.pct)-Math.abs(a.pct)));
        setCostHistory(Object.fromEntries(summaries.map(row=>[row.projectId,row.snapshots])));
        setProjCosts(summaries.map((row,index)=>({name:projs[index].code || projs[index].name,projectId:row.projectId,cost:row.cost,costStatus:row.costStatus})));
        try { setRecentPriceChanges(await getRecentPartPriceChanges(8)); } catch { /* 忽略 */ }
        // 云端用量（今日请求/阈值）
        try {
          setCloudUsage(await getDailyCloudUsage());
          setCloudLimit(Math.max(1, Number(await getSetting('ai_usage_cloud_daily_limit', '50')) || 50));
        } catch { /* 忽略 */ }
      } catch (e: any) {
        if(seq!==generation)return;
        const msg = e?.message || String(e);
        console.error('Dashboard load error:', e);
        setLoadError(msg);
      }
      if(seq===generation)setLoading(false);
    };
    void refresh();
    const onPage=(e:Event)=>{if((e as CustomEvent).detail?.page==='dashboard')void refresh();};
    window.addEventListener('app-page-active',onPage);
    const onInsightsChanged = () => { getInsights().then(setInsights).catch(() => {}); };
    window.addEventListener('costhub-insights-changed', onInsightsChanged);
    const stopWatching=watchProjectOverviews(()=>void refresh());
    return () => { generation++;requestAbort?.abort();stopWatching();window.removeEventListener('app-page-active',onPage);window.removeEventListener('costhub-insights-changed',onInsightsChanged); };
  }, [active]);

  if (loading && !stats) return <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 100 }}><Spin size="large" /></div>;
  if (!stats) return (
    <div style={{ padding: 32 }}>
      <div className="page-title"><BarChartOutlined /> AI 工作台</div>
      {loadError && (
        <div style={{ marginTop: 16, padding: 16, background: '#FFF1F2', borderRadius: 8, color: '#DC2626', fontSize: 13 }}>
          <strong>加载失败，错误信息：</strong><br />{loadError}
        </div>
      )}
      {!loadError && (
        <div style={{ marginTop: 24, padding: 32, background: '#fff', border: '1px solid #E8ECF1', borderRadius: 14, textAlign: 'center' }}>
          <div style={{ fontSize: 15, fontWeight: 700, color: '#1D1D1F', marginBottom: 6 }}>开始你的成本管理</div>
          <div style={{ fontSize: 12.5, color: '#6E6E73', marginBottom: 16 }}>先添加项目和 BOM，工作台即可展示成本、报价差异和待办；需要分析时打开 AI 协作窗</div>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
            <Button type="primary" onClick={() => onNavigate?.('parts')}>添加器件</Button>
            <Button onClick={() => onNavigate?.('projects')}>创建项目</Button>
          </div>
        </div>
      )}
    </div>
  );

  const missed = targetStatuses.filter(t => t.missed);
  const summary = summarizeTargets(targetStatuses, projects);
  const unreadInsights = insights.filter((i: any) => i.status === 'unread');

  // 未达标领域（按差额排序，最严重在前）
  const missedSorted = [...missed].sort((a, b) => Math.abs(Number(b.diff)) - Math.abs(Number(a.diff)));
  // 目标成本达成（项目维度，2026-08-17 简化）：每项目聚合未达标领域 + 最差达成率
  const missedByProject = (() => {
    const map = new Map<number, { projectId: number; code: string; domains: string[]; worstDomain: string; worstRate: number }>();
    missedSorted.forEach(t => {
      const m = map.get(t.projectId) || { projectId: t.projectId, code: t.code, domains: [], worstDomain: t.domain, worstRate: Number(t.rate) };
      m.domains.push(t.domain);
      if (Number(t.rate) < m.worstRate) { m.worstRate = Number(t.rate); m.worstDomain = t.domain; }
      map.set(t.projectId, m);
    });
    return [...map.values()];
  })();

  // 招标工作台：仅呈现当前业务数据与实际待办。
  return <DashboardRedesign
    workflowTasks={workflowTasks}
    costHistory={costHistory}
    stats={stats}
    projects={projects}
    projectSkus={projectSkus}
    refreshError={loadError}
    refreshing={loading}
    productionSavings={productionSavings}
    productionTarget={productionTarget}
    savingYear={savingYear} savingYears={savingYears} savingsLoading={savingsLoading} onSavingYearChange={setSavingYear}
    projCosts={projCosts}
    snapshotChanges={snapshotChanges}
    missedByProject={missedByProject}
    unreadInsights={unreadInsights}
    recentPriceChanges={recentPriceChanges}
    cloudUsage={cloudUsage}
    cloudLimit={cloudLimit}
    onNavigate={onNavigate}
    targetedProjectIds={[...new Set(targetStatuses.map(item => item.projectId))]}
    unknownTargetCount={summary.unknownDomains}
  />;

}
