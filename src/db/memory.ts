// AI 长期记忆（harness 阶段②，2026-08-18）：跨会话记住 事实/结论/用户处理结果
// 新对话概览自动注入最近记忆，避免重复分析同一话题（"上次分析过 X，结论 Y"）
import { getDb } from './core';

let memEnsured = false;
async function ensureMemoryTable() {
  if (memEnsured) return;
  const d = await getDb();
  try {
    await d.execute(`CREATE TABLE IF NOT EXISTS ai_memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mem_key TEXT NOT NULL UNIQUE,
      kind TEXT DEFAULT 'fact',
      text TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      updated_at TEXT DEFAULT ''
    )`);
  } catch { /* 已存在则忽略 */ }
  memEnsured = true;
}

// 写入/更新记忆（同 key 覆盖，updated_at 刷新）
export async function setMemory(memKey: string, text: string, kind = 'fact'): Promise<void> {
  await ensureMemoryTable();
  const d = await getDb();
  try {
    await d.execute(`INSERT INTO ai_memory (mem_key, kind, text, updated_at) VALUES (?,?,?,datetime('now','localtime'))
      ON CONFLICT(mem_key) DO UPDATE SET text=excluded.text, kind=excluded.kind, updated_at=datetime('now','localtime')`, [memKey, kind, text]);
  } catch { /* 忽略 */ }
}

// 生成注入上下文的记忆摘要（最近 N 条）
export async function getMemoryContext(limit = 6): Promise<string> {
  await ensureMemoryTable();
  try {
    const rows = await (await getDb()).select<any[]>('SELECT kind, text FROM ai_memory ORDER BY updated_at DESC, id DESC LIMIT ?', [limit]);
    if (!rows || rows.length === 0) return '';
    return rows.map(r => '- [' + (r.kind === 'conclusion' ? '此前结论' : r.kind === 'user_action' ? '用户处理' : '记忆') + '] ' + String(r.text || '').slice(0, 140)).join('\n');
  } catch { return ''; }
}

export async function clearMemory(): Promise<void> {
  await ensureMemoryTable();
  try { await (await getDb()).execute('DELETE FROM ai_memory'); } catch { /* 忽略 */ }
}

export type UserMemory = { id: number; content: string; category: string; source_session: number; hit_count: number; created_at: string };
export const USER_MEMORY_CHANGED = 'costhub-user-memory-changed';
/** Manual changes invalidate an in-flight summary and retire its old observations. */
export async function resetUserMemoryReview() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(USER_MEMORY_CHANGED));
  const db=await getDb();
  const exists=await db.select<{name:string}[]>("SELECT name FROM sqlite_master WHERE type='table' AND name='local_ai_session_events'");
  const latest=exists.length ? (await db.select<{id:number}[]>("SELECT COALESCE(MAX(id),0) AS id FROM local_ai_session_events WHERE event_type='user_memory_input'"))[0].id : 0;
  await db.execute("INSERT OR REPLACE INTO settings(key,value) VALUES('ai_user_memory_revision',?),('ai_user_memory_cursor',?)",[crypto.randomUUID(),String(latest)]);
}
export async function getUserMemories(): Promise<UserMemory[]> {
  return (await getDb()).select<UserMemory[]>("SELECT * FROM local_ai_memory WHERE category IN ('preference','paused_preference') ORDER BY id DESC");
}
export async function saveUserMemory(content: string, sessionId = 0, id?: number) {
  if(id!==undefined && (!Number.isSafeInteger(id) || id<=0))throw new Error('记忆编号无效，请重新读取');
  if(!Number.isSafeInteger(sessionId) || sessionId<0)throw new Error('记忆来源无效');
  const text=content.trim();
  if (!text || text.length > 500) throw new Error('记忆需填写 1—500 字；只记录偏好或工作关注，不作为价格和入库依据');
  const db=await getDb();
  if (id !== undefined) {
    await resetUserMemoryReview();
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('记忆编号无效');
    const result=await db.execute("UPDATE local_ai_memory SET content=? WHERE id=? AND category IN ('preference','paused_preference')",[text,id]);
    if (!result.rowsAffected) throw new Error('该记忆已删除，请重新读取');
    await db.execute('DELETE FROM settings WHERE key=?',[`ai_user_memory_source_${id}`]);
  } else {
    if (!sessionId) await resetUserMemoryReview();
    await db.execute("INSERT INTO local_ai_memory(content,category,source_session,hit_count) SELECT ?,'preference',?,1 WHERE NOT EXISTS(SELECT 1 FROM local_ai_memory WHERE content=? AND category IN ('preference','paused_preference'))",[text,sessionId,text]);
  }
}
export async function setUserMemoryActive(id: number, active: boolean) {
  if(!Number.isSafeInteger(id) || id<=0)throw new Error('记忆编号无效，请重新读取');
  await resetUserMemoryReview();
  const result=await (await getDb()).execute("UPDATE local_ai_memory SET category=? WHERE id=? AND category IN ('preference','paused_preference')",[active?'preference':'paused_preference',id]);
  if(!result.rowsAffected)throw new Error('该记忆已删除，请重新读取');
}
export async function deleteUserMemory(id: number) {
  if(!Number.isSafeInteger(id) || id<=0)throw new Error('记忆编号无效，请重新读取');
  await resetUserMemoryReview();
  await (await getDb()).execute("DELETE FROM local_ai_memory WHERE id=? AND category IN ('preference','paused_preference')",[id]);
  await (await getDb()).execute('DELETE FROM settings WHERE key=?',[`ai_user_memory_source_${id}`]);
}

// Keep the user's exact durable statements; no model extraction, workbook content or inferred prices.
export function explicitPreferenceStatements(text: string) {
  return (text.match(/[^\n。！？!?]+[。！？!?]?/g) || []).map(line=>line.trim()).filter(line=>!/[？?]$/.test(line)).map(line=>line.replace(/[。！!]$/,'')).filter(line=>line.length>=4 && line.length<=500
    && /^(?:请)?记住|^(?:以后|今后|长期|始终)|^我(?:平时|通常|习惯|一直|喜欢|偏好|最在意|更在意|比较在意|最关注)|^我希望.*(?:以后|每次|始终|优先)/.test(line)
    && !/(?:api.?key|密钥|密码|token\s*[:=]|sk-[a-z0-9]{12})/i.test(line)).slice(0,5);
}
