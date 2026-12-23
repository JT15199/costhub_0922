import {useEffect,useMemo,useState} from 'react';
import {Button,Empty,Select,Table,Tag} from 'antd';
import {message} from '../uiFeedback';
import InteractiveChart from './InteractiveChart';
import {getSavedCompetitorComparison} from '../db/competitors';
import {requestCompetitorReview} from '../competitorImportReview';
import {summarizeSheetComparison,type SheetComparison,type ComparisonItem} from '../competitorSheetComparison';
import {formatMoney} from '../formatMoney';
import {usePageActivity} from '../pageActivity';
import {CHART_COLORS} from '../chartTheme';
import './CompetitorSheetAnalysis.css';

const money=(n:number|null)=>n==null?'未列／待补':`¥${formatMoney(n)}`;
const itemText=(item:ComparisonItem|null)=>item?[item.name,item.model,item.specs].filter(Boolean).join(' · '):'本表未列';

export function CompetitorSheetAnalysis({comparison,file,onExclude}:{comparison:SheetComparison;file:string;onExclude?:(sheet:string,row:number)=>void}){
  const [module,setModule]=useState<string>();
  const summary=useMemo(()=>summarizeSheetComparison(comparison),[comparison]);
  const selected=module && summary.modules.some(m=>m.module===module)?module:undefined;
  const rows=comparison.rows.filter(r=>!selected || r.module===selected);
  const modules=useMemo(()=>summary.modules.slice(0,40),[summary]);
  const costs=useMemo(()=>({
    tooltip:{trigger:'axis',axisPointer:{type:'shadow'}},
    color:CHART_COLORS.slice(0,2),legend:{top:4,data:['我方','竞品']},
    grid:{left:12,right:24,top:46,bottom:24,containLabel:true},
    xAxis:{type:'value'},yAxis:{type:'category',data:modules.map(r=>r.module),axisLabel:{width:130,overflow:'truncate'}},
    series:[{name:'我方',type:'bar',data:modules.map(r=>r.our.amount),barMaxWidth:15},
      {name:'竞品',type:'bar',data:modules.map(r=>r.competitor.amount),barMaxWidth:15}],
  }),[modules]);
  const differences=useMemo(()=>({
    tooltip:{trigger:'axis',axisPointer:{type:'shadow'}},grid:{left:12,right:24,top:24,bottom:24,containLabel:true},
    xAxis:{type:'value'},yAxis:{type:'category',data:modules.map(r=>r.module),axisLabel:{width:130,overflow:'truncate'}},
    series:[{name:'我方减竞品',type:'bar',barMaxWidth:18,
      data:modules.map(r=>({value:r.delta,itemStyle:{color:r.delta!=null && r.delta>0?'#CB8065':'#4D8F87'}}))}],
  }),[modules]);
  const hasCost=modules.some(r=>r.our.amount!=null || r.competitor.amount!=null);
  const select=(event:any)=>setModule(typeof event.name==='string'?event.name:undefined);
  const costLabel=(side:typeof summary.our)=>`${money(side.known)}${side.missing?` · ${side.missing} 项待补`:''}`;
  return <section className="competitor-sheet-analysis" aria-label="Excel 竞品对照分析">
    <div className="competitor-sheet-summary">
      <div><small>我方已列成本</small><strong>{costLabel(summary.our)}</strong></div>
      <div><small>竞品已列成本</small><strong>{costLabel(summary.competitor)}</strong></div>
      <div><small>本表差额 · 我方减竞品</small><strong>{summary.delta==null?'待补齐可比成本':money(summary.delta)}</strong></div>
    </div>
    <p className="competitor-sheet-note">来源 {file} · 单台人民币未税 · 按本表已列范围对照，{comparison.rows.length} 行。{summary.excluded>0?`已排除 ${summary.excluded} 行。`:''}</p>
    {summary.issues>0 && <div role="alert" className="competitor-sheet-issues">有 {summary.issues} 行需修改。请核对下方高亮行的原表位置与提示。</div>}
    {hasCost?<div className="competitor-sheet-charts">
      <div><h3>模块成本对照</h3><InteractiveChart aria-label="本表模块成本对照" unit="元/台" option={costs} onEvents={{click:select}} style={{height:Math.min(440,Math.max(250,modules.length*47+80))}} viewportItems={8}/></div>
      <div><h3>差额分布</h3><InteractiveChart aria-label="本表模块成本差额" unit="元/台" option={differences} onEvents={{click:select}} style={{height:Math.min(440,Math.max(250,modules.length*47+80))}} viewportItems={8}/></div>
    </div>:<p className="competitor-sheet-note">本表暂未列可核算成本，可以先查看双方物料与规格差异。</p>}
    {summary.modules.length>40 && <p className="competitor-sheet-note">图表展示前 40 个模块，全部模块可在明细中筛选。</p>}
    <div className="competitor-sheet-toolbar"><h3>物料与规格差异</h3><Select aria-label="对照分析模块筛选" value={selected} allowClear placeholder="全部模块" onChange={setModule} options={summary.modules.map(r=>({value:r.module,label:r.module}))} style={{minWidth:170}}/></div>
    <Table size="small" rowKey="key" scroll={{x:880}} pagination={{pageSize:10,showSizeChanger:false}} dataSource={rows}
      rowClassName={r=>r.issues.length?'costhub-row-error':''}
      columns={[{title:'模块',dataIndex:'module',width:130},
        {title:'我方',width:260,render:(_,r)=><div>{itemText(r.our)}<small className="competitor-sheet-cell-note">{[r.our?.quantity!=null?`用量 ${r.our.quantity}`:'',r.our?.remark].filter(Boolean).join(' · ')}</small><b>{money(r.our?.amount ?? null)}</b></div>},
        {title:'竞品',width:260,render:(_,r)=><div>{itemText(r.competitor)}<small className="competitor-sheet-cell-note">{[r.competitor?.quantity!=null?`用量 ${r.competitor.quantity}`:'',r.competitor?.remark].filter(Boolean).join(' · ')}</small><b>{money(r.competitor?.amount ?? null)}</b></div>},
        {title:'差异与来源',render:(_,r)=><div>
          {r.our && r.competitor && <Tag>{r.our.model!==r.competitor.model || r.our.specs!==r.competitor.specs?'型号／规格有差异':r.our.name!==r.competitor.name?'名称有差异':!r.our.model && !r.our.specs?'规格未列':'原表规格一致'}</Tag>}
          {r.our?.quantity!=null && r.competitor?.quantity!=null && r.our.quantity!==r.competitor.quantity && <Tag>用量有差异</Tag>}
          <span>{r.our?.amount!=null && r.competitor?.amount!=null?money(r.our.amount-r.competitor.amount):'金额待补'}</span>
          <small className="competitor-sheet-cell-note">{r.sheet} · 第 {r.row} 行</small>
          {r.issues.map(text=><small key={text} className="costhub-field-help">{text}</small>)}
          {onExclude && <Button type="link" size="small" aria-label={`排除对照 ${r.sheet} 第${r.row}行`} onClick={()=>onExclude(r.sheet,r.row)}>排除此行</Button>}
        </div>}]}/>
    <p className="competitor-sheet-note">图中空缺表示资料未列或价格待补。差额结合功能、规格与估算依据核对后，可作为下一轮谈价线索。</p>
  </section>;
}

