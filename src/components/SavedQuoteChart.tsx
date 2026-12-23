import { Alert, Select, Space } from 'antd';
import { useEffect, useState } from 'react';
import { quoteWaterfall } from '../ai/businessCharts';
import type { AnalysisChart } from '../ai/analysisChart';
import { getQuoteComparisonHistory } from '../db/tender';
import { quoteTermsKey } from '../tenderQuote';
import AnalysisChartCard from './AnalysisChartCard';

type History = Awaited<ReturnType<typeof getQuoteComparisonHistory>>;
export default function SavedQuoteChart({ projectId, revision }: { projectId: number; revision: unknown }) {
  const [history,setHistory] = useState<History>([]);
  const [selection,setSelection] = useState<{ after?:number; before?:number; config?:string }>({});
  const [result,setResult] = useState<{ key:string; chart?:AnalysisChart; error?:string }>();
  const [historyError,setHistoryError] = useState('');
  useEffect(() => {
    let active = true;
    getQuoteComparisonHistory(projectId).then(rows => { if (active) { setHistory(rows); setHistoryError(''); } }).catch(error => { if (active) setHistoryError(String(error)); });
    return () => { active = false; };
  }, [projectId,revision]);
  const current = history.find(row => row.id === selection.after) || history[0];
  const config = current?.configs.includes(selection.config ?? '') ? selection.config ?? '' : current?.configs[0];
  const previous = history.filter(row => current && config !== undefined && row.id < current.id && row.supplierName === current.supplierName && row.terms_confirmed && current.terms_confirmed && quoteTermsKey(row) === quoteTermsKey(current) && row.configs.includes(config));
  const before = previous.find(row => row.id === selection.before) || previous[0];
  const key = JSON.stringify([projectId,before?.id,current?.id,config]);
  useEffect(() => {
    if (!before || !current || config === undefined) return;
    let active = true;
    quoteWaterfall(projectId,before.id,current.id,config).then(chart => { if (active) setResult({key,chart}); }).catch(error => { if (active) setResult({key,error:String(error)}); });
    return () => { active = false; };
  }, [projectId,before,current,config,key]);
  if (historyError) return <Alert type="warning" message={historyError} />;
  if (!current || history.length < 2) return null;
  const options = (rows: History) => rows.map(row => ({value:row.id,label:`${row.supplierName} · ${row.quotedDate || row.roundName} · #${row.id}`}));
  return <section aria-label="已审报价差额">
    <Space wrap>
      <Select aria-label="瀑布图本轮报价" value={current.id} options={options(history)} onChange={after => setSelection({after})} />
      <Select aria-label="瀑布图产品配置" value={config} options={current.configs.map(value => ({value,label:value || '基础配置'}))} onChange={config => setSelection({after:current.id,config})} />
      <Select aria-label="瀑布图上一轮报价" placeholder="没有同口径上一轮" value={before?.id} options={options(previous)} onChange={before => setSelection({...selection,before})} />
    </Space>
    {result?.key === key && (result.chart ? <AnalysisChartCard key={key} chart={result.chart} /> : <Alert type="warning" message={result.error} />)}
  </section>;
}
