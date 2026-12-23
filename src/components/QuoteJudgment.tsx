import {useMemo,useState} from 'react';
import {Button,InputNumber,Modal} from 'antd';
import type {QuoteComparisonPlan} from '../quoteFileTask';
import {breakEven,decisionNotes,precise} from '../quoteDecision';
import {estimateDeviations} from '../quoteInsights';

function Scenario({offer:o}:{offer:ReturnType<typeof breakEven>[number]}){
  const [extra,setExtra]=useState<number|null>(o.prior);
  const gap=extra===null?null:precise(extra-o.threshold);
  const max=Math.ceil(Math.max(o.prior,o.threshold,1)*1.4);
  return <section className="quote-scenario">
    <strong>{o.config} · {o.supplier} 未单列{o.item}</strong>
    <div>{o.supplier} {o.total}，{o.rival} {o.other} {o.currency}。{o.threshold<0?'补价前已高于对方': '若其余条件一致，另收 '+o.threshold+' 时两家同价'}。</div>
    <div className="qd-tools"><label>假设另收 <InputNumber size="small" aria-label="另收金额" min={0} value={extra} onChange={setExtra}/></label>
    <Button size="small" onClick={()=>setExtra(0)}>已含</Button><Button size="small" onClick={()=>setExtra(o.prior)}>沿用上轮 {o.prior}</Button></div>
    <input style={{width:'100%',accentColor:'var(--color-primary)'}} type="range" aria-label="拖动试算" min={0} max={Math.max(max,extra??0)} step={0.01} value={extra??0} onChange={e=>setExtra(e.target.valueAsNumber)}/>
    {extra!==null && gap!==null && <b aria-live="polite">试算 {precise(o.total+extra)} · {gap===0?'同价':(gap>0?o.rival:o.supplier)+'低 '+Math.abs(gap)+' '+o.currency+' / 台'}</b>}
    <small> 仅按所列范围试算，不改报价或降本记录。</small>
    <details><summary>起草给{o.supplier}的追问</summary><textarea aria-label="追问草稿" rows={4} style={{width:'100%',color:'inherit',background:'transparent'}} defaultValue={'您好，'+o.config+' 本次明细未单列'+o.item+'，请确认是否已含。若另计，请补充单价、用量及完整报价，并确认本次供货条件。'}/></details>
  </section>;
}
export default function QuoteJudgment({plan,review}:{plan:QuoteComparisonPlan;review:()=>void}){
  const notes=useMemo(()=>decisionNotes(plan),[plan]);
  const cases=useMemo(()=>breakEven(plan),[plan]);
  const drift=useMemo(()=>estimateDeviations(plan),[plan]);
  const [open,setOpen]=useState(false);
  return <>
    {notes.length>0 && <div className="qd-decision"><strong>先核实 · {notes[0].scope}</strong>　{notes[0].reason}。{notes[0].action}。
      <Button size="small" type="link" onClick={()=>setOpen(true)}>查看 {notes.length} 条线索</Button></div>}
    {cases.slice(0,1).map(c=><Scenario offer={c} key={JSON.stringify(c)}/>)}
    {cases.length>1 && <details><summary>其他配置与厂商试算 · {cases.length-1}</summary>{cases.slice(1).map((c,i)=><Scenario offer={c} key={JSON.stringify(c)+i}/>)}</details>}
    {!!drift.length && <details><summary>此前估价 · {drift.filter(d=>!d.delta).length}/{drift.length} 行落在区间内</summary>{drift.map(({l,s,delta},i)=><div key={i}>{l.config} · {l.description} · 估 {s.low}–{s.high}，报 {l.unitPrice} · 距区间 {delta} {l.currency} · {s.source}</div>)}</details>}
    <Modal title="报价核实清单" open={open} onCancel={()=>setOpen(false)} onOk={()=>{setOpen(false);review()}} okText="核对配置和原表" cancelText="返回" width={780}>
      <div style={{maxHeight:'60vh',overflow:'auto'}}>{notes.slice(0,200).map((n,i)=><p key={i}><b>{n.scope}</b>　{n.reason}<br/>{n.action} · {n.source}</p>)}{notes.length>200 && '更多原行见导出表的「谈价核实」页'}</div>
    </Modal>
  </>;
}
