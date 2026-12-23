import { getDb } from '../db/core';
import { getProject, getMeasures } from '../db/projects';
import { getQuoteComparisonHistory, getQuoteComparisonLines } from '../db/tender';
import { compareProjectCompetitor, getCompetitorBOMs } from '../db/competitors';
import { getMaterialPricePoints, getMaterialPriceSeries, getMaterialProjectLinks } from '../db/materialPrices';
import { priceRecentYear } from '../materialPrices';
import { savingDetail } from '../savingConfirmation';
import { resolveQuotePrice, quoteTermsKey, quoteTermsIssues } from '../tenderQuote';
import { parseAnalysisChart, type AnalysisChart } from './analysisChart';

type ChartEvidence = NonNullable<AnalysisChart['evidence']>[string];
const rounded = (value: number) => Number(value.toFixed(6));
const scopeLabel = (name: string) => name.slice(0, 80);

export async function quoteWaterfall(projectId: number, beforeId: number, afterId: number, config: string) {
  const history = await getQuoteComparisonHistory(projectId);
  const [before, after] = [beforeId, afterId].map(id => history.find(batch => batch.id === id));
  if (!before || !after || beforeId >= afterId || before.supplierName !== after.supplierName
    || !before.terms_confirmed || !after.terms_confirmed || quoteTermsKey(before) !== quoteTermsKey(after)
    || [before, after].some(batch => !batch.configs.includes(config) || quoteTermsIssues(batch, '0000-00-00').length)) throw new Error('请选同一项目、供应商、配置和商业条件的两份已审报价');
  const sides = await Promise.all([before, after].map(async batch => {
    const rows = (await getQuoteComparisonLines(projectId, batch.id)).filter(row => row.included !== false && (row.config || '') === config);
    if (!rows.length) throw new Error('报价缺少所选配置原行');
    const costs = new Map<string, number>(), evidence = new Map<string, ChartEvidence>();
    const original: ChartEvidence = [];
    for (const row of rows) {
      const priced = resolveQuotePrice(row);
      if (priced.priceState !== 'confirmed' || priced.lineTotal === null) throw new Error('原行价格或数量待核对，暂不能形成差额瀑布');
      const module = row.module_name?.trim() || row.main_category?.trim() || '未分类';
      const entry = { label: `${row.raw_name} · ${row.source_sheet || '工作表未知'} ${row.source_row || ''}`, text: `${priced.lineTotal} ${batch.currency}/台`, quote: { projectId, batchId: batch.id, config, sheet: row.source_sheet, row: row.source_row } };
      costs.set(module, (costs.get(module) || 0) + priced.lineTotal);
      evidence.set(module, [...(evidence.get(module) || []), entry]);
      original.push(entry);
    }
    const bom = [...costs.values()].reduce((total, amount) => total + amount, 0);
    const machine = batch.reviewSummary?.baseConfig === config && typeof batch.reviewSummary?.machineTotal === 'number' ? batch.reviewSummary.machineTotal : null;
    return { costs, evidence, original, bom, amount:machine ?? bom, reported:machine !== null, batch };
  }));
  const [old, next] = sides;
  if (old.reported !== next.reported) throw new Error('两轮整机总价的记录口径不同，无法直接生成瀑布图');
  const modules = [...new Set([...old.costs.keys(), ...next.costs.keys()])].map(module => ({
    module,
    delta: (next.costs.get(module) || 0) - (old.costs.get(module) || 0),
    evidence: [...(old.evidence.get(module) || []), ...(next.evidence.get(module) || [])],
  })).filter(row => row.delta !== 0).sort((a,b) => Math.abs(b.delta) - Math.abs(a.delta));
  const grouped = modules.slice(0, 35).map(row => ({ ...row, label: scopeLabel(`模块 · ${row.module}`) }));
  if (modules.length > 35) {
    const rest = modules.slice(35);
    grouped.push({ module:'', label:'其余模块合计', delta:rest.reduce((total, row) => total + row.delta, 0), evidence:rest.flatMap(row => row.evidence) });
  }
  const residual = next.amount - old.amount - grouped.reduce((total, row) => total + row.delta, 0);
  if (Math.abs(residual) > 1e-8 || !grouped.length) grouped.push({ module:'', label:Math.abs(residual) > 1e-8 ? '未解释差额' : '无差额', delta:residual, evidence:[
    { label:'上一轮合计', text:`原行合计 ${old.bom}，图表起点 ${old.amount}`, quote:{projectId,batchId:beforeId} },
    { label:'本轮合计', text:`原行合计 ${next.bom}，图表终点 ${next.amount}`, quote:{projectId,batchId:afterId} },
  ] });
  // Keep full BOM lines in the original quote viewer. Bound the receipt stored in chat.
  const labels = ['上一轮','本轮'];
  const chart = parseAnalysisChart({
    title:'多轮报价差额', takeaway:`${scopeLabel(after.supplierName)} · ${scopeLabel(config || '基础配置')} · ${rounded(next.amount-old.amount)} ${after.currency}/台`,
    type:'waterfall', unit:`${after.currency}/台`, source:`已审报价 #${beforeId} → #${afterId}`, basis: `${old.reported ? '原表整机合计' : '所选配置原行 BOM 合计'} · ${after.tax_mode === 'inclusive' ? '含税' : '未税'}`,
    labels:[labels[0], ...grouped.map((row, i) => `${row.label.slice(0, 73)}${grouped.filter(item => item.label.slice(0,73) === row.label.slice(0,73)).length > 1 ? ' · '+(i+1) : ''}`), labels[1]],
    series:[{name:'单台差额',values:[old.amount,...grouped.map(row => row.delta),next.amount]}],
  });
  chart.evidence = {
    [labels[0]]: [{label:old.batch.sourceFileName || '上一轮原稿',text:`${old.original.length} 条原行`,quote:{projectId,batchId:beforeId}}],
    [labels[1]]: [{label:next.batch.sourceFileName || '本轮原稿',text:`${next.original.length} 条原行`,quote:{projectId,batchId:afterId}}],
  };
  grouped.forEach((row, i) => {
    chart.evidence![chart.labels[i+1]] = row.evidence.slice(0, 30);
    if (row.evidence.length > 30) chart.evidence![chart.labels[i+1]].push({label:'更多原行',text:`共 ${row.evidence.length} 条，请打开两轮原稿`});
  });
  return chart;
}

