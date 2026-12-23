import { Alert } from '../uiFeedback';
import { useEffect, useState } from 'react';
import { Select, Table } from 'antd';
import { getQuoteComparisonHistory, getQuoteComparisonLines } from '../db';
import { quoteReviewReference, compareReviewedQuotes, type QuoteComparisonSource } from '../quoteComparison';
import { formatQuoteMoney, type QuoteTerms } from '../tenderQuote';
import type { ReviewLine } from '../quoteImportReview';

export default function QuoteReviewChanges({projectId,hash,batchId,supplier,lines,terms,baseConfig,quoteDate,quantityConfirmed}:{projectId:number;hash:string;batchId:number;supplier:string;lines:ReviewLine[];terms:QuoteTerms;baseConfig:string;quoteDate:string;quantityConfirmed:boolean}) {
  const [history,setHistory]=useState<QuoteComparisonSource[]>([]),[chosenConfig,setChosenConfig]=useState<string|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(true);
  const [loaded,setLoaded]=useState<{id:number;lines:ReviewLine[]}|null>(null);
  const configs=[...new Set(lines.filter(l=>l.included).map(l=>l.config||''))];
  const config=chosenConfig!==null && configs.includes(chosenConfig)?chosenConfig:configs.includes(baseConfig)?baseConfig:configs[0]||'';
  useEffect(()=>{let active=true;setHistory([]);setLoaded(null);setError('');setLoading(true);
    getQuoteComparisonHistory(projectId).then(rows=>{if(active)setHistory(rows);}).catch(e=>{if(active)setError(String(e));}).finally(()=>{if(active)setLoading(false);});
    return()=>{active=false;};
  },[projectId,hash,batchId]);
  const {reference,latest,conditionChanges}=quoteReviewReference(history,{hash,batchId,supplier,config,terms,quoteDate});
  const referenceId=reference?.id;
  useEffect(()=>{let active=true;setLoaded(null);if(!referenceId)return;
    getQuoteComparisonLines(projectId,referenceId).then(rows=>{if(active){setLoaded({id:referenceId,lines:rows});setError('');}}).catch(e=>{if(active)setError(String(e));});
    return()=>{active=false;};
  },[projectId,referenceId]);
  const result=compareReviewedQuotes(lines,loaded?.id===referenceId?loaded?.lines||null:null,config,terms,reference,quantityConfirmed);
  const changed=result.rows.filter(row=>row.status!=='无金额变化' && row.status!=='待选择参考报价').sort((a,b)=>Math.abs((b.current??0)-(b.reference??0))-Math.abs((a.current??0)-(a.reference??0)));
  const money=(value:number|null)=>formatQuoteMoney(value,terms.currency);
  return <section className="quote-review-changes" aria-label="报价变化与疑点" aria-busy={loading}>
    <div className="quote-review-changes-head"><strong>先看变化与疑点</strong>{configs.length>1 && <Select aria-label="报价对照配置" value={config} options={configs.map(c=>({value:c,label:c||'原稿未命名配置'}))} onChange={setChosenConfig} />}</div>
    {error ? <Alert type="warning" message="上一轮报价读取失败" description={error} /> : <p>{loading?'正在查找已审核报价':reference?`默认对照：${reference.supplierName} · ${config||'单配置'} · ${reference.quotedDate||'报价日期待补'} · ${reference.sourceFileName} · 批次 #${reference.id}`:latest?'上一份同配置报价的口径不同，先核对条件，再比较金额。':'尚无同供应商、同配置、同口径的已审核报价；不以本轮或其他供应商代替。'}</p>}
    <div className="quote-review-changes-totals"><span>本轮 BOM 合计<strong>{money(result.currentTotal)}</strong></span><span>上一轮 BOM 合计<strong>{money(result.referenceTotal)}</strong></span><span>BOM 变动{!result.confirmed?'预览':''}<strong>{result.difference==null?'待核对':`${result.difference>0?'+':''}${money(result.difference)}`}</strong></span></div>
    <p>按单台用量计算，不将多个配置相加；参照导入时的人工审核值，后续核价和原文件可在对应批次追溯。</p>
    {!!conditionChanges.length && <div><strong>与上一份同配置报价的条件变化</strong><ul>{conditionChanges.map(note=><li key={note}>{note}</li>)}</ul>{reference && latest?.id!==reference.id && <p>金额另与最近一份口径一致的报价对照。</p>}</div>}
    {!!result.basisIssues.length && <p role="status">还需确认：{result.basisIssues.join('；')}。金额是审核预览，未记录为降本成果。</p>}
    {!!changed.length && <Table size="small" rowKey="key" dataSource={changed} pagination={{pageSize:5,showSizeChanger:false}} scroll={{x:550}} columns={[
      {title:'主要变动 / 待核对项',dataIndex:'name'}, {title:'上一轮',dataIndex:'reference',render:money}, {title:'本轮',dataIndex:'current',render:money},
      {title:'变化依据',render:(_,row)=><span>{row.status}{row.note && ` · ${row.note}`}</span>},
    ]} />}
  </section>;
}
