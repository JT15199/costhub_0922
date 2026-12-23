// 右侧 AI 互动窗 · 会话持久化（v2.3.19，2026-08-18 用户：功能页右侧放 AI 互动窗，替代独立本地 AI 助手页）
// 仅会话存取（local_ai_sessions / local_ai_messages）；对话引擎复用 thinkEngine.runThinkLoop（文本协议+全部工具）
import { getDb } from './db';
import type { QuoteView } from './quoteView';
import type { UploadedQuote, PreparedQuoteComparison } from './quoteFileTask';

export interface ChatMessage { id?: number; role: 'user' | 'assistant'; content: string; reasoning?: string; artifacts_json?: string; created_at?: string; }
export interface Session { id: number; title: string; updated_at: string; pi_state_json?: string; project_binding?:string; pinned?:string; }

let agentTablesReady: Promise<void> | undefined;
let agentTablesDb: Awaited<ReturnType<typeof getDb>> | undefined;
async function ensureAgentTables() {
  const db = await getDb();
  if (agentTablesDb !== db) {
    agentTablesDb = db;
    agentTablesReady = (async () => {
      await db.execute(`CREATE TABLE IF NOT EXISTS local_ai_session_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, event_id TEXT NOT NULL UNIQUE, run_id TEXT DEFAULT '', seq INTEGER NOT NULL DEFAULT 0, event_type TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT DEFAULT (datetime('now','localtime')))`);
      await db.execute("CREATE TABLE IF NOT EXISTS local_ai_quote_drafts (session_id INTEGER PRIMARY KEY, originals TEXT NOT NULL, view_json TEXT NOT NULL)");
      await db.execute('CREATE INDEX IF NOT EXISTS idx_local_ai_session_events_session ON local_ai_session_events(session_id, id)');
      await db.execute(`CREATE TABLE IF NOT EXISTS local_ai_action_ledger (action_id TEXT PRIMARY KEY, session_id INTEGER NOT NULL, run_id TEXT DEFAULT '', tool_id TEXT NOT NULL, args_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL, result_json TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now','localtime')), updated_at TEXT DEFAULT (datetime('now','localtime')))`);
    })().catch(error => { if (agentTablesDb === db) { agentTablesDb = undefined; agentTablesReady = undefined; } throw error; });
  }
  return agentTablesReady;
}

export type PiActionStatus = 'prepared' | 'executing' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
export interface PiAction { action_id: string; session_id: number; run_id: string; tool_id: string; args_json: string; status: PiActionStatus; result_json: string; }

export async function loadSessions(): Promise<Session[]> {
  return (await getDb()).select<Session[]>("SELECT * FROM local_ai_sessions ORDER BY updated_at DESC LIMIT 60");
}
export async function loadSession(id: number): Promise<Session | undefined> {
  return (await (await getDb()).select<Session[]>('SELECT * FROM local_ai_sessions WHERE id=?', [id]))[0];
}
export async function newSession(title: string): Promise<number> {
  const r = await (await getDb()).execute("INSERT INTO local_ai_sessions (title) VALUES (?)", [title]);
  return r.lastInsertId!;
}
export async function deleteSession(id: number) {
  const db = await getDb();
  await db.execute("DELETE FROM local_ai_messages WHERE session_id=?", [id]);
  await ensureAgentTables();
  await db.execute("DELETE FROM local_ai_session_events WHERE session_id=?", [id]);
  await db.execute("DELETE FROM local_ai_action_ledger WHERE session_id=?", [id]);
  await clearQuoteDraft(id);
  await db.execute("DELETE FROM local_ai_sessions WHERE id=?", [id]);
}
export async function loadMessages(sessionId: number): Promise<ChatMessage[]> {
  return (await getDb()).select<ChatMessage[]>("SELECT * FROM local_ai_messages WHERE session_id=? ORDER BY id", [sessionId]);
}
export async function saveMsg(sessionId: number, role: string, content: string, reasoning = '', artifacts: unknown[] = []) {
  const db = await getDb();
  const saved = await db.execute("INSERT INTO local_ai_messages (session_id,role,content,reasoning,artifacts_json) VALUES (?,?,?,?,?)", [sessionId, role, content, reasoning, JSON.stringify(artifacts)]);
  await db.execute("UPDATE local_ai_sessions SET updated_at=datetime('now','localtime') WHERE id=?", [sessionId]);
  return saved.lastInsertId;
}

