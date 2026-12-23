import { invoke } from '@tauri-apps/api/core';
import { getProjects } from './db/projects';
import { getSetting, setSetting } from './db/settings';
import type { GeneratedFileMeta } from './components/GeneratedFileCard';

const folderKey = (id: number) => `project_files_folder:${id}`;

export async function pickProjectFileFolder(projectId: number) {
  if(!(await getProjects()).some(p=>p.id===projectId)) throw new Error('项目已不存在');
  const selected=await invoke<string|null>('pick_ai_work_folder');
  if(!selected) return null;
  const folder=await invoke<string>('validate_ai_work_folder',{path:selected});
  await setSetting(folderKey(projectId),folder);
  return folder;
}

export async function projectFileFolder(projectId?: number) {
  return projectId ? getSetting(folderKey(projectId)) : '';
}

export async function exportFileDirectory(projectId?: number) {
  const bound=await projectFileFolder(projectId);
  if(bound) return bound;
  return (await getSetting('ai_work_folder')).trim() || invoke<string>('get_default_ai_work_folder');
}

export async function saveProjectFile(name: string, base64: string, projectId?: number, approvedDir?: string): Promise<GeneratedFileMeta> {
  const dir=await exportFileDirectory(projectId);
  if(approvedDir!==undefined && dir!==approvedDir)throw new Error('保存目录已变化，请重新核对后生成文件');
  const actual=await invoke<string>('save_export_file',{fileName:name,base64Data:base64,targetDir:dir});
  const separator=dir.includes('\\')?'\\':'/';
  return {name:actual,type:actual.split('.').pop() || 'xlsx',dir,path:dir.replace(/[\\/]+$/,'')+separator+actual};
}

