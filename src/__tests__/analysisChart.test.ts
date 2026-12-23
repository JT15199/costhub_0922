import { describe, expect, it } from 'vitest';
import { ANALYSIS_CHART_TYPES, analysisChartOption, parseAnalysisChart, renderAnalysisSvg } from '../ai/analysisChart';
import { chartDataRows, chartPointReadout, chartPointDifference } from '../chartTheme';

const example = { title: '模块成本比较', takeaway: '示例数据，仅用于渲染验证', type: 'bar', unit: '元/台', source: '测试样本', basis: '同币种同税率', labels: ['显示模块', '主控模块', '结构件'], series: [{ name: '报价', values: [840, 216, null] }] };
describe('analysis chart contract and artifact', () => {
  it('keeps missing values missing, supports negative differences and rejects invalid numeric input', () => {
    const chart = parseAnalysisChart(example);
    expect(analysisChartOption(chart).series[0].data[2]).toBeNull();
    expect(parseAnalysisChart({ ...example, series: [{ name: '差额', values: [-10, 20, null] }] }).series[0].values[0]).toBe(-10);
    for (const value of [Infinity, NaN, '120']) expect(() => parseAnalysisChart({ ...example, series: [{ name: '报价', values: [value, 2, 3] }] })).toThrow();
    expect(() => parseAnalysisChart({ ...example, type: 'donut' })).toThrow();
    expect(() => parseAnalysisChart({ ...example, source: '' })).toThrow();
    expect(() => parseAnalysisChart({ ...example, series: [example.series[0], { ...example.series[0], name: ' 报价 ' }] })).toThrow();
    expect(() => parseAnalysisChart({ ...example, type: 'donut', labels: ['A', 'B'], series: [{ name: '报价', values: [Number.MAX_VALUE, Number.MAX_VALUE] }] })).toThrow();
  });
  it('exports standalone SVG with escaped labels, sources and basis', () => {
    const svg = renderAnalysisSvg(parseAnalysisChart({ ...example, title: '<script>alert(1)</script>' }));
    expect(svg).toContain('<svg');
    expect(svg).toContain('&lt;script&gt;');
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('测试样本');
    expect(svg).toContain('同币种同税率');
    expect(svg).not.toMatch(/https?:\/\/[^\s]*\.js/);
  });
});

const advanced = (type: string) => {
  const spec: any = { ...example, type, series: [{ name: '已确认报价', values: [80, 10, 10] }] };
  if (type === 'waterfall') { spec.labels = ['上轮', '降本', '新增费用', '本轮']; spec.series[0].values = [100, -20, 5, 85]; }
  if (type === 'scatter' || type === 'bubble') { spec.axes = { x: '功耗 · W', y: '报价 · 元/台', size: '采购量 · 台' }; spec.series[0].values = type === 'scatter' ? [[0, 80], [10, 100], null] : [[0, 80, 0], [10, 100, 200], null]; }
  if (type === 'radar') { spec.maxima = [100, 20, 20]; }
  if (type === 'treemap') { spec.groups = ['硬件模块', '硬件模块', '结构模块']; }
  if (type === 'boxplot') { spec.series[0].values = [[1, 2, 3, 4, 100], [10, 20, 30, 40, 50, 60], [0, 0, 0, 0, 0]]; }
  if (type.startsWith('stacked_') || type === 'heatmap') spec.series.push({ name: '加工费', values: [3, 2, 1] });
  return spec;
};

