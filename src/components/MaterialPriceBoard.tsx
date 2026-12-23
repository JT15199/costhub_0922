import { Alert, message } from '../uiFeedback';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Checkbox, Empty, Input, InputNumber, Modal, Popconfirm, Select, Spin, Table, Tabs, Upload } from 'antd';
import { ArrowLeftOutlined, ArrowRightOutlined, DownloadOutlined, LineChartOutlined, RobotOutlined, StarFilled, StarOutlined, UploadOutlined } from '@ant-design/icons';
import * as XLSX from 'xlsx';
import InteractiveChart from './InteractiveChart';
import MaterialProjectLinks from './MaterialProjectLinks';
import { getMonthlyMaterialAlerts } from '../db/materialPrices';
import { monthlyMove } from '../materialProjectImpact';
import { readQuoteWorkbook, type QuoteWorkbook } from '../quoteImportReview';
import { getMaterialPriceSeries, getMaterialPricePoints, getMaterialPriceImports, getMaterialPriceSource, importMaterialPrices, materialPriceImportWrites, pinMaterialPriceSeries, previewMaterialPriceImport, withdrawMaterialPriceImport, type PriceImportPreview } from '../db/materialPrices';
import { openMaterialPrices, preparePriceDraft, priceDraftCharts, priceRecentYear, priceRowIssue, priceSeriesKey, priceSummary, suggestPriceMapping, type MaterialPricePoint, type MaterialPriceSeries, type PriceDraft, type PriceMapping } from '../materialPrices';
import './MaterialPriceBoard.css';
import {usePageActivity} from '../pageActivity';
import { priceDraftErrors, priceMetaErrors } from '../materialPrices';
import {currentMaterialPriceReview,rememberMaterialPriceReview,clearMaterialPriceReview} from '../materialPriceReview';

const amount = (value: number | null | undefined) => value == null ? '待补充' : value.toLocaleString('zh-CN', { maximumFractionDigits: 4 });
const percent = (value: number | null) => value == null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
const frequencies = { day: '日度', month: '月度', quarter: '季度', year: '年度' };
const originalFile = (source: { source_file_name: string; source_file_base64: string }) => new File([Uint8Array.from(atob(source.source_file_base64), c => c.charCodeAt(0))], source.source_file_name);
const saveOriginal = (source: { source_file_name: string; source_file_base64: string }) => { const url = URL.createObjectURL(originalFile(source)); const link = document.createElement('a'); link.href = url; link.download = source.source_file_name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); };
const priceChartOption = (points: { period: string; price: number | null }[], unit: string, indexed = false) => {
  const monthly = new Map<string, typeof points[number]>();
  if (points.length > 1200) for (const point of points) monthly.set(point.period.slice(0, 7), point);
  const chartPoints = points.length > 1200 ? [...monthly.values()] : points, base = points.find(point => point.price != null)?.price;
  return { tooltip: { trigger: 'axis', renderMode: 'richText' }, grid: { top: 24, left: 8, right: 24, bottom: 55, containLabel: true }, xAxis: { type: 'category', data: chartPoints.map(point => point.period), boundaryGap: false, axisLabel: { hideOverlap: true }, axisTick: { show: false } }, yAxis: { type: 'value', min: 'dataMin', max: 'dataMax', axisLabel: { formatter: (v: number) => amount(v) }, splitLine: { lineStyle: { type: 'dashed', opacity: 0.4 } } },
    series: [{ name: indexed ? '相对走势 · 基期=100' : unit, type: 'line', smooth: false, connectNulls: false, showSymbol: chartPoints.length <= 48, symbolSize: 5, lineStyle: { width: 2.5, color: '#5e8ce1' }, itemStyle: { color: '#5e8ce1' }, areaStyle: { color: 'rgba(94,140,225,0.08)' }, data: chartPoints.map(point => ({ name: point.period, value: indexed ? point.price != null && base != null && base > 0 ? point.price / base * 100 : null : point.price })) }] };
};