export function competitorRangeChart(comparison: Awaited<ReturnType<typeof compareProjectCompetitor>>, theirRows: Awaited<ReturnType<typeof getCompetitorBOMs>>): AnalysisChart | undefined {
  const rows = comparison.rows.filter(row => row.ourCost !== null && row.competitorMin !== null && row.competitorMax !== null);
  if (!rows.length) return;
  const selected = rows.slice(0, 40);
  const evidence: NonNullable<AnalysisChart['evidence']> = {};
  for (const row of selected) {
    const status = row.deltaMin === null || row.deltaMax === null ? '对比口径待核对'
      : row.deltaMin > 0 ? `我方至少高 ${rounded(row.deltaMin)} 元`
      : row.deltaMax < 0 ? `我方至少低 ${rounded(-row.deltaMax)} 元` : '我方成本落在竞品估值区间内';
    evidence[row.module] = [{ label:status, text:`我方 ${row.ourRows} 条，竞品 ${row.competitorRows} 条` },
      ...theirRows.filter(line => comparison.mapping[line.module_name] === row.module).slice(0,30).map(line => ({
        label:line.part_name, text:line.source_sheet && line.source_row ? `${line.source_sheet} 第 ${line.source_row} 行 · 竞品器件 #${line.id}` : `竞品器件 #${line.id} · 可在竞品成本依据核对`,
      }))];
  }
  return {
    title:'竞品模块成本区间', type:'bar', unit:'元/台',
    takeaway:`点为我方成本，线段为竞品估值范围${rows.length > selected.length ? ' · 展示前 40 项' : ''}`,
    source:`${comparison.project.code} / ${comparison.project.skuCode || '基础配置'} · ${comparison.competitor.brand} ${comparison.competitor.model}`,
    basis:'当前 BOM 模块成本，不含平台分摊费', labels:selected.map(row => row.module),
    series:[{ name:'我方成本', values:selected.map(row => row.ourCost) }],
    intervals:selected.map(row => ({low:row.competitorMin!,high:row.competitorMax!})), evidence,
  };
}