export async function saveMessageArtifacts(sessionId: number, messageId: number, artifacts: unknown[]) {
  await (await getDb()).execute('UPDATE local_ai_messages SET artifacts_json=? WHERE session_id=? AND id=?', [JSON.stringify(artifacts), sessionId, messageId]);
}

export async function saveAssistantProgress(sessionId: number, messageId: number, content: string, reasoning: string, artifacts: unknown[]) {
  const updated = await (await getDb()).execute(
    "UPDATE local_ai_messages SET content=?, reasoning=?, artifacts_json=? WHERE session_id=? AND id=? AND role='assistant'",
    [content, reasoning, JSON.stringify(artifacts), sessionId, messageId],
  );
  if (updated.rowsAffected !== 1) throw new Error('本轮助手记录已不存在');
}

export async function savePiState(sessionId: number, state: string) {
  JSON.parse(state); // Never persist a truncated or invalid recovery record.
  await (await getDb()).execute("UPDATE local_ai_sessions SET pi_state_json=?, updated_at=datetime('now','localtime') WHERE id=?", [state, sessionId]);
}

export async function appendPiEvent(sessionId: number, eventId: string, runId: string, seq: number, eventType: string, payload: unknown) {
  await ensureAgentTables();
  const db = await getDb();
  await db.execute('INSERT OR IGNORE INTO local_ai_session_events (session_id,event_id,run_id,seq,event_type,payload_json) VALUES (?,?,?,?,?,?)', [sessionId, eventId, runId, seq, eventType, JSON.stringify(payload ?? {})]);
  return (await db.select<{ id: number }[]>('SELECT id FROM local_ai_session_events WHERE event_id=?', [eventId]))[0];
}

/** Append the complete Pi message before any later context compaction can replace it. */
export async function appendPiMessage(sessionId: number, runId: string, seq: number, message: unknown) {
  return appendPiEvent(sessionId, `${runId}:message:${seq}`, runId, seq, 'message_raw', { message });
}

export async function loadPiEvents(sessionId: number, limit = 500) {
  await ensureAgentTables();
  return (await getDb()).select<any[]>('SELECT * FROM local_ai_session_events WHERE session_id=? ORDER BY id DESC LIMIT ?', [sessionId, Math.max(1, Math.min(limit, 5000))]);
}

/** Gateway 回放只读取轨迹与 checkpoint，并按游标分页，避免长会话被固定窗口截断。 */
export async function loadGatewayTraceEvents(sessionId: number, runId = '', beforeId?: number, limit = 200) {
  await ensureAgentTables();
  const params: unknown[] = [sessionId];
  let where = "session_id=? AND (event_type LIKE 'gateway_%' OR event_type='checkpoint')";
  if (runId) { where += ' AND run_id=?'; params.push(runId); }
  if (beforeId != null) { where += ' AND id<?'; params.push(beforeId); }
  params.push(Math.max(1, Math.min(limit, 500)));
  return (await getDb()).select<any[]>(`SELECT * FROM local_ai_session_events WHERE ${where} ORDER BY id DESC LIMIT ?`, params);
}

// ponytail: scan one session's raw messages; add a payload-id index only if history size makes this measurable.
export async function loadPiSourceMessages(sessionId: number, sourceId: string) {
  await ensureAgentTables();
  const rows = await (await getDb()).select<any[]>('SELECT payload_json FROM local_ai_session_events WHERE session_id=? AND event_type=? ORDER BY id', [sessionId, 'message_raw']);
  return rows.flatMap(row => {
    try {
      const message = JSON.parse(row.payload_json || '{}')?.message;
      return message && typeof message === 'object' && String(message.id || '') === sourceId ? [message] : [];
    } catch { return []; }
  });
}

export async function preparePiAction(actionId: string, sessionId: number, runId: string, toolId: string, args: unknown): Promise<PiAction | null> {
  await ensureAgentTables();
  const db = await getDb();
  await db.execute('INSERT OR IGNORE INTO local_ai_action_ledger (action_id,session_id,run_id,tool_id,args_json,status) VALUES (?,?,?,?,?,?)', [actionId, sessionId, runId, toolId, JSON.stringify(args ?? {}), 'prepared']);
  const rows = await db.select<PiAction[]>('SELECT * FROM local_ai_action_ledger WHERE action_id=?', [actionId]);
  return rows[0] || null;
}

