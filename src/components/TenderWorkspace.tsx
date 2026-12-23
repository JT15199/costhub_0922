import { formatMoney } from '../formatMoney';
import { Alert, message } from '../uiFeedback';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Card, Checkbox, Collapse, Descriptions, Divider, Drawer, Dropdown, Empty, Input, InputNumber, Modal, Progress, Radio, Segmented, Select, Space, Spin, Statistic, Table, Tag, Timeline, Tooltip } from 'antd';
import { AimOutlined, CheckCircleOutlined, ClockCircleOutlined, DownloadOutlined, FileExcelOutlined, ReloadOutlined } from '@ant-design/icons';
import * as XLSX from 'xlsx';
import { createTenderRound, freezeProjectBOMVersion, getNegotiationItems, getTenderDecision, getTenderComparison, getTenderMatrix, getTenderOverview, getTenderQuoteBatches, getMeasures, updateTenderQuoteTerms, updateTenderLinePrice, isComparableTenderOffer, saveNegotiationItems, saveTenderDecision, updateNegotiationItemStatus, updateTenderLineMatch, type MatchRelation, type NegotiationItem, type TenderDecision, type TenderMatrixRow, type TenderOffer, type TenderOverview } from '../db';
import QuoteImportReviewButton from './QuoteImportReviewButton';
import QuoteImportHistoryButton from './QuoteImportHistoryButton';
import TenderAlignmentDialog, { TenderSourceLink } from './TenderAlignmentDialog';
import { downloadTenderTemplate } from '../excelTemplates';
import TenderQuoteTermsFields from './TenderQuoteTermsFields';
import MeasureFollowUpModal from './MeasureFollowUpModal';
import { emptyQuoteTerms, quoteTermsLabel, quoteTermsIssues, type QuoteTerms } from '../tenderQuote';
import './QuoteReviewWorkspace.css';
import { getTenderAwardBinding, getTenderAwardCandidates, confirmTenderAward, getProjectBOMVersions, type TenderAwardCandidate } from '../db';

interface TenderWorkspaceProps { projectId: number; project?: any; showImport?: boolean; onChanged?: () => void | Promise<void>; requestedTermsBatchId?:number; onTermsRequestHandled?:()=>void; isActive?:boolean; }
type MatrixFilter = 'all' | 'opportunity' | 'pending';

const relationLabel: Record<string, string> = { exact: '可比', equivalent: '等价', reference: '参考', incomparable: '不可比', unmatched: '待确认' };
const relationColor: Record<string, string> = { exact: 'green', equivalent: 'cyan', reference: 'blue', incomparable: 'default', unmatched: 'orange' };

