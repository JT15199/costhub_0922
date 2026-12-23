import { useEffect, useState } from 'react';
import { Alert, Button, Input, Space, Table } from 'antd';
import { invoke } from '@tauri-apps/api/core';
import { listHistoricalPrices } from '../db/historicalPrices';
import { openQuoteFileWorkspace } from '../quoteFileTask';
import { usePageActivity } from '../pageActivity';

export default function HistoricalPrices() {
  const active=usePageActivity();
  const [query,setQuery]=useState('');
  const [page,setPage]=useState(1);
  const [data,setData]=useState<Awaited<ReturnType<typeof listHistoricalPrices>>>({rows:[],total:0});
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  useEffect(()=>{
    if(!active)return;
    let latest=0;
    const load=async()=>{
      const seq=++latest;
      setBusy(true);setError('');
      try{
        const result=await listHistoricalPrices(query,(page-1)*30);
        if(seq!==latest)return;
        if(page>1 && !result.rows.length)setPage(Math.max(1,Math.ceil(result.total/30)));
        else setData(result);
      }catch(e){if(seq===latest)setError(String(e));}
      finally{if(seq===latest)setBusy(false);}
    };
    const timer=setTimeout(()=>void load(),120);
    window.addEventListener('costhub-price-history-updated',load);
    window.addEventListener('costhub-data-safety-updated',load);
    return ()=>{latest++;clearTimeout(timer);window.removeEventListener('costhub-price-history-updated',load);window.removeEventListener('costhub-data-safety-updated',load);};
  },[query,page,active]);

  return <section className="content-card" aria-label="历史成本库">
    <Space wrap style={{marginBottom:12}}>
      <Input.Search aria-label="查历史描述或型号" placeholder="查描述或型号" allowClear value={query} onChange={e=>{setPage(1);setQuery(e.target.value);}}/>
      <Button type="primary" onClick={()=>openQuoteFileWorkspace()}>原表比价</Button>
      <Button onClick={()=>openQuoteFileWorkspace({mode:'estimate'})}>缺价 BOM 估算</Button>
    </Space>
    {error && <Alert type="error" showIcon message={error}/>}
    <Table size="small" rowKey="id" loading={busy} dataSource={data.rows} scroll={{x:520}}
      pagination={{current:page,total:data.total,pageSize:30,showSizeChanger:false,onChange:setPage}}
      locale={{emptyText:query?'未找到相符的历史价格':'完成一次原表比价即可积累价格'}}
      expandable={{expandedRowRender:row=><Space wrap>
        <span>{row.source_name} · {row.source_sheet}!{row.source_cell}{row.source_unit && row.source_unit!=='件'?` · 每 ${row.source_unit}`:''}</span>
        <Button type="link" onClick={()=>void invoke('open_exported_file',{targetDir:row.archive_dir,fileName:row.archive_name}).catch(e=>setError(String(e)))}>打开原文件</Button>
      </Space>}}
      columns={[{title:'描述',dataIndex:'description',width:'45%',ellipsis:true},
        {title:'型号',dataIndex:'model',width:'25%',ellipsis:true},
        {title:'单价',dataIndex:'unit_price',align:'right'},
        {title:'币种',dataIndex:'currency',width:90}]}/>
  </section>;
}

