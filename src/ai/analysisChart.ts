import echarts from '../echartsSetup';

export const ANALYSIS_CHART_TYPES = ['bar', 'column', 'stacked_bar', 'stacked_column', 'line', 'area', 'stacked_area', 'donut', 'waterfall', 'pareto', 'scatter', 'bubble', 'heatmap', 'radar', 'treemap', 'boxplot'] as const;
type ChartValue = number | null | number[];
export interface AnalysisChart {
  title: string;
  takeaway: string;
  type: typeof ANALYSIS_CHART_TYPES[number];
  unit: string;
  source: string;
  basis: string;
  labels: string[];
  series: { name: string; values: ChartValue[] }[];
  axes?: { x: string; y: string; size?: string };
  maxima?: number[];
  groups?: string[];
  evidence?: Record<string, { label: string; text: string; quote?: { projectId: number; batchId: number; config?: string; sheet?: string; row?: number } }[]>;
  intervals?: { low: number; high: number }[];
  events?: string[];
}
export interface ChartArtifact { chart: AnalysisChart; workspace: string; path: string; }

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const sum = (values: number[]) => values.reduce((total, value) => {
  const next = total + value;
  if (!finite(next)) throw new Error('图表累计值超出有效数值范围');
  return next;
}, 0);
const text = (value: unknown, name: string, max: number, required = true): string => {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) throw new Error(`${name} 必须是 1–${max} 字符的文字`);
  return value.trim();
};

