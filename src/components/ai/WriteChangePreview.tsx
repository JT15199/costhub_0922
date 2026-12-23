import { writePreviewRows, type WritePreview, type WritePreviewRow } from '../../ai/writePreview';
import './WriteChangePreview.css';
import { useMemo, useState } from 'react';

const important = /(?:^|\.)(?:name|supplier_name|title|content|part_name|sku_name|material|quantity|totalRows|wholeCost|platform_fee_rate|fee|(?:\w+_)?(?:cost|price)|beforePrice|afterPrice|removedModules|editedRows)$/;
const priority = (row: WritePreviewRow) => row.removed ? 0 : important.test(row.key) ? 1 : 2;

function Changes({rows}: {rows:WritePreviewRow[]}) {
  return <table aria-label="本次变更对照"><thead><tr><th>修改项</th><th>当前值</th><th>保存后</th></tr></thead>
    <tbody>{rows.map(row=><tr key={row.key}><th scope="row">{row.label}</th>
      <td><div>{row.before}</div></td>
      <td><div>{row.after}</div>{row.delta!==undefined && <small>变化 {row.delta>0?'+':''}{Number(row.delta.toFixed(6))} 元</small>}</td>
    </tr>)}</tbody>
  </table>;
}

export default function WriteChangePreview({preview,summary}: {preview?:WritePreview;summary:string}) {
  const [offset,setOffset]=useState(0);
  const [showTargets,setShowTargets]=useState(false);
  const rows = useMemo(()=>{
    if(!preview)return [];
    const changes=writePreviewRows(preview.before,preview.after);
    const source=preview.sheetRows;
    if(source||preview.info)for(const row of changes)row.label=row.label.replace(/^第 (\d+) 项/,(_,n)=>source?'原表第 '+source[Number(n)-1]+' 行':preview.info!.sources[Number(n)-1]);
    return changes.sort((left,right)=>priority(left)-priority(right));
  },[preview]);
  const primary = rows.slice(0,4);
  const removed = rows.filter(row=>row.removed).length;
  const effects = [...new Set(preview?.effects?.flatMap(effect=>effect.label ? [effect.label] : []))];
  const batchSize=Array.isArray(preview?.after)?preview.after.length:0;
  const batch=batchSize>10;
  const source=summary.split('\n',1)[0].split('，原表列 ');
  const sheet=source.length===2 && source[0].endsWith(' 行');
  const targets=preview?.targets || [];
  const start=Math.min(offset,Math.max(0,Math.floor((rows.length-1)/40)*40));

  return <div className="ai-write-preview">
    {preview?.overview && <p><strong>{preview.overview}</strong></p>}
    {!!preview?.info?.matched && <p>已按确认过的同料关系匹配 {preview.info.matched} 行</p>}
    {!!preview?.info?.issues.length && <details open><summary className="ai-write-preview-warning">待补 {preview.info.issues.length} 项，本次跳过</summary>
      <div style={{maxHeight:110,overflow:'auto',whiteSpace:'pre-wrap'}}>{preview.info.issues.join('\n')}</div>
    </details>}
    {sheet && <p className="ai-write-preview-effect">{source[0]}</p>}
    {batch && <strong>{summary.split('\n').find(line=>line.startsWith('将'))?.split('。').slice(0,2).join('。') || '批量保存 '+batchSize+' 条记录'}</strong>}
    {!!targets.length && <ul className="ai-write-preview-targets" aria-label="本次修改目标">{(batch?targets.slice(0,3):targets).map(target=><li key={target}>{target}</li>)}</ul>}
    {batch && targets.length>3 && <details onToggle={e=>setShowTargets(e.currentTarget.open)}><summary>全部 {targets.length} 个目标</summary>{showTargets && targets.map(t=><div key={t}>{t}</div>)}</details>}
    {removed>0 && <p className="ai-write-preview-warning">将删除 {removed} 条记录</p>}
    {primary.length>0 && <div className="ai-write-preview-key"><Changes rows={primary} /></div>}
    {effects.map(effect=><p className="ai-write-preview-effect" key={effect}>{effect}</p>)}
    {rows.length ? <details className="ai-write-preview-full">
      <summary>{rows.length>primary.length ? `查看全部 ${rows.length} 项变更与依据` : '展开完整变更与依据'}</summary>
      {rows.length>40 && <div><button type="button" disabled={!start} onClick={()=>setOffset(start-40)}>上一页</button> {start+1}–{Math.min(start+40,rows.length)} / {rows.length} <button type="button" disabled={start+40>=rows.length} onClick={()=>setOffset(start+40)}>下一页</button></div>}
      <Changes rows={rows.slice(start,start+40)} />
      <pre>{summary}</pre>
    </details> : <pre>{summary}</pre>}
  </div>;
}