/** Atomically gives one caller the right to execute a prepared action. */
export async function claimPiAction(actionId: string): Promise<boolean> {
  await ensureAgentTables();
  const result = await (await getDb()).execute(
    "UPDATE local_ai_action_ledger SET status='executing', updated_at=datetime('now','localtime') WHERE action_id=? AND status='prepared'",
    [actionId],
  );
  return Number(result.rowsAffected) === 1;
}

export async function updatePiAction(actionId: string, status: PiActionStatus, result: unknown = '') {
  await ensureAgentTables();
  await (await getDb()).execute("UPDATE local_ai_action_ledger SET status=?, result_json=?, updated_at=datetime('now','localtime') WHERE action_id=?", [status, JSON.stringify(result ?? ''), actionId]);
}

export async function getPiAction(actionId: string): Promise<PiAction | null> {
  await ensureAgentTables();
  const rows = await (await getDb()).select<PiAction[]>('SELECT * FROM local_ai_action_ledger WHERE action_id=?', [actionId]);
  return rows[0] || null;
}

export async function getUnfinishedPiActions(sessionId: number): Promise<PiAction[]> {
  await ensureAgentTables();
  return (await (await getDb()).select<PiAction[]>('SELECT * FROM local_ai_action_ledger WHERE session_id=? AND status IN (\'prepared\',\'executing\',\'unknown\') ORDER BY created_at', [sessionId]));
}

/** 搜索会话：按消息内容/标题关键词匹配（2026-08-19 用户：会话可搜索） */
export async function searchSessions(keyword:string, project=''):Promise<Session[]> {
  const k=keyword.trim();
  return (await getDb()).select<Session[]>(`SELECT s.id,s.title,s.updated_at,b.value AS project_binding,p.value AS pinned
    FROM local_ai_sessions s
    LEFT JOIN settings b ON b.key='ai_dsh_project_context_' || s.id
    LEFT JOIN settings p ON p.key='ai_chat_pin_' || s.id
    WHERE (?='' OR COALESCE(b.value,'unknown')=?)
    AND (?='' OR instr(lower(s.title),lower(?))>0 OR EXISTS
      (SELECT 1 FROM local_ai_messages m WHERE m.session_id=s.id AND instr(lower(m.content),lower(?))>0))
    ORDER BY COALESCE(p.value,'0') DESC,s.updated_at DESC,s.id DESC LIMIT 100`,[project,project,k,k,k]);
}

const stateMessageText = (message: any) => Array.isArray(message?.content)
  ? message.content.map((part: any) => part?.text ?? part?.thinking ?? (part?.type === 'toolCall' ? `[tool:${part.name}] ${JSON.stringify(part.arguments || {})}` : '')).join('')
  : String(message?.content ?? '');

/** Search only the active session's durable chat, Pi state and event ledger. */
export async function searchSessionHistory(sessionId: number, keyword: string, limit = 8) {
  const query = String(keyword || '').trim();
  if (!query) return { sessionId, matches: [] };
  const db = await getDb();
  const max = Math.floor(Math.max(1, Math.min(Number(limit) || 8, 20)));
  const needle = query.toLocaleLowerCase();
  const matches: any[] = [];
  const messages = await db.select<any[]>('SELECT id, role, content, reasoning, artifacts_json, created_at FROM local_ai_messages WHERE session_id=? ORDER BY id', [sessionId]);
  for (const row of messages) {
    const source = [row.content, row.artifacts_json, row.reasoning].map(value => String(value || '')).find(value => value.toLocaleLowerCase().includes(needle));
    if (source !== undefined) {
      const start = Math.max(0, source.toLocaleLowerCase().indexOf(needle) - 160);
      matches.push({ reference: `message:${row.id}`, role: row.role, createdAt: row.created_at, preview: source.slice(start, start + 600) });
      if (matches.length >= max) return { sessionId, matches };
    }
  }
  const session = (await db.select<any[]>('SELECT pi_state_json FROM local_ai_sessions WHERE id=?', [sessionId]))[0];
  try {
    const state = JSON.parse(String(session?.pi_state_json || '{}'));
    for (let index = 0; index < (Array.isArray(state.messages) ? state.messages.length : 0); index++) {
      const preview = stateMessageText(state.messages[index]);
      if (preview.toLocaleLowerCase().includes(needle)) {
        matches.push({ reference: `state:${index}`, role: state.messages[index]?.role, preview: preview.slice(0, 600) });
        if (matches.length >= max) return { sessionId, matches };
      }
    }
  } catch { /* damaged recovery state is reported by the regular resume path */ }
  await ensureAgentTables();
  const events = await db.select<any[]>('SELECT id, event_type, payload_json, created_at FROM local_ai_session_events WHERE session_id=? ORDER BY id', [sessionId]);
  for (const row of events) {
    const preview = String(row.payload_json || '');
    if (preview.toLocaleLowerCase().includes(needle)) {
      matches.push({ reference: `event:${row.id}`, eventType: row.event_type, createdAt: row.created_at, preview: preview.slice(0, 600) });
      if (matches.length >= max) break;
    }
  }
  return { sessionId, matches };
}