export function parseAnalysisChart(input: unknown, restoreEvidence = false): AnalysisChart {
  if (typeof input === 'string' && new TextEncoder().encode(input).length > 64000) throw new Error('图表数据超过 64KB，请先聚合数据');
  const x = typeof input === 'string' ? JSON.parse(input) : input;
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error('图表必须是 JSON 对象');
  if (!ANALYSIS_CHART_TYPES.includes(x.type)) throw new Error(`type 使用 ${ANALYSIS_CHART_TYPES.join('、')}；详细格式见 analysis-charts Skill`);
  if (!Array.isArray(x.labels) || x.labels.length < 2 || x.labels.length > 40) throw new Error('需要 2–40 个分类/时间/对象标签');
  const labels = x.labels.map((value: unknown) => text(value, '标签', 80));
  if (new Set(labels).size !== labels.length) throw new Error('标签不能重复');
  const limit = x.type === 'heatmap' ? 20 : 4;
  if (!Array.isArray(x.series) || x.series.length < 1 || x.series.length > limit) throw new Error(`需要 1–${limit} 个数据系列（热力图系列代表行）`);
  const tuples = ['scatter', 'bubble', 'boxplot'].includes(x.type);
  let count = 0;
  const series = x.series.map((s: any) => {
    const name = text(s?.name, '系列名称', 60);
    if (!Array.isArray(s.values) || s.values.length !== labels.length) throw new Error('系列数值数量必须与标签数量相同');
    const values = s.values.map((v: unknown) => {
      if (v === null && x.type !== 'boxplot') return null;
      if (!tuples && finite(v)) { count++; return v; }
      const validLength = x.type === 'boxplot' ? Array.isArray(v) && v.length >= 5 && v.length <= 200 : Array.isArray(v) && v.length === (x.type === 'bubble' ? 3 : 2);
      if (!tuples || !validLength || !(v as unknown[]).every(finite)) throw new Error('数值格式不合法：常规值为数字/null，散点 [x,y]，气泡 [x,y,size]，箱线图每组 5–200 个原始样本');
      count += (v as number[]).length;
      return [...v as number[]];
    });
    return { name, values };
  }) as AnalysisChart['series'];
  if (count > 2000) throw new Error('最多 2000 个原始数值，请先按业务口径聚合');
  if (new Set(series.map(s => s.name)).size !== series.length) throw new Error('系列名称不能重复');
  if (!series.some(s => s.values.some(v => v !== null))) throw new Error('没有已知数据可绘图');
  const chart: AnalysisChart = { title: text(x.title, 'title', 80), takeaway: text(x.takeaway, 'takeaway', 180), type: x.type, unit: text(x.unit, 'unit', 20, false), source: text(x.source, 'source', 240), basis: text(x.basis, 'basis', 240), labels, series };
  if (['scatter', 'bubble'].includes(x.type) || (x.type === 'heatmap' && x.axes != null)) {
    chart.axes = { x: text(x.axes?.x, 'axes.x（含单位）', 50), y: text(x.axes?.y, 'axes.y（含单位）', 50) };
    if (x.type === 'bubble') {
      chart.axes.size = text(x.axes?.size, 'axes.size（含单位）', 50);
      if (series.some(s => s.values.some(v => v !== null && (v as number[])[2] < 0)) || !series.some(s => s.values.some(v => v !== null && (v as number[])[2] > 0))) throw new Error('气泡大小必须非负且至少一个大于零；未知整点用 null');
    }
  }
  const complete = () => {
    if (series.some(s => s.values.some(v => !finite(v)))) throw new Error('此图要求完整的已知数值；缺失请改用条形/折线图，不可补零');
  };
  if (['donut', 'pareto', 'treemap', 'waterfall', 'boxplot'].includes(x.type) && series.length !== 1) throw new Error('此图只接受一个数据系列');
  if (['donut', 'pareto', 'treemap', 'stacked_bar', 'stacked_column', 'stacked_area'].includes(x.type)) {
    complete();
    if (series.some(s => s.values.some(v => (v as number) < 0))) throw new Error('构成/累计占比/堆叠图只接受同口径非负已知值');
    const total = sum(series.flatMap(s => s.values as number[]));
    if (['donut', 'pareto', 'treemap'].includes(x.type) && total <= 0) throw new Error('构成/累计占比图合计须大于零');
    if (x.type === 'donut' && labels.length > 6) throw new Error('圆环图最多 6 个组成，更多请用条形/帕累托/矩形树图');
  }
  if (x.type === 'waterfall') {
    complete();
    if (labels.length < 3) throw new Error('瀑布图需要起始总额、至少一个变动和最终总额');
    const values = series[0].values as number[], end = sum(values.slice(0, -1)), actual = values.at(-1)!;
    if (Math.abs(end - actual) > 1e-8 + Number.EPSILON * Math.max(Math.abs(end), Math.abs(actual)) * 8) throw new Error('瀑布图变动未与最终总额核对一致；请查明或明确列出未解释差额');
  }
  if (x.type === 'radar') {
    complete();
    if (labels.length < 3 || labels.length > 8 || !Array.isArray(x.maxima) || x.maxima.length !== labels.length || x.maxima.some((v: unknown) => !finite(v) || v <= 0)) throw new Error('雷达图需要 3–8 个维度及明确正数 maxima 上限，不能猜测评分尺度');
    if (series.some(s => s.values.some((v, i) => (v as number) < 0 || (v as number) > x.maxima[i]))) throw new Error('雷达图数值必须在明确的 0–maxima 范围内');
    chart.maxima = [...x.maxima];
  }
  if (x.type === 'treemap' && x.groups != null) {
    if (!Array.isArray(x.groups) || x.groups.length !== labels.length) throw new Error('矩形树图 groups 须与 labels 逐项对应，不可猜模块归属');
    chart.groups = x.groups.map((v: unknown) => text(v, '已确认分组', 60));
  }
  if (restoreEvidence && x.evidence && typeof x.evidence === 'object') {
    chart.evidence = Object.fromEntries(labels.flatMap((label:string) => {
      if (!Object.hasOwn(x.evidence,label) || !Array.isArray(x.evidence[label])) return [];
      return [[label,x.evidence[label].slice(0,31).filter((item:any) => typeof item?.label === 'string' && typeof item?.text === 'string')]];
    }));
    if (Array.isArray(x.intervals) && x.intervals.length === labels.length && x.intervals.every((row:any) => row && finite(row.low) && finite(row.high) && row.low <= row.high)) chart.intervals = x.intervals;
    if (Array.isArray(x.events)) chart.events = labels.filter((label:string) => x.events.includes(label));
  }
  return chart;
}

const colors = ['#4678ed', '#65a8a3', '#9b85c6', '#d09a5c', '#677ea4', '#b7c9d9'];
const fmt = (v: number) => v.toLocaleString('zh-CN', { maximumFractionDigits: 4 });
const short = (v: string) => v.length > 14 ? v.slice(0, 13) + '…' : v;
const reading = (key: string, label: string, value: ChartValue, rate = true) => ({ key, label, value, rate });
const statNames = ['最小值', 'Q1', '中位数', 'Q3', '最大值'];
export function analysisChartNote(chart: AnalysisChart): string {
  return chart.type === 'boxplot' ? '程序计算分位数：按 (n−1)×p 线性插值；须线为最小/最大值，保留全部原始样本，不剔除异常值。'
    : chart.type === 'pareto' ? '程序按金额降序排列并计算累计占比；占比基数仅为本图已确认的同口径数据。'
      : chart.type === 'waterfall' ? '程序累计各项变动，并核对起始总额＋全部变动＝最终总额。'
        : chart.type === 'bubble' ? `气泡面积按${chart.axes!.size}成比例显示；零大小点保留在数据中。`
          : chart.type === 'heatmap' ? '空白单元格代表未知，不计作零；数值与色标均来自原始数据。' : '';
}

