import { memo, useEffect, useMemo, useState } from 'react';
import { Button, Checkbox, InputNumber, Modal, Select } from 'antd';
import { UndoOutlined, FileExcelOutlined, CloseOutlined } from '@ant-design/icons';
import { priceTaskSheets, type PreparedQuoteComparison, type QuoteComparisonPlan } from '../quoteFileTask';
import { above, defaultView, quoteConfigs, spread, quoteQuestions, quoteReadout, negotiationLeads, type QuoteView } from '../quoteView';
import { priceVendor as vendor, type PriceLine } from '../priceHistory';
import './QuoteDesk.css';
import QuoteJudgment from './QuoteJudgment';
import { insightSummary } from '../quoteInsights';

const money=(n:number|null)=>n==null?'待补':n.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:12});
type Inspect=(rows:PriceLine[])=>void;
function TablePage<T,>({head,rows,cells}:{head:string[];rows:T[];cells:(r:T)=>React.ReactNode[]}){
  const [page,setPage]=useState(0);
  const offset=Math.max(0,Math.min(page,Math.ceil(rows.length/60)-1))*60;
  return !rows.length?<p className="qd-empty">当前范围暂无记录</p>:<>
    <div key={offset} className="qd-scroll" tabIndex={0}><table><thead><tr>{head.map((v,i)=><th key={i}>{v}</th>)}</tr></thead>
      <tbody>{rows.slice(offset,offset+60).map((r,i)=><tr key={offset+i}>{cells(r).map((cell,j)=><td key={j}>{cell}</td>)}</tr>)}</tbody></table></div>
    {rows.length>60 && <div className="qd-tools"><Button size="small" disabled={!offset} onClick={()=>setPage(offset/60-1)}>上一页</Button>
      {offset+1}–{Math.min(rows.length,offset+60)} / {rows.length}
      <Button size="small" disabled={offset+60>=rows.length} onClick={()=>setPage(offset/60+1)}>下一页</Button></div>}
  </>;
}

export const QuoteTotals=memo(function QuoteTotals({plan,inspect}:{plan:QuoteComparisonPlan;inspect?:Inspect}){
  const active=plan.sheets.filter(s=>!s.previous && s.choice.kind==='configuration');
  const suppliers=[...new Set(active.map(s=>s.supplier || s.file))];
  const configs=[...new Set(active.map(s=>s.choice.config))];
  if(!configs.length)return null;
  return <section aria-label="各配置报价合计" className="qd-totals"><TablePage head={['配置 / 单台报价',...suppliers]} rows={configs} cells={c=>[c,...suppliers.map(name=>
    active.filter(s=>s.choice.config===c && (s.supplier || s.file)===name).map(s=>{
      const rows=plan.lines.filter(l=>l.sheet===s.name && l.hash===s.hash);
      const currencies=new Set(rows.map(r=>r.currency));
      const unit=currencies.size===1?rows[0].currency:s.currency;
      const incomplete=s.totalIssue || s.issue || rows.some(r=>!!r.issue) || currencies.size>1 || !rows.length;
      const value=<>{incomplete?<em>{rows.some(r=>r.issue==='单价待补')?'缺价':'待核对'}</em>:<>{unit} {money(s.quotedTotal ?? s.choice.total)}</>}<small>{s.date && s.date+' · '}{s.choice.lineCount} 行 · {s.quotedTotal!=null?'原表':'明细'}</small></>;
      return inspect?<button key={s.key} onClick={()=>inspect(rows)}>{value}</button>:<div key={s.key}>{value}</div>;
    }))]}/></section>;
});

export const QuoteMatrix=memo(function QuoteMatrix({plan,inspect,highlight}:{plan:QuoteComparisonPlan;inspect:Inspect;highlight?:number}){
  const suppliers=[...new Set(plan.lines.map(vendor))];
  return <TablePage head={['物料 / 单价',...suppliers,'最大价差']} rows={plan.comparable} cells={g=>[
    <button onClick={()=>inspect(g.lines)}>{g.description}<small>{g.config} · {g.model} · {g.currency}{g.lines[0].unit && ' / '+g.lines[0].unit}</small>{g.gap && <em className="qd-gap">{g.gap}</em>}</button>,
    ...suppliers.map(name=>{
      const lines=g.lines.filter(l=>vendor(l)===name);
      const value=lines[0]?.unitPrice,amount=g.amounts.get(name);
      return value==null?'—':<button onClick={()=>inspect(lines)} title={lines.map(r=>r.file+' · '+r.sheet+'!'+r.cell).join('\n')}
        className={value===g.low && g.high>g.low?'qd-low':''}>{money(value)}{amount && (amount.qty!==1 || !!g.gap) && <small>× {amount.qty} = {money(amount.total)}</small>}{value===g.low && g.high>g.low && <small>最低</small>}</button>;
    }),
    <button className={highlight!=null && above(g,highlight)?'qd-hot':''} onClick={()=>inspect(g.lines)}>{money(spread(g))}
      <small>{g.low>0?(spread(g)/g.low*100).toFixed(1)+'%':'零价基准'}</small></button>
  ]}/>;
});

