import { message } from '../uiFeedback';
import { Button, Select } from 'antd';
import { useState } from 'react';
import { DownloadOutlined } from '@ant-design/icons';
import ReactECharts from './InteractiveChart';
import echarts from '../echartsSetup';
import { analysisChartOption, analysisChartNote, renderAnalysisSvg, type AnalysisChart, type ChartArtifact } from '../ai/analysisChart';
import { openPiExecutionPath } from '../ai/piExecution';
import QuoteImportHistoryButton from './QuoteImportHistoryButton';

export default function AnalysisChartCard(props: { artifact: ChartArtifact } | { chart: AnalysisChart }) {
  const artifact = 'artifact' in props ? props.artifact : undefined;
  const chart = 'chart' in props ? props.chart : props.artifact.chart;
  const [selection, setSelection] = useState('');
  const evidence = chart.evidence && Object.hasOwn(chart.evidence, selection) ? chart.evidence[selection] : undefined;
  const horizontal = chart.type === 'bar' || chart.type === 'stacked_bar';
  const lanes = chart.type === 'bar' ? chart.series.length : 1;
  const note = analysisChartNote(chart);
  const exportSvg = () => {
    const url = URL.createObjectURL(new Blob([renderAnalysisSvg(chart)], { type: 'image/svg+xml;charset=utf-8' }));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = `${chart.title.replace(/[\\/:*?"<>|]/g, '_')}.svg`; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const source = <div className="analysis-chart-source"><span>来源 · {chart.source}</span><span>口径 · {chart.basis}</span>{note && <span>{note}</span>}{!chart.evidence && <span>AI 整理 · 请结合原始数据核对</span>}</div>;
  return <article className="analysis-chart-card" aria-label={chart.title}>
    <h3>{chart.title}</h3>
    <p className="analysis-chart-takeaway">{chart.takeaway}</p>
    <ReactECharts echarts={echarts} aria-label={chart.title} unit={['scatter', 'bubble', 'pareto', 'boxplot'].includes(chart.type) ? '' : chart.unit} context={source} viewportItems={horizontal ? Math.max(4, Math.floor(280 / (lanes * 23))) : undefined} option={analysisChartOption(chart, true)} onEvents={chart.evidence ? { click:(event:any) => { if (typeof event.name==='string' && Object.hasOwn(chart.evidence!,event.name)) setSelection(event.name); } } : undefined} opts={{ renderer: 'svg' }} style={{ height: horizontal ? Math.min(420, Math.max(280, chart.labels.length * lanes * 23 + 80)) : chart.type === 'heatmap' ? Math.min(440, Math.max(320, chart.series.length * 30 + 110)) : 320 }} />
    {source}
    {chart.evidence && <section aria-label="图表依据">
      <Select aria-label="选择图表依据" value={evidence ? selection : undefined} placeholder="查看图表依据" onChange={setSelection} style={{width:'100%',maxWidth:360}} options={chart.labels.filter(label => Object.hasOwn(chart.evidence!,label)).map(value => ({value,label:chart.events?.includes(value) ? value+' · 项目调价' : value}))} />
      {evidence && <ul>{evidence.map((row,i) => <li key={i}>{row.label} · {row.text}{row.quote && <QuoteImportHistoryButton projectId={row.quote.projectId} batchId={row.quote.batchId} label="查看原稿" locate={row.quote.sheet && row.quote.row ? {current:{part_name:row.label},origin:{sheet:row.quote.sheet,row:row.quote.row}, config:row.quote.config} : undefined} />}</li>)}</ul>}
    </section>}
    <div className="analysis-chart-actions"><Button size="small" type="text" icon={<DownloadOutlined />} onClick={exportSvg}>导出完整 SVG</Button>{artifact && <Button size="small" type="text" onClick={() => void openPiExecutionPath(artifact.workspace, artifact.path).catch(e => message.error(String(e)))}>打开文件</Button>}</div>
  </article>;
}
