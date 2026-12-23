import { formatMoney as formatMoneyNumber } from './formatMoney';
// CostHub 统一图表主题
// 所有 ECharts 图表共享的样式配置，支持 macOS 玻璃等主题
// 用法：在 option 里覆盖需要的字段，未覆盖的自动继承这里

// 基础图表色板（蓝紫系，配合 macOS 玻璃主题）
export const CHART_COLORS = ['#0A84FF', '#5E5CE6', '#BF5AF2', '#FF9F0A', '#34C759', '#FF375F', '#64D2FF', '#98989D'];

// 读取当前主题，动态适配
function currentTheme(): string {
  return typeof document !== 'undefined' ? document.documentElement.getAttribute('data-theme') || '' : '';
}
function isMacos(): boolean {
  return currentTheme() === 'macos';
}
// 深色主题（dark/glass 深色底）——图表文字/网格需浅色，否则看不清
function isDark(): boolean {
  const t = currentTheme();
  return t === 'dark' || t === 'glass';
}

// 统一的文本颜色（适配主题）
export function chartTextColor(): string {
  if (isDark()) return '#E2E8F0';
  return isMacos() ? '#1D1D1F' : '#334155';
}

export function chartTextMuted(): string {
  if (isDark()) return '#94A3B8';
  return isMacos() ? '#6E6E73' : '#64748B';
}

export function chartSplitLine(): string {
  if (isDark()) return 'rgba(255,255,255,0.10)';
  return isMacos() ? 'rgba(0,0,0,0.08)' : 'rgba(0,0,0,0.06)';
}

// 基础 tooltip 样式（统一玻璃感）
export function chartTooltip(trigger: 'axis' | 'item' = 'axis') {
  return {
    trigger,
    backgroundColor: isDark() ? 'rgba(30,32,38,0.94)' : (isMacos() ? 'rgba(255,255,255,0.92)' : 'rgba(255,255,255,0.96)'),
    borderColor: 'rgba(0,0,0,0.08)',
    borderWidth: 1,
    padding: [10, 14],
    textStyle: { fontSize: 12, color: chartTextColor() },
    extraCssText: isMacos()
      ? 'backdrop-filter: blur(20px) saturate(180%); -webkit-backdrop-filter: blur(20px) saturate(180%); border-radius: 12px; box-shadow: 0 8px 32px rgba(0,0,0,0.12);'
      : 'border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,0.08);',
    // 轴指示器：虚线+渐变
    axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(10,132,255,0.06)' } },
  };
}

// 统一的直角坐标系样式（xAxis / yAxis 通用覆盖）
// 第二个参数可传入 axisLabel 覆盖项（如 rotate），会自动与默认 label 合并
export function chartAxisStyle(axisLabelFontSize = 11, axisLabelExtra: any = {}) {
  return {
    axisLabel: { fontSize: axisLabelFontSize, color: chartTextMuted(), ...axisLabelExtra },
    axisLine: { lineStyle: { color: chartSplitLine() } },
    axisTick: { show: false },
    splitLine: { lineStyle: { color: chartSplitLine(), type: 'dashed' as const } },
  };
}

// 生成柱状图的渐变色（顶深底浅，视觉更高级）
export function barGradient(color: string): any {
  // 底部淡化：hex 直接拼透明度后缀（#RRGGBB22）；rgba() 不能拼（会得到非法颜色 → 条形不渲染），改为 alpha 减半
  let bottom = color + '22';
  const m = color.match(/^rgba?\(([^)]+)\)$/i);
  if (m) {
    const parts = m[1].split(',').map(s => s.trim());
    const a = parseFloat(parts[3] ?? '1');
    bottom = `rgba(${parts[0]}, ${parts[1]}, ${parts[2]}, ${(isNaN(a) ? 1 : a) * 0.5})`;
  }
  return {
    type: 'linear' as const, x: 0, y: 0, x2: 0, y2: 1,
    colorStops: [
      { offset: 0, color },
      { offset: 1, color: bottom },
    ],
  };
}