function money(value: number | null | undefined, currency = 'CNY') { if (value == null) return '待补 / 待核实'; return `${currency === 'CNY' ? '¥' : currency + ' '}${Number(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; }
function pct(value: number) { return `${Math.round((value || 0) * 100)}%`; }
const isPendingMatrixRow = (row: TenderMatrixRow) => Object.values(row.offers).some(offer => offer.relationType === 'unmatched' || offer.comparisonIssues.length > 0);
const alignmentTitle = (alignment: NonNullable<TenderMatrixRow['alignment']>) => !alignment.id
  ? '自动对齐'
  : alignment.kind === 'module' ? '模块已对齐' : alignment.kind === 'equivalent' ? '已确认替代料' : '物料已对齐';

export default function TenderWorkspace({ projectId, project, showImport=true, onChanged,requestedTermsBatchId,onTermsRequestHandled,isActive=true }: TenderWorkspaceProps) {
  const [overview, setOverview] = useState<TenderOverview | null>(null);
  const [matrix, setMatrix] = useState<TenderMatrixRow[]>([]);
  const [comparison, setComparison] = useState<Awaited<ReturnType<typeof getTenderComparison>>>();
  const [requestedConfig, setRequestedConfig] = useState<string>();
  const [alignment, setAlignment] = useState<{origin?: string} | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<MatrixFilter>('all');
  const [matrixBatchId,setMatrixBatchId]=useState<number>();
  const [terms, setTerms] = useState<QuoteTerms>({ ...emptyQuoteTerms });
  const [termsBatch, setTermsBatch] = useState<number | null>(null);
  const [editingMeasure, setEditingMeasure] = useState<any>(null);
  const [priceEdit, setPriceEdit] = useState<{ id: number; quantity: number; unitPrice: number | null } | null>(null);
  const [stage, setStage] = useState('摸底报价');
  const [importing, setImporting] = useState(false);
  const [selectedRow, setSelectedRow] = useState<TenderMatrixRow | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [matchSaving, setMatchSaving] = useState<number | null>(null);
  const [negotiationItems, setNegotiationItems] = useState<NegotiationItem[]>([]);
  const [decision, setDecision] = useState<TenderDecision | null>(null);
  const [decisionDraft, setDecisionDraft] = useState({ selectedSupplier: '', finalQuote: 0, status: 'draft' as 'draft' | 'selected' | 'cancelled', rationale: '', reviewSummary: '' });
  const loadSeq = useRef(0);
  const savedDecision=useRef<typeof decisionDraft|null>(null);
  const [awardOpen,setAwardOpen]=useState(false);
  const [awardCandidates,setAwardCandidates]=useState<TenderAwardCandidate[]>([]);
  const [awardSelection,setAwardSelection]=useState<string>();
  const [awardVersions,setAwardVersions]=useState<any[]>([]);
  const [awardPrice,setAwardPrice]=useState<number|null>(null);
  const [awardConfirmed,setAwardConfirmed]=useState(false);
  const [acceptHistorical,setAcceptHistorical]=useState(false);
  const [awardBinding,setAwardBinding]=useState<any>(null);
  const awardSeq=useRef(0);
  const award=awardCandidates.find(c=>JSON.stringify([c.batchId,c.config])===awardSelection);
  const openAward=async()=>{
    const seq=++awardSeq.current;setImporting(true);
    try{const [candidates,versions]=await Promise.all([getTenderAwardCandidates(projectId),getProjectBOMVersions(projectId)]);if(seq!==awardSeq.current)return;setAwardCandidates(candidates);setAwardVersions(versions.filter(v=>['frozen','superseded'].includes(v.status)));setAwardSelection(undefined);setAwardPrice(null);setAwardConfirmed(false);setAcceptHistorical(false);setAwardOpen(true);}catch(e){message.error(String(e));}finally{if(seq===awardSeq.current)setImporting(false);}
  };
  useEffect(()=>()=>{loadSeq.current++;awardSeq.current++;},[projectId]);

  const load = useCallback(async () => {
    if(!isActive)return;
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [nextComparison, nextItems, nextDecision, binding] = await Promise.all([
        getTenderComparison(projectId, requestedConfig), getNegotiationItems(projectId), getTenderDecision(projectId), getTenderAwardBinding(projectId),
      ]);
      const [nextOverview, nextMatrix] = await Promise.all([
        getTenderOverview(projectId, nextComparison),
        matrixBatchId === undefined ? nextComparison.matrix : getTenderMatrix(projectId, matrixBatchId),
      ]);
      if (seq !== loadSeq.current) return;
      setComparison(nextComparison); setOverview(nextOverview); setMatrix(nextMatrix);setSelectedRow(row=>row?nextMatrix.find(r=>r.key===row.key)||null:null); setNegotiationItems(nextItems); setDecision(nextDecision);
      setAwardBinding(binding);
      if (nextOverview.currentRound) setStage(nextOverview.currentRound.stage || '摸底报价');
      if (nextDecision) {const next={ selectedSupplier: nextDecision.selectedSupplier || '', finalQuote: nextDecision.finalQuote || 0, status: (nextDecision.status as any) || 'draft', rationale: nextDecision.rationale || '', reviewSummary: nextDecision.reviewSummary || '' },previous=savedDecision.current;setDecisionDraft(current=>!previous || JSON.stringify(current)===JSON.stringify(previous)?next:current);savedDecision.current=next;}
    } catch (error: any) {
      if(seq===loadSeq.current)message.error(`招标数据加载失败：${String(error?.message || error)}`);
    } finally { if (seq === loadSeq.current) setLoading(false); }
  }, [projectId,matrixBatchId,requestedConfig,isActive]);
  useEffect(() => { void load();return()=>{loadSeq.current++;}; }, [load]);
  useEffect(() => {
    if (!isActive) return;
    const refreshQuotes = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId: number; quoteConfig?: string }>).detail;
      if (detail?.projectId !== projectId) return;
      if (detail.quoteConfig && detail.quoteConfig !== requestedConfig && matrixBatchId === undefined) {
        setRequestedConfig(detail.quoteConfig);
      } else {
        void load();
      }
    };
    window.addEventListener('costhub-project-bom-updated', refreshQuotes);
    return () => window.removeEventListener('costhub-project-bom-updated', refreshQuotes);
  }, [isActive, load, matrixBatchId, projectId, requestedConfig]);
  useEffect(()=>{
    if(!isActive || !requestedTermsBatchId)return;
    let active=true;
    getTenderQuoteBatches(projectId).then(batches=>{
      if(!active)return;
      const batch=batches.find(b=>b.id===requestedTermsBatchId && b.projectId===projectId);
      if(batch){if(batch.priceComplete===false && batch.terms_confirmed){setFilter('pending');if(matrixBatchId===batch.id)void load();else{setLoading(true);setMatrixBatchId(batch.id);}}else{setTermsBatch(batch.id);setTerms({...batch});}}else message.warning('对应报价批次不存在或不属于本项目');
      onTermsRequestHandled?.();
    }).catch(e=>{if(active){message.error(`报价待办读取失败：${String(e)}`);onTermsRequestHandled?.();}});
    return()=>{active=false;};
  },[isActive,projectId,requestedTermsBatchId,onTermsRequestHandled,matrixBatchId,load]);
  const reloadAfterChange = async () => { await load(); await onChanged?.(); };

  const confirmRelation = async (lineId: number, relation: MatchRelation) => {
    setMatchSaving(lineId);
    try {
      await updateTenderLineMatch(lineId, relation, relation === 'exact' ? 0.98 : relation === 'equivalent' ? 0.75 : 0.5, relation === 'exact' ? '用户确认可比' : '用户在报价行详情中确认');
      message.success('匹配关系已保存，理论组合底价将按新关系刷新');
      setSelectedRow(null);
      await reloadAfterChange();
    } catch (error: any) { message.error(`匹配关系保存失败：${String(error?.message || error)}`); }
    finally { setMatchSaving(null); }
  };

  const suppliers = useMemo(() => {
    const names = new Set<string>();
    matrix.forEach(row => Object.keys(row.offers).forEach(name => names.add(name)));
    return Array.from(names);
  }, [matrix]);
  const visibleRows = useMemo(() => matrix.filter(row => filter === 'all' || (filter === 'opportunity' ? row.opportunity > 0 : isPendingMatrixRow(row))), [filter, matrix]);
  const priceButton = (offer: TenderOffer) => offer.quoteLineId > 0 && !offer.sourceOffers?.length
    ? <Button size="small" onClick={() => setPriceEdit({ id: offer.quoteLineId, quantity: offer.quantity, unitPrice: offer.unitPrice })}>补充 / 修正</Button> : null;
  const summary = overview?.summary || { supplierCount: 0, lineCount: 0, comparableCount: 0, referenceCount: 0, unmatchedCount: 0, comparableCoverage: 0, theoreticalLow: 0, bestFullQuote: 0, opportunity: 0 };

  const exportNegotiation = async () => {
    const rows = matrix.filter(row => row.opportunity > 0).map(row => ({ 模块: row.moduleName, 器件名称: row.materialName, 型号: row.model, 规格: row.specs, 数量: row.quantity, 报价条件: row.conditionSummary, 可比最低: row.comparableLow ? row.comparableLow.lineTotal : '', 最低供应商: row.comparableLow?.supplierName || '', 议价机会: row.opportunity, 说明: '理论组合底价，仅作谈判锚点' }));
    if (!rows.length) { message.info('当前没有已确认的可比价差'); return; }
    const items = matrix.filter(row => row.opportunity > 0 && (row.comparableLow?.quoteLineId ?? 0) > 0).flatMap(row =>
      Object.values(row.offers).filter(offer => offer.quoteLineId > 0 && isComparableTenderOffer(offer) && offer.lineTotal! > row.comparableLow!.lineTotal)
        .map(offer => ({ quoteLineId: offer.quoteLineId, moduleName: row.moduleName, materialName: row.materialName, specs: row.specs,
          targetSupplier: offer.supplierName, currentPrice: offer.unitPrice!, benchmarkSupplier: row.comparableLow?.supplierName,
          benchmarkPrice: row.comparableLow?.unitPrice, note: `同条件可比差额 ${formatMoney(row.opportunity)} ${offer.terms.currency}；仅作询价线索，非已实现降本。${row.conditionSummary}` })));
    const saved = items.length ? await saveNegotiationItems(projectId, items) : 0;
    const sheet = XLSX.utils.json_to_sheet(rows); const book = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(book, sheet, '议价清单'); XLSX.writeFile(book, `议价清单_${project?.code || projectId}.xlsx`); message.success(`已导出 ${rows.length} 条议价线索`);
    if (saved) await reloadAfterChange();
  };
  const saveDecision = async () => {
    if(decisionDraft.status==='selected'){await openAward();return;}
    try{await saveTenderDecision(projectId, decisionDraft); message.success('复盘草稿已保存'); await reloadAfterChange();}catch(e){message.error(String(e));}
  };
  const openNewRound = async () => {
    try { const next = await createTenderRound(projectId, stage); message.success(`已创建第${next.roundNo}轮 · ${next.name}`); await reloadAfterChange(); }
    catch (error: any) { message.error(`创建报价轮次失败：${String(error?.message || error)}`); }
  };
  const freezeBOM = async (sourceType: 'award_openbom' | 'final_bom', label: string) => {
    try { const id = await freezeProjectBOMVersion(projectId, { sourceType, stage: label }); message.success(`${label}已冻结为 BOM 版本 #${id}`); await reloadAfterChange(); }
    catch (error: any) { message.error(`${label}冻结失败：${String(error?.message || error)}`); }
  };
  const changeNegotiationStatus = async (id: number, status: 'draft' | 'sent' | 'agreed' | 'closed') => { try { await updateNegotiationItemStatus(id, status); message.success('议价状态已更新'); await reloadAfterChange(); } catch (error: any) { message.error(`状态更新失败：${String(error?.message || error)}`); } };

  const canAlign = !loading && matrixBatchId === undefined && (comparison?.suppliers.length ?? 0) >= 2;
  const termsToReview = canAlign
    ? overview?.batches.filter(batch => comparison?.suppliers.some(supplier => supplier.batchId === batch.id) && quoteTermsIssues(batch).length) ?? []
    : [];
  const columns: any[] = [
    { title: '模块', dataIndex: 'moduleName', key: 'module', width: 110, fixed: 'left', render: (value: string) => <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>{value || '未归类'}</span> },
    { title: '器件 / 规格', key: 'material', width: 260, fixed: 'left', render: (_: unknown, row: TenderMatrixRow) => {
      const origin = canAlign && !row.alignment
        ? Object.values(row.offers).find(offer => offer.relationType === 'unmatched' && offer.material)?.material : undefined;
      return <div>
        <strong>{row.materialName || '未命名器件'}</strong>
        <div className="tender-row-spec">{[row.model, row.specs].filter(Boolean).join(' · ')}</div>
        <div className="tender-row-action">
          {row.alignment && <Tooltip title={row.alignment.note}><Tag color="blue">{alignmentTitle(row.alignment)}</Tag></Tooltip>}
          {origin && <Button size="small" type="link" aria-label={row.materialName + ' 找对应'} onClick={() => setAlignment({origin:origin.id})}>找对应</Button>}
          <small>{row.conditionSummary}</small>
        </div>
      </div>;
    } },
    { title: '数量', dataIndex: 'quantity', key: 'quantity', width: 70, align: 'right' as const },
    ...suppliers.map(supplier => ({ title: supplier, key: supplier, width: 140, render: (_: any, row: TenderMatrixRow) => { const offer = row.offers[supplier]; if (!offer) return <span style={{ color: 'var(--color-text-tertiary)' }}>—</span>; return <Tooltip title={`${offer.sourceFileName} · ${offer.quotedAt || '时间待补'}`}><div style={{ cursor: 'pointer' }} onClick={() => setSelectedRow(row)}><div style={{ fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontWeight: 600 }}>{money(offer.lineTotal, offer.terms.currency)}</div><Tag color={relationColor[offer.relationType] || 'default'} style={{ margin: '3px 0 0', fontSize: 10 }}>{offer.comparisonIssues.length ? offer.comparisonIssues.join('；') : relationLabel[offer.relationType] || offer.relationType}</Tag></div></Tooltip>; } })),
    { title: <span><AimOutlined /> 可比最低</span>, key: 'low', width: 150, render: (_: any, row: TenderMatrixRow) => row.comparableLow ? <div><div style={{ color: '#1677ff', fontWeight: 700 }}>{money(row.comparableLow.lineTotal, Object.values(row.offers)[0]?.terms.currency)}</div><div style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>{row.comparableLow.supplierName}</div></div> : <Tag color="orange">待确认</Tag> },
    { title: '机会金额', key: 'opportunity', width: 110, align: 'right' as const, render: (_: any, row: TenderMatrixRow) => row.opportunity > 0 ? <span style={{ color: '#cf1322', fontWeight: 700 }}>+{money(row.opportunity, Object.values(row.offers)[0]?.terms.currency)}</span> : <span style={{ color: 'var(--color-text-tertiary)' }}>—</span> },
  ];

  return <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
    {showImport && <QuoteImportReviewButton key={projectId} projectId={projectId} onImported={load} returnTab="tender" />}
    <Card size="small" className="tender-matrix" title={<Space><FileExcelOutlined />{matrixBatchId ? '报价批次核价' : '比价结果'}</Space>}>
      <Space className="tender-matrix-tools" wrap>
        {matrixBatchId ? <Button type="text" onClick={() => setMatrixBatchId(undefined)}>返回当前轮比价</Button> : <>
          <Select aria-label="报价比价配置" value={comparison?.config} disabled={loading || !comparison?.configs.length}
            options={comparison?.configs.map(config => ({ value: config, label: config }))} style={{ minWidth: 148 }}
            onChange={value => {setSelectedRow(null);setAlignment(null);setRequestedConfig(value);}} />
          <Button disabled={loading || (!canAlign && !comparison?.rules.length)} onClick={() => setAlignment({})}>核对物料</Button>
          <Button icon={<ClockCircleOutlined />} onClick={() => setHistoryOpen(true)}>历史批次</Button>
        </>}
        <Segmented size="small" value={filter} onChange={value => setFilter(value as MatrixFilter)} options={[
          { label: `全部 ${matrix.length}`, value: 'all' },
          { label: `有机会 ${matrix.filter(row => row.opportunity > 0).length}`, value: 'opportunity' },
          { label: `待核对 ${matrix.filter(isPendingMatrixRow).length}`, value: 'pending' },
        ]} />
      </Space>
      {!!termsToReview.length && <Space wrap className="tender-next-action" aria-label="待核对的报价条件">
        <span>核对报价条件后计算价差</span>
        {termsToReview.map(batch => <Button key={batch.id} size="small" onClick={() => {setTerms(batch);setTermsBatch(batch.id);}}>
          核对 {batch.supplierName}
        </Button>)}
      </Space>}
      {!matrixBatchId && !loading && comparison?.suppliers.length === 1 && <p className="tender-next-action">已有 {comparison.suppliers[0].name} 的报价。再导入另一家同配置的 Excel 即可比价。</p>}
      {matrixBatchId && <p role="status">{overview?.batches.find(b=>b.id===matrixBatchId)?.supplierName} · {overview?.batches.find(b=>b.id===matrixBatchId)?.sourceFileName} · 批次 #{matrixBatchId}；核价不改原稿、冻结版本或当前 BOM。</p>}{loading ? <div style={{ textAlign: 'center', padding: 50 }}><Spin /></div> : visibleRows.length ? <Table size="small" rowKey="key" columns={columns} dataSource={visibleRows} scroll={{ x: 1080 }} pagination={{ pageSize: 20, showSizeChanger: false, showTotal: total => `共 ${total} 行` }} onRow={row => ({ onDoubleClick: () => setSelectedRow(row) })} /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={matrix.length ? '当前筛选没有匹配项' : '此配置暂无报价，可从项目顶部导入'}></Empty>}
    </Card>

    <details className="tender-workspace-summary">
      <summary>比价汇总与更多操作</summary>
      <Card size="small" styles={{ body: { padding: '14px 16px' } }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <Space wrap>
            <Button icon={<DownloadOutlined />} onClick={downloadTenderTemplate}>报价模板</Button>
            <Button icon={<DownloadOutlined />} onClick={() => void exportNegotiation()}>生成议价清单</Button>
            <Dropdown trigger={['click']} menu={{items:[{key:'round',label:'新建报价轮次',onClick:()=>void openNewRound()},{key:'openbom',label:'单独保存 Open BOM 版本',onClick:()=>void freezeBOM('award_openbom','Open BOM')},{key:'final',label:'单独保存最终 BOM 版本',onClick:()=>void freezeBOM('final_bom','最终 BOM')},{key:'award',label:'旧定点记录',onClick:()=>void openAward()} ]}}><Button>其他历史操作</Button></Dropdown>
            <Button icon={<ReloadOutlined />} onClick={() => void load()} loading={loading}>刷新</Button>
          </Space>
        </div>
        <div className="quote-review-note" style={{marginTop:12}}>当前轮次：{overview?.currentRound?.name || '尚未导入'} · 历史原稿、BOM 版本和改价记录均可追溯。</div>
      </Card>
      {awardBinding && !project?.current_quote && <details><summary>旧定点记录</summary><Alert type={awardBinding.valid ? 'info' : 'warning'} showIcon message={awardBinding.valid ? `${awardBinding.supplierName} / ${awardBinding.config}` : '旧定点依据需复核'} description={awardBinding.valid ? `原稿 #${awardBinding.batchId} · 版本 #${awardBinding.versionId} · 整机报价 ${money(awardBinding.finalQuote, overview?.batches.find(b=>b.id===awardBinding.batchId)?.currency)}` : awardBinding.issues?.join('；')} /></details>}

      <div className="tender-matrix-summary">
        <Card size="small"><Statistic title="供应商" value={summary.supplierCount} suffix="家" /></Card>
        <Card size="small"><Statistic title="报价明细" value={summary.lineCount} suffix="行" /></Card>
        <Card size="small"><Statistic title="可比覆盖率" value={pct(summary.comparableCoverage)} valueStyle={{ color: summary.comparableCoverage >= 0.7 ? '#389e0d' : '#d48806' }} /></Card>
        <Card size="small"><Statistic title="理论组合底价" value={summary.theoreticalLow ?? '待补 / 不同口径'} precision={2} prefix={summary.theoreticalLow == null ? undefined : (comparison?.suppliers[0]?.currency || 'CNY')} valueStyle={{ color: '#1677ff' }} /></Card>
        <Card size="small"><Statistic title="可谈机会" value={summary.opportunity ?? '不同币种，不合计'} precision={2} prefix={summary.opportunity == null ? undefined : comparison?.suppliers[0]?.currency || 'CNY'} valueStyle={{ color: (summary.opportunity ?? 0) > 0 ? '#cf1322' : '#389e0d' }} /></Card>
      </div>

      {overview?.currentSpec && <Alert type="info" showIcon icon={<CheckCircleOutlined />} message={<span>当前产品规格 v{overview.currentSpec.versionNo} · {overview.currentSpec.changedFields.length ? `本次变化：${overview.currentSpec.changedFields.join('、')}` : '规格未检测到变化'} · 第{overview.currentRound?.roundNo || 1}轮报价</span>} description="缺价、未核对条件、过期或不同数量/税运/批量/交期的报价不混算；不同口径分组展示，不能合成整机底价。机会只是核价线索。" />}
    </details>

    {(overview?.batches?.length || overview?.events?.length) ? <Card size="small" title="过程留痕" extra={<span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>报价原文不覆盖，历史批次按时间倒序</span>}><Descriptions size="small" column={{ xs: 1, sm: 2, md: 3 }} items={[{ key: 'round', label: '当前轮次', children: overview.currentRound ? `第${overview.currentRound.roundNo}轮 · ${overview.currentRound.name}` : '尚未开始' }, { key: 'batches', label: '报价批次', children: `${overview.batches.length} 份` }, { key: 'events', label: '过程事件', children: `${overview.events.length} 条` }]} />{overview.rounds?.length > 0 && <div style={{ marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>{overview.rounds.map(round => <Tag key={round.id} color={round.id === overview.currentRound?.id ? 'blue' : 'default'}>第{round.roundNo}轮 · {round.batchCount} 家 · {round.lineCount} 行{round.diff && round.roundNo > 1 ? ` · 价${round.diff.priceChanged} / 规格${round.diff.specChanged} / 数量${round.diff.quantityChanged}` : ''}</Tag>)}</div>}<Divider style={{ margin: '10px 0' }} /><Timeline items={overview.events.slice(0, 6).map(event => ({ color: event.eventType === 'quote_match_confirmed' ? 'green' : event.eventType === 'quote_imported' ? 'blue' : 'gray', children: <div><div style={{ fontSize: 12, color: 'var(--color-text-primary)' }}>{event.summary}</div><div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>{event.createdAt || '时间待补'}</div></div> }))} /></Card> : null}
    {(negotiationItems.length || overview?.batches?.length) ? <Collapse items={[{ key: 'negotiation', label: `已沉淀议价清单（${negotiationItems.length}）`, children: negotiationItems.length ? <Table size="small" rowKey="id" pagination={{ pageSize: 8, showSizeChanger: false }} dataSource={negotiationItems} columns={[{ title: '器件', dataIndex: 'materialName', ellipsis: true }, { title: '最低供应商', dataIndex: 'benchmarkSupplier' }, { title: '基准单价', dataIndex: 'benchmarkPrice', align: 'right', render: (v: number | null) => v == null ? '待核对' : formatMoney(v) }, { title: '目标供应商', dataIndex: 'targetSupplier', render: (v: string) => v || <span style={{ color: 'var(--color-text-tertiary)' }}>待指定</span> }, { title: '跟进', render: (_: unknown, row: NegotiationItem) => <Button size="small" type="link" disabled={!row.measureId} onClick={async () => { try { const measures = await getMeasures(projectId); const measure = measures.find((m: any) => m.id === row.measureId); if (!measure) throw new Error('跟进记录不存在'); setEditingMeasure(measure); } catch (e) { message.error(String(e)); } }}>反馈 / 实现依据</Button> }, { title: '状态', dataIndex: 'status', render: (v: string, row: NegotiationItem) => <Select size="small" value={v} style={{ width: 92 }} options={[['draft', '草稿'], ['sent', '已发起'], ['agreed', '已达成'], ['closed', '已关闭']].map(([value, label]) => ({ value, label }))} onChange={next => void changeNegotiationStatus(row.id, next as any)} aria-label={`${row.materialName}议价状态`} /> }]} /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="点击“生成议价清单”后，机会项会自动沉淀到这里" /> }, { key: 'decision', label: '定点与复盘（可选）', children: <div style={{ maxWidth: 760 }}><Alert type="info" showIcon message="这里记录最终业务判断，不会自动修改项目 BOM 或供应商主数据。" style={{ marginBottom: 12 }} /><div style={{ display: 'grid', gridTemplateColumns: '1fr 180px 180px', gap: 10 }}><div><div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 4 }}>定点供应商</div><Select allowClear value={decisionDraft.selectedSupplier || undefined} placeholder="暂不确定" options={suppliers.map(value => ({ value, label: value }))} onChange={value => setDecisionDraft(prev => ({ ...prev, selectedSupplier: value || '' }))} style={{ width: '100%' }} /></div><div><div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 4 }}>最终整机报价</div><InputNumber min={0} precision={2} value={decisionDraft.finalQuote || undefined} placeholder="未填写" onChange={value => setDecisionDraft(prev => ({ ...prev, finalQuote: Number(value || 0) }))} style={{ width: '100%' }} /></div><div><div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 4 }}>状态</div><Radio.Group size="small" value={decisionDraft.status} onChange={event => setDecisionDraft(prev => ({ ...prev, status: event.target.value }))} options={[{ label: '草稿', value: 'draft' }, { label: '已定点', value: 'selected' }, { label: '取消', value: 'cancelled' }]} /></div></div><Input.TextArea rows={2} value={decisionDraft.rationale} onChange={event => setDecisionDraft(prev => ({ ...prev, rationale: event.target.value }))} placeholder="定点依据：价格、规格响应、交期、质量、配合度……" style={{ marginTop: 10 }} /><Input.TextArea rows={3} value={decisionDraft.reviewSummary} onChange={event => setDecisionDraft(prev => ({ ...prev, reviewSummary: event.target.value }))} placeholder="复盘摘要：哪些动作有效、哪类器件可复用、下轮要提前准备什么……" style={{ marginTop: 8 }} /><Button type="primary" size="small" onClick={() => void saveDecision()} style={{ marginTop: 10 }}>保存定点/复盘</Button>{decision && <span style={{ fontSize: 11, color: 'var(--color-text-secondary)', marginLeft: 10 }}>上次保存：{decision.updatedAt || decision.createdAt}</span>}</div> }]} /> : null}

    <MeasureFollowUpModal projectId={projectId} value={editingMeasure} onClose={() => setEditingMeasure(null)} onSaved={reloadAfterChange} />
    <Modal className="quote-import-modal" title="确认定点与报价基准" open={awardOpen} width={720} confirmLoading={importing} okText="确认定点" cancelText="取消" onCancel={()=>{if(!importing){awardSeq.current++;setAwardOpen(false);}}} okButtonProps={{disabled:!award || !!award.issues.length || !awardConfirmed || (!award.currentBOMMatches && !award.canFreezeCurrent && !acceptHistorical)}} onOk={async()=>{
      if(!award)return;setImporting(true);
      try{await confirmTenderAward(projectId,{batchId:award.batchId,config:award.config,versionId:award.versionId || undefined,expectedFingerprint:award.fingerprint,confirmed:awardConfirmed,finalQuote:awardPrice,rationale:decisionDraft.rationale,reviewSummary:decisionDraft.reviewSummary,acceptHistoricalBOM:acceptHistorical});setAwardOpen(false);await reloadAfterChange();message.success('定点供应商、原稿与冻结基准已一起保存');}catch(e){message.error(String(e));}finally{setImporting(false);}
    }}>
      <div className="quote-award-form"><label>选择已审核报价与配置<Select aria-label="定点报价与配置" value={awardSelection} placeholder="明确选择供应商原稿和配置" options={awardCandidates.map(c=>({value:JSON.stringify([c.batchId,c.config]),label:`${c.supplierName} · ${c.config} · ${c.sourceFileName} · ${c.quoteDate || '日期待补'}`}))} onChange={key=>{awardSeq.current++;setAwardSelection(key);const c=awardCandidates.find(c=>JSON.stringify([c.batchId,c.config])===key);setAwardPrice(c?.recordedQuote ?? null);setAwardConfirmed(false);setAcceptHistorical(false);}} /></label>
      {award && <><p>原稿 #{award.batchId} · {award.sourceFileName} · {quoteTermsLabel(award.terms)}</p><label>对应冻结 BOM<Select aria-label="定点冻结版本" value={award.versionId || undefined} placeholder={award.canFreezeCurrent ? '确认时保存当前已核对的 BOM 基准' : '选择准确对应版本'} options={awardVersions.map(v=>({value:v.id,label:`${v.version_name} · #${v.id}`}))} onChange={async id=>{const seq=++awardSeq.current;setImporting(true);setAwardConfirmed(false);setAcceptHistorical(false);try{const candidates=await getTenderAwardCandidates(projectId,id);if(seq===awardSeq.current)setAwardCandidates(candidates);}catch(e){message.error(String(e));}finally{if(seq===awardSeq.current)setImporting(false);}}} /></label><p>BOM 核算：{money(award.bomCost)} · 正式报价可与 BOM 核算不同，需明确费用和税运口径。</p><label>正式整机报价（{award.terms.currency}）<InputNumber aria-label="定点正式整机报价" min={0} value={awardPrice} onChange={v=>{setAwardPrice(v);setAwardConfirmed(false);}} placeholder="未知留空，不使用 BOM 小计代填" /></label>{!!award.issues.length && <Alert type="warning" message={award.issues.join('；')} />}{!award.currentBOMMatches && !award.canFreezeCurrent && <Checkbox checked={acceptHistorical} onChange={e=>{setAcceptHistorical(e.target.checked);setAwardConfirmed(false);}}>已核对使用这份历史冻结报价作为定点基准；当前 BOM 保留</Checkbox>}<Input.TextArea aria-label="定点依据" value={decisionDraft.rationale} onChange={e=>{setDecisionDraft(v=>({...v,rationale:e.target.value}));setAwardConfirmed(false);}} placeholder="定点依据，可选" /><Checkbox checked={awardConfirmed} onChange={e=>setAwardConfirmed(e.target.checked)}>已核对供应商、原稿、配置、冻结版本与正式报价，确认本次定点</Checkbox></>}
      {!awardCandidates.length && <Empty description="请先导入并审核供应商原始报价" />}</div>
    </Modal>
    <Modal title="核对报价条件" okText="保存条件" cancelText="取消" open={termsBatch !== null} onCancel={() => !importing && setTermsBatch(null)} confirmLoading={importing} onOk={async () => {
      if (termsBatch === null) return;
      if (quoteTermsIssues(terms).length) { message.warning(quoteTermsIssues(terms).join('；')); return; }
      setImporting(true);
      try { await updateTenderQuoteTerms(termsBatch, terms); setTermsBatch(null); await reloadAfterChange(); message.success('条件已保存并留痕'); } catch (e) { message.error(String(e)); } finally { setImporting(false); }
    }}><p>{overview?.batches.find(b=>b.id===termsBatch)?.supplierName} · {overview?.batches.find(b=>b.id===termsBatch)?.sourceFileName} · 批次 #{termsBatch}</p><TenderQuoteTermsFields value={terms} onChange={setTerms} /><p>{quoteTermsLabel(terms)}</p>{overview?.batches.find(b=>b.id===termsBatch)?.priceComplete===false && <Button onClick={()=>{setMatrixBatchId(termsBatch!);setTermsBatch(null);setFilter('pending');}}>查看待补报价行</Button>}</Modal>

    <Modal title="核对报价明细" okText="保存核价" cancelText="取消" open={!!priceEdit} onCancel={() => !importing && setPriceEdit(null)} confirmLoading={importing} onOk={async () => {
      if (!priceEdit || priceEdit.unitPrice == null) { message.warning('请填写价格；零价须明确确认'); return; }
      setImporting(true);
      try { await updateTenderLinePrice(priceEdit.id, priceEdit.quantity, priceEdit.unitPrice); setPriceEdit(null); setSelectedRow(null); await reloadAfterChange(); message.success('价格已修正，原始内容与修改记录保留'); } catch (e) { message.error(String(e)); } finally { setImporting(false); }
    }}><label>数量<InputNumber aria-label="核对报价数量" min={0.000001} value={priceEdit?.quantity} onChange={v => setPriceEdit(prev => prev ? { ...prev, quantity: Number(v) } : null)} /></label><label>单价（原报价币种）<InputNumber aria-label="核对报价单价" min={0} value={priceEdit?.unitPrice} onChange={v => setPriceEdit(prev => prev ? { ...prev, unitPrice: v } : null)} /></label><p>小计按数量 × 单价重算；原始 Excel 单元格保留。</p></Modal>

    {isActive && alignment && !matrixBatchId && comparison && <TenderAlignmentDialog key={comparison.config + '|' + comparison.roundId}
      originId={alignment.origin}
      comparison={comparison} onClose={() => setAlignment(null)} onChange={reloadAfterChange} />}
    <Drawer title="报价行详情" open={!!selectedRow} onClose={() => setSelectedRow(null)} width={560}>
      {selectedRow && <div>
        <div style={{ fontSize: 17, fontWeight: 700 }}>{selectedRow.materialName}</div>
        <div style={{ color: 'var(--color-text-secondary)', margin: '4px 0 14px' }}>{[selectedRow.model, selectedRow.specs].filter(Boolean).join(' · ')}</div>
        {selectedRow.alignment && <Alert type="info" showIcon message={alignmentTitle(selectedRow.alignment)}
          description={selectedRow.alignment.note} style={{ marginBottom: 12 }} />}
        <Table size="small" rowKey="supplierName" pagination={false} scroll={{ x: 540 }}
          dataSource={Object.values(selectedRow.offers)}
          expandable={{ rowExpandable: offer => !!offer.sourceOffers?.length, expandedRowRender: offer => (
            <Table size="small" rowKey={item => item.material?.id || String(item.quoteLineId)}
              pagination={false} dataSource={offer.sourceOffers} columns={[
                { title: '原报价行', render: (_, item) => item.material ? <TenderSourceLink projectId={projectId} row={item.material} /> : item.quoteLineId },
                { title: '数量', dataIndex: 'quantity' },
                { title: '小计', render: (_, item) => money(item.lineTotal, item.terms.currency) },
                { title: '核价', render: (_, item) => priceButton(item) },
              ]} />
          ) }}
          columns={[
            { title: '供应商', dataIndex: 'supplierName' },
            { title: '报价', render: (_, offer) => <span>{money(offer.lineTotal, offer.terms.currency)}{offer.sourceOffers && `（${offer.sourceOffers.length} 行）`}</span> },
            { title: '核对提示', render: (_, offer) => offer.comparisonIssues.join('；') || '条件已核对' },
            { title: '核价', render: (_, offer) => priceButton(offer) },
            { title: '关系', dataIndex: 'relationType', render: (value, offer) => selectedRow.alignment || offer.quoteLineId <= 0
              ? relationLabel[value as MatchRelation]
              : <Select size="small" value={value} loading={matchSaving === offer.quoteLineId} style={{ width: 92 }}
                options={Object.entries(relationLabel).map(([value, label]) => ({ value, label }))}
                onChange={next => void confirmRelation(offer.quoteLineId, next as MatchRelation)} aria-label={`${offer.supplierName}匹配关系`} /> },
            { title: '来源', render: (_, offer) => !offer.sourceOffers?.length && (offer.material ? <TenderSourceLink projectId={projectId} row={offer.material} /> : offer.sourceFileName) },
          ]} />
        <Divider />
        <Progress percent={selectedRow.comparableLow ? 100 : 0} size="small" status={selectedRow.comparableLow ? 'success' : 'exception'}
          format={() => selectedRow.comparableLow ? `最低：${selectedRow.comparableLow.supplierName}` : '待确认可比关系'} />
      </div>}
    </Drawer>
    <Drawer title="历史报价批次" open={historyOpen} onClose={() => setHistoryOpen(false)} width={760}>
      {overview?.batches?.length ? <Table size="small" rowKey="id" pagination={{ pageSize: 10, showSizeChanger: false }} dataSource={overview.batches} scroll={{ x: 950 }} columns={[{ title: '供应商', dataIndex: 'supplierName' }, { title: '轮次', dataIndex: 'roundNo', width: 160, render: (v: number, row: any) => `第${v}轮 · ${row.roundName || '报价'}` }, { title: '批次', dataIndex: 'batchNo', render: (v: number) => `第${v}份` }, { title: '总价', dataIndex: 'totalAmount', align: 'right', render: (v: number | null, batch: any) => money(v, batch.currency) }, { title: '条件', width: 120, render: (_: unknown, batch: any) => <Button type="link" size="small" onClick={() => { setTerms({ ...batch }); setTermsBatch(batch.id); }}>{batch.terms_confirmed ? '查看 / 修改' : '补充条件'}</Button> }, { title: '导入时整机核对', render: (_:unknown,b:any) => b.reviewSummary?.machineTotal != null ? `${b.reviewSummary.machineTotal} / ${b.reviewSummary.differenceNote || '明细一致'}` : '原报价未填写' }, { title:'原稿',render:(_:unknown,b:any) => <QuoteImportHistoryButton projectId={projectId} batchId={b.id} /> }, { title: '文件', dataIndex: 'sourceFileName', ellipsis: true }, { title: '导入时间', dataIndex: 'createdAt', width: 130 }]} /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有历史报价批次" />}
    </Drawer>
  </div>;
}
