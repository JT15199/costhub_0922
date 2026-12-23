import type { WorkbookJob, WorkbookResults } from './workbookAnalysis';

// Parsing and comparison are pure. Keep SQLite and file delivery in the logged-in window.
export async function runWorkbookTask<T extends WorkbookJob>(job:T):Promise<WorkbookResults[T['kind']]> {
  if(typeof Worker==='undefined')return (await import('./workbookAnalysis')).processWorkbook(job) as Promise<WorkbookResults[T['kind']]>;
  const worker=new Worker(new URL('./workbook.worker.ts',import.meta.url),{type:'module'});
  try{
    return await new Promise<WorkbookResults[T['kind']]>((resolve,reject)=>{
      worker.onmessage=({data})=>data.error?reject(new Error(data.error)):resolve(data.value);
      worker.onerror=event=>reject(new Error(event.message || '后台读取失败，请重新附加原表'));
      worker.onmessageerror=()=>reject(new Error('无法接收表格结果，请拆分后重试'));
      worker.postMessage(job);
    });
  }finally{worker.terminate();}
}