// 柱状图系列默认（统一圆角、渐变、动画）
export function chartBarSeries(extra: any = {}) {
  return {
    type: 'bar' as const,
    barWidth: '50%' as const,
    itemStyle: {
      borderRadius: [8, 8, 0, 0],
    },
    // 平滑动画
    animationDuration: 240,
    animationEasing: 'cubicOut' as const,
    animationDelay: 0,
    ...extra,
  };
}

// 折线/面积图默认（渐变面积 + 平滑动画）
export function chartLineSeries(extra: any = {}) {
  return {
    type: 'line' as const,
    smooth: true,
    symbol: 'circle' as const,
    symbolSize: 6,
    lineStyle: { width: 2.5 },
    // 面积渐变默认（调用方可覆盖）
    areaStyle: {
      color: {
        type: 'linear' as const, x: 0, y: 0, x2: 0, y2: 1,
        colorStops: [
          { offset: 0, color: 'rgba(10,132,255,0.28)' },
          { offset: 1, color: 'rgba(10,132,255,0)' },
        ],
      },
    },
    animationDuration: 240,
    animationEasing: 'cubicOut' as const,
    ...extra,
  };
}

// 目标参考线（markLine）—— 成本目标对比的视觉强化
export function goalMarkLine(value: number, label = '目标成本', color = '#FF9F0A') {
  return {
    silent: true,
    symbol: 'none' as const,
    lineStyle: { color, type: 'dashed' as const, width: 1.5 },
    label: {
      show: true, position: 'insideEndTop' as const, fontSize: 10, color,
      formatter: `${label}: ¥${formatMoneyNumber(value)}`,
      backgroundColor: 'rgba(255,255,255,0.85)', padding: [2, 6], borderRadius: 4,
    },
    data: [{ yAxis: value }],
  };
}

// 饼图系列默认（玻璃圆环）
export function chartPieSeries(extra: any = {}) {
  return {
    type: 'pie' as const,
    radius: ['48%', '72%'] as [string, string],
    center: ['50%', '52%'] as [string, string],
    padAngle: 3,
    itemStyle: {
      borderRadius: 8,
      borderColor: isMacos() ? 'rgba(255,255,255,0.8)' : '#fff',
      borderWidth: 2,
    },
    label: { show: false },
    emphasis: {
      label: { show: true, fontSize: 13, fontWeight: 600, color: chartTextColor() },
      scaleSize: 6,
    },
    animationType: 'scale' as const,
    animationDuration: 240,
    ...extra,
  };
}

// 通用网格配置
export function chartGrid(extra: any = {}) {
  return { top: 30, right: 20, bottom: 40, left: 60, ...extra };
}


// 深色文字工具函数
export function formatMoney(v: number): string {
  return `¥${formatMoneyNumber(v)}`;
}

// 检测组件是否在 macOS 主题下的 hook 帮助（如果需要在渲染时动态响应主题变化）
export { isMacos };

const list = (value: any): any[] => value == null ? [] : Array.isArray(value) ? value : [value];

