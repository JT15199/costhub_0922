import { invoke } from '@tauri-apps/api/core';
import { getProjects, getSetting } from './db';
import type { GeneratedFileMeta } from './components/GeneratedFileCard';

type Source = { name:string; sourceBase64?:string; type?:string };
type Context = { projectId?:number | null; kind?:string; sessionId?:number; runId?:string; stage:string };

/** Copy original bytes; classification and file paths are application-controlled, never model paths. */
export async function archiveExcelAttachment(source:Source, context:Context): Promise<GeneratedFileMeta | null> {
  if(!/\.(xlsx?|xlsm|csv|tsv)$/i.test(source.name)) return null;
  if(!source.sourceBase64) throw new Error('缺少 Excel 原附件，未伪造归档文件');
  const project=context.projectId ? (await getProjects()).find(p=>Number(p.id)===context.projectId) : undefined;
  if(context.projectId && !project) throw new Error('归档项目不存在');
  const kind=context.kind || source.type || 'other';
  const file=await invoke<GeneratedFileMeta>('archive_excel_attachment',{request:{fileName:source.name,base64Data:source.sourceBase64.replace(/^data:[^,]*,/,''),targetDir:(await getSetting('ai_work_folder','')).trim() || null,projectId:project?.id || null,projectCode:project?.code || null,kind,sessionId:context.sessionId || null,runId:context.runId || null,stage:context.stage}});
  const attached=(window as any).__costhub_attachment_data?.find((item:Source)=>item.name===source.name && item.sourceBase64===source.sourceBase64);
  if(attached) attached.archiveContext={projectId:context.projectId,kind};
  return file;
}

export async function archiveUsedExcelAttachments(sources:Source[], context:Context) {
  const files:GeneratedFileMeta[]=[], failed:Source[]=[];
  for(const source of sources){
    const attached=(window as any).__costhub_attachment_data?.find((item:Source)=>item.name===source.name && item.sourceBase64===source.sourceBase64);
    try { const file=await archiveExcelAttachment(source,{...context,...attached?.archiveContext});if(file)files.push({...file,archivedOriginal:true}); }
    catch(error){failed.push(source);console.error('Excel归档失败',source.name,error);}
  }
  return {files,failed};
}
