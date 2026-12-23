import { invoke } from '@tauri-apps/api/core';
import type { RunContext } from './contracts';

export const FILE_WRITE_TOOLS = ['write_excel', 'generate_report'];
export interface DataSafetyRecord {
  name: string; kind: string; created_at: string; finished_at?: string; tool_id?: string;
  action_id?: string; status: string; available?: boolean; reviewed?: boolean; protection?: string;
  args_json?: string; preview_json?: string; result?: string;
  description?: string;
}
export interface DataSafetyState { mode: 'review' | 'read_only'; records: DataSafetyRecord[]; unresolved: number; active: boolean; total: number; requiresRestart?: boolean }
export const getDataSafety = () => invoke<DataSafetyState>('get_data_safety');
export const setAiWriteMode = (mode: DataSafetyState['mode']) => invoke('set_ai_write_mode', { mode });
export const inspectBackup = (name: string) => invoke<{ schema: number | null; counts: Record<string, number>; integrity: string; error?: string; record: DataSafetyRecord | null }>('inspect_database_backup', { backupName: name });

function notifySafetyChange() { try { window.dispatchEvent(new Event('costhub-data-safety-updated')); } catch { /* command tests have no window */ } }

function safetyError(text: string, failureKind: 'blocked' | 'unknown' | 'cancelled' = 'blocked') {
  return Object.assign(new Error(text), { failureKind });
}

/** All database tool entry points share this mandatory checkpoint and durable action claim. */
export async function protectAiWrite<T>(toolId: string, args: Record<string, unknown>, context: RunContext,
  preview: unknown, run: () => Promise<T>, describe: (result: T) => { ok: boolean; text: string; unknown?: boolean; blocked?: boolean }): Promise<T> {
  if (!context.confirmed || !context.actionId || !context.previewToken) throw safetyError('必须逐次确认本次完整变更，并具备动作与预览凭据；未写入数据');
  if (context.signal?.aborted) throw safetyError('本轮已取消，未写入数据', 'cancelled');
  try {
    await invoke('begin_ai_write', { request: { toolId, actionId: context.actionId, argsJson: JSON.stringify(args), previewJson: JSON.stringify(preview) } });
  } catch (error) { throw safetyError(String(error instanceof Error ? error.message : error)); }
  notifySafetyChange();
  let started = false, finalized = false;
  try {
    if (context.signal?.aborted) throw safetyError('确认后本轮已取消，未执行写入', 'cancelled');
    started = true;
    const result = await run();
    const outcome = describe(result);
    const status = outcome.unknown || (context.signal?.aborted && !outcome.blocked) ? 'unknown' : outcome.ok ? 'succeeded' : outcome.blocked ? 'blocked' : 'unknown';
    // Native audit records cap each field at 1 MB. Keep the full preview and the caller's result.
    const json=JSON.stringify(result) ?? 'null';
    const size=new TextEncoder().encode(json).length;
    const receipt=size<=1_000_000?json:JSON.stringify({status,bytes:size,abbreviated:true,summary:String(outcome.text).slice(0,8000)});
    await invoke('finish_ai_write', { actionId: context.actionId, status, result:receipt });
    finalized = true;
    return result;
  } catch (error) {
    if (!finalized) await invoke('finish_ai_write', { actionId: context.actionId, status: started ? 'unknown' : 'cancelled', result: String(error instanceof Error ? error.message : error) }).catch(() => undefined);
    throw safetyError(started ? '写入或审计收尾结果未知；恢复点已保留，请在设置的数据管理核对后继续。' : String(error), started ? 'unknown' : 'cancelled');
  } finally { notifySafetyChange(); }
}
