import {useEffect,useRef,useState} from 'react';
import {Button,Card,Space,Spin,Table,Tag} from 'antd';
import {invoke} from '@tauri-apps/api/core';
import {Alert,message} from '../uiFeedback';

type Entry={key:string;bytes:number|null;kind:string;canDelete:boolean;reason:string};
type Info={root:string;entries:Entry[];currentBytes:number;reclaimableBytes:number;temporaryBytes:number;protectedBytes:number;blockedReason:string};
const size=(bytes:number)=>`${(bytes/1024/1024).toFixed(1)} MB`;
export default function RuntimeStoragePanel() {
  const [info,setInfo]=useState<Info>(),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const generation=useRef(0);
  const read=async()=>{const seq=++generation.current;setBusy(true);setError('');try{const result=await invoke<Info>('runtime_storage_info');if(seq===generation.current)setInfo(result);}catch(reason){if(seq===generation.current)setError(`占用读取失败，未清理任何内容：${String(reason)}`);}finally{if(seq===generation.current)setBusy(false);}};
  useEffect(()=>{void read();return()=>{generation.current++;};},[]);
  const clean=async()=>{
    if(!info || busy)return;const seq=++generation.current;setBusy(true);setError('');
    try{
      const result=await invoke<{deletedBytes:number;deleted:string[];errors:string[];info:Info}>('runtime_storage_cleanup',{expectedKeys:info.entries.filter(entry=>entry.canDelete).map(entry=>entry.key)});
      if(seq!==generation.current)return;setInfo(result.info);
      if(result.errors.length)setError(`已释放 ${size(result.deletedBytes)}；部分目录未清理：${result.errors.join('；')}`);
      else message.success(`已清理 ${result.deleted.length} 个旧缓存，释放 ${size(result.deletedBytes)}`);
    }catch(reason){if(seq===generation.current){setError(`清理未完成，请重新读取占用核对：${String(reason)}`);}}
    finally{if(seq===generation.current)setBusy(false);}
  };
  return <Card title="运行环境与临时缓存" size="small" style={{marginBottom:16}} aria-label="运行缓存管理">
    <p>仅清理可重新生成的旧运行环境和超过一天、进程已结束的解包暂存。当前环境、原附件、交付文件、正式数据、审计及恢复点保留。</p>
    {error && <Alert type="error" showIcon message={error} />}
    {info?.blockedReason && <Alert type="info" showIcon message={info.blockedReason} />}
    <Space wrap style={{margin:'8px 0'}}><Button loading={busy} onClick={()=>void read()}>重新读取占用</Button><Button disabled={busy || !info?.entries.some(entry=>entry.canDelete)} loading={busy} onClick={()=>void clean()}>清理旧缓存{info?` · ${size(info.reclaimableBytes)}`:''}</Button></Space>
    {!info && busy?<Spin />:info && <>
      <Space wrap><Tag>当前环境 · {info.entries.some(entry=>entry.kind==='current' && entry.bytes==null)?'暂无法统计':size(info.currentBytes)}</Tag><Tag>可释放 · {size(info.reclaimableBytes)}</Tag><Tag>其余保留 · {info.entries.some(entry=>entry.kind!=='current' && entry.bytes==null)?'至少 ':''}{size(info.protectedBytes)}</Tag></Space>
      {info.entries.some(entry=>entry.bytes==null) && <p>部分目录无法安全统计，已保留并排除在清理范围外；查看明细可核对原因。</p>}
      <details style={{marginTop:8}}><summary>查看缓存目录与保留原因</summary><p style={{overflowWrap:'anywhere'}}>{info.root}</p><Table size="small" rowKey="key" dataSource={info.entries} pagination={{pageSize:8,hideOnSinglePage:true}} scroll={{x:500}} columns={[{title:'目录',dataIndex:'key',width:180,ellipsis:true},{title:'大小',width:95,render:(_:unknown,row:Entry)=>row.bytes==null?'无法统计':size(row.bytes)},{title:'处理',dataIndex:'reason'}]} /></details>
    </>}
  </Card>;
}
