import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, Input, Modal, Pagination } from 'antd';
import { ExpandOutlined, ReloadOutlined, DownloadOutlined } from '@ant-design/icons';
import ReactECharts from 'echarts-for-react/esm/core';
import type { EChartsReactProps } from 'echarts-for-react';
import echarts from '../echartsSetup';
import { chartDataRows, chartPointReadout, chartPointDifference, interactiveChartOption, type ChartPoint } from '../chartTheme';
import { useTheme } from '../theme/ThemeContext';
import { observeResize } from '../observeResize';
import { reportUiError } from '../uiFeedback';
import {usePageActivity} from '../pageActivity';

const items = (value: any): any[] => value == null ? [] : Array.isArray(value) ? value : [value];
const valueText = (value: any): string => Array.isArray(value) ? value.map(valueText).join(' / ') : value == null ? '待补证据' : typeof value === 'number' ? (Number.isFinite(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits: 4 }) : '待补证据') : String(value);
const signed = (value: number | null) => value === null ? '—' : `${value > 0 ? '+' : ''}${valueText(value)}`;

function ChartDataTable({rows,label,unit,ready,selected,onChoose}:{rows:ReturnType<typeof chartDataRows>;label:string;unit:string;ready:boolean;selected:Set<string>;onChoose:(row:ReturnType<typeof chartDataRows>[number])=>void}) {
  const [open,setOpen]=useState(false),[query,setQuery]=useState(''),[page,setPage]=useState(1);
  const filtered=useMemo(()=>{if(!open)return [];const needle=query.trim().toLowerCase();return needle?rows.filter(row=>`${row.series}\n${row.name}\n${valueText(row.value)}`.toLowerCase().includes(needle)):rows;},[open,query,rows]);
  const current=Math.min(page,Math.max(1,Math.ceil(filtered.length/50))),start=(current-1)*50;
  return <details className="interactive-chart-data" open={open} onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>查看数据 · {rows.length} 项{unit && ` · ${unit}`}</summary>
    {open && <div className="interactive-chart-data-panel">
      <div className="interactive-chart-data-tools"><Input size="small" allowClear aria-label={`${label}查找数据`} placeholder="查找系列、分类或时间" value={query} onChange={event=>{setQuery(event.target.value);setPage(1);}} /><span role="status">{query.trim()?`匹配 ${filtered.length} / ${rows.length} 项`:`共 ${rows.length} 项`}</span></div>
      <div className="interactive-chart-data-scroll"><table><thead><tr><th>系列</th><th>分类 / 时间</th><th>数值{unit && ` · ${unit}`}</th></tr></thead><tbody>
        {filtered.slice(start,start+50).map((row,index)=>{const key=`${row.event.seriesIndex}:${row.event.dataIndex}`,active=selected.has(key);return <tr key={`${key}:${start+index}`} data-chart-selected={active || undefined}><td>{row.series}</td><th><button type="button" disabled={!ready} aria-pressed={active} onClick={()=>onChoose(row)}>{row.name}</button></th><td title={row.value==null?'待补证据':String(row.value)}>{valueText(row.value)}</td></tr>;})}
        {!filtered.length && <tr><td colSpan={3}>未找到匹配数据；清空搜索可查看全部。</td></tr>}
      </tbody></table></div>
      {filtered.length>50 && <Pagination size="small" simple aria-label={`${label}数据分页`} current={current} total={filtered.length} pageSize={50} showSizeChanger={false} onChange={setPage} showTotal={(total,range)=>`${range[0]}–${range[1]} / ${total}`} />}
    </div>}
  </details>;
}

