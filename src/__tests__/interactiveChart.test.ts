import { describe, expect, it } from 'vitest';
import { chartDataRows, chartPointReadout, chartPointDifference, interactiveChartOption } from '../chartTheme';
import { groupBomCostStrict } from '../ai/contracts';

const colors = { text: '#eee', muted: '#bbb', line: '#333', surface: '#141414' };

describe('interactive charts preserve evidence and native event identity', () => {
  it('changes presentation without mutating zero, unknown, negative or source options', () => {
    const data = Object.freeze([0, null, -2]);
    const source = Object.freeze({ animationDuration: 900, tooltip: { formatter: () => 'source' },
      xAxis: { type: 'category', data: ['零', '未知', '负差异'] },
      series: Object.freeze([{ name: '差异', type: 'bar', data, animationDuration: 1600, animationDelay: 80 }]),
    });
    const option = interactiveChartOption(source, true, colors);
    expect(option.series[0].data).toBe(data);
    expect(option.tooltip.formatter).toBe(source.tooltip.formatter);
    expect(option.tooltip.hideDelay).toBe(0);
    expect([option.animationDuration, option.animationDurationUpdate, option.series[0].animationDelay]).toEqual([240, 180, 0]);
    expect(chartDataRows(source).map(row => [row.name, row.value, row.event.dataIndex])).toEqual([['零', 0, 0], ['未知', null, 1], ['负差异', -2, 2]]);
    const still = interactiveChartOption(source, false, colors);
    expect([still.animation, still.animationDuration, still.series[0].animation, still.series[0].animationDurationUpdate, still.tooltip.transitionDuration, still.series[0].stateAnimation.duration]).toEqual([false, 0, false, 0, 0, 0]);
    expect(source.series[0].animationDuration).toBe(1600);
    expect(interactiveChartOption({ ...source, animation: false }, true, colors).animation).toBe(false);
  });

  it('adds safe viewport controls on long axes and retains explicitly configured controls', () => {
    const data = Array.from({ length: 20 }, (_, index) => index);
    for (const dimension of ['xAxis', 'yAxis']) {
      const source = { [dimension]: { type: 'category', data }, series: [{ type: 'line', data }] };
      const option = interactiveChartOption(source, true, colors);
      expect(option.dataZoom[0]).toMatchObject({ type: 'inside', filterMode: 'none', zoomOnMouseWheel: 'ctrl', moveOnMouseWheel: false, preventDefaultMouseMove: false, [dimension === 'xAxis' ? 'xAxisIndex' : 'yAxisIndex']: 0 });
      expect(option.series[0].data).toBe(data);
      expect(option.dataZoom[1]).toMatchObject({ type: 'slider', start: 0, end: 100 });
    }
    const explicit = [{ type: 'inside', start: 30, end: 70 }];
    expect(interactiveChartOption({ xAxis: { type: 'category', data }, dataZoom: explicit }, true, colors).dataZoom).toBe(explicit);
    expect(interactiveChartOption({ xAxis: { type: 'category', data }, legend: { bottom: 0 } }, true, colors).dataZoom[1].bottom).toBe(28);
    expect(interactiveChartOption({ xAxis: { type: 'category', data: data.slice(0, 12) } }, true, colors).dataZoom).toBeUndefined();
  });

  it('keeps pie and radar drilldown payloads attached to their original product', () => {
    const pieData = { name: '显示', value: 12, evidenceId: 'row-2' };
    expect(chartDataRows({ series: [{ type: 'pie', data: [pieData] }] })[0].event).toMatchObject({ data: pieData, dataIndex: 0, name: '显示', value: 12 });
    const rows = chartDataRows({ radar: { indicator: [{ name: '显示' }, { name: '接口' }] }, series: [{ type: 'radar', data: [{ name: '竞品', value: [0, null] }] }] });
    expect(rows.map(row => [row.series, row.name, row.value, row.event.dataIndex])).toEqual([['竞品', '显示', 0, 0], ['竞品', '接口', null, 0]]);
  });

  it('never turns an incomplete category into a known subtotal or drops another project’s category', () => {
    const a = groupBomCostStrict([
      { main_category: '硬件类', part_cost: 10, quantity: 2 },
      { main_category: '硬件类', part_cost: null, quantity: 1 },
      { main_category: '硬件类', part_cost: 5, quantity: 1 },
      { main_category: '加工费类', part_cost: 0, price_state: 'confirmed', quantity: 1 },
    ], 'main_category');
    const b = groupBomCostStrict([{ main_category: '包材类', part_cost: 3, quantity: 2 }], 'main_category');
    expect([...new Set([...a.keys(), ...b.keys()])]).toEqual(['硬件类', '加工费类', '包材类']);
    expect([...a.entries()]).toEqual([['硬件类', null], ['加工费类', 0]]);
    expect(b.get('包材类')).toBe(6);
  });

  it('pins all series at a category and calculates differences without inventing missing or zero-base percentages', () => {
    const rows = chartDataRows({ xAxis: { type: 'category', data: ['A', 'B'] }, series: [
      { name: '已知', type: 'line', data: [100, 80] }, { name: '零基数', type: 'line', data: [0, 5] }, { name: '未知', type: 'line', data: [null, 20] },
    ] });
    const a = chartPointReadout(rows, { seriesIndex: 1, dataIndex: 0 })!, b = chartPointReadout(rows, { seriesIndex: 0, dataIndex: 1 })!;
    expect(a.title).toBe('A'); expect(a.rows).toHaveLength(3);
    expect(chartPointDifference(a, b)).toEqual([
      { label: '已知', from: 100, to: 80, delta: -20, rate: -20 },
      { label: '零基数', from: 0, to: 5, delta: 5, rate: null },
      { label: '未知', from: null, to: 20, delta: null, rate: null },
    ]);
    const radar = chartDataRows({ radar: { indicator: [{ name: '性能' }] }, series: [{ type: 'radar', data: [{ name: '本品', value: [8] }, { name: '竞品', value: [6] }] }] });
    expect(chartPointDifference(chartPointReadout(radar, { seriesIndex: 0, dataIndex: 0 })!, chartPointReadout(radar, { seriesIndex: 0, dataIndex: 1 })!)[0]).toMatchObject({ label: '性能', delta: -2, rate: null });
    expect(chartPointReadout(rows, { seriesIndex: 9, dataIndex: 0 })).toBeNull();
  });

  it('windows dense AI charts without removing source rows and suppresses numeric overflow', () => {
    const data = Array.from({ length: 40 }, (_, index) => index);
    const option = interactiveChartOption({ yAxis: { type: 'category', data }, series: [{ type: 'bar', data }] }, true, colors, 5);
    expect(option.dataZoom[1].end).toBeCloseTo(4 / 39 * 100); expect(chartDataRows(option)).toHaveLength(40);
    const huge = chartDataRows({ series: [{ type: 'bar', data: [-Number.MAX_VALUE, Number.MAX_VALUE] }] });
    expect(chartPointDifference(chartPointReadout(huge, { seriesIndex: 0, dataIndex: 0 })!, chartPointReadout(huge, { seriesIndex: 0, dataIndex: 1 })!)[0].delta).toBeNull();
  });
});