/**
 * 读取 searchSessionHistory 返回的一条证据引用（限定在当前会话内）。
 *
 * ⚠️ 2026-09-21（子代理实测：本地模型在「证据引用格式无效」上**反复重试到没有结论**）：
 * 旧实现只认严格写法 `message:<id>` / `event:<id>` / `state:<index>`，9B 模型写成
 * `证据1` / `msg:12` / `消息 12` / 裸数字 `12` 就被判无效，于是它换一种写法再试、再被判无效……
 * 把整轮预算烧光也拿不出结论。现在：
 *   ① 宽容解析常见变体（裸数字 / msg / message / event / state / 中文「消息/事件/状态」/ 带 # 或空格）
 *   ② 真解析不出来时，返回**可照抄的正确示例**，而不是一句"格式无效"让模型继续猜
 */
export async function readSessionEvidence(sessionId: number, reference: string) {
  const raw = String(reference || '').trim();
  const parsed = parseEvidenceReference(raw);
  if (!parsed) {
    const samples = await sampleEvidenceReferences(sessionId);
    return {
      ok: false,
      error: `证据引用「${raw}」无法识别。正确写法只有三种：message:<消息id>、event:<事件id>、state:<序号>（例如 ${samples.length ? samples.join('、') : 'message:1'}）。`
        + '请直接照抄 search_history 返回结果里的 reference 字段；若已经拿不到有效引用，就基于当前已有信息直接作答，不要再尝试新的引用写法。',
      validExamples: samples,
    };
  }
  const { kind, id } = parsed;
  const db = await getDb();
  if (kind === 'message') {
    const row = (await db.select<any[]>('SELECT id, role, content, reasoning, artifacts_json, created_at FROM local_ai_messages WHERE session_id=? AND id=?', [sessionId, id]))[0];
    return row ? { ok: true, reference: `message:${id}`, row } : { ok: false, error: '当前会话找不到该消息证据' };
  }
  if (kind === 'event') {
    await ensureAgentTables();
    const row = (await db.select<any[]>('SELECT id, event_type, payload_json, created_at FROM local_ai_session_events WHERE session_id=? AND id=?', [sessionId, id]))[0];
    return row ? { ok: true, reference: `event:${id}`, row } : { ok: false, error: '当前会话找不到该事件证据' };
  }
  const session = (await db.select<any[]>('SELECT pi_state_json FROM local_ai_sessions WHERE id=?', [sessionId]))[0];
  try {
    const state = JSON.parse(String(session?.pi_state_json || '{}'));
    const row = Array.isArray(state.messages) ? state.messages[id] : undefined;
    return row ? { ok: true, reference: `state:${id}`, row } : { ok: false, error: '当前会话找不到该状态证据' };
  } catch { return { ok: false, error: '当前会话恢复状态损坏，无法读取证据' }; }
}

/**
 * 宽容解析证据引用：把本地模型常写的变体统一成 `{kind,id}`。
 * 认得的写法：`message:12` / `msg:12` / `消息 12` / `事件:3` / `状态 2` / `#12` / 裸数字 `12`（裸数字按 message 解析）。
 */
