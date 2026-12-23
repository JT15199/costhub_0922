import { useState } from 'react';
import { Button, Input, Modal, Segmented } from 'antd';
import { readCatalogBatch } from '../../ai/catalogBatch';
import { message } from '../../uiFeedback';
import { writePreviewRows } from '../../ai/writePreview';

const prices=['cost','market_price','bom_cost'];
export default function CatalogReceipt({id,onUndo}:{id:number;onUndo?:()=>void}){
  const [batch,setBatch]=useState<Awaited<ReturnType<typeof readCatalogBatch>>>();
  const [filter,setFilter]=useState('全部');
  const [search,setSearch]=useState('');
  const [limit,setLimit]=useState(40);
  const open=async()=>{
    try{setBatch(await readCatalogBatch(id));setFilter('全部');setSearch('');setLimit(40);}
    catch(e){message.error(String(e));}
  };
  const rows=batch?.records.filter(r=>{
    if(filter==='新增' && r.before)return false;
    if(filter==='改价' && (!r.before || !prices.some(k=>r.before[k]!==r.after[k])))return false;
    return (r.name+' '+r.source).toLowerCase().includes(search.trim().toLowerCase());
  }) || [];
  return <>
    <Button type="text" onClick={open}>查看本批 · 新增与改价</Button>
    {batch && <Modal title={batch.undone?'本批已撤销 · 历史变更':'本次资料变更'} open width={720} onCancel={()=>setBatch(undefined)}
      footer={<>{!batch.undone && onUndo && <Button danger onClick={()=>{setBatch(undefined);onUndo();}}>撤销本批</Button>}
        <Button onClick={()=>setBatch(undefined)}>关闭</Button></>}>
      <Segmented options={['全部','新增','改价',...(batch.info.issues.length?['待补']:[])]} value={filter} onChange={v=>{setFilter(String(v));setLimit(40);}}/>
      {filter==='待补'?<p style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{batch.info.issues.join('\n')}</p>:<>
        <Input style={{margin:'12px 0'}} placeholder="查名称、型号、原文件或行号" allowClear value={search} onChange={e=>setSearch(e.target.value)}/>
        共 {rows.length} 条
        {rows.slice(0,limit).map(r=><div key={r.entity+r.id} style={{paddingBlock:10,borderBottom:'1px solid var(--color-border)',overflowWrap:'anywhere'}}>
          <strong>{r.before?'更新':'新增'} · {r.name}</strong>
          <div>{writePreviewRows(r.before,r.after).filter(v=>!['id','updated_at','created_at'].includes(v.key) && (r.before||r.after[v.key]!=='' && r.after[v.key]!=null)).map(v=>v.label+' '+(r.before?v.before+' → ':'')+v.after).join(' · ')}</div>
          <small>{r.source}</small>
        </div>)}
        {rows.length>limit && <Button type="link" onClick={()=>setLimit(limit+40)}>继续显示</Button>}
      </>}
    </Modal>}
  </>;
}
