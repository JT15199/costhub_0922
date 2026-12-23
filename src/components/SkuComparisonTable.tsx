import {useMemo,useState} from 'react';
import {Button,Checkbox,Select,Space,Table,Tag,Tooltip} from 'antd';
import {skuComparisonRows,skuComparisonChanges,skuComparisonTotal,type BomRow,type SkuDiff,type SkuComparisonCell} from '../skuCalc';
import {costWithPlatformFee,platformMoney} from '../platformFee';
import QuoteImportHistoryButton from './QuoteImportHistoryButton';
import {bomQuoteSource} from '../quoteProvenance';

export default function SkuComparisonTable({projectId,boms,skus,diffs,platformFeeRate,onOpen}:{projectId:number;boms:BomRow[];skus:any[];diffs:Record<number,SkuDiff[]>;platformFeeRate:unknown;onOpen:(id:number)=>void}) {
  const [module,setModule]=useState<string>(),[chosen,setChosen]=useState<number[]|null>(null),[onlyChanged,setOnlyChanged]=useState(true),[reference,setReference]=useState(0);
  const options=[{value:0,label:'基础配置'},...skus.map(sku=>({value:sku.id,label:sku.sku_code}))];
  const ids=(chosen ?? options.slice(0,4).map(option=>option.value)).filter(id=>options.some(option=>option.value===id));
  const selected=useMemo(()=>chosen==null?skus.slice(0,3):skus.filter(sku=>chosen.includes(sku.id)),[skus,chosen]);
  const basisId=ids.includes(reference)?reference:ids[0];
  const rows=useMemo(()=>skuComparisonRows(boms,selected,diffs),[boms,selected,diffs]);
  const cellFor=(row:typeof rows[number],id:number)=>id===0?row.base:row.cells[id];
  const totals=new Map(ids.map(id=>[id,costWithPlatformFee(skuComparisonTotal(rows.map(row=>cellFor(row,id)),id!==0 && selected.find(sku=>sku.id===id)?.bom_state==='planned'),platformFeeRate)]));
  const basisTotal=totals.get(basisId)?.total;
  const visible=rows.filter(row=>(!module || row.module===module) && (!onlyChanged || ids.some(id=>id!==basisId && skuComparisonChanges(cellFor(row,basisId),cellFor(row,id)).length)));
  const render=(value:SkuComparisonCell,row:typeof rows[number],id:number)=>{
    const before=cellFor(row,basisId),changes=id===basisId?[]:skuComparisonChanges(before,value);
    const beforeAmount=before?.status==='planned'?null:!before || before.status==='removed'?0:before.total;
    const amount=value?.status==='planned'?null:!value || value.status==='removed'?0:value.total;
    const delta=amount==null || beforeAmount==null?null:amount-beforeAmount;
    const sku=id===0?undefined:selected.find(s=>s.id===id),origin=value?.record?bomQuoteSource(value.record,sku):null;
    return <div className={changes.length?'sku-compare-changed':undefined}>
      {!value?'—':value.status==='planned'?'待录入':value.status==='removed'?<Tag>已移除</Tag>:<><small>{value.unitCost==null?'单价待核对':`¥${String(value.unitCost)}`} × {value.quantity==null?'用量待核对':String(value.quantity)}</small><div>{value.total==null?<Tag color="warning">待核对</Tag>:origin?.batchId?<QuoteImportHistoryButton projectId={projectId} batchId={origin.batchId} skuId={origin.skuId} locate={{current:value.record!,origin,config:origin.config}} label={<b>¥{platformMoney(value.total)}</b>} ariaLabel={`查看 ${row.name} ${id===0?'基础配置':sku.sku_code} 价格来源`} />:<b title="未记录逐行报价来源">¥{platformMoney(value.total)}</b>}</div></>}
      {changes.length>0 && (origin?.batchId && value?.record?<QuoteImportHistoryButton projectId={projectId} batchId={origin.batchId} skuId={origin.skuId} locate={{current:value.record,origin,config:origin.config}} label={<small className="sku-compare-detail">{delta==null?'价差待核对':delta===0?'金额一致，内容有差异':`${delta>0?'+':'−'}¥${platformMoney(Math.abs(delta))}`} · {changes.join('；')}</small>} ariaLabel={`查看 ${row.name} 差异来源`} />:<Tooltip title={changes.join('；')}><small className="sku-compare-detail">{delta==null?'价差待核对':delta===0?'金额一致，内容有差异':`${delta>0?'+':'−'}¥${platformMoney(Math.abs(delta))}`} · {changes.join('；')}</small></Tooltip>)}
    </div>;
  };
  return <section className="sku-comparison" aria-label="SKU 只读配置对照">
    <Space wrap><Select mode="multiple" aria-label="选择对照配置" maxTagCount={2} value={ids} onChange={setChosen} options={options} style={{minWidth:260,maxWidth:'100%'}} /><Select aria-label="比较基准配置" value={basisId} onChange={setReference} options={options.filter(option=>ids.includes(option.value))} style={{minWidth:150}} /><Select aria-label="对照模块筛选" allowClear placeholder="全部模块" value={module} onChange={setModule} options={[...new Set(rows.map(r=>r.module))].map(value=>({value,label:value}))} style={{minWidth:150}} /><Checkbox checked={onlyChanged} onChange={e=>setOnlyChanged(e.target.checked)}>只看差异</Checkbox></Space>
    <div className="sku-compare-totals">{ids.map(id=>{const whole=totals.get(id)!,delta=whole.total==null || basisTotal==null?null:whole.total-basisTotal;return <div key={id}><span>{options.find(option=>option.value===id)?.label}{id===basisId?' · 基准':''}</span><strong>{whole.total==null?'待核对':`¥${platformMoney(whole.total)}`}</strong><small>{id===basisId?'整机成本 · 含平台分摊费':delta==null?'整机价差待核对':`较基准 ${delta>0?'+':delta<0?'−':''}¥${platformMoney(Math.abs(delta))}`}</small></div>;})}</div>
    <p className="quote-review-note">上方为完整整机成本；下表为 BOM 原行及差异，不分摊整机平台费。真实重复行分别保留。</p>
    <Table size="small" rowKey="key" dataSource={visible} locale={{emptyText:ids.length<2?'请至少选择两个配置比较':'当前范围没有差异，可取消“只看差异”查看全部'}} pagination={{pageSize:20,showSizeChanger:true}} scroll={{x:240+ids.length*205}} columns={[
      {title:'模块 / 器件',key:'material',width:240,fixed:'left',render:(_:unknown,row:typeof rows[number])=><><b>{row.name}</b><small style={{display:'block'}}>{row.module} · {row.model || '型号未填'} · {row.source}</small></>},
      ...ids.map(id=>({key:String(id),title:id===0?'基础配置':<Button type="link" size="small" aria-label={`管理 ${selected.find(sku=>sku.id===id)?.sku_code} BOM`} onClick={()=>onOpen(id)}>{selected.find(sku=>sku.id===id)?.sku_code}</Button>,width:205,render:(_:unknown,row:typeof rows[number])=>render(cellFor(row,id),row,id)})),
    ]} />
  </section>;
}