export function MaterialPriceDigest({ onNavigate }: { onNavigate?: (page: string) => void }) {
  const pageActive=usePageActivity();
  const [moves,setMoves]=useState<Awaited<ReturnType<typeof getMonthlyMaterialAlerts>>>([]);
  const [moveError,setMoveError]=useState(false);
  const [items, setItems] = useState<{ series: MaterialPriceSeries; points: MaterialPricePoint[] }[]>([]), [error, setError] = useState('');
  useEffect(() => {
    if(!pageActive)return;
    let generation = 0;
    const load = async () => {
      const ticket = ++generation;
      setMoves([]); setMoveError(false);
      try {
        const all = await getMaterialPriceSeries();
        const next = await Promise.all(all.filter(s=>s.pinned).slice(0,3).map(async series=>({series,points:priceRecentYear(await getMaterialPricePoints(series.id))})));
        if (ticket !== generation) return;
        setItems(next); setError('');
        try {
          const alerts=await getMonthlyMaterialAlerts(all);
          if (ticket===generation) setMoves(alerts);
        } catch { if (ticket===generation) setMoveError(true); }
      } catch { if (ticket===generation) setError('原材走势读取失败，请进入物料洞察重试'); }
    };
    const events=['costhub-material-prices-updated','costhub-project-bom-updated','costhub-project-saved','costhub-quote-review-updated'];
    void load(); events.forEach(event=>window.addEventListener(event,load));
    return () => { generation++; events.forEach(event=>window.removeEventListener(event,load)); };
  }, [pageActive]);
  const open = (id?: number) => { openMaterialPrices(id); onNavigate?.('decomposition'); };
  return <section className={`material-price-digest ${items.length || moves.length ? '' : 'is-empty'}`} aria-label="关键原材走势">
    <div className="material-price-digest-heading"><span><LineChartOutlined />关键原材走势 <small>公司数据 · 最近一年</small></span><button type="button" aria-label="管理走势" onClick={() => open()}>管理走势 <ArrowRightOutlined /></button></div>
    {error ? <p>{error}</p> : items.length ? <div className="material-price-digest-grid">{items.map(({ series, points }) => {
      const summary = priceSummary(points), known = points.flatMap(point => point.price == null ? [] : [point.price]), min = Math.min(...known), max = Math.max(...known), x = (i: number) => points.length > 1 ? i / (points.length - 1) * 120 : 60;
      const y = (price: number) => max === min ? 18 : 32 - (price - min) / (max - min) * 28;
      let previous = false; const path = points.map((point, i) => { if (point.price == null) { previous = false; return ''; } const command = `${previous ? 'L' : 'M'}${x(i)},${y(point.price)}`; previous = true; return command; }).join(' ');
      return <button type="button" className="material-price-ticker" key={series.id} onClick={() => open(series.id)} aria-label={`查看${series.name}原材走势`} title={`${series.name} · ${summary.latest?.period || '暂无记录'} · ${series.currency}/${series.unit}`}>
        <span><strong>{series.name}</strong><small>{summary.latest?.period || '暂无记录'} · {series.currency}/{series.unit}</small></span>
        <svg viewBox="0 0 120 36" aria-hidden="true"><path d={path} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />{points.flatMap((point, i) => point.price == null ? [] : [<circle key={i} cx={x(i)} cy={y(point.price)} r="1.8" fill="currentColor" />])}</svg>
      </button>;
    })}</div> : !moves.length && <button type="button" className="material-price-digest-empty" onClick={() => open()}>导入历史 Excel，并关注最多 3 项关键原材 <ArrowRightOutlined /></button>}
    {moveError && <p>关联物料读取失败，请进入原材走势核对项目依据。</p>}
    {!!moves.length && <div className="material-moves">{moves.map(m=><button type="button" key={m.series.id} onClick={()=>open(m.series.id)}>
      <strong>{m.change<0?'谈价线索':'涨价风险'} · {m.series.name} {m.series.spec} {percent(m.change)}</strong>
      <span>{m.from} → {m.to} · {m.confirmed?'已关联':'待核实'} · {m.example}{m.count>1?` 等 ${m.count} 项`:''}</span><ArrowRightOutlined/>
    </button>)}</div>}
  </section>;
}