export function parseEvidenceReference(reference: string): { kind: 'message' | 'event' | 'state'; id: number } | null {
  const raw = String(reference || '').trim();
  if (!raw) return null;
  const explicit = /^(message|msg|消息|event|事件|state|状态)\s*[:：#\-\s]\s*(\d+)$/i.exec(raw);
  if (explicit) {
    const label = explicit[1].toLowerCase();
    const id = Number(explicit[2]);
    if (!Number.isSafeInteger(id) || id < 0) return null;
    if (label === 'event' || label === '事件') return { kind: 'event', id };
    if (label === 'state' || label === '状态') return { kind: 'state', id };
    return { kind: 'message', id };
  }
  // 裸数字 / #12：按消息解析（模型最常这么写）
  const bare = /^[#＃]?\s*(\d+)$/.exec(raw);
  if (bare) {
    const id = Number(bare[1]);
    return Number.isSafeInteger(id) && id >= 0 ? { kind: 'message', id } : null;
  }
  return null;
}

/** 给出几条真实可照抄的引用示例，避免模型在"格式无效"上反复试错。 */
async function sampleEvidenceReferences(sessionId: number): Promise<string[]> {
  const samples: string[] = [];
  try {
    const db = await getDb();
    const messages = await db.select<any[]>('SELECT id FROM local_ai_messages WHERE session_id=? ORDER BY id DESC LIMIT 2', [sessionId]);
    for (const row of messages) samples.push(`message:${row.id}`);
    const events = await db.select<any[]>('SELECT id FROM local_ai_session_events WHERE session_id=? ORDER BY id DESC LIMIT 1', [sessionId]);
    for (const row of events) samples.push(`event:${row.id}`);
  } catch { /* 取不到示例不影响主流程 */ }
  return samples;
}

// Keep a single private draft per chat, separate from the messages sent to the model.
export type QuoteDraft=Pick<PreparedQuoteComparison,'choices'> & {
  projectId?:number; label?:string;
  views:QuoteView[]; hashes:string[]; receipt?:{collectionId:string;added:number};
};
export async function saveQuoteDraft(id:number,state:QuoteDraft,files?:UploadedQuote[]){
  await ensureAgentTables();
  const db=await getDb(),view=JSON.stringify(state);
  const result=files ? await db.execute(
    'INSERT OR REPLACE INTO local_ai_quote_drafts(session_id,originals,view_json) SELECT id,?,? FROM local_ai_sessions WHERE id=?',
    [JSON.stringify(files.map(({name,sourceBase64})=>({name,sourceBase64}))),view,id])
    :await db.execute('UPDATE local_ai_quote_drafts SET view_json=? WHERE session_id=?',[view,id]);
  if(!result.rowsAffected)throw new Error('会话已变化');
}
export async function recentQuoteDrafts(projectId?:number|null){
  await ensureAgentTables();
  return (await getDb()).select<{id:number;label:string}[]>(`SELECT s.id, json_extract(q.view_json,'$.label') AS label
    FROM local_ai_quote_drafts q JOIN local_ai_sessions s ON q.session_id=s.id
    WHERE json_valid(q.view_json) AND json_extract(q.view_json,'$.projectId')=? AND length(json_extract(q.view_json,'$.label'))>0
    ORDER BY s.updated_at DESC,s.id DESC LIMIT 5`,[projectId || 0]);
}
export async function quoteDraftExists(id:number){
  await ensureAgentTables();
  return (await (await getDb()).select<unknown[]>('SELECT session_id FROM local_ai_quote_drafts WHERE session_id=?',[id])).length>0;
}
export async function loadQuoteDraft(id:number){
  await ensureAgentTables();
  const [row]=await (await getDb()).select<{originals:string;view_json:string}[]>('SELECT originals,view_json FROM local_ai_quote_drafts WHERE session_id=?',[id]);
  if(!row)throw new Error('比价草稿已清除');
  return {state:JSON.parse(row.view_json) as QuoteDraft,files:JSON.parse(row.originals) as UploadedQuote[]};
}
export async function clearQuoteDraft(id:number){
  await ensureAgentTables();
  await (await getDb()).execute('DELETE FROM local_ai_quote_drafts WHERE session_id=?',[id]);
}