export async function materialAdjustmentChart(seriesId: number, projectId: number): Promise<AnalysisChart | undefined> {
  const series = (await getMaterialPriceSeries()).find(item => item.id === seriesId);
  const project = await getProject(projectId);
  if (!series || !project || !(await getMaterialProjectLinks(seriesId)).links.some(link => link.projectId === projectId)) throw new Error('请选择具有已保存原材关联的项目');
  if (!['month','day'].includes(series.frequency)) throw new Error('调价时间图对应月度或日度原材记录，季度和年度原值请看历史走势');
  const periodPoints = new Map(priceRecentYear(await getMaterialPricePoints(seriesId)).filter(point => /^\d{4}-\d{2}/.test(point.period)).map(point => [point.period.slice(0,7),point]));
  const last = [...periodPoints.keys()].at(-1);
  if (!last) return;
  const labels = Array.from({length:12}, (_, i) => {
    const [year, month] = last.split('-').map(Number);
    return new Date(Date.UTC(year, month-12+i, 1)).toISOString().slice(0,7);
  });
  const points = labels.map(label => periodPoints.get(label));
  if (!points.some(point => point?.price != null)) return;
  const evidence: NonNullable<AnalysisChart['evidence']> = {};
  const events = new Set<string>();
  points.forEach((point, i) => {
    evidence[labels[i]] = [{label:point?.source_file_name || '该月无记录',text:point ? `${point.source_sheet} 第 ${point.source_row} 行 · ${point.price ?? '缺价'} ${series.currency}/${series.unit}` : '价格保持未知'}];
  });
  const db = await getDb();
  for (const measure of await getMeasures(projectId)) {
    const detail = savingDetail(measure.saving_detail_json);
    const month = detail?.effectiveDate.slice(0,7);
    if (!detail || !month || !labels.includes(month) || !['effective','purchased'].includes(detail.phase)
      || !detail.sameBasisConfirmed || detail.beforePrice == null || detail.afterPrice == null || detail.beforePrice === detail.afterPrice || measure.realized_source_type !== 'quote_line') continue;
    const [row] = await db.select<{ id:number }[]>('SELECT b.id FROM supplier_quote_batches b JOIN supplier_quote_lines l ON l.batch_id=b.id JOIN quote_import_reviews r ON r.batch_id=b.id WHERE b.project_id=? AND l.id=?',[projectId,measure.realized_source_id]);
    if (!row) continue;
    events.add(month);
    evidence[month].push({label:`${detail.effectiveDate} · ${measure.measure}`,text:`${detail.beforePrice} → ${detail.afterPrice}（项目已确认价格）`,quote:{projectId,batchId:row.id}});
  }
  return {
    title:scopeLabel(`${series.name}走势与项目调价`), takeaway:`${project.code} · ${events.size ? events.size+' 个月有已确认调价' : '当前范围无可关联的已确认调价'}`,
    type:'line', unit:`${series.currency}/${series.unit}`,source:'公司原材记录与该项目的已确认跟进、报价原稿',
    basis:`${series.basis} · 每月最后一条实际记录 · 项目调价单独标记`,labels,series:[{name:'原材价格',values:points.map(point => point?.price ?? null)}],events:[...events],evidence,
  };
}
