import { Channel, invoke } from '@tauri-apps/api/core';

let runtimeReady:Promise<void>|undefined;
export function prepareDshRuntime(){
  return runtimeReady ??= invoke<void>('prepare_dsh_runtime').catch(error=>{
    runtimeReady=undefined;
    throw error;
  });
}
import type { RuntimeEvent } from './runtime/contract';
import { getToolManifest } from './toolRegistry';
import { getTool } from '../aiTools';
import type { DshCatalogTool } from './dshToolCatalog';

export interface DshPromptRequest {
  runId: string;
  sessionId: number;
  text: string;
  model: string;
  baseUrl: string;
  maxTokens?: number;
  reasoningEffort?: 'low' | 'medium' | 'xhigh';
  projectId?: number;
  images?: { mimeType: string; data: string }[];
  resident?: boolean;
  localApi?: { contextWindow?: number; vision?: boolean };
  toolCatalog?: DshCatalogTool[];
  initialTools?: string[];
}

export interface DshPromptResult {
  outcome: 'completed' | 'cancelled' | 'incomplete' | 'failed';
  text: string;
  elapsedMs: number;
  errorMessage?: string;
}

export type DshRuntimeEvent = Extract<RuntimeEvent, { type: 'status' | 'token' | 'thought' | 'subagent' | 'dsh_context' | 'final' | 'error' | 'cancelled' | 'tool_proposal' | 'tool_request' | 'tool_start' | 'tool_result' }>;

export interface DshContextState {
  tokens?: number; contextWindow?: number;
  phase?: 'compaction/start' | 'compaction/summary' | 'compaction/end' | 'compaction/prune';
  items?: number; error?: string;
}
const DSH_CONTEXT_EVENTS = new Set(['restored', 'user/message', 'request/header', 'assistant/message', 'compaction/start', 'compaction/summary', 'compaction/end', 'compaction/prune']);
export function dshInputMessageId(payload: Record<string, unknown>): string | undefined {
  if (payload.eventType !== 'user/message' || !payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) return;
  const id = (payload.data as Record<string, unknown>).messageId;
  return typeof id === 'string' && id.length > 0 && id.length <= 160 ? id : undefined;
}
export function foldDshContext(previous: DshContextState | undefined, payload: Record<string, unknown>): DshContextState {
  const next = { ...previous };
  if (Number.isSafeInteger(payload.tokens) && Number(payload.tokens) >= 0) next.tokens = Number(payload.tokens);
  if (Number.isSafeInteger(payload.contextWindow) && Number(payload.contextWindow) >= 8192) next.contextWindow = Number(payload.contextWindow);
  if (typeof payload.eventType === 'string' && DSH_CONTEXT_EVENTS.has(payload.eventType) && payload.eventType.startsWith('compaction/')) {
    next.phase = payload.eventType as DshContextState['phase'];
    const data = payload.data as Record<string, unknown> | undefined;
    if (next.phase === 'compaction/start') { next.error = undefined; next.items = undefined; }
    if (Array.isArray(data?.shadowedSeqs)) next.items = data.shadowedSeqs.length;
    if (data?.error) next.error = JSON.stringify(data.error).slice(0, 4000);
  }
  return next;
}
export function readSavedDshContext(artifacts: unknown): DshContextState | undefined {
  if (!Array.isArray(artifacts)) return;
  const saved = artifacts.find(item => item?.dshContext && typeof item.dshContext === 'object')?.dshContext;
  if (!saved || Array.isArray(saved)) return;
  const next = foldDshContext(undefined, { tokens: saved.tokens, contextWindow: saved.contextWindow, eventType: saved.phase });
  if (Number.isSafeInteger(saved.items) && saved.items >= 0) next.items = saved.items;
  if (typeof saved.error === 'string') next.error = saved.error.slice(0, 4000);
  return next;
}

const DSH_COSTHUB_TOOLS = new Set(['discover_costhub_tools']);
const DSH_BRIDGE_TOOLS = new Set(['discover_costhub_tools', 'execute_costhub_tool', 'discover_costhub_readonly_tools', 'execute_costhub_readonly_tool']);
const DSH_AGENT_TOOLS = new Set(['subagent', 'subagent_fork', 'send_message', 'interrupt_agent', 'list_agents', 'todo_write', 'skill']);
const DSH_NATIVE_FILE_TOOLS = new Set(['read', 'write', 'edit', 'search_files', 'present_file', 'result_read', 'analyze_spreadsheet', 'render_analysis_chart', 'list_skills', 'read_skill', 'search_history', 'read_evidence', 'python', 'node', 'powershell', 'load_workspace_dependencies']);
const DSH_TOOL_LABELS: Record<string, string> = {
  skill: '读取 Office 技能', python: 'Python 数据分析', node: '运行本地分析', powershell: '运行隔离任务', load_workspace_dependencies: '读取分析环境',
  discover_costhub_tools: '发现 CostHub 业务工具', execute_costhub_tool: '执行 CostHub 业务工具',
  discover_costhub_readonly_tools: '发现子 agent 只读工具', execute_costhub_readonly_tool: '执行子 agent 只读工具',
  read: '读取任务文件', write: '写入任务文件', edit: '修改任务文件', result_read: '续读分析结果',
  search_files: '搜索任务文件', present_file: '交付任务文件',
  analyze_spreadsheet: '分析 Excel/CSV', render_analysis_chart: '生成分析图表',
  list_skills: '列出 CostHub Skills', read_skill: '读取 CostHub Skill',
  todo_write: '更新任务进度', search_history: '搜索历史依据', read_evidence: '读取历史依据',
};