export default function SavedCompetitorSheetAnalysis({competitorId}:{competitorId:number}){
  const active=usePageActivity();
  const [saved,setSaved]=useState<Awaited<ReturnType<typeof getSavedCompetitorComparison>>>(null);
  const [loading,setLoading]=useState(true),[error,setError]=useState('');
  useEffect(()=>{
    if(!active)return;
    let sequence=0,alive=true;
    const load=async()=>{const seq=++sequence;setLoading(true);try{const value=await getSavedCompetitorComparison(competitorId);if(alive && seq===sequence){setSaved(value);setError('');}}catch(e){if(alive && seq===sequence){setSaved(null);setError(String(e));}}finally{if(alive && seq===sequence)setLoading(false);}};
    setSaved(null);void load();window.addEventListener('costhub-competitor-updated',load);
    return()=>{alive=false;window.removeEventListener('costhub-competitor-updated',load);};
  },[competitorId,active]);
  const open=()=>{try{requestCompetitorReview({competitorId,...(saved?{tab:'history'}:{})});}catch(e){message.info(String(e));}};
  return <section className="content-card" aria-label="竞品分析图表" style={{marginTop:16}}>
    <div className="competitor-sheet-toolbar"><h2>竞品分析</h2><Button onClick={open}>{saved?'查看分析原稿':'导入对照 Excel'}</Button></div>
    {loading?<p role="status">正在读取分析…</p>:error?<p role="alert" className="costhub-field-help">{error}，请重新打开竞品后重试。</p>:saved?
      <><p className="competitor-sheet-note">{saved.projectCode?`${saved.projectCode} · ${saved.projectName} · `:''}保存于 {saved.date}{saved.skuCode?` · SKU ${saved.skuCode}`:''}</p><CompetitorSheetAnalysis comparison={saved.comparison} file={saved.file}/></>:
      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="导入你已整理的新品与竞品对照表，也可交给右侧 AI。模块或关键物料层级均可。"/>}
  </section>;
}