export default function InteractiveChart({ option, controls = true, unit = '', context, viewportItems, ...props }: EChartsReactProps & { controls?: boolean; unit?: string; context?: ReactNode; viewportItems?: number }) {
  const pageActive=usePageActivity();
  const { theme, motionEnabled, currentTheme } = useTheme();
  const main = useRef<ReactECharts>(null), enlarged = useRef<ReactECharts>(null);
  const group = useId();
  const [ready, setReady] = useState(0), [expanded, setExpanded] = useState(false);
  const [view, setView] = useState<any>({});
  const [selection, setSelection] = useState<{ source: string; compare: boolean; points: ChartPoint[] }>({ source: '', compare: false, points: [] });
  const label = props['aria-label'] || items(option.title)[0]?.text || items(option.series)[0]?.name || '图表';
  const normalized = useMemo(() => interactiveChartOption(option, motionEnabled && document.documentElement.dataset.motion !== 'off', {
    text: theme.colors.textPrimary, muted: theme.colors.textSecondary, line: theme.colors.border, surface: currentTheme === 'glass' ? '#1e2026' : theme.colors.elevated,
  }, viewportItems), [option, motionEnabled, theme, currentTheme, viewportItems]);
  const rows = useMemo(() => chartDataRows(option), [option]);
  const source = JSON.stringify(rows.map(row => [row.series, row.name, row.value, row.event.seriesType]));
  const compare = selection.source === source && selection.compare;
  const points = selection.source === source ? selection.points : [];
  const readings = useMemo(() => (selection.source === source ? selection.points : []).map(point => chartPointReadout(rows, point)).filter(reading => reading !== null), [selection.source, selection.points, source, rows]);
  const hasDrill = Boolean(props.onEvents?.click);
  useEffect(() => () => echarts.disconnect(group), [group]);
  useEffect(() => {
    // One resize owner for both views; the enlarged chart may mount after its modal opens.
    if(!pageActive)return;
    const elements = [main, enlarged].flatMap(ref => { const instance = ref.current?.getEchartsInstance(); return instance && !instance.isDisposed() ? [instance.getDom()] : []; });
    return observeResize(elements, (element, width, height) => {
      const instance = echarts.getInstanceByDom(element);
      if (!instance || instance.isDisposed() || Math.abs(instance.getWidth() - width) <= 1 && Math.abs(instance.getHeight() - height) <= 1) return;
      try { instance.resize({ width, height }); }
      catch (error) { reportUiError(error, element.closest<HTMLElement>('.interactive-chart') || element, `${element.closest('.interactive-chart-modal') ? '放大图表' : '图表'} · ${label}`, '图表尺寸调整失败。可收起再展开此图表，保留原数据；持续失败时提供原始错误以便修复。'); }
    });
  }, [ready, expanded, label,pageActive]);
  useEffect(() => {
    if(!pageActive)return;
    for (const ref of [main, enlarged]) {
      const instance = ref.current?.getEchartsInstance();
      if (!instance || instance.isDisposed()) continue;
      instance.dispatchAction({ type: 'downplay' });
      if (readings.length) instance.dispatchAction({ type: 'highlight', batch: readings.flatMap(reading => reading.rows.map(row => ({ seriesIndex: row.event.seriesIndex, dataIndex: row.event.dataIndex }))) });
    }
  }, [readings, ready, expanded, normalized,pageActive]);
  const close = () => {
    const instance = main.current?.getEchartsInstance();
    if (instance && !instance.isDisposed()) instance.dispatchAction({ type: 'hideTip' });
    echarts.disconnect(group); setExpanded(false);
  };
  const clear = () => {
    setSelection({ source, compare, points: [] });
    for (const ref of [main, enlarged]) {
      const instance = ref.current?.getEchartsInstance();
      if (instance && !instance.isDisposed()) instance.dispatchAction({ type: 'hideTip' });
    }
  };
  const reset = () => {
    clear();
    const names = [...new Set(rows.map(row => ['pie', 'radar'].includes(row.event.seriesType) ? row.event.name : row.event.seriesName).filter(Boolean))];
    for (const ref of [main, enlarged]) {
      const instance = ref.current?.getEchartsInstance();
      if (!instance || instance.isDisposed()) continue;
      instance.setOption({
        ...(normalized.legend ? { legend: items(normalized.legend).map(legend => ({ ...legend, selected: { ...Object.fromEntries(names.map(name => [name, true])), ...legend.selected } })) } : {}),
        ...(normalized.dataZoom ? { dataZoom: items(normalized.dataZoom).map(zoom => ({ ...zoom, start: zoom.start ?? 0, end: zoom.end ?? 100 })) } : {}),
      });
      instance.dispatchAction({ type: 'downplay' }); instance.dispatchAction({ type: 'hideTip' });
    }
  };
  const choose = (event: any, instance: any, large = false) => {
    if (event.componentType !== 'series') return;
    if (hasDrill && !compare) { if (large) close(); props.onEvents!.click(event, instance); return; }
    const point = { seriesIndex: event.seriesIndex, dataIndex: event.dataIndex };
    const reading = chartPointReadout(rows, point);
    if (!reading) return;
    const sameReading = readings[0]?.rows.some(row => row.event.seriesIndex === point.seriesIndex && row.event.dataIndex === point.dataIndex);
    setSelection({ source, compare, points: compare && points.length === 1 && !sameReading ? [points[0], point] : [point] });
  };
  const events = (large = false) => ({ ...props.onEvents, click: (event: any, instance: any) => choose(event, instance, large) });
  const modes = (large = false) => (!hasDrill || large || compare) && <div className="interactive-chart-modes" role="group" aria-label={`${label}交互模式`}>
    <button type="button" aria-pressed={!compare} onClick={() => setSelection({ source, compare: false, points: [] })}>{hasDrill ? '明细' : '读数'}</button>
    <button type="button" aria-pressed={compare} onClick={() => setSelection({ source, compare: true, points: [] })}>对照</button>
  </div>;
  const readout = () => readings.length > 0 && <div className="interactive-chart-readout" aria-live="polite">
    <div className="interactive-chart-readout-head"><span><b>{compare ? 'A' : '读数'}</b>{readings[0].title}{readings[1] && <><i>→</i><b>B</b>{readings[1].title}</>}</span><Button type="text" size="small" onClick={clear} aria-label={`清除${label}读数`}>清除</Button></div>
    <div className="interactive-chart-readout-scroll"><table><thead><tr><th>系列{unit && ` · ${unit}`}</th><th>{compare ? 'A' : '数值'}</th>{readings[1] && <><th>B</th><th>差额 B−A</th><th>变化</th></>}</tr></thead><tbody>
      {readings[1] ? chartPointDifference(readings[0], readings[1]).map((row, index) => <tr key={index}><th>{row.label}</th><td>{valueText(row.from)}</td><td>{valueText(row.to)}</td><td>{signed(row.delta)}</td><td>{row.rate === null ? '—' : `${signed(row.rate)}%`}</td></tr>) : readings[0].rows.map(row => <tr key={row.key}><th>{row.label}</th><td>{valueText(row.value)}</td></tr>)}
    </tbody></table></div><small>{compare && readings.length === 1 ? '再选择一点作为 B · ' : ''}数据可在下方核对{compare ? ' · 缺失值不计算差异，零基数不计算百分比' : ''}</small>
  </div>;
  const selected=new Set(readings.flatMap(reading=>reading.rows.map(row=>`${row.event.seriesIndex}:${row.event.dataIndex}`)));
  const table = (large = false) => <ChartDataTable rows={rows} label={label} unit={unit} ready={!!ready} selected={selected} onChoose={row=>{
    const instance = (large ? enlarged : main).current?.getEchartsInstance();
    if (!instance || instance.isDisposed()) return;
    instance.dispatchAction({ type: 'showTip', seriesIndex: row.event.seriesIndex, dataIndex: row.event.dataIndex }); choose(row.event, instance, large);
  }} />;
  const exportView = () => {
    const instance = (expanded ? enlarged : main).current?.getEchartsInstance();
    if (!instance || instance.isDisposed()) return;
    const url = instance.getDataURL({ pixelRatio: 2, backgroundColor: currentTheme === 'glass' ? '#1e2026' : theme.colors.elevated });
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = `${String(label).replace(/[\\/:*?"<>|]/g, '_')}_当前视图.${url.startsWith('data:image/svg') ? 'svg' : 'png'}`; anchor.click();
  };
  const enlargedOption = { ...normalized,
    ...(view.legend && normalized.legend ? { legend: items(normalized.legend).map((legend, index) => ({ ...legend, selected: { ...legend.selected, ...view.legend[index]?.selected } })) } : {}),
    ...(view.dataZoom && normalized.dataZoom ? { dataZoom: items(normalized.dataZoom).map((zoom, index) => ({ ...zoom, ...view.dataZoom[index] })) } : {}),
  };
  return <div className="interactive-chart" role="group" aria-label={label} data-chart-label={label} data-chart-motion={normalized.animation ? 'on' : 'off'} data-chart-theme={currentTheme}>
    <ReactECharts {...props} autoResize={false} style={{ ...props.style, overflow: 'clip' }} echarts={echarts} option={normalized} ref={main} onEvents={events()} onChartReady={instance => { setReady(value => value + 1); props.onChartReady?.(instance); }} />
    {controls && <><div className="interactive-chart-controls">{modes()}<span>{compare ? '依次选择 A、B 查看差异' : hasDrill ? '点击查看明细' : '点击固定读数'}{normalized.dataZoom ? ' · Ctrl + 滚轮缩放' : ''}</span><Button type="text" size="small" disabled={!ready} icon={<ReloadOutlined />} onClick={reset} aria-label={`复位${label}`}>复位</Button><Button type="text" size="small" disabled={!ready} icon={<ExpandOutlined />} aria-label={`放大${label}`} onClick={() => {
      const current = main.current?.getEchartsInstance()?.getOption() as any;
      setView({ ...(current?.legend ? { legend: current.legend.map((legend: any) => ({ selected: legend.selected })) } : {}), ...(current?.dataZoom ? { dataZoom: current.dataZoom.map((zoom: any) => ({ start: zoom.start, end: zoom.end, startValue: zoom.startValue, endValue: zoom.endValue })) } : {}) }); setExpanded(true);
    }}>放大</Button></div>{!expanded && readout()}{table()}</>}
    {controls && <Modal title={label} open={expanded} onCancel={close} footer={null} width={1100} destroyOnHidden className="interactive-chart-modal workflow-dialog" styles={{ body: { maxHeight: '78vh', overflowY: 'auto' } }}>
      <ReactECharts {...props} autoResize={false} echarts={echarts} ref={enlarged} option={enlargedOption} onEvents={events(true)} style={{ height: 'min(56vh, 520px)', overflow: 'clip' }} onChartReady={instance => {
        setReady(value => value + 1);
        const original = main.current?.getEchartsInstance(); if (!original || original.isDisposed()) return;
        original.group = group; instance.group = group; echarts.connect(group);
      }} />
      <div className="interactive-chart-controls">{modes(true)}<span>{compare ? '依次选择 A、B 查看差异' : hasDrill ? '点击查看明细' : '点击固定读数'} · 与原图联动</span><Button type="text" size="small" icon={<DownloadOutlined />} onClick={exportView}>保存当前视图</Button><Button type="text" size="small" icon={<ReloadOutlined />} onClick={reset}>复位</Button></div>{readout()}{context}{table(true)}
    </Modal>}
  </div>;
}