describe('advanced charts use bounded observed data and deterministic calculations', () => {
  it.each(ANALYSIS_CHART_TYPES)('%s renders in the installed SVG engine and round trips through history', type => {
    const chart = parseAnalysisChart(advanced(type));
    const before = JSON.stringify(chart), svg = renderAnalysisSvg(chart);
    expect(svg).toContain('测试样本');
    expect(svg).toContain('<metadata>');
    expect(svg.match(/<path/g)?.length).toBeGreaterThan(1);
    expect(svg).not.toMatch(/NaN|Infinity|<script>|image:\/\//);
    expect(parseAnalysisChart(JSON.stringify(chart))).toEqual(chart);
    expect(JSON.stringify(chart)).toBe(before);
    expect(chartDataRows(analysisChartOption(chart)).length).toBeGreaterThan(1);
  });
  it('computes sorted Pareto amounts and percentages, with distinct units and no percentage-of-percentage', () => {
    const spec = advanced('pareto'); spec.series[0].values = [10, 80, 10];
    const option = analysisChartOption(parseAnalysisChart(spec)), rows = chartDataRows(option);
    expect(option.xAxis.data).toEqual(['主控模块', '显示模块', '结构件']);
    expect(option.series[1].data.map((v: any) => v.value)).toEqual([80, 90, 100]);
    const diff = chartPointDifference(chartPointReadout(rows, { seriesIndex: 0, dataIndex: 0 })!, chartPointReadout(rows, { seriesIndex: 1, dataIndex: 1 })!);
    expect(diff[0]).toMatchObject({ from: 80, to: 10, delta: -70 });
    expect(diff[1]).toMatchObject({ label: '累计占比 · %', from: 80, to: 90, delta: 10, rate: null });
  });
  it('reconciles waterfall totals, preserves signed movements and crosses zero without hidden scaffolding', () => {
    const spec = advanced('waterfall'); spec.series[0].values = [10, -30, 5, -15];
    const option = analysisChartOption(parseAnalysisChart(spec)), rows = chartDataRows(option);
    expect(option.series[0].data.map((v: any) => v.value)).toEqual([[0, 0, 10], [1, 10, -20], [2, -20, -15], [3, 0, -15]]);
    expect(rows.filter(row => row.key === 'delta').map(row => row.value)).toEqual([null, -30, 5, null]);
    expect(() => parseAnalysisChart({ ...spec, series: [{ name: '错误总额', values: [10, -30, 5, -14] }] })).toThrow(/最终总额/);
  });
  it('calculates five-number summaries from raw samples and keeps samples when comparing groups', () => {
    const spec = advanced('boxplot'), chart = parseAnalysisChart(spec), option = analysisChartOption(chart), rows = chartDataRows(option);
    expect(option.series[0].data[0].value).toEqual([1, 2, 3, 4, 100]);
    expect(option.series[0].data[1].value).toEqual([10, 22.5, 35, 47.5, 60]);
    const diff = chartPointDifference(chartPointReadout(rows, { seriesIndex: 0, dataIndex: 0 })!, chartPointReadout(rows, { seriesIndex: 0, dataIndex: 1 })!);
    expect(diff.find(r => r.label === '样本数')).toMatchObject({ from: 5, to: 6, delta: 1, rate: null });
    expect(diff.at(-1)).toMatchObject({ from: spec.series[0].values[0], to: spec.series[0].values[1], delta: null, rate: null });
    expect(chart.series[0].values[0]).toEqual(spec.series[0].values[0]);
  });
  it('reads scatter coordinates by dimension and treemap nodes by their native preorder indexes', () => {
    const spec = advanced('bubble'); spec.series.push({ name: '第二家供应商', values: [[5, 70, 100], [10, 90, 200], null] });
    const option = analysisChartOption(parseAnalysisChart(spec)), rows = chartDataRows(option);
    const a = chartPointReadout(rows, { seriesIndex: 0, dataIndex: 0 })!, b = chartPointReadout(rows, { seriesIndex: 1, dataIndex: 0 })!;
    expect(a.title).toBe('已确认报价 / 显示模块'); expect(b.title).toBe('第二家供应商 / 显示模块');
    expect(chartPointDifference(a, b).map(row => row.delta)).toEqual([5, -10, 100]);
    expect(option.series[0].symbolSize([0, 80, 0])).toBe(0);
    expect(option.series[0].symbolSize([0, 80, 50])).toBe(23);
    const tree = chartDataRows(analysisChartOption(parseAnalysisChart(advanced('treemap'))));
    expect(tree.map(row => [row.event.dataIndex, row.name, row.value])).toEqual([[1, '硬件模块', 90], [2, '硬件模块 / 显示模块', 80], [3, '硬件模块 / 主控模块', 10], [4, '结构模块', 10], [5, '结构模块 / 结构件', 10]]);
  });
  it('rejects unsafe shape, invented composition and scale, invalid sample/point sizes and overflow', () => {
    const invalid = [
      { ...example, labels: [' A ', 'A', 'B'] },
      { ...advanced('scatter'), axes: undefined },
      { ...advanced('scatter'), series: [{ name: 'x', values: [[1, '2'], [3, 4], null] }] },
      { ...advanced('bubble'), series: [{ name: 'x', values: [[1, 2, -1], [3, 4, 2], null] }] },
      { ...advanced('boxplot'), series: [{ name: 'x', values: [[1, 2, 3], [1, 2, 3], [1, 2, 3]] }] },
      { ...advanced('radar'), maxima: undefined },
      { ...advanced('radar'), maxima: [1, 2, 3] },
      { ...advanced('treemap'), groups: ['错误长度'] },
      ...['donut', 'pareto', 'treemap', 'waterfall', 'stacked_area', 'stacked_bar', 'stacked_column'].map(type => ({ ...example, type })),
      { ...advanced('pareto'), series: [{ name: 'x', values: [Number.MAX_VALUE, Number.MAX_VALUE, 1] }] },
    ];
    for (const value of invalid) expect(() => parseAnalysisChart(value)).toThrow();
    const heat = advanced('heatmap'); heat.series[0].values = [0, null, -10];
    const option = analysisChartOption(parseAnalysisChart(heat));
    expect(option.visualMap).toMatchObject({ min: -10, max: 3 });
    expect(chartDataRows(option).slice(0, 3).map(row => row.value)).toEqual([0, null, -10]);
    expect(() => parseAnalysisChart(JSON.stringify({ ...example, source: '中'.repeat(30000) }))).toThrow(/64KB/);
  });
});