const QuoteLeads=memo(function QuoteLeads({plan,projectId,inspect}:{plan:QuoteComparisonPlan;projectId?:number;inspect:Inspect}){
  const leads=useMemo(()=>negotiationLeads(plan),[plan]);
  const [evidence,setEvidence]=useState<{plan:QuoteComparisonPlan;projectId?:number;rows:string[]}>();
  const notes=evidence?.plan===plan && evidence.projectId===projectId?evidence.rows:[];
  useEffect(()=>{
    let active=true;
    const timer=setTimeout(()=>{
      void import('../quoteEvidence').then(m=>m.quoteEvidence(plan,projectId))
        .then(rows=>{if(active)setEvidence({plan,projectId,rows});}).catch(()=>{if(active)setEvidence({plan,projectId,rows:['历史或原材依据暂不可用，仍可查看原表。']});});
    },250);
    return ()=>{active=false;clearTimeout(timer);};
  },[plan,projectId]);
  if(!leads.length && !notes.length)return null;
  return <details className="qd-leads">
    <summary>谈价线索 · {leads[0]?.text || notes[0]}</summary>
    {leads.map(row=><button key={row.text} onClick={()=>inspect(row.group.lines)}>{row.text} ›</button>)}
    {notes.map((note,i)=><p key={i}>{note}</p>)}
    <p>只作询价参考，未计入降本。</p>
  </details>;
});

const Waterfall=memo(function Waterfall({plan,inspect}:{plan:QuoteComparisonPlan;inspect:Inspect}){
  const choices=[...new Set(plan.comparable.map(g=>g.config+' · '+g.currency))];
  const [scope,setScope]=useState('');
  const selected=choices.includes(scope)?scope:choices[0];
  const groups=plan.comparable.filter(g=>g.config+' · '+g.currency===selected);
  const names=[...new Set(groups.flatMap(g=>g.lines.map(vendor)))];
  const [pair,setPair]=useState<string[]>([]);
  const a=names.includes(pair[0])?pair[0]:names[0],b=names.includes(pair[1]) && pair[1]!==a?pair[1]:names.find(n=>n!==a);
  const steps:{start:number;end:number;delta:number;lines:PriceLine[];name:string}[]=[];
  for(const g of groups){
    const left=g.amounts.get(a),right=g.amounts.get(b!);
    if(!left || !right || left.qty!==right.qty)continue;
    const start=steps.at(-1)?.end ?? 0,delta=Number((right.total-left.total).toPrecision(14));
    steps.push({start,end:start+delta,delta,lines:g.lines.filter(l=>vendor(l)===a || vendor(l)===b),name:g.description});
  }
  const total=steps.at(-1)?.end ?? 0;
  const low=steps.reduce((v,s)=>Math.min(v,s.end),0),high=steps.reduce((v,s)=>Math.max(v,s.end),0);
  const width=high-low || 1;
  return !selected?<p>没有可比单价</p>:<>
    <div className="qd-tools"><Select aria-label="图表配置及币种" value={selected} options={choices.map(value=>({value}))} onChange={setScope}/>
    {[a,b].map((v,i)=><Select key={i} aria-label={i?'对照供应商':'基准供应商'} value={v} options={names.map(value=>({value}))}
      onChange={value=>setPair(i?[value===a?b!:a,value]:[value,value===b?a:b!])}/>)}</div>
    <h4>单台成本差额瀑布 · {b} − {a}</h4>
    <p>同用量可比项 {steps.length} 组 · 不含漏项和用量差异，非整机价差</p>
    {steps.map((s,i)=><button className="qd-water" key={i} onClick={()=>inspect(s.lines)}>
      <span>{s.name}</span><span><i style={{left:(Math.min(s.start,s.end)-low)/width*100+'%',width:Math.abs(s.delta)/width*100+'%',background:s.delta<0?'var(--qd-green)':'var(--color-primary)'}}/></span>
      <b>{s.delta>0?'+':''}{money(s.delta)}</b></button>)}
    <h4>所列项合计差额 {steps.length?money(total):'暂无同用量数据'}</h4>
  </>;
});