export function readDshTodos(steps: { toolId?: string; ok: boolean; status?: string; args?: Record<string, unknown> }[] = []) {
  const saved = [...steps].reverse().find(step => step.toolId === 'todo_write' && step.ok && step.status === 'ok');
  const todos = saved?.args?.todos;
  if (!Array.isArray(todos) || todos.length > 40 || todos.some(item => !item || typeof item.content !== 'string' || !item.content.trim() || item.content.length > 1000 || !['pending', 'in_progress', 'completed'].includes(item.status))) return [];
  return todos as { content: string; status: 'pending' | 'in_progress' | 'completed' }[];
}
const DSH_ARG_LABELS: Record<string, string> = {
  offset: '起始记录', limit: '每页条数', partId: '器件 ID', supplierName: '供应商',
  action: '操作', project_code: '项目代号', worklog_id: '手账 ID', log_date: '日期', title: '标题',
};

export function dshToolLabel(toolId: string): string {
  return DSH_TOOL_LABELS[toolId] || getTool(toolId)?.name || 'CostHub 工具';
}

export function formatDshToolArgs(toolId: string, args: Record<string, unknown>): string {
  const entries = Object.entries(args);
  if (!entries.length) return '无筛选参数';
  return entries.map(([key, value]) => {
    const label = DSH_ARG_LABELS[key] || (key === 'toolId' ? '业务工具' : key === 'args' ? '工具参数' : '筛选条件');
    if (toolId === 'write_worklog' && key === 'content') return `正文：${value ? '已提交审批预览' : '未填写'}`;
    const display = typeof value === 'string' || typeof value === 'number' ? String(value)
      : typeof value === 'boolean' ? (value ? '是' : '否')
        : Array.isArray(value) ? `${value.length} 项` : value && typeof value === 'object' ? '已提供' : '—';
    return `${label}：${display}`;
  }).join('\n');
}

export function bridgeEventCallbackMs(startedAt: number, callbackAt = performance.now()): number {
  return Math.max(0, Math.round(callbackAt - startedAt));
}

export function settleDshSteps<T extends { status?: string; ok: boolean; detail: string; endedAt?: number }>(steps: T[] | undefined, detail: string, at = Date.now()) {
  return steps?.map(step => step.status === 'running'
    ? { ...step, status: 'unknown' as const, ok: false, detail, endedAt: at }
    : step);
}

export function readSavedDshSteps<T extends { name: string; detail: string }>(artifacts: unknown): T[] {
  if (!Array.isArray(artifacts)) return [];
  const saved = artifacts.find(item => item && typeof item === 'object' && Array.isArray(item.dshSteps))?.dshSteps;
  return Array.isArray(saved) ? saved.filter(step => step && typeof step === 'object' && typeof step.name === 'string' && typeof step.detail === 'string') : [];
}

export type DshTaskContinuation = { request: string; paths: string[]; attachmentsReady: boolean };