export function analysisChartOption(chart: AnalysisChart, motion = false): any {
  const { type, labels, series, unit } = chart;
  const base: any = {
    animation: motion, animationDuration: 240, animationEasing: 'cubicOut', color: colors, backgroundColor: 'transparent',
    textStyle: { fontFamily: 'Segoe UI, Microsoft YaHei, sans-serif', color: '#566781' }, aria: { enabled: true },
    tooltip: { trigger: ['donut', 'scatter', 'bubble', 'heatmap', 'radar', 'treemap', 'boxplot', 'waterfall'].includes(type) ? 'item' : 'axis', renderMode: 'richText', confine: true },
    legend: { show: series.length > 1 || type === 'donut', bottom: 0, type: 'scroll', icon: 'circle', itemWidth: 7, itemHeight: 7, textStyle: { color: '#65728b', fontSize: 11 } },
  };
  const tooltip = (p: any) => `${p.seriesName} / ${p.name}\n${(p.data?.costhubReadings || []).filter((r: any) => r.key !== 'samples').map((r: any) => `${r.label}：${r.value == null ? '待补证据' : fmt(r.value)}`).join('\n')}`;
  const category = (data: string[], horizontal = false) => ({ type: 'category', data, inverse: horizontal, axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: '#5a6b84', fontSize: 11, width: horizontal ? 110 : 80, overflow: 'truncate', interval: horizontal ? 0 : 'auto' } });
  const value = (name: string) => ({ type: 'value', name: short(name), nameTextStyle: { color: '#8492a9', fontSize: 10 }, axisLine: { show: false }, axisLabel: { color: '#8492a9', fontSize: 10 }, splitLine: { lineStyle: { color: '#e7edf7', type: 'dashed' } } });
  const grid = { top: 34, right: 30, bottom: series.length > 1 ? 46 : 28, left: 12, outerBoundsMode: 'same', outerBoundsContain: 'axisLabel' };
  const measure = (name: string) => `${name}${unit ? ` · ${unit}` : ''}`;
  if (chart.intervals) {
    return { ...base, grid, xAxis: value(unit), yAxis: category(labels, true), tooltip: { ...base.tooltip, trigger:'item', formatter:tooltip },
      series:[{ type:'custom', name:'我方成本与竞品区间',
        data:labels.map((name,i) => {
          const {low,high} = chart.intervals![i];
          const own = series[0].values[i];
          return {name,value:[i,low,high,own],costhubReadings:[reading('own',measure('我方'),own),reading('low',measure('竞品下沿'),low),reading('high',measure('竞品上沿'),high)]};
        }), encode:{x:[1,2,3],y:0},renderItem:(_params:any,api:any) => {
          const y = api.value(0);
          const [low, axisY] = api.coord([api.value(1),y]), [high] = api.coord([api.value(2),y]), [own] = api.coord([api.value(3),y]);
          return {type:'group',children:[{type:'line',shape:{x1:low,y1:axisY,x2:high,y2:axisY},style:{stroke:colors[2],lineWidth:7,lineCap:'round'}},{type:'circle',shape:{cx:own,cy:axisY,r:5},style:{fill:colors[0],stroke:'#fff',lineWidth:1.5}}]};
        }}] };
  }
  if (type === 'donut') return { ...base, title: { text: fmt(sum(series[0].values as number[])), subtext: unit || '合计', left: 'center', top: '33%', textStyle: { fontSize: 24, color: '#223b60', fontWeight: 600 }, subtextStyle: { color: '#8a9ab0', fontSize: 11 } }, series: [{ type: 'pie', name: series[0].name, radius: ['52%', '72%'], center: ['50%', '43%'], label: { show: false }, itemStyle: { borderColor: '#f8faff', borderWidth: 3, borderRadius: 5 }, data: labels.map((name, i) => ({ name, value: series[0].values[i] })) }] };
  if (type === 'radar') return { ...base, radar: { radius: '58%', indicator: labels.map((name, i) => ({ name, min: 0, max: chart.maxima![i] })), axisName: { formatter: short, fontSize: 11 }, splitArea: { areaStyle: { color: ['rgba(70,120,237,.025)', 'rgba(70,120,237,.065)'] } }, splitLine: { lineStyle: { color: '#dbe5f5' } } }, series: [{ type: 'radar', areaStyle: { opacity: .08 }, lineStyle: { width: 2 }, symbolSize: 5, data: series.map(s => ({ name: s.name, value: s.values })) }], legend: { ...base.legend, show: true } };
  if (type === 'treemap') {
    const leaves = labels.map((name, i) => ({ name, value: series[0].values[i] }));
    const data = chart.groups ? [...new Set(chart.groups)].map(name => { const children = leaves.filter((_, i) => chart.groups![i] === name); return { name, value: sum(children.map(v => v.value as number)), children }; }) : leaves;
    return { ...base, legend: { show: false }, series: [{ type: 'treemap', name: series[0].name, data, top: 8, bottom: 12, left: 4, right: 4, roam: true, nodeClick: false, breadcrumb: { show: false }, label: { show: true, fontSize: 11, overflow: 'truncate', formatter: (p: any) => `${p.name}\n${fmt(p.value)}` }, upperLabel: { show: Boolean(chart.groups), height: 22, fontSize: 11 }, itemStyle: { borderWidth: 2, borderColor: '#f8faff', gapWidth: 3 }, levels: [{ upperLabel: { show: false }, itemStyle: { borderWidth: 0 } }, { colorSaturation: [.5, .8], itemStyle: { borderWidth: 2, gapWidth: 3 } }] }] };
  }
  if (type === 'heatmap') {
    const known = series.flatMap(s => s.values.filter(finite));
    const min = Math.min(...known), max = Math.max(...known);
    const data = series.flatMap((s, row) => s.values.map((v, col) => ({ name: `${s.name} / ${labels[col]}`, value: [col, row, v], label: { color: finite(v) && max > min && (v / 2 - min / 2) / (max / 2 - min / 2) > .6 ? '#ffffff' : '#1c3150' }, costhubReadings: [reading('value', measure('数值'), v)] })));
    return { ...base, grid: { ...grid, bottom: 72, right: 34 }, legend: { show: false }, tooltip: { ...base.tooltip, formatter: tooltip },
      xAxis: { ...category(labels), name: chart.axes?.x ? short(chart.axes.x) : '' }, yAxis: { ...category(series.map(s => s.name), true), name: chart.axes?.y ? short(chart.axes.y) : '' },
      visualMap: { min, max, text: [fmt(max), fmt(min)], dimension: 2, calculable: false, orient: 'horizontal', left: 'center', bottom: 0, itemWidth: 10, itemHeight: 120, textStyle: { color: '#65728b', fontSize: 10 }, inRange: { color: ['#e4edf9', '#89b7dd', '#376bc8'] } },
      ...(motion && (labels.length > 12 || series.length > 10) ? { dataZoom: ['xAxis', 'yAxis'].flatMap((dimension, i) => {
        const count = i ? series.length : labels.length, max = i ? 10 : 12;
        return count <= max ? [] : [{ type: 'inside', [dimension + 'Index']: 0, filterMode: 'none', zoomOnMouseWheel: 'ctrl', moveOnMouseWheel: false, preventDefaultMouseMove: false, start: 0, end: (max - 1) / (count - 1) * 100 }, { type: 'slider', [dimension + 'Index']: 0, filterMode: 'none', start: 0, end: (max - 1) / (count - 1) * 100, showDetail: false, ...(i ? { right: 2, width: 14 } : { bottom: 40, height: 14 }) }];
      }) } : {}), series: [{ type: 'heatmap', name: series[0].name, data, progressive: 0, label: { show: labels.length <= 6 && series.length <= 6, fontSize: 10, formatter: (p: any) => finite(p.value[2]) ? fmt(p.value[2]) : '' }, itemStyle: { borderWidth: 2, borderColor: '#f8faff' }, emphasis: { itemStyle: { borderColor: '#4678ed', borderWidth: 2 } } }] };
  }
  if (type === 'scatter' || type === 'bubble') {
    const maxSize = type === 'bubble' ? Math.max(...series.flatMap(s => s.values.filter(v => v !== null).map(v => (v as number[])[2]))) : 1;
    return { ...base, grid: { ...grid, bottom: 58 }, xAxis: { ...value(chart.axes!.x), nameLocation: 'middle', nameGap: 30, scale: true }, yAxis: { ...value(chart.axes!.y), scale: true }, tooltip: { ...base.tooltip, formatter: tooltip },
      ...(motion ? { dataZoom: [{ type: 'inside', xAxisIndex: 0, yAxisIndex: 0, filterMode: 'none', zoomOnMouseWheel: 'ctrl', moveOnMouseWheel: false, preventDefaultMouseMove: false }, { type: 'slider', xAxisIndex: 0, filterMode: 'none', bottom: 26, height: 14, showDetail: false }] } : {}),
      series: series.map((s, i) => ({ type: 'scatter', name: s.name, symbolSize: type === 'bubble' ? (v: number[] | null) => v && v[2] >= 0 ? 46 * Math.sqrt(v[2] / maxSize) : 0 : 10, itemStyle: { color: colors[i], opacity: .78 }, emphasis: { focus: 'self' }, data: s.values.map((v, index) => ({ name: labels[index], value: v, costhubReadings: [reading('x', chart.axes!.x, v === null ? null : (v as number[])[0]), reading('y', chart.axes!.y, v === null ? null : (v as number[])[1]), ...(type === 'bubble' ? [reading('size', chart.axes!.size!, v === null ? null : (v as number[])[2])] : [])] })) })) };
  }
  if (type === 'boxplot') {
    const data = (series[0].values as number[][]).map((samples, i) => {
      const sorted = [...samples].sort((a, b) => a - b);
      const quantile = (p: number) => { const at = (sorted.length - 1) * p, lower = Math.floor(at), fraction = at - lower; return sorted[lower] * (1 - fraction) + sorted[Math.ceil(at)] * fraction; };
      const stats = [sorted[0], quantile(.25), quantile(.5), quantile(.75), sorted.at(-1)!];
      return { name: labels[i], value: stats, costhubReadings: [...stats.map((v, n) => reading(statNames[n], measure(statNames[n]), v)), reading('n', '样本数', samples.length, false), reading('samples', measure('原始样本'), samples, false)] };
    });
    return { ...base, grid, xAxis: category(labels), yAxis: value(unit), tooltip: { ...base.tooltip, formatter: tooltip }, series: [{ type: 'boxplot', name: series[0].name, data, boxWidth: [12, 32], itemStyle: { color: 'rgba(70,120,237,.18)', borderColor: colors[0], borderWidth: 2 } }] };
  }
  if (type === 'pareto') {
    const data = labels.map((name, i) => ({ name, value: series[0].values[i] as number })).sort((a, b) => b.value - a.value);
    const total = sum(data.map(v => v.value)); let cumulative = 0;
    return { ...base, grid: { ...grid, right: 40, bottom: 46 }, xAxis: category(data.map(v => v.name)), yAxis: [value(unit), { ...value('累计占比 · %'), min: 0, max: 100, splitLine: { show: false } }], legend: { ...base.legend, show: true },
      series: [{ type: 'bar', name: measure(series[0].name), barMaxWidth: 30, data }, { type: 'line', name: '累计占比 · %', yAxisIndex: 1, symbolSize: 5, lineStyle: { width: 2 }, data: data.map(v => { cumulative += v.value; const percent = cumulative / total * 100; return { name: v.name, value: percent, costhubReadings: [reading('percentage', '累计占比 · %', percent, false)] }; }) }] };
  }
  if (type === 'waterfall') {
    const values = series[0].values as number[]; let running = 0;
    const data = labels.map((name, i) => {
      const endpoint = i === 0 || i === labels.length - 1, from = endpoint ? 0 : running, to = endpoint ? values[i] : running + values[i];
      running = to;
      return { name, value: [i, from, to], itemStyle: { color: endpoint ? colors[0] : values[i] < 0 ? '#65a8a3' : '#d09a5c' }, costhubReadings: [reading('delta', measure('本项变动'), endpoint ? null : values[i]), reading('total', measure('累计总额'), to)] };
    });
    return { ...base, grid, xAxis: category(labels), yAxis: value(unit), tooltip: { ...base.tooltip, formatter: tooltip }, series: [{ type: 'custom', name: series[0].name, data, dimensions: ['序号', '起点', '终点'], encode: { x: 0, y: [1, 2] }, renderItem: (params: any, api: any) => {
      const start = api.coord([api.value(0), api.value(1)]), end = api.coord([api.value(0), api.value(2)]), width = Math.min(36, api.size([1, 0])[0] * .55);
      const rect = echarts.graphic.clipRectByRect({ x: start[0] - width / 2, y: Math.min(start[1], end[1]), width, height: Math.max(1, Math.abs(end[1] - start[1])) }, params.coordSys);
      if (!rect) return;
      const children: any[] = [{ type: 'rect', shape: rect, style: { fill: api.visual('color') }, emphasis: { style: { stroke: colors[0], lineWidth: 2 } } }];
      if (api.value(0) < labels.length - 1) { const next = api.coord([api.value(0) + 1, api.value(2)]); children.push({ type: 'line', silent: true, shape: { x1: end[0] + width / 2, y1: end[1], x2: next[0] - width / 2, y2: end[1] }, style: { stroke: '#8492a9', lineWidth: 1, lineDash: [3, 3] } }); }
      return { type: 'group', children, clipPath: { type: 'rect', shape: params.coordSys } };
    } }] };
  }
  const horizontal = type === 'bar' || type === 'stacked_bar', stacked = type.startsWith('stacked_'), area = type === 'area' || type === 'stacked_area', line = type === 'line' || area;
  return { ...base, grid, xAxis: horizontal ? value(unit) : category(labels), yAxis: horizontal ? category(labels, true) : value(unit),
    series: series.map((s, i) => ({ name: s.name, type: line ? 'line' : 'bar', data: s.values, ...(chart.events?.length && i===0 ? { markLine:{silent:true,symbol:'none',label:{show:false},lineStyle:{color:colors[3],type:'dashed',width:2},data:chart.events.map(xAxis=>({xAxis}))} } : {}), ...(stacked ? { stack: '同口径构成' } : {}), ...(area ? { areaStyle: { opacity: stacked ? .42 : .18 } } : {}), barMaxWidth: horizontal ? 19 : 30, barGap: '30%', connectNulls: false, smooth: false, symbol: 'circle', symbolSize: 6, lineStyle: { width: 2.5 }, itemStyle: { color: colors[i], borderRadius: stacked ? 0 : 4 }, emphasis: { focus: 'series', itemStyle: { borderColor: colors[i], borderWidth: 2 } } })),
  };
}

