import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

const rate=16000, limit=120*rate;
export const voiceAccept='.wav,.mp3,.m4a,.webm,.ogg,.aac';
export const isVoiceFile=(file:File)=>voiceAccept.split(',').some(ext=>file.name.toLowerCase().endsWith(ext));

async function decode(file:File) {
  if(!file.size || file.size>12*1024*1024)throw new Error('请选择 12 MB 以内的短录音');
  const ctx=new OfflineAudioContext(1,1,rate);
  const audio=await ctx.decodeAudioData(await file.arrayBuffer()).catch(()=>{throw new Error('无法读取这段录音，请另存为 WAV 或 MP3 后重试');});
  if(audio.length>limit)throw new Error('录音超过 2 分钟，请先剪出需要转写的片段');
  const channels=Array.from({length:audio.numberOfChannels},(_,i)=>audio.getChannelData(i));
  const samples=new Int16Array(audio.length);
  for(let i=0;i<samples.length;i++){
    let total=0;
    for(const c of channels)total+=c[i];
    samples[i]=Math.max(-32768,Math.min(32767,Math.round(total*32768/channels.length)));
  }
  return samples;
}

type Job={stream?:MediaStream;context?:AudioContext;timer?:number;finish?:()=>void};
function release(job:Job){
  window.clearTimeout(job.timer);
  job.stream?.getTracks().forEach(t=>t.stop());
  if(job.context)void job.context.close().catch(()=>{});
  job.stream=undefined;job.context=undefined;job.finish=undefined;
}

export function useVoiceInput(sessionId:number|null,hidden:boolean,insert:(text:string)=>void,error:(text:string)=>void){
  const current=useRef<Job|null>(null);
  const [phase,setPhase]=useState<'idle'|'starting'|'recording'|'transcribing'>('idle');
  const [seconds,setSeconds]=useState(0);
  const [volume,setVolume]=useState(0);
  const cancel=useCallback(()=>{
    if(current.current)release(current.current);
    current.current=null;
    setPhase('idle');
  },[]);
  useEffect(()=>{
    const hide=()=>{if(document.hidden)cancel();};
    const escape=(e:KeyboardEvent)=>{
      if(e.key==='Escape' && current.current){e.preventDefault();cancel();}
    };
    document.addEventListener('visibilitychange',hide);
    window.addEventListener('keydown',escape,true);
    return ()=>{
      document.removeEventListener('visibilitychange',hide);
      window.removeEventListener('keydown',escape,true);
      cancel();
    };
  },[sessionId,hidden,cancel]);

  const start=async(file?:File)=>{
    if(hidden || current.current)return;
    const job:Job={};
    current.current=job;
    setPhase(file?'transcribing':'starting');setVolume(0);setSeconds(0);error('');
    const active=()=>current.current===job;
    const fail=(e:unknown)=>{
      if(!active())return;
      cancel();
      if(e instanceof DOMException){
        error(e.name==='NotAllowedError'?'麦克风未获授权。请允许 CostHub 使用麦克风，并在 Windows 隐私设置中开启桌面应用访问。也可以直接拖入录音。':
          '麦克风不可用。请检查输入设备，远程桌面请启用“从此计算机录制”。也可以拖入录音。');
      }else error(e instanceof Error?e.message:String(e));
    };
    const transcribe=async(samples:Int16Array)=>{
      if(!active())return;
      release(job);
      setPhase('transcribing');
      try{
        if(samples.length<rate/4)throw new Error('录音太短，请说完一句再点完成');
        if(!samples.some(x=>Math.abs(x)>100))throw new Error('没有检测到声音，请检查麦克风或录音音量');
        const text=await invoke<string>('transcribe_voice',new Uint8Array(samples.buffer,0,samples.byteLength));
        if(active()){cancel();insert(text);}
      }catch(e){fail(e);}
    };
    try{
      await invoke('voice_package_status');
      if(!active())return;
      if(file){await transcribe(await decode(file));return;}
      if(!navigator.mediaDevices?.getUserMedia)throw new Error('当前环境无法打开麦克风，可以直接拖入录音');
      const ctx=job.context=new AudioContext({sampleRate:rate});
      await ctx.resume();
      if(!active())return;
      const stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,noiseSuppression:true,echoCancellation:true},video:false});
      if(!active()){stream.getTracks().forEach(t=>t.stop());return;}
      job.stream=stream;
      await ctx.audioWorklet.addModule('/voice-capture.js');
      if(!active())return;
      const audio=new Int16Array(limit);
      let size=0;
      const capture=new AudioWorkletNode(ctx,'voice-capture',{channelCount:1,channelCountMode:'explicit'});
      job.finish=()=>{capture.port.close();void transcribe(audio.subarray(0,size));};
      capture.port.onmessage=({data}:{data:Int16Array})=>{
        if(!active() || !job.finish)return;
        audio.set(data,size);size+=data.length;
        if(size%(rate/10)!==0)return;
        setSeconds(Math.floor(size/rate));
        setVolume(Math.min(1,data.reduce((peak,s)=>Math.max(peak,Math.abs(s)),0)/12000));
        if(size===limit)job.finish();
      };
      capture.onprocessorerror=()=>fail(new Error('采集声音时出错，请重新录音'));
      stream.getAudioTracks()[0].onended=()=>job.finish?.();
      ctx.createMediaStreamSource(stream).connect(capture).connect(ctx.destination);
      job.timer=window.setTimeout(()=>job.finish?.(),120000);
      setPhase('recording');
    }catch(e){fail(e);}
  };
  return {phase,seconds,volume,start,cancel,finish:()=>current.current?.finish?.()};
}