export default function MaterialPriceBoard({ initialSeriesId, onBack }: { initialSeriesId?: number; onBack: () => void }) {
  const [series, setSeries] = useState<(MaterialPriceSeries & { point_count: number })[]>([]), [imports, setImports] = useState<Awaited<ReturnType<typeof getMaterialPriceImports>>>([]);
  const [selected, setSelected] = useState<number | undefined>(initialSeriesId), [points, setPoints] = useState<MaterialPricePoint[]>([]), [range, setRange] = useState('all'), [mode, setMode] = useState('price'), [tab, setTab] = useState('chart'), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const [pointLoading, setPointLoading] = useState(false), [refresh, setRefresh] = useState(0), [importOpen, setImportOpen] = useState(false), [busy, setBusy] = useState(false), [workbook, setWorkbook] = useState<QuoteWorkbook>(), [mappings, setMappings] = useState<Record<string, PriceMapping>>({}), [sheetName, setSheetName] = useState(''), [selectedSheets, setSelectedSheets] = useState<string[]>([]);
  const [draft, setDraft] = useState<PriceDraft>(), [replace, setReplace] = useState(true), [reviewTab, setReviewTab] = useState('mapping');
  const [previewResult,setPreviewResult] = useState<{draft:PriceDraft;refresh:number;value?:PriceImportPreview;error?:string}>();
  const currentPreview = previewResult?.draft===draft && previewResult?.refresh===refresh ? previewResult : undefined;
  const preview = currentPreview?.value, previewError = currentPreview?.error;
  const [defaults, setDefaults] = useState({ unit: '', currency: '', basis: '' });
  const [draftSelected, setDraftSelected] = useState(''), [recognitionError, setRecognitionError] = useState('');
  const [operationError,setOperationError]=useState(''),[pricePage,setPricePage]=useState(1),[metaPage,setMetaPage]=useState(1),[focusIssue,setFocusIssue]=useState(0);
  const [changesOnly,setChangesOnly]=useState(true);
  const reviewHost=useRef<HTMLDivElement>(null),pendingIssue=useRef<{key:string;field:string;meta:boolean}|null>(null);
  const draftErrors=draft?priceDraftErrors(draft):new Map(),metaErrors=draft?Object.fromEntries(Object.entries(draft.series).filter(([key])=>draft.rows.some(row=>row.included && row.seriesKey===key)).map(([key,meta])=>[key,priceMetaErrors(meta)])):{};
  const locateProblem=()=>{if(!draft)return;const entry=[...draftErrors.entries()][0];if(!entry)return;setChangesOnly(false);const [key,issue]=entry,row=draft.rows.find(row=>row.key===key)!;const meta=issue.field==='meta';pendingIssue.current={key:meta?row.seriesKey:key,field:meta?Object.keys(metaErrors[row.seriesKey])[0]:issue.field,meta};setReviewTab('review');setFocusIssue(value=>value+1);};
  useEffect(()=>{if(busy)return;const issue=pendingIssue.current;if(!issue || !draft)return;const rows=issue.meta?Object.keys(draft.series):draft.rows.map(row=>row.key),index=rows.indexOf(issue.key);if(index<0)return;const page=Math.floor(index/(issue.meta?8:20))+1;if(page!==(issue.meta?metaPage:pricePage)){(issue.meta?setMetaPage:setPricePage)(page);return;}const frame=requestAnimationFrame(()=>{const body=reviewHost.current?.closest('.ant-modal-body');const row=body?.querySelector<HTMLElement>(`[data-testid="material-review-${issue.meta?'meta':'rows'}"] [data-row-key="${CSS.escape(issue.key)}"]`);if(!row)return;const field=row.querySelector<HTMLElement>('[aria-invalid="true"] input,[aria-invalid="true"]');pendingIssue.current=null;(field || row).scrollIntoView({block:'nearest',inline:'nearest'});field?.focus({preventScroll:true});});return()=>cancelAnimationFrame(frame);},[draft,focusIssue,pricePage,metaPage,reviewTab,busy]);
  const locked = useRef(false);
  useEffect(()=>{
    const consume=()=>{if(!(window as any).__costhub_pending_material_price_review || locked.current)return;const next=currentMaterialPriceReview();if(!next)return;delete (window as any).__costhub_pending_material_price_review;setChangesOnly(true);setWorkbook(next.workbook);setMappings(next.mappings);setSelectedSheets(Object.keys(next.mappings));setSheetName(next.workbook.sheets[0].name);setDraft(next);setReplace(true);setRecognitionError('');setOperationError('');setPricePage(1);setMetaPage(1);setReviewTab('review');setImportOpen(true);};
    consume();window.addEventListener('costhub-material-price-review-request',consume);return()=>window.removeEventListener('costhub-material-price-review-request',consume);
  },[]);
  const run = async (task: () => Promise<void>) => { if (locked.current) return; locked.current = true; setBusy(true);setOperationError(''); try { await task(); } catch (e) { const text=String((e as Error).message || e);setOperationError(text);message.error(text); } finally { locked.current = false; setBusy(false); } };
  const canPreview = !!draft && !draftErrors.size;
  useEffect(() => {
    if (!importOpen || !canPreview || !draft) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void previewMaterialPriceImport(draft).then(value => {
        if (active) setPreviewResult({draft,refresh,value});
      }).catch(error => {
        if (active) setPreviewResult({draft,refresh,error:String((error as Error).message || error)});
      });
    }, 180);
    return () => { active = false; window.clearTimeout(timer); };
  }, [importOpen, canPreview, draft, refresh]);
  useEffect(() => {
    const listener = () => setRefresh(value => value + 1);
    window.addEventListener('costhub-material-prices-updated', listener);
    return () => window.removeEventListener('costhub-material-prices-updated', listener);
  }, []);
  useEffect(() => { if (initialSeriesId) setSelected(initialSeriesId); }, [initialSeriesId]);
  useEffect(() => { let active = true; setLoading(true); Promise.all([getMaterialPriceSeries(), getMaterialPriceImports()]).then(([series, imports]) => { if (active) { setSeries(series); setImports(imports); setSelected(id => series.some(series => series.id === id) ? id : series[0]?.id); setError(''); } }).catch(e => { if (active) setError(String(e)); }).finally(() => { if (active) setLoading(false); }); return () => { active = false; }; }, [refresh]);
  useEffect(() => { let active = true; setPoints([]); setPointLoading(Boolean(selected)); if (selected) getMaterialPricePoints(selected).then(points => { if (active) { setPoints(points); setError(''); } }).catch(e => { if (active) setError(String(e)); }).finally(() => { if (active) setPointLoading(false); }); return () => { active = false; }; }, [selected, refresh]);
  const current = series.find(series => series.id === selected), latestYear = Number(points.at(-1)?.period.slice(0, 4)), visible = range === 'all' ? points : points.filter(point => Number(point.period.slice(0, 4)) > latestYear - Number(range));
  const summary = priceSummary(visible), indexed = mode === 'index', option = priceChartOption(visible, `${current?.currency || ''}/${current?.unit || ''}`, indexed);
  const draftCharts = useMemo(() => {
    const charts = draft ? priceDraftCharts(draft) : [];
    if (!preview) return charts;
    const merged = new Map(Object.entries(preview.history).map(([key, points]) => [key, new Map(points.map(point => [point.period, point]))]));
    for (const { meta, row } of materialPriceImportWrites(preview, replace)) { const key = priceSeriesKey(meta); if (!merged.has(key)) merged.set(key, new Map()); merged.get(key)!.set(row.period, { period: row.period, price: row.price }); }
    return charts.map(chart => ({ ...chart, points: [...(merged.get(priceSeriesKey(chart.meta))?.values() || [])].sort((a, b) => a.period.localeCompare(b.period)) }));
  }, [draft, preview, replace]), draftChart = draftCharts.find(chart => chart.key === draftSelected) || draftCharts[0];
  const draftUnit = draftChart ? `${draftChart.meta.currency || '币种待确认'}/${draftChart.meta.unit || '单位待确认'}` : '';
  const loadWorkbook = async (file: File, review?: Pick<PriceDraft, 'mappings' | 'series' | 'rows'> & { replaceConflicts?: boolean }, expectedHash?: string) => {
    const book = await readQuoteWorkbook(file);
    if (expectedHash && book.hash !== expectedHash) throw new Error('保留原稿校验失败，请核对备份或重新选择原文件');
    if (review && (!Array.isArray(review.rows) || !review.series || !review.mappings || (review.replaceConflicts != null && typeof review.replaceConflicts !== 'boolean') || !Object.keys(review.mappings).every(name => book.sheets.some(sheet => sheet.name === name)))) throw new Error('保存的审核稿无效，请重新选择原文件');
    const nextMappings = review?.mappings || Object.fromEntries(book.sheets.map(sheet => [sheet.name, suggestPriceMapping(sheet)]));
    setChangesOnly(true);setPricePage(1);setWorkbook(book); setMappings(nextMappings); setSelectedSheets(Object.keys(nextMappings)); setSheetName(book.sheets[0].name); setRecognitionError(''); setDraftSelected('');
    setReplace(review?.replaceConflicts ?? true); setImportOpen(true);
    try {
      const next = review ? { ...review, workbook:book } : preparePriceDraft(book, nextMappings, series);
      setDraft(next);
      rememberMaterialPriceReview(next,!!review);
      const hasHistory=Object.values(next.series).some(meta=>series.some(saved=>priceSeriesKey(saved)===priceSeriesKey(meta)));
      setReviewTab(review || hasHistory && !priceDraftErrors(next).size ? 'review' : 'chart');
    } catch (e) { setDraft(undefined); setRecognitionError(String((e as Error).message)); setReviewTab('mapping'); }

  };
  const generate = () => { if (!workbook) return; const next = preparePriceDraft(workbook, Object.fromEntries(Object.entries(mappings).filter(([name]) => selectedSheets.includes(name))), series); for (const meta of Object.values(next.series)) for (const key of ['unit', 'currency', 'basis'] as const) if (!meta[key]) meta[key] = defaults[key].trim(); setDraft(next); rememberMaterialPriceReview(next); setRecognitionError(''); setReviewTab('review'); };
  const patchRow = (key: string, values: Partial<PriceDraft['rows'][number]>) => { setDraft(draft => {if(!draft)return draft;const next={ ...draft, rows: draft.rows.map(row => row.key === key ? { ...row, ...values } : row) };rememberMaterialPriceReview(next);return next;}); };
  const patchMeta = (key: string, field: string, value: string) => { setDraft(draft => {if(!draft)return draft;const next={ ...draft, series: { ...draft.series, [key]: { ...draft.series[key], [field]: value } } };rememberMaterialPriceReview(next);return next;}); };
  const recognizeWithAi=()=>{if(!workbook)return;window.dispatchEvent(new CustomEvent('costhub-ai-attach-file',{detail:{name:workbook.name,sourceBase64:workbook.base64,prompt:`请在本机识别这份公司原材历史价格表“${workbook.name}”，先用 prepare_material_price_review(action=inspect) 核对全部工作表，再用 prepare 以有原单元格依据的区域与字段规则生成审核稿。按原始日期、名称、单位、币种、规格和口径提取，能按原表解决的疑点请继续解决，无法确定的集中列出让我审核。价格由程序批量读取，不手工转录、不调用云端或搜索。`}}));};
  const sheet = workbook?.sheets.find(sheet => sheet.name === sheetName), mapping = mappings[sheetName], columns = (sheet?.rows[mapping?.header || 0] || []).map((label, column) => ({ value: column, label: `${XLSX.utils.encode_col(column)} · ${String(label || '未命名列')}` }));
  const updateMapping = (patch: Partial<PriceMapping>) => { if (locked.current) return; setMappings(value => ({ ...value, [sheetName]: { ...value[sheetName], ...patch } })); setDraft(undefined); };
  const facts = new Map(preview?.facts.map(fact => [fact.row.key, fact]));
  const reviewRows = (draft?.rows || []).filter(row=>{
    if(!preview || !changesOnly || draftErrors.has(row.key) || !row.included || (row.price!=null && row.price<=0))return true;
    const fact=facts.get(row.key);
    if(row.price==null && fact?.oldPrice==null)return true;
    return fact?.state!=='same' && !(fact?.state==='blank' && fact.oldPrice!=null);
  });
  const askAi = () => { if (!current) return; localStorage.setItem('costhub-ai-prompt-pending', JSON.stringify({ prompt: `请在本机分析公司原材走势，series_id=${current.id}，名称=${current.name}。先调用 query_material_price_history 的 summary，读取程序计算的关联项目影响与待核对项，说明哪些项目值得复核谈价。绘图按需读取 chart，具体疑点读取 points 分页。按真实日期、规格、单位、币种及价格口径解释变化，引用原稿工作表和原行。读取 analysis-charts 选图指南并生成合适的图。价格变动不是 ODM 整机可实现降本，不能假定用量/传导比例，不累加重叠范围；不修改数据库，不调用云端模型或外部搜索，不上传公司原稿或价格。`, auto: false })); window.dispatchEvent(new CustomEvent('costhub-ai-ctx', { detail: { label: `公司原材 · ${current.name}` } })); window.dispatchEvent(new Event('costhub-open-ai-prompt')); window.dispatchEvent(new Event('costhub-ai-focus')); };
  return <div className="material-prices-board">
    <header className="material-prices-header"><div><Button type="text" aria-label="返回物料洞察" icon={<ArrowLeftOutlined />} onClick={onBack}>返回物料洞察</Button><h2><LineChartOutlined />原材走势</h2><p>公司的多年价格记录，在本机核对、追溯与分析</p></div><Button type="primary" aria-label="导入 Excel" icon={<UploadOutlined />} onClick={() => setImportOpen(true)}>导入 Excel</Button></header>
    {error && <Alert type="error" message={error} action={<Button onClick={() => setRefresh(value => value + 1)}>重试</Button>} />}
    {loading ? <Spin /> : <div className="material-prices-layout"><aside className="material-prices-list"><h3>原材序列 <small>星标显示到工作台 · 最多 3 项</small></h3>{series.map(item => <div key={item.id} className={item.id === selected ? 'is-selected' : ''}><button type="button" onClick={() => { setSelected(item.id); setRange('all'); }} aria-label={`选择${item.name}原材序列`}><strong>{item.name}</strong><small>{item.spec || '规格未注明'} · {frequencies[item.frequency]}</small><small>{item.currency}/{item.unit} · {item.point_count} 个记录点</small></button><Button type="text" disabled={busy} aria-label={`${item.pinned ? '取消关注' : '关注'}${item.name}原材`} icon={item.pinned ? <StarFilled /> : <StarOutlined />} onClick={() => void run(async () => { await pinMaterialPriceSeries(item.id, !item.pinned); })} /></div>)}{!series.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="导入公司历史价格后建立序列" />}</aside>
      <section className="material-prices-detail">{pointLoading ? <Spin /> : current ? <><div className="material-prices-title"><div><span className="material-prices-eyebrow">公司数据 · {frequencies[current.frequency]}</span><h3>{current.name} <small>{current.spec || '规格未注明'}</small></h3><p>{current.currency}/{current.unit} · {current.basis}</p></div><Button aria-label="本地 AI 分析" icon={<RobotOutlined />} onClick={askAi}>本地 AI 分析</Button></div>
        <div className="material-prices-metrics"><div><span>最后记录 · {summary.latest?.period || '暂无'}</span><strong>{amount(summary.latest?.price)}</strong><small>{current.currency}/{current.unit}</small></div><div><span>较前次记录 · {summary.previous?.period || '暂无'}</span><strong className={summary.change == null || summary.change === 0 ? '' : summary.change > 0 ? 'price-up' : 'price-down'}>{percent(summary.change)}</strong><small>缺价或零/负基数不算百分比</small></div><div><span>区间变化 · 基期 {summary.first?.period || '暂无'}</span><strong>{percent(summary.rangeChange)}</strong><small>{summary.count} 条有价记录 / {visible.length} 条</small></div></div>
        {current.frequency==='month' && monthlyMove(points) && <Button type="link" onClick={event=>event.currentTarget.closest('.material-prices-detail')?.querySelector('.material-project-links')?.scrollIntoView({block:'start'})}>查看波动涉及的物料与谈价依据 ↓</Button>}
        <div className="material-prices-controls"><div role="group" aria-label="原材走势期间">{[['1', '最后一年'], ['3', '最后三年'], ['all', '全部历史']].map(([key, text]) => <button type="button" key={key} aria-pressed={range === key} onClick={() => setRange(key)}>{text}</button>)}</div><Select aria-label="原材走势显示口径" value={mode} onChange={setMode} options={[{ value: 'price', label: '实际价格' }, { value: 'index', label: '相对走势 · 基期=100' }]} /></div>
        <Tabs activeKey={tab} onChange={setTab} items={[{ key: 'chart', label: '走势', children: visible.length ? <><InteractiveChart aria-label={`${current.name}公司原材走势`} option={option} unit={indexed ? '基期=100' : `${current.currency}/${current.unit}`} viewportItems={48} style={{ height: 320 }} context={<p className="material-prices-note">来源：{[...new Set(visible.map(point => point.source_file_name))].join('、')} · {visible[0]?.period} 至 {visible.at(-1)?.period}。{visible.length > 1200 ? '曲线按每月最后一条实际记录展示，非月均价；明细保留全部记录。' : '缺价留缺口，不预测或补值。'}{indexed && '基期取当前范围第一条有价记录；基数不大于零时无法生成指数。'}</p>} /></> : <Empty description="当前序列没有有效批次，重新导入可补充" /> },
          { key: 'data', label: '历史数据', children: <><Button icon={<DownloadOutlined />} onClick={() => { const book = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['日期', '物料', '规格', '价格', '单位', '币种', '口径', '原文件', '工作表', '原行'], ...visible.map(point => [point.period, current.name, current.spec, point.price, current.unit, current.currency, current.basis, point.source_file_name, point.source_sheet, point.source_row])]), '原材价格'); XLSX.writeFile(book, `CostHub_原材价格_${current.id}.xlsx`); }}>导出当前范围完整数据</Button><Table size="small" rowKey="id" dataSource={visible} pagination={{ pageSize: 20, showTotal: count => `共 ${count} 条` }} scroll={{ x: 680 }} columns={[{ title: '期间', dataIndex: 'period', width: 120 }, { title: '价格', dataIndex: 'price', render: amount, width: 110 }, { title: '原稿', dataIndex: 'source_file_name' }, { title: '工作表 / 原行', render: (_, point) => `${point.source_sheet} / ${point.source_row}` }]} /></> }]} /><MaterialProjectLinks key={current.id} series={current} points={points} /></> : <Empty description="先导入历史 Excel，核对后生成价格曲线" />}</section></div>}
    <details className="material-prices-import-history"><summary>导入记录与原稿 · {imports.length} 批</summary><Table size="small" rowKey="id" dataSource={imports} pagination={{ pageSize: 10 }} scroll={{ x: 720 }} columns={[{ title: '原稿', dataIndex: 'source_file_name' }, { title: '导入时间', dataIndex: 'created_at', width: 160 }, { title: '写入点数', dataIndex: 'points', width: 85 }, { title: '状态', dataIndex: 'status', render: value => value === 'active' ? '使用中' : '已撤回', width: 75 }, { title: '操作', width: 250, render: (_, batch) => <><Button type="link" onClick={() => void run(async () => saveOriginal(await getMaterialPriceSource(batch.id)))}>原 Excel</Button><Button type="link" onClick={() => void run(async () => { const source = await getMaterialPriceSource(batch.id); await loadWorkbook(originalFile(source), JSON.parse(source.review_json), source.source_file_hash); })}>重新审核</Button>{batch.status === 'active' && <Popconfirm title="撤回此批次的价格？" description="原稿保留；同期间会恢复到此前有效记录。" onConfirm={() => run(async () => { await withdrawMaterialPriceImport(batch.id); })}><Button type="link" danger>撤回</Button></Popconfirm>}</> }]} /></details>
    <Modal className="material-price-import-modal workflow-dialog" title="导入公司原材走势 · 本机审核" open={importOpen} width={1180}
      onCancel={() => { if (!busy) { setImportOpen(false); setPreviewResult(undefined); } }}
      closable={!busy} maskClosable={false}
      footer={<div className="material-price-import-footer">
        <span role="status">{draftErrors.size ? `还有 ${draftErrors.size} 行待核对`
          : preview ? `新增 ${preview.added} 条 · 更新 ${replace?preview.conflicts:0} 条`
          : draft ? previewError ? '预览待重试' : '正在核对原表和历史价格…' : '选择 Excel 生成审核稿'}</span>
        {draftErrors.size>0 && <Button disabled={busy} onClick={locateProblem}>定位问题</Button>}
        <Button disabled={busy} onClick={() => { setImportOpen(false); setPreviewResult(undefined); }}>关闭</Button>
        <Button type="primary" aria-label="确认导入" loading={busy} disabled={!draft || !preview || !canPreview || !(preview.added || replace && preview.conflicts)} onClick={() => void run(async () => {
          if (!draft || !preview) return;
          try {
            const result = await importMaterialPrices(draft, preview, replace, true);
            setSelected((draftChart && result.seriesIds[priceSeriesKey(draftChart.meta)]) || Object.values(result.seriesIds)[0]);
            setRange('all'); setMode('price'); setTab('chart');
            message.success(`新增 ${result.added} 条，更新 ${result.changed} 条，保留 ${result.kept} 条，已打开走势`);
            clearMaterialPriceReview(draft.workbook.hash);
            setImportOpen(false); setDraft(undefined); setWorkbook(undefined); setPreviewResult(undefined);
            window.dispatchEvent(new Event('costhub-data-safety-updated'));
          } catch (error) {
            setRefresh(value=>value+1);
            throw error;
          }
        })}>确认导入</Button>
      </div>}>
      <div ref={reviewHost} className="material-price-file-line"><Upload accept=".xlsx,.xls,.xlsm,.csv,.tsv" showUploadList={false} disabled={busy} beforeUpload={file => { void run(async () => loadWorkbook(file)); return false; }}><Button icon={<UploadOutlined />} disabled={busy}>选择 Excel / CSV</Button></Upload>{workbook && <Button icon={<RobotOutlined />} disabled={busy} onClick={recognizeWithAi}>本地 AI 识别</Button>}<span>{workbook?.name || '支持多工作表和多年历史，原文件保持在原位置'}</span></div>
      {operationError && <Alert type="error" title="本次操作遇到问题" description={operationError} closable onClose={()=>setOperationError('')} />}
      {canPreview && previewError && !preview && <Alert type="error" title="原材价格预览失败" description={previewError}
        action={<Button size="small" disabled={busy} onClick={()=>setRefresh(value=>value+1)}>重新核对</Button>} />}
      {preview && <Alert type={preview.conflicts?'warning':'info'}
        title={`新增 ${preview.added} 条 · 相同 ${preview.same} 条 · 同期间异价 ${preview.conflicts} 条`}
        description={<>
          <div>未包含的 {preview.historyRetained} 条历史继续保留，{preview.blanks} 条空白不清空既有价格。</div>
          {preview.conflicts>0 && <Checkbox disabled={busy} checked={replace} onChange={event=>setReplace(event.target.checked)}>
            以本次文件为最新版本，替换 {preview.conflicts} 条已有价格
          </Checkbox>}
          {!(preview.added || replace && preview.conflicts) && <div>本次没有要写入的新价格。</div>}
        </>} />}
      {draft?.regions && <details className="material-price-extraction"><summary>识别依据 · {draft.regions.length} 个原表区域 · 价格由程序提取</summary>{draft.regions.map((region,i)=><p key={i}>{region.sheet} · 原行 {region.startRow}–{region.endRow || workbook?.sheets.find(s=>s.name===region.sheet)?.rows.length} · {region.layout==='matrix'?'月份横排':region.layout==='wide'?'各原材分列':'价格明细'} · 价格列 {region.priceColumn || region.priceColumns?.join('、')}</p>)}</details>}
      {recognitionError && <Alert type="warning" title="请核对列识别后生成图表" description={recognitionError} />}
      {workbook && <Tabs activeKey={reviewTab} onChange={setReviewTab} items={[{ key: 'chart', label: '自动图表', disabled: !draft, children: <div className="material-price-import-preview"><div className="material-price-preview-heading"><strong>自动生成 {draftCharts.length} 组走势</strong><Select aria-label="导入图表原材" value={draftChart?.key} onChange={setDraftSelected} options={draftCharts.map(chart => ({ value: chart.key, label: `${chart.meta.name || '物料待确认'} · ${chart.meta.spec || '规格未注明'} · ${chart.meta.currency || '币种待确认'}/${chart.meta.unit || '单位待确认'} · ${frequencies[chart.meta.frequency]} · ${chart.meta.basis || '口径待确认'}` }))} /></div><p className="material-prices-note">{preview ? '合并历史预览 · 尚未入库。未包含月份及空白保留历史，确认后按此曲线展示。' : '本次 Excel 预览 · 核对完成后合并显示历史价格。'}</p>{draftChart && <><p className="material-prices-note">{draftChart.meta.name || '物料待确认'} · {draftChart.meta.spec || '规格未注明'} · {draftUnit} · {draftChart.meta.basis || '口径待确认'}</p>{(!draftChart.meta.name.trim() || !draftChart.meta.unit.trim() || !draftChart.meta.currency.trim() || !draftChart.meta.basis.trim() || draftChart.issues > 0 || draftChart.conflicts > 0 || draftChart.points.some(point => point.price != null && point.price <= 0)) && <Alert type="warning" title="预览有待核对项" description={`请核对列、单位、币种和价格口径；日期或价格问题 ${draftChart.issues} 项，同日期异价 ${draftChart.conflicts} 处。问题价格留空，原行保留在审核稿；零/负价须核实。`} />}{draftChart.points.length ? <InteractiveChart key={draftChart.key} aria-label={`${draftChart.meta.name || '待确认原材'}导入图表预览`} option={priceChartOption(draftChart.points, draftUnit)} unit={draftUnit} viewportItems={48} style={{ height: 240 }} context={<p className="material-prices-note">{draftChart.points.length} 个期间 · {draftChart.points[0]?.period} 至 {draftChart.points.at(-1)?.period}。{draftChart.points.length > 1200 ? '曲线显示每月最后一条实际记录，非月均价；审核稿保留全部原行。' : '缺价留缺口，不预测或补值。'}</p>} /> : <Empty description="请核对日期列及频率，异常原行保留在审核稿" />}</>}<Button disabled={busy} onClick={() => setReviewTab(draft?.regions?'review':'mapping')}>核对列与口径</Button><Button type="text" disabled={busy || !draft} onClick={() => setReviewTab('review')}>编辑价格与日期</Button></div> },
        { key: 'mapping', label: '列识别', children: <><div className="material-price-mapping-controls"><Select aria-label="原材工作表" value={sheetName} onChange={setSheetName} options={workbook.sheets.map(sheet => ({ value: sheet.name, label: sheet.name }))} /><Checkbox checked={selectedSheets.includes(sheetName)} disabled={busy} onChange={e => { setSelectedSheets(names => e.target.checked ? [...names, sheetName] : names.filter(name => name !== sheetName)); setDraft(undefined); }}>纳入此表</Checkbox><InputNumber aria-label="原材表头行" min={1} max={sheet?.rows.length} value={(mapping?.header || 0) + 1} onChange={value => updateMapping({ header: Number(value) - 1 })} /><Select aria-label="原材表格排布" value={mapping?.layout} onChange={layout => updateMapping({ layout })} options={[{ value: 'wide', label: '日期列 + 各原材价格列' }, { value: 'long', label: '日期 / 物料 / 价格明细' }]} /><Select aria-label="原材日期列" value={mapping?.date} onChange={date => updateMapping({ date })} options={columns} /><Select aria-label="原材记录频率" value={mapping?.frequency} onChange={frequency => updateMapping({ frequency })} options={[{ value: 'auto', label: '按日期格式识别频率' }, ...Object.entries(frequencies).map(([value, label]) => ({ value, label }))]} /></div>
        {mapping?.layout === 'wide' ? <Select aria-label="原材价格列" mode="multiple" style={{ width: '100%' }} value={mapping.columns} onChange={columns => updateMapping({ columns })} options={columns.filter(column => column.value !== mapping.date)} placeholder="选择实际价格列，排除序号、合计和备注" /> : <div className="material-price-mapping-controls">{(['name', 'price', 'spec', 'unit', 'currency', 'basis'] as const).map(key => <label key={key}>{({ name: '物料列', price: '价格列', spec: '规格列', unit: '单位列', currency: '币种列', basis: '口径列' })[key]}<Select aria-label={`原材${key}列`} value={mapping?.[key]} options={[{ value: -1, label: '无此列' }, ...columns]} onChange={value => updateMapping({ [key]: value })} /></label>)}</div>}
        <Table size="small" pagination={false} scroll={{ x: Math.max(500, columns.length * 120), y: 180 }} dataSource={(sheet?.rows || []).slice(mapping?.header || 0, (mapping?.header || 0) + 6).map((cells, i) => ({ key: i, cells }))} columns={columns.map(column => ({ title: column.label, width: 120, render: (_, row) => String(row.cells[column.value] ?? '') }))} />
        <div className="material-price-mapping-controls">{(['unit', 'currency', 'basis'] as const).map(key => <label key={key}>{({ unit: '缺少时统一单位', currency: '缺少时统一币种', basis: '缺少时统一口径' })[key]}<Input aria-label={`统一原材${key}`} placeholder={key === 'unit' ? '吨 / kg / 点' : key === 'currency' ? 'CNY / USD / INDEX' : '例如：指定市场含税月均价'} value={defaults[key]} onChange={e => setDefaults(value => ({ ...value, [key]: e.target.value }))} /></label>)}<Button type="primary" disabled={busy || !selectedSheets.length} onClick={() => { try { generate(); } catch (e) { message.error(String((e as Error).message)); } }}>生成审核稿</Button></div><p className="material-prices-note">请核对原表排布。月度 Excel 日期可明确选“月度”；歧义日期不猜。价格公式使用原文件缓存，缺缓存留空，金额不交给模型计算。</p></> },
        { key: 'review', label: '可编辑审核稿', disabled: !draft, children: draft && <><p className="material-prices-note">以下口径可修改；既有唯一匹配口径仅作建议。空价保留缺口，零/负值须核实；修改后自动更新预览。</p>{draftErrors.size>0 && <div className="costhub-error-locator"><span className="costhub-field-help">{draftErrors.size} 行待修改，按原资料核对标红字段或排除错误行。</span></div>}<Table data-testid="material-review-meta" size="small" rowKey="key" rowClassName={row=>Object.keys(metaErrors[row.key] || {}).length?'costhub-row-error':''} pagination={{ current:metaPage,pageSize:8,onChange:setMetaPage }} scroll={{ x: 1040 }} dataSource={Object.entries(draft.series).map(([key, meta]) => ({ key, ...meta }))} columns={[...(['name', 'spec', 'unit', 'currency', 'basis'] as const).map(field => ({ title: ({ name: '物料', spec: '规格 / 牌号', unit: '单位', currency: '币种', basis: '价格口径' })[field], width: field === 'basis' ? 280 : 150, render: (_: unknown, row: { key: string } & typeof draft.series[string]) => <div><Input status={metaErrors[row.key]?.[field]?'error':undefined} aria-invalid={!!metaErrors[row.key]?.[field]} disabled={busy} aria-label={`原材${field} ${row.key}`} value={row[field]} onChange={e => patchMeta(row.key, field, e.target.value)} />{metaErrors[row.key]?.[field] && <small className="costhub-field-help">{metaErrors[row.key][field]}</small>}</div> })), { title: '频率', width: 75, render: (_, row) => frequencies[row.frequency] }]} />
          {preview && <Checkbox checked={changesOnly} onChange={e=>{setChangesOnly(e.target.checked);setPricePage(1);}}>只看新增、修订及待核对行（显示 {reviewRows.length} / {draft.rows.length}）</Checkbox>}
          <Table data-testid="material-review-rows" size="small" rowKey="key" rowClassName={row=>draftErrors.has(row.key)?'costhub-row-error':''} pagination={{ current:pricePage,pageSize:20,onChange:setPricePage }} scroll={{ x: 1080, y: 270 }} dataSource={reviewRows} columns={[{ title: '纳入', width: 60, render: (_, row) => <Checkbox disabled={busy} aria-label={`纳入原材 ${row.key}`} checked={row.included} onChange={e => patchRow(row.key, { included: e.target.checked })} /> }, { title: '物料', width: 130, render: (_, row) => draft.series[row.seriesKey]?.name }, { title: '期间', width: 145, render: (_, row) => <div><Input status={draftErrors.get(row.key)?.field==='period'?'error':undefined} aria-invalid={draftErrors.get(row.key)?.field==='period'} disabled={busy} aria-label={`原材期间 ${row.key}`} value={row.period} onChange={e => patchRow(row.key, { period: e.target.value })} />{draftErrors.get(row.key)?.field==='period' && <small className="costhub-field-help">{draftErrors.get(row.key).message}，请按实际期间修改。</small>}</div> }, { title: '原价', width: 105, render: (_, row) => String(row.originalPrice ?? '') }, { title: '审核价', width: 135, render: (_, row) => <div><InputNumber status={draftErrors.get(row.key)?.field==='price'?'error':undefined} aria-invalid={draftErrors.get(row.key)?.field==='price'} disabled={busy} aria-label={`原材审核价 ${row.key}`} value={row.price} onChange={price => patchRow(row.key, { price })} />{draftErrors.get(row.key)?.field==='price' && <small className="costhub-field-help">{draftErrors.get(row.key).message}</small>}</div> }, { title: '既有价', width: 110, render: (_, row) => facts.has(row.key) && facts.get(row.key)?.state !== 'new' ? amount(facts.get(row.key)?.oldPrice) : '—' }, { title: '核对', width: 250, render: (_, row) => draftErrors.get(row.key)?.message || priceRowIssue(row, draft.series[row.seriesKey]) || (facts.get(row.key)?.state === 'conflict' ? replace ? '采用最新版本价格，旧值保留追溯' : '补历史：保留既有价格' : facts.get(row.key)?.state === 'blank' ? '本次未填价：沿用历史价格' : row.price == null ? '缺价：保留空档' : row.price <= 0 ? '零 / 负价，请核实' : facts.get(row.key)?.state === 'same' ? '已有相同记录：复用' : facts.get(row.key)?.state === 'new' ? '新增价格' : row.included ? '等待对照' : '本次不导入') }, { title: '来源', width: 150, render: (_, row) => `${row.source_sheet} / ${row.source_row} / ${XLSX.utils.encode_col(row.source_column)}` }]} />
        </> }].filter(item=>!draft?.regions || item.key!=='mapping')} />}
    </Modal>
  </div>;
}