// Keep source values and formatters intact; change presentation and viewport only.
export function interactiveChartOption(option: any, motion: boolean, colors: { text: string; muted: string; line: string; surface: string }, viewportItems?: number) {
  const axis = (items: any) => list(items).map(item => ({ ...item,
    axisLabel: { ...item.axisLabel, color: colors.muted }, nameTextStyle: { ...item.nameTextStyle, color: colors.muted },
    axisLine: { ...item.axisLine, lineStyle: { ...item.axisLine?.lineStyle, color: colors.line } },
    splitLine: { ...item.splitLine, lineStyle: { ...item.splitLine?.lineStyle, color: colors.line } },
    axisPointer: { ...item.axisPointer, lineStyle: { ...item.axisPointer?.lineStyle, color: colors.muted, type: 'dashed' }, label: { ...item.axisPointer?.label, backgroundColor: colors.surface, color: colors.text } },
  }));
  const animation = motion && option.animation !== false;
  const result: any = { ...option, animation, animationDuration: animation ? 240 : 0, animationDurationUpdate: animation ? 180 : 0,
    animationDelay: 0, animationDelayUpdate: 0, animationEasing: 'cubicOut', animationEasingUpdate: 'cubicOut',
    aria: { ...option.aria, enabled: true }, textStyle: { ...option.textStyle, color: colors.text },
    title: list(option.title).map(title => ({ ...title, textStyle: { ...title.textStyle, color: colors.text }, subtextStyle: { ...title.subtextStyle, color: colors.muted } })),
    tooltip: { ...chartTooltip(option.tooltip?.trigger || 'axis'), ...option.tooltip, confine: true, hideDelay: option.tooltip?.hideDelay ?? 0, transitionDuration: animation ? 0.1 : 0,
      textStyle: { ...option.tooltip?.textStyle, color: colors.text }, backgroundColor: colors.surface },
    series: list(option.series).map(series => ({ ...(series.type === 'pie' ? { stillShowZeroSum: false } : {}), ...series, animation: animation && series.animation !== false,
      ...(['pie', 'heatmap', 'treemap'].includes(series.type) && series.itemStyle?.borderWidth ? { itemStyle: { ...series.itemStyle, borderColor: colors.surface } } : {}),
      ...(series.type === 'treemap' && series.levels ? { levels: series.levels.map((level: any) => ({ ...level, itemStyle: { ...level.itemStyle, borderColor: colors.surface } })) } : {}),
      animationDuration: animation ? 240 : 0, animationDurationUpdate: animation ? 180 : 0, animationDelay: 0, animationDelayUpdate: 0,
      animationEasing: 'cubicOut', animationEasingUpdate: 'cubicOut', stateAnimation: { duration: 0 }, label: { ...series.label, color: colors.text },
      emphasis: { ...series.emphasis, focus: series.emphasis?.focus || (series.type === 'pie' ? 'self' : 'series'), scale: false },
    })),
  };
  if (option.legend) result.legend = list(option.legend).map(legend => ({ type: 'scroll', ...legend, textStyle: { ...legend.textStyle, color: colors.muted } }));
  if (option.xAxis) result.xAxis = axis(option.xAxis);
  if (option.yAxis) result.yAxis = axis(option.yAxis);
  if (option.radar) result.radar = list(option.radar).map(radar => ({ ...radar, axisName: { ...radar.axisName, color: colors.muted } }));
  if (option.visualMap) result.visualMap = list(option.visualMap).map(map => ({ ...map, textStyle: { ...map.textStyle, color: colors.muted } }));
  if (!option.dataZoom) {
    for (const dimension of ['xAxis', 'yAxis']) {
      const count = (item: any) => item.data?.length || Math.max(0, ...result.series.map((s: any) => s.data?.length || 0));
      const index = list(option[dimension]).findIndex(item => (item.type === 'category' || item.type === 'time') && count(item) > (viewportItems || 12));
      if (index < 0) continue;
      const vertical = dimension === 'yAxis', target = { [vertical ? 'yAxisIndex' : 'xAxisIndex']: index };
      const end = viewportItems && viewportItems > 1 ? Math.min(100, (viewportItems - 1) / (count(list(option[dimension])[index]) - 1) * 100) : 100;
      result.dataZoom = [
        { id: 'costhub-pan', type: 'inside', ...target, start: 0, end, filterMode: 'none', zoomOnMouseWheel: 'ctrl', moveOnMouseWheel: false, preventDefaultMouseMove: false },
        { id: 'costhub-range', type: 'slider', ...target, filterMode: 'none', start: 0, end, ...(vertical ? { right: 4, width: 16 } : { bottom: list(option.legend).some(legend => legend.bottom != null && legend.top == null) ? 28 : 4, height: 18 }), textStyle: { color: colors.muted }, borderColor: colors.line, fillerColor: 'rgba(70,120,237,.12)', handleSize: '100%', showDetail: false },
      ];
      if (!Array.isArray(option.grid)) {
        const side = vertical ? 'right' : 'bottom';
        result.grid = { ...option.grid, [side]: (typeof option.grid?.[side] === 'number' ? option.grid[side] : 40) + 28 };
      }
      break;
    }
  }
  return result;
}