const escapeXml = (value: string) => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]!));
export function renderAnalysisSvg(chart: AnalysisChart): string {
  const horizontal = chart.type === 'bar' || chart.type === 'stacked_bar';
  const height = horizontal ? Math.max(340, chart.labels.length * (chart.type === 'bar' ? chart.series.length : 1) * 25 + 75) : chart.type === 'heatmap' ? Math.max(380, chart.series.length * 32 + 100) : 420;
  const width = ['heatmap', 'boxplot'].includes(chart.type) ? Math.max(1000, chart.labels.length * 60) : 1000;
  const plot = echarts.init(null, undefined, { renderer: 'svg', ssr: true, width, height });
  try {
    plot.setOption(analysisChartOption(chart));
    const inner = plot.renderToSVGString().replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
    const lines = [chart.takeaway, `${chart.evidence ? '来源' : '来源（AI 整理，请核对）'}：${chart.source}`, `口径：${chart.basis}`, analysisChartNote(chart)].flatMap(v => v.match(/.{1,58}/gu) || []);
    const footer = lines.map((line, i) => `<text x="38" y="${height + 130 + i * 22}" font-size="13" fill="#64748b">${escapeXml(line)}</text>`).join('');
    const fullWidth = width + 80, fullHeight = height + 158 + lines.length * 22;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${fullWidth}" height="${fullHeight}" viewBox="0 0 ${fullWidth} ${fullHeight}"><metadata>${escapeXml(JSON.stringify(chart))}</metadata><rect width="100%" height="100%" rx="24" fill="#f8faff"/><rect x="1" y="1" width="${fullWidth - 2}" height="${fullHeight - 2}" rx="24" fill="none" stroke="#dbe5f5"/><g font-family="Segoe UI,Microsoft YaHei,sans-serif"><text x="38" y="35" font-size="11" letter-spacing="3" fill="#4678ed">COSTHUB / ANALYSIS</text><text x="38" y="73" font-size="${chart.title.length > 40 ? 17 : 24}" font-weight="600" fill="#192e50">${escapeXml(chart.title)}</text>${footer}</g><g transform="translate(40,96)">${inner}</g></svg>`;
  } finally { plot.dispose(); }
}