export function readSavedDshTask(artifacts: unknown): DshTaskContinuation | undefined {
  if (!Array.isArray(artifacts)) return;
  const task = artifacts.find(item => item?.dshTask)?.dshTask;
  if (typeof task?.request !== 'string' || typeof task.attachmentsReady !== 'boolean' || !Array.isArray(task.paths)
    || task.paths.some((path: unknown) => typeof path !== 'string' || !/^attachments-[a-f0-9-]{36}\/[^/\\:*?"<>|]+$/i.test(path) || /\/\.{1,2}$/.test(path))) return;
  return { request: task.request, paths: task.paths, attachmentsReady: task.attachmentsReady };
}

export function bindDshProjectContext(bound: string | null, hasHistory: boolean, projectId?: number | null, intent: 'target' | 'continue' = 'target') {
  const boundId = bound?.match(/^project:([1-9]\d*)$/)?.[1];
  const boundProjectId = boundId ? Number(boundId) : undefined;
  if (bound != null && bound !== 'none' && (boundProjectId == null || !Number.isSafeInteger(boundProjectId))) return { allowed: false as const, binding: bound, reason: 'invalid_project' as const };
  if (bound == null && hasHistory) return { allowed: false as const, binding: null, reason: 'unknown_history' as const };
  // Browsing another project does not change a conversation; only an explicit attachment target may require a new one.
  if (intent === 'continue' && bound != null) return { allowed: true as const, binding: bound, projectId: boundProjectId };
  if (projectId != null && (!Number.isSafeInteger(projectId) || projectId < 1)) return { allowed: false as const, binding: bound, reason: 'invalid_project' as const };
  if (projectId == null) return { allowed: true as const, binding: bound ?? 'none', projectId: boundProjectId };
  const requested = `project:${projectId}`;
  if (bound == null) return { allowed: true as const, binding: requested, projectId };
  return bound === requested
    ? { allowed: true as const, binding: bound, projectId }
    : { allowed: false as const, binding: bound, reason: 'project_changed' as const };
}

/** Each Channel belongs to one prompt; reject stale, duplicated and late events at the UI boundary. */
export function createDshEventReceiver(sessionId: number, runId: string, onEvent: (event: DshRuntimeEvent) => void) {
  let lastSeq = -1;
  let terminal = false;
  const seenProposals = new Set<string>();
  const seenRequests = new Set<string>();
  return (event: RuntimeEvent) => {
    if (terminal || event.runId !== runId || event.sessionId !== sessionId) return;
    if (event.type === 'tool_proposal') {
      if (!event.actionId || event.toolId !== 'save_worklog' || !event.args || typeof event.args !== 'object' || seenProposals.has(event.actionId)) return;
      seenProposals.add(event.actionId);
      onEvent(event);
      return;
    }
    if (event.type === 'tool_request') {
      if (!DSH_BRIDGE_TOOLS.has(event.toolId) || !event.requestId?.startsWith('dsh:')
        || event.requestId.length > 160 || seenRequests.has(event.requestId)
        || !event.args || typeof event.args !== 'object' || Array.isArray(event.args)) return;
      seenRequests.add(event.requestId);
      onEvent(event);
      return;
    }
    if (!Number.isSafeInteger(event.seq) || event.seq <= lastSeq) return;
    lastSeq = event.seq;
    if (event.type === 'dsh_context') {
      const payload = event.payload;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !DSH_CONTEXT_EVENTS.has(String(payload.eventType))
        || !Number.isSafeInteger(payload.sourceSeq) || Number(payload.sourceSeq) < 0
        || !Number.isSafeInteger(payload.tokens) || Number(payload.tokens) < 0
        || payload.contextWindow !== undefined && (!Number.isSafeInteger(payload.contextWindow) || Number(payload.contextWindow) < 8192)) return;
      if (payload.eventType === 'user/message' && !dshInputMessageId(payload)) return;
      onEvent(event);
      return;
    }
    if (event.type === 'subagent') {
      if (typeof event.agentId === 'string' && event.agentId.length > 0 && event.agentId.length <= 160 && typeof event.eventType === 'string' && event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)) onEvent(event);
      return;
    }
    if (event.type === 'token' || event.type === 'thought') {
      if (typeof event.text === 'string' && event.text.length > 0 && event.text.length <= 16_384) onEvent(event);
      return;
    }
    if (event.type === 'tool_start' || event.type === 'tool_result') {
      if (!(DSH_COSTHUB_TOOLS.has(event.toolId) || DSH_BRIDGE_TOOLS.has(event.toolId) || DSH_AGENT_TOOLS.has(event.toolId) || getToolManifest(event.toolId) || DSH_NATIVE_FILE_TOOLS.has(event.toolId)) || !event.callId || event.callId.length > 160
        || !event.args || typeof event.args !== 'object' || Array.isArray(event.args)) return;
      if (event.type === 'tool_result' && (typeof event.ok !== 'boolean' || typeof event.text !== 'string')) return;
      onEvent(event);
      return;
    }
    if (event.type !== 'status' && event.type !== 'final' && event.type !== 'error' && event.type !== 'cancelled') return;
    if (event.type === 'final' || event.type === 'error' || event.type === 'cancelled') terminal = true;
    onEvent(event);
  };
}

export async function runDshRuntimeTurn(request: DshPromptRequest, onEvent: (event: DshRuntimeEvent) => void): Promise<DshPromptResult> {
  const channel = new Channel<RuntimeEvent>();
  channel.onmessage = createDshEventReceiver(request.sessionId, request.runId, onEvent);
  return invoke<DshPromptResult>('dsh_runtime_prompt', { request, events: channel });
}

export function cancelDshRuntime(runId: string): Promise<boolean> {
  return invoke<boolean>('dsh_runtime_cancel', { runId });
}

export function steerDshRuntime(runId: string, text: string, mode: 'steer' | 'queue' | 'withdraw' = 'steer', messageId?: string): Promise<string> {
  return invoke<string>('dsh_runtime_steer', { runId, text, mode, messageId });
}

export function resolveDshTool(actionId: string, result: Record<string, unknown>): Promise<boolean> {
  return invoke<boolean>('dsh_runtime_resolve_tool', { actionId, result });
}