const Preview=memo(function Preview({plan}:{plan:QuoteComparisonPlan}){
  const sheets=useMemo(()=>priceTaskSheets(plan),[plan]);
  const [index,setIndex]=useState(0);
  const sheet=sheets[index] || sheets[0];
  return <><div className="qd-tools"><Select aria-label="预览工作表" value={sheet.name} onChange={v=>setIndex(sheets.findIndex(s=>s.name===v))}
    options={sheets.map(s=>({value:s.name}))}/> 当前导出内容</div>
    <TablePage key={sheet.name} head={sheet.rows[0].map(String)} rows={sheet.rows.slice(1)} cells={row=>row.map(v=>v==null?'':String(v))}/></>;
});

export default function QuoteDesk({prepared,plan,view,change,undo,close,review,exportFile,busy,exported,saved,projectId,historyControl}:{
  projectId?:number;historyControl:React.ReactNode;
  prepared:PreparedQuoteComparison;plan:QuoteComparisonPlan;view:QuoteView;change:(v:QuoteView)=>void;undo?():void;close():void;review:(save:boolean)=>void;
  exportFile():void;busy:boolean;exported:boolean;saved:boolean;
}){
  const [source,show]=useState<PriceLine[]>([]);
  const issues=useMemo(()=>quoteQuestions(plan).filter(({lines:[r]})=>!plan.sheets.some(s=>s.issue && s.hash===r.hash && s.name===r.sheet)),[plan]);
  const overview=useMemo(()=>quoteReadout(plan),[plan]);
  const context=useMemo(()=>insightSummary(plan),[plan]);
  const previous=plan.sheets.filter(s=>s.previous);
  const scope=useMemo(()=>quoteConfigs(prepared.plan),[prepared.plan]);
  const tabs=['对比','图表','疑点','原表','预览'] as const;
  const warnings=plan.sheets.filter(s=>!s.previous && (s.issue || s.totalIssue));
  const filtered=view.config || view.diff || view.omit.length>0;
  return <aside className="quote-desk" aria-label="报价分析工作区">
    <header className="qd-tools"><strong>供应商比价</strong><span>{prepared.books.length} 份 · {plan.comparable.length} 组可比</span>
      <Button size="small" type="text" aria-label="撤销" icon={<UndoOutlined/>} disabled={!undo} onClick={undo}>撤销</Button>
      <Button size="small" type="text" aria-label="收起报价分析" icon={<CloseOutlined/>} onClick={close}/></header>
    <nav className="qd-tools">{tabs.map(tab=><button key={tab} aria-pressed={view.tab===tab} onClick={()=>change({...view,tab})}>{tab}{tab==='疑点'?' '+(issues.length+warnings.length):''}</button>)}</nav>
    <div className="qd-tools qd-filter">
      <Select size="small" aria-label="对比配置" value={view.config} onChange={config=>change({...view,config})}
        options={[{value:'',label:'全部配置'},...scope.map(value=>({value,label:value}))]}/>
      {view.tab==='对比' && <><Select size="small" aria-label="价差排序" value={view.order} onChange={order=>change({...view,order})}
        options={(['差额降序','差额升序','原表顺序'] as const).map(value=>({value}))}/>
        <Checkbox checked={view.diff} onChange={e=>change({...view,diff:e.target.checked})}>只看差异</Checkbox>
        <label>标出超过 <InputNumber size="small" aria-label="价差高亮百分比" min={0} value={view.highlight ?? null} placeholder="—" onChange={v=>change({...view,highlight:v??undefined})}/> %</label></>}
      {view.omit.map(k=><Button key={k} size="small" onClick={()=>change({...view,omit:view.omit.filter(v=>v!==k)})}>排除{k} ×</Button>)}
      <Button size="small" type="link" onClick={()=>change(defaultView)}>重置</Button>
    </div>
    <div className="qd-body" key={JSON.stringify([view.tab,view.config,view.omit,view.diff,view.order])}>
      {prepared.errors.map(e=><p key={e} role="alert">{e}</p>)}
      {view.tab==='对比' && <>
        <QuoteJudgment plan={plan} review={()=>review(false)}/>
        <div className="qd-readout">
          {context.length>0 && <details open={context.length<=3}><summary>{context[0]}</summary>
            {context.slice(1).map((line,i)=><p key={i}>{line}</p>)}
            {plan.insights?.rounds.map(r=><div key={r.key}>
              {r.source && <small>上轮依据 · {r.source}</small>}
              {r.change?.rows.filter(v=>v.status!=='无金额变化').slice(0,5).map(v=><p key={v.key}>{v.name} · {v.status} · {v.status==='新增项'?'未单列':money(v.reference)} → {v.status==='移除项'?'未单列':money(v.current)}</p>)}
            </div>)}</details>}
          {overview.map(row=><button key={row.config} onClick={()=>{
            const check=issues.some(q=>q.lines[0].config===row.config) || warnings.some(s=>s.choice.config===row.config);
            change({...view,config:row.config,tab:check?'疑点':row.covered?'对比':'原表'});
          }}>
            <b>{row.config}</b> {prepared.errors.length?'原稿不全，暂不排名':row.title} · 同用量可比 {row.covered}/{row.total} 行</button>)}
          {!!previous.length && <button onClick={()=>change({...view,tab:'原表'})}>按最新报价日期比较 · 查看前轮 {previous.length} 张表 ›</button>}
        </div>
        {!view.omit.length && !view.diff && <QuoteTotals plan={plan} inspect={show}/>}
        <QuoteLeads plan={plan} projectId={projectId} inspect={show}/>
        {plan.comparable.length>0 && <><h4>同料单价 <small>按最低价计算差幅 · 点金额查原行</small></h4>
        <QuoteMatrix plan={plan} inspect={show} highlight={view.highlight}/></>}
        {!plan.comparable.length && <Button type="link" onClick={()=>change({...view,tab:'原表'})}>查看原行与价格依据</Button>}

      </>}
      {view.tab==='疑点' && <>
        {warnings.map(s=><p key={s.key}>{s.file} · {s.name}　{ s.issue || s.totalIssue }</p>)}
        <TablePage head={['物料 / 配置','需核对','查看依据']} rows={issues} cells={({lines,reason})=>[
          <>{lines[0].description}<small>{lines[0].config} · {lines[0].model}</small></>,reason,
          <button onClick={()=>show(lines)}>{lines.length===1?<>{vendor(lines[0])}<small>{lines[0].sheet}!{lines[0].cell}</small></>:lines.length+' 个原行'}</button>]}/>
        <Button type="link" disabled={busy} onClick={()=>review(false)}>核对配置、币种与同料对应</Button></>}
      {view.tab==='原表' && !!previous.length && <details><summary>前轮原稿 · 不参与本轮比价</summary>
        {previous.map(s=><p key={s.key}><Button size="small" onClick={()=>show(plan.priorLines.filter(r=>r.hash===s.hash && r.sheet===s.name))}>{s.date} · {s.supplier} · {s.choice.config} · {s.file}</Button></p>)}</details>}
      {view.tab==='原表' && <TablePage head={['原文件 / 位置','物料','单价','单位']} rows={plan.lines} cells={r=>[
        <button onClick={()=>show([r])}>{r.file}<small>{r.sheet}!{r.cell}</small></button>,r.description,r.currency+' '+money(r.unitPrice),r.unit]}/>}
      {view.tab==='图表' && <Waterfall plan={plan} inspect={show}/>}
      {view.tab==='预览' && <Preview plan={plan}/>}
    </div>
    <footer className="qd-tools"><span>{filtered?'筛选仅用于分析与导出':'保存为摸底报价'}</span>{historyControl}
      <Button disabled={busy} onClick={()=>review(true)}>{saved?'已保存 · 查看范围':'保存完整报价'}</Button>
      <Button type="primary" icon={<FileExcelOutlined/>} disabled={busy || !!prepared.errors.length || !plan.lines.length} onClick={exportFile}>{exported?'重新导出':'导出 Excel'}</Button></footer>
    <Modal open={!!source.length} title="原表依据" onCancel={()=>show([])} footer={null} width={760}>
      <div className="qd-source">{source.map((r,i)=><p key={i}><strong>{vendor(r)} · {r.file} · {r.sheet}!{r.cell}</strong><br/>
        {prepared.books.find(b=>b.hash===r.hash)?.sheets.find(s=>s.name===r.sheet)?.rows[r.row-1]?.map((v,j)=>v==null || v===''?'':(j+1)+' 列 '+String(v)).filter(Boolean).join('　')}</p>)}</div>
    </Modal>
  </aside>;
}