type ChartRow = { series: string; name: string; value: any; key: string; rate: boolean; event: any };
export function chartDataRows(option: any): ChartRow[] {
  const axes = [...list(option.xAxis), ...list(option.yAxis)];
  const category = axes.find(axis => axis.type === 'category' || (axis.type == null && axis.data))?.data || [];
  const indicators = list(option.radar)[0]?.indicator || [];
  return list(option.series).flatMap((series, seriesIndex) => {
    // ECharts assigns tree data indexes in preorder, with its synthetic root at index 0.
    if (series.type === 'treemap') {
      let index = 0;
      const visit = (nodes: any[], parent = ''): ChartRow[] => nodes.flatMap(data => {
        const dataIndex = ++index, name = parent ? `${parent} / ${data.name}` : String(data.name);
        const event = { componentType: 'series', seriesType: series.type, seriesIndex, seriesName: series.name || '', dataIndex, data, value: data.value, name };
        return [{ series: data.children ? '分组小计' : String(series.name || '数值'), name, value: data.value, key: 'value', rate: true, event }, ...visit(data.children || [], name)];
      });
      return visit(series.data || []);
    }
    return (series.data || []).flatMap((data: any, dataIndex: number) => {
    const value = data && typeof data === 'object' && !Array.isArray(data) ? data.value : data;
    const name = String(data?.name ?? category[dataIndex] ?? (Array.isArray(value) ? value[0] : dataIndex + 1));
    const event = { componentType: 'series', seriesType: series.type, seriesIndex, seriesName: series.name || '', dataIndex, data, value, name };
    if (Array.isArray(data?.costhubReadings)) return data.costhubReadings.map((r: any) => ({ series: r.label, name: series.type === 'scatter' ? `${series.name} / ${name}` : name, value: r.value, key: r.key, rate: r.rate !== false, event }));
    return series.type === 'radar' && Array.isArray(value)
      ? value.map((v: unknown, index: number) => ({ series: name, name: String(indicators[index]?.name ?? index + 1), value: v, key: String(indicators[index]?.name ?? index + 1), rate: false, event }))
      : [{ series: String(series.name || '数值'), name, value, key: String(seriesIndex), rate: true, event }];
    });
  });
}

export type ChartPoint = { seriesIndex: number; dataIndex: number };
export function chartPointReadout(rows: ReturnType<typeof chartDataRows>, point: ChartPoint) {
  const first = rows.find(row => row.event.seriesIndex === point.seriesIndex && row.event.dataIndex === point.dataIndex);
  if (!first) return null;
  const independent = ['radar', 'pie', 'scatter', 'heatmap', 'treemap', 'boxplot', 'custom'].includes(first.event.seriesType);
  return { title: first.event.seriesType === 'scatter' ? first.name : first.event.name, rows: rows.filter(row => row.event.dataIndex === point.dataIndex && (!independent || row.event.seriesIndex === point.seriesIndex))
    .map(row => ({ ...row, label: first.event.seriesType === 'radar' ? row.name : row.series })) };
}

export function chartPointDifference(a: NonNullable<ReturnType<typeof chartPointReadout>>, b: NonNullable<ReturnType<typeof chartPointReadout>>) {
  return a.rows.map(row => {
    const other = b.rows.find(next => next.key === row.key);
    const known = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
    const from = row.value ?? null, to = other?.value ?? null;
    const difference = known(from) && known(to) ? to - from : null;
    const delta = known(difference) ? difference : null;
    const percentage = delta !== null && known(from) && from > 0 && row.rate && other?.rate ? delta / from * 100 : null;
    return { label: row.label, from, to, delta, rate: known(percentage) ? percentage : null };
  });
}
