import { Alert, message } from '../uiFeedback';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Modal, Select, Space, Table, Tag } from 'antd';
import { getQuoteImportReview } from '../db';
import BomUndoButton from './BomUndoButton';
import {locateQuoteRows,quoteSourceColumns} from '../quoteProvenance';
import { formatQuoteMoney, resolveQuotePrice } from '../tenderQuote';
import type {BomRow} from '../skuCalc';

export default function QuoteImportHistoryButton({ projectId,batchId,skuId,sourceConfig,locate,label,ariaLabel }: { projectId:number;batchId:number;skuId?:number;sourceConfig?:string;locate?:{current:BomRow;origin?:{sheet?:string;row?:number};config?:string};label?:ReactNode;ariaLabel?:string }) {
  const [record,setRecord]=useState<any>(null);
  const [sheet,setSheet]=useState('');
  const [busy,setBusy]=useState(false);
  const [page,setPage]=useState(1),[lineId,setLineId]=useState('');
  const generation=useRef(0);
  const sourceTable=useRef<HTMLDivElement>(null);
  useEffect(()=>{generation.current++;setRecord(null);setBusy(false);return()=>{generation.current++;};},[projectId,batchId,skuId,sourceConfig]);
  const review=record ? JSON.parse(record.review_json) : null;
  const source=review?.originalSheets?.find((s:any) => s.name===sheet);
  const target=review?.skuTarget;
  const config = sourceConfig || target?.sourceConfig;
  const explicitPrice = config ? review?.configPrices?.[config] ?? ((config===review?.baseConfig || config===target?.sourceConfig) ? review?.machineTotal : null) : review?.machineTotal;
  const scopedRows=(review?.reviewedRows || []).filter((line:any)=>!config || line.config===config);
  const prices=scopedRows.filter((line:any)=>line.included).map(resolveQuotePrice);
  const detailTotal=prices.length && prices.every((p:ReturnType<typeof resolveQuotePrice>)=>p.priceState==='confirmed') ? prices.reduce((total:number,p:ReturnType<typeof resolveQuotePrice>)=>total+p.lineTotal!,0) : null;
  const scope=target ? `${target.code} · ${target.name} · ${target.replaceModules ? `模块 ${target.replaceModules.join('、')}` : '完整 SKU BOM'} · 来源配置 ${target.sourceConfig}` : config ? `配置 ${config}` : '整机报价';
  const candidates=locate && review?locateQuoteRows(review,locate.current,locate.origin,locate.config):[];
  const selected=candidates.find(line=>line.review_id===lineId);
  const exactOrigin=!!locate?.origin?.sheet && Number.isSafeInteger(locate?.origin?.row);
  const scrollToSource=()=>{const cells=sourceTable.current?.querySelectorAll('.quote-source-cell');(cells?.[cells.length-1] || sourceTable.current?.querySelector('.quote-source-row'))?.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});};
  useEffect(()=>{if(!selected)return;const frame=requestAnimationFrame(scrollToSource);return()=>cancelAnimationFrame(frame);},[selected?.source_sheet,selected?.source_row,sheet,page,record]); // eslint-disable-line react-hooks/exhaustive-deps
  const {mapping,highlight}=review?quoteSourceColumns(review,sheet):{mapping:null,highlight:new Set<number>()};
  const rawRows=(source?.rows || []).map((cells:unknown[],i:number)=>({row:i+1,cells}));
  const columnCount=rawRows.reduce((n:number,row:{cells:unknown[]})=>Math.max(n,row.cells.length),0);
  const columnName=(index:number)=>{let n=index+1,name='';while(n){name=String.fromCharCode(65+(n-1)%26)+name;n=Math.floor((n-1)/26);}return name;};
  const position=(line:typeof selected)=>{if(!line)return;setLineId(line.review_id);setSheet(line.source_sheet);setPage(Math.ceil(line.source_row/10));};
  const currentFields=locate && selected ? ([['part_name','raw_name','name','器件'],['part_model','raw_model','model','型号'],['quantity','quantity','quantity','数量'],['part_cost','unit_price','unitPrice','单价']] as const).map(([key,reviewKey,columnKey,title])=>{const selectedMapping=quoteSourceColumns(review,selected.source_sheet).mapping,col=selectedMapping?.map[columnKey],original=col==null?'未映射':review.originalSheets?.find((value:any)=>value.name===selected.source_sheet)?.rows?.[selected.source_row-1]?.[col];return {key,title,original:original==null || original===''?'空':String(original),reviewed:selected[reviewKey] ?? null,current:locate.current._skuStatus==='removed'?'已移除':locate.current[key] ?? null};}) : [];
  return <><Button type="link" size="small" className={label?'bom-price-source':undefined} aria-label={ariaLabel} title={ariaLabel} loading={busy} onDoubleClick={event=>event.stopPropagation()} onClick={async event => {
    event.stopPropagation();
    const seq=++generation.current;setBusy(true);
    try { const row=await getQuoteImportReview(batchId,projectId,skuId),saved=JSON.parse(row.review_json);if(seq!==generation.current)return;setRecord(row);setLineId('');setPage(1);const preferred=sourceConfig || saved.skuTarget?.sourceConfig;
      const sourceName=preferred && saved.reviewedRows?.find((line:{included:boolean;config:string})=>line.included && line.config===preferred)?.source_sheet;
      setSheet(sourceName || (preferred ? '' : saved.originalSheets?.[0]?.name) || '');const matches=locate?locateQuoteRows(saved,locate.current,locate.origin,locate.config):[];if(matches.length===1)position(matches[0]); }
    catch(e) {if(seq===generation.current)message.warning(`原稿未打开：${String(e)}。当前数据保留，请核对该报价批次。`);}
    finally {if(seq===generation.current)setBusy(false);}
  }}>{label ?? '审核原稿'}</Button>
    <Modal className="workflow-dialog quote-source-dialog" title={locate?'价格与差异来源':'报价原文件与导入审核记录'} width="90vw" open={!!record} onCancel={() => {generation.current++;setRecord(null);}} footer={null}>
      {record && <><Alert type="info" message={`${record.source_file_name} · ${scope} · ${explicitPrice!=null ? `整机或模块确认报价 ${formatQuoteMoney(explicitPrice,record.quote_currency)}` : config && detailTotal!=null ? `按明细计价 ${formatQuoteMoney(detailTotal,record.quote_currency)}` : '整机或模块报价未单列'} · ${review.differenceNote || '未记录差额'}`} description="原单元格和审核稿保持不变；后续核价另有过程留痕。以下整理结果为导入当时的审核稿。" />
        <BomUndoButton projectId={projectId} batchId={batchId} skuId={skuId} />
        <Button onClick={() => { const bytes=Uint8Array.from(atob(record.source_file_base64),(ch:string) => ch.charCodeAt(0));const url=URL.createObjectURL(new Blob([bytes]));const a=document.createElement('a');a.href=url;a.download=record.source_file_name.split(/[\\/]/).pop();a.click();setTimeout(() => URL.revokeObjectURL(url),1000); }}>下载保留的原文件</Button>
        {locate && <section aria-label="当前价格来源定位">
          <Alert type={selected?'info':'warning'} showIcon message={selected?`${exactOrigin?'已定位':'可核对原行'} ${selected.source_sheet} 第 ${selected.source_row} 行` : candidates.length?'存在同料多行，请选择要核对的原行；不会自动取第一行':'未找到可唯一定位的原行'} description={selected?`${exactOrigin?'使用已记录的工作表和原行。':'本报价配置中的同名、同型号和规格候选，仅供核对；不修改器件对应关系。'}原单元格、导入审核值与当前值分别显示，后续调整单独标记。`:candidates.length?'以下候选仅供查看，不修改器件对应关系。':'该行可能为手工新增、后续改名或旧版未记录逐行来源。可以查看保留原稿；CostHub 不按名称猜行。'} />
          {candidates.length>1 && <Select aria-label="选择来源候选原行" placeholder="选择原行查看" value={lineId || undefined} style={{minWidth:280,maxWidth:'100%'}} onChange={value=>position(candidates.find(line=>line.review_id===value))} options={candidates.map(line=>({value:line.review_id,label:`${line.config} · ${line.source_sheet} 第 ${line.source_row} 行 · ${line.module_name || '待研发'} · ${line.quantity ?? '未知'} × ${line.unit_price ?? '未知'}`}))} />}
          {selected && <Table aria-label="原格审核与当前价格对照" size="small" rowKey="key" pagination={false} dataSource={currentFields} columns={[{title:'字段',dataIndex:'title'},{title:'原 Excel 单元格',dataIndex:'original'},{title:'导入时审核值',dataIndex:'reviewed',render:value=>value==null?'未知':String(value)},{title:'当前值',dataIndex:'current',render:(value,row)=><span className={value!==row.reviewed?'quote-current-changed':undefined}>{value==null?'未知':String(value)}{value!==row.reviewed && <Tag>后续调整</Tag>}</span>}]} />}
        </section>}
        <Space wrap><Select aria-label="原稿工作表" value={sheet} onChange={value=>{setSheet(value);setPage(1);}} options={(review.originalSheets || []).map((s:any) => ({ value:s.name,label:s.name }))} />{selected && <Button onClick={()=>{position(selected);scrollToSource();}}>回到来源行</Button>}<small>高亮原行中的名称、数量、单价及小计列；未映射的字段不猜列。</small></Space>
        {!!review.sheetChoices?.length && <details><summary>导入时的版本与配置关系 · 基准 {review.baseConfig || '单配置'}</summary><Table size="small" rowKey="name" pagination={false} dataSource={review.sheetChoices} columns={[{title:'工作表',dataIndex:'name'},{title:'配置',dataIndex:'config'},{title:'去向',dataIndex:'kind',render:(v:string)=>({configuration:'本次配置',history:'历史版本',reference:'仅留原稿',pending:'待判定'} as Record<string,string>)[v] || v},{title:'审核时识别依据',dataIndex:'reason'}]} /></details>}
        <div ref={sourceTable}><Table aria-label="报价原始单元格" size="small" rowKey="row" rowClassName={row=>selected?.source_sheet===sheet && selected.source_row===row.row?'quote-source-row':''} scroll={{ x:Math.max(800,70+columnCount*140) }} pagination={{ current:Math.min(page,Math.ceil(rawRows.length/10) || 1),pageSize:10,onChange:setPage,showSizeChanger:false }} dataSource={rawRows} columns={[{ title:'原行',dataIndex:'row',width:70,fixed:'left' },...Array.from({length:columnCount},(_,index)=>({title:`${columnName(index)}${mapping?.map && Object.entries(mapping.map).some(([,column])=>column===index)?' · 已映射':''}`,key:String(index),width:140,render:(_:unknown,row:{row:number;cells:unknown[]})=><span className={selected?.source_sheet===sheet && selected.source_row===row.row && highlight.has(index)?'quote-source-cell':undefined} aria-label={`${sheet}!${columnName(index)}${row.row}`}>{String(row.cells[index] ?? '') || '—'}</span>}))]} /></div>
        <Table size="small" rowKey="review_id" scroll={{x:900}} pagination={{ pageSize:10 }} dataSource={scopedRows} columns={[{ title:'工作表',dataIndex:'source_sheet' },{ title:'来源配置',dataIndex:'config' },{ title:'行',dataIndex:'source_row' },{ title:'审核名称',dataIndex:'raw_name' },{ title:'模块',dataIndex:'module_name' },{ title:'用量',dataIndex:'quantity' },{ title:'单价',dataIndex:'unit_price' },{ title:'纳入',dataIndex:'included',render:(v:boolean) => v ? '纳入' : '排除' }]} />
      </>}
    </Modal>
  </>;
}
