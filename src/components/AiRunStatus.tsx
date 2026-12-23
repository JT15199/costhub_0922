import {useEffect,useMemo,useRef,useState} from 'react';

type ProgressMessage={role:string;content:string;reasoning?:string;runtimeStatus?:string;steps?:{name:string;status?:string}[]};
export default function AiRunStatus({running,messages,confirming,asking}:{running:boolean;messages:ProgressMessage[];confirming:boolean;asking:boolean}) {
  const latest=useMemo(()=>{for(let i=messages.length-1;i>=0;i--)if(messages[i].role==='assistant')return messages[i];},[messages]);
  const progress=useRef({started:0,last:0});
  const [clock,setClock]=useState({now:0,started:0,last:0});
  useEffect(()=>{
    if(!running)return;
    progress.current={started:Date.now(),last:Date.now()};
    const update=()=>setClock({now:Date.now(),...progress.current});
    const immediate=window.setTimeout(update,0),timer=window.setInterval(update,1000);
    return()=>{window.clearTimeout(immediate);window.clearInterval(timer);};
  },[running]);
  useEffect(()=>{if(running)progress.current.last=Date.now();},[running,latest?.content,latest?.reasoning,latest?.steps,latest?.runtimeStatus,confirming,asking]);
  if(!running)return null;
  const tool=latest?.steps?.filter(step=>step.status==='running').at(-1);
  const status = latest?.runtimeStatus;
  const preparing = status && /准备|初始化|解包|启动|探测|连接模型/.test(status);
  const phase=asking?'等待你回答':confirming?'等待你确认':preparing?status:tool?`正在执行：${tool.name}`:status || (latest?.content?'正在回复':latest?.reasoning?'模型正在思考':'等待模型继续输出');
  const elapsed=Math.max(0,Math.floor((clock.now-clock.started)/1000)),quiet=Math.max(0,Math.floor((clock.now-clock.last)/1000));
  const delayed=!asking && !confirming && quiet>=60;
  return <div className={`local-ai-run-status${delayed?' is-delayed':''}`} aria-label="本轮运行进度">
    <div><span className={asking || confirming || delayed ? 'local-ai-run-dot' : 'local-ai-run-dot is-working'} /><span role="status" aria-live="polite">{phase}</span><small aria-hidden="true">已用 {elapsed<60?`${elapsed} 秒`:`${Math.floor(elapsed/60)} 分 ${elapsed%60} 秒`}</small></div>
    {delayed && <p><span role="status">暂时没有新的可见进展，模型或工具可能仍在计算。</span><small aria-hidden="true">距上次进展 {quiet} 秒。</small> 可以继续等待，或点击停止；已完成的结果与回执会保留。</p>}
  </div>;
}
