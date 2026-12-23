import { describe, expect, it, vi } from 'vitest';
import { bindDshProjectContext, bridgeEventCallbackMs, createDshEventReceiver, dshInputMessageId, dshToolLabel, formatDshToolArgs, foldDshContext, readDshTodos, readSavedDshContext, readSavedDshSteps, readSavedDshTask, settleDshSteps, type DshRuntimeEvent } from '../ai/dshRuntime';
import type { RuntimeEvent } from '../ai/runtime/contract';

const event = (type: string, seq: number, extra: Record<string, unknown> = {}): RuntimeEvent => ({
  type,
  runId: '00000000-0000-4000-8000-000000000001',
  sessionId: 42,
  seq,
  at: 1000 + seq,
  ...extra,
} as RuntimeEvent);

it('native todo progress uses only successful receipts and restores the exact latest list', () => {
  const todos = [{ content: '核对原表', status: 'completed' }, { content: '准备审核稿', status: 'in_progress' }];
  const saved = { toolId: 'todo_write', ok: true, status: 'ok', args: { todos } };
  expect(readDshTodos([saved, { ...saved, ok: false, status: 'fail', args: { todos: [] } }])).toEqual(todos);
  expect(readDshTodos([{ ...saved, status: 'running' }])).toEqual([]);
  expect(readDshTodos([{ ...saved, args: { todos: [{ content: '', status: 'completed' }] } }])).toEqual([]);
  expect(readDshTodos([saved, { ...saved, args: { todos: [] } }])).toEqual([]);
  const accepted: DshRuntimeEvent[] = [];
  const receive = createDshEventReceiver(42, '00000000-0000-4000-8000-000000000001', value => accepted.push(value));
  receive(event('tool_result', 0, { toolId: 'todo_write', callId: 'todo-1', args: { todos }, ok: true, text: 'Updated todo list' }));
  expect(accepted).toHaveLength(1);
  expect(dshToolLabel('todo_write')).toBe('更新任务进度');
});

it('native context pressure and closed compaction restore without accepting foreign or malformed events', () => {
  const accepted: DshRuntimeEvent[] = [];
  const receive = createDshEventReceiver(42, '00000000-0000-4000-8000-000000000001', value => accepted.push(value));
  const packet = { eventType: 'compaction/summary', sourceSeq: 9, tokens: 2300, contextWindow: 32768, data: { shadowedSeqs: [1, 2, 3] } };
  receive({ ...event('dsh_context', 0, { payload: packet }), sessionId: 99 });
  receive(event('dsh_context', 1, { payload: { ...packet, tokens: NaN } }));
  receive(event('dsh_context', 2, { payload: { ...packet, eventType: 'tool/call' } }));
  receive(event('dsh_context', 3, { payload: packet }));
  receive(event('dsh_context', 3, { payload: packet }));
  expect(accepted).toHaveLength(1);
  let state = foldDshContext(undefined, packet);
  expect(state).toMatchObject({ tokens: 2300, contextWindow: 32768, phase: 'compaction/summary', items: 3 });
  state = foldDshContext(state, { eventType: 'compaction/end', tokens: 1200, data: { error: ['summary failed'] } });
  expect(state.error).toContain('summary failed');
  expect(readSavedDshContext(JSON.parse(JSON.stringify([{ dshContext: state }])))).toEqual(state);
  state = foldDshContext(state, { eventType: 'compaction/start', tokens: 1400 });
  expect(state.error).toBeUndefined(); expect(state.items).toBeUndefined();
  expect(readSavedDshContext([{ dshContext: { tokens: -1, contextWindow: '8192', phase: 'invented', items: -1 } }])).toEqual({});
  expect(readSavedDshContext(null)).toBeUndefined();
});

describe('DSH runtime event boundary', () => {
  it('acknowledges only a validated durable user message in the current run', () => {
    const accepted: DshRuntimeEvent[] = [], receive = createDshEventReceiver(42, '00000000-0000-4000-8000-000000000001', event => accepted.push(event));
    const payload = { eventType: 'user/message', tokens: 600, sourceSeq: 10, data: { messageId: 'native-input-1' } };
    receive(event('dsh_context', 1, { payload: { ...payload, data: {} } }));
    receive(event('dsh_context', 2, { sessionId: 99, payload }));
    receive(event('dsh_context', 3, { payload }));
    expect(accepted).toHaveLength(1);
    expect(dshInputMessageId(payload)).toBe('native-input-1');
    expect(dshInputMessageId({ ...payload, data: { messageId: 'x'.repeat(161) } })).toBeUndefined();
  });
  it('marks a tool with no terminal result as unknown after the turn ends', () => {
    expect(settleDshSteps([
      { status: 'running', ok: true, detail: '正在查询' },
      { status: 'ok', ok: true, detail: '已完成' },
    ], '本轮已取消，工具结果未确认', 100)).toEqual([
      { status: 'unknown', ok: false, detail: '本轮已取消，工具结果未确认', endedAt: 100 },
      { status: 'ok', ok: true, detail: '已完成' },
    ]);
  });

  it('restores saved DSH tool evidence after reopening a conversation', () => {
    const step = { kind: 'tool', name: '读取项目 BOM', detail: '已查询', result: { evidence: [{ source: 'project_boms', bomId: 5 }] } };
    const saved = JSON.parse(JSON.stringify([{ dshSteps: [step] }]));
    expect(readSavedDshSteps(saved)).toEqual([step]);
    expect(readSavedDshSteps([{ dshSteps: [null, { name: 5, detail: 'bad' }] }])).toEqual([]);
  });

  it('restores only app-owned relative attachment paths for a DSH continuation', () => {
    const task = { request: '继续核对报价附件', paths: ['attachments-16bafaff-815b-4da3-8fdd-534665d005ac/报价.xlsx'], attachmentsReady: true };
    expect(readSavedDshTask([{ dshTask: task }])).toEqual(task);
    expect(readSavedDshTask([{ dshTask: { ...task, paths: [] , attachmentsReady: false } }])?.attachmentsReady).toBe(false);
    for (const unsafe of ['D:\\报价.xlsx', '../other.xlsx', 'attachments-16bafaff-815b-4da3-8fdd-534665d005ac/..', 'attachments-16bafaff-815b-4da3-8fdd-534665d005ac/../../报价.xlsx']) {
      expect(readSavedDshTask([{ dshTask: { ...task, paths: [unsafe] } }])).toBeUndefined();
    }
  });

  it('binds a new session to its first project and blocks project history crossover', () => {
    expect(bindDshProjectContext(null, false, 12)).toEqual({ allowed: true, binding: 'project:12', projectId: 12 });
    expect(bindDshProjectContext('project:12', true, 12)).toEqual({ allowed: true, binding: 'project:12', projectId: 12 });
    expect(bindDshProjectContext('project:12', true, 19)).toEqual({ allowed: false, binding: 'project:12', reason: 'project_changed' });
    expect(bindDshProjectContext(null, true, 19)).toEqual({ allowed: false, binding: null, reason: 'unknown_history' });
    expect(bindDshProjectContext('project:12', true, null)).toEqual({ allowed: true, binding: 'project:12', projectId: 12 });
    expect(bindDshProjectContext(null, false, null)).toEqual({ allowed: true, binding: 'none', projectId: undefined });
    expect(bindDshProjectContext(null, false, 0)).toEqual({ allowed: false, binding: null, reason: 'invalid_project' });
  });

  it('keeps the saved conversation project when browsing or attaching, while explicit targets remain isolated', () => {
    for (const pageProject of [19, null, undefined, 0]) {
      expect(bindDshProjectContext('project:12', true, pageProject, 'continue')).toEqual({ allowed: true, binding: 'project:12', projectId: 12 });
      expect(bindDshProjectContext('none', true, pageProject, 'continue')).toEqual({ allowed: true, binding: 'none', projectId: undefined });
    }
    expect(bindDshProjectContext(null, false, 19, 'continue')).toEqual({ allowed: true, binding: 'project:19', projectId: 19 });
    expect(bindDshProjectContext('none', true, 19)).toMatchObject({ allowed: false, reason: 'project_changed' });
    for (const intent of ['continue', 'target'] as const) {
      expect(bindDshProjectContext(null, true, null, intent)).toMatchObject({ allowed: false, reason: 'unknown_history' });
      for (const corrupt of ['project:0', 'project:-1', 'project:01', 'project:1x', 'project:9007199254740992', 'garbage']) {
        expect(bindDshProjectContext(corrupt, true, 19, intent)).toMatchObject({ allowed: false, reason: 'invalid_project' });
      }
    }
  });

  it('measures the first Bridge event callback from invocation using a controlled clock', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(500).mockReturnValueOnce(537);
    const startedAt = performance.now();
    let firstBridgeEventCallbackMs: number | null = null;
    const receive = createDshEventReceiver(42, '00000000-0000-4000-8000-000000000001', () => {
      firstBridgeEventCallbackMs ??= bridgeEventCallbackMs(startedAt);
    });
    receive(event('status', 0, { status: 'starting', detail: 'Starting' }));
    receive(event('status', 1, { status: 'running', detail: 'Running' }));
    expect(firstBridgeEventCallbackMs).toBe(37);
    clock.mockRestore();
  });

  it('filters wrong session/run, duplicate and out-of-order events', () => {
    const onEvent = vi.fn();
    const receive = createDshEventReceiver(42, '00000000-0000-4000-8000-000000000001', onEvent);
    receive(event('status', 0, { status: 'starting', detail: 'starting' }));
    receive({ ...event('status', 0, { status: 'ready', detail: 'duplicate' }) });
    receive({ ...event('status', 1, { status: 'running', detail: 'running' }), sessionId: 99 });
    receive({ ...event('status', 2, { status: 'running', detail: 'wrong run' }), runId: 'other' });
    receive(event('token', 1, { text: '' }));
    receive(event('status', 3, { status: 'ready', detail: 'ready' }));
    receive(event('status', 2, { status: 'running', detail: 'late status' }));
    expect(onEvent.mock.calls.map(([value]) => value.type)).toEqual(['status', 'status']);
  });

  it('forwards actual DSH text and thinking deltas in order', () => {
    const received: DshRuntimeEvent[] = [];
    const receive = createDshEventReceiver(42, '00000000-0000-4000-8000-000000000001', value => received.push(value));
    receive(event('thought', 0, { text: '分析' }));
    receive(event('token', 1, { text: '答案' }));
    receive(event('token', 1, { text: '重复' }));
    receive(event('token', 2, { text: 'x'.repeat(16_385) }));
    receive(event('final', 3, { text: '答案', rounds: 1 }));
    expect(received.map(value => value.type)).toEqual(['thought', 'token', 'final']);
  });

  it('delivers one valid write proposal without advancing the ordered status sequence', () => {
    const received: DshRuntimeEvent[] = [];
    const receive = createDshEventReceiver(42, '00000000-0000-4000-8000-000000000001', value => received.push(value));
    const proposal = event('tool_proposal', 0, {
      actionId: 'dsh:42:save_worklog:fixture', toolId: 'save_worklog',
      args: { action: 'create', project_code: 'P-TEST', title: '日记', content: '提议' },
    });
    receive(event('status', 0, { status: 'ready', detail: 'ready' }));
    receive(proposal);
    receive(proposal);
    receive(event('status', 1, { status: 'running', detail: 'running' }));
    receive(event('tool_proposal', 2, { ...proposal, actionId: 'dsh:42:save_worklog:fixture' }));
    expect(received.map(value => value.type)).toEqual(['status', 'tool_proposal', 'status']);
  });

  it('accepts each CostHub bridge request once and rejects unknown request names', () => {
    const received: DshRuntimeEvent[] = [];
    const receive = createDshEventReceiver(42, '00000000-0000-4000-8000-000000000001', value => received.push(value));
    const request = event('tool_request', 0, {
      requestId: 'dsh:00000000-0000-4000-8000-000000000001:bridge:abc',
      toolId: 'execute_costhub_tool', args: { toolId: 'query_projects', args: { project_type: '在研' } },
    });
    receive(request);
    receive(request);
    receive(event('tool_request', 0, {
      requestId: 'dsh:00000000-0000-4000-8000-000000000001:bridge:def', toolId: 'web_fetch', args: { url: 'https://example.invalid' },
    }));
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: 'tool_request', toolId: 'execute_costhub_tool', args: { toolId: 'query_projects' } });
  });

  it('forwards only allowlisted tool steps with their result evidence', () => {
    const received: DshRuntimeEvent[] = [];
    const receive = createDshEventReceiver(42, '00000000-0000-4000-8000-000000000001', value => received.push(value));
    receive(event('tool_start', 0, { toolId: 'query_project_bom', callId: 'call-1', args: { offset: 0, limit: 20 } }));
    receive(event('tool_result', 1, {
      toolId: 'query_project_bom', callId: 'call-1', args: { offset: 0, limit: 20 }, ok: true,
      text: '已读取 3 条 BOM 明细',
      result: { ok: true, summary: '已读取 3 条 BOM 明细', data: null, evidence: [{ refType: 'bom', refId: 18, label: '项目 BOM' }], warnings: [], freshness: '本地查询' },
    }));
    receive(event('tool_start', 2, { toolId: 'shell', callId: 'call-2', args: {} }));
    receive(event('tool_start', 3, { toolId: 'query_project_bom', callId: '', args: {} }));
    receive(event('tool_start', 4, { toolId: 'write', callId: 'call-file-1', args: { path: 'notes.txt' } }));
    receive(event('tool_start', 5, { toolId: 'read_skill', callId: 'call-skill-1', args: { name: 'quote-analysis' } }));
    receive(event('final', 6, { text: '完成', rounds: 1 }));
    receive(event('tool_result', 7, { toolId: 'query_project_bom', callId: 'late', args: {}, ok: true, text: '迟到' }));
    expect(received.map(value => value.type)).toEqual(['tool_start', 'tool_result', 'tool_start', 'tool_start', 'final']);
    expect(received[1]).toMatchObject({ type: 'tool_result', result: { evidence: [{ refId: 18 }] } });
  });

  it('formats tool details as readable labels and does not show proposed worklog body', () => {
    expect(dshToolLabel('query_project_bom')).toBe('查询与统计项目 BOM');
    expect(dshToolLabel('write')).toBe('写入任务文件');
    expect(dshToolLabel('read_skill')).toBe('读取 CostHub Skill');
    expect(formatDshToolArgs('query_project_bom', { offset: 0, limit: 20 })).toBe('起始记录：0\n每页条数：20');
    expect(formatDshToolArgs('write_worklog', { action: 'create', title: '复盘', content: '私密正文' })).toContain('正文：已提交审批预览');
    expect(formatDshToolArgs('write_worklog', { action: 'create', title: '复盘', content: '私密正文' })).not.toContain('私密正文');
  });

  it('passes an empty final as a real terminal event without manufacturing text', () => {
    const received: DshRuntimeEvent[] = [];
    const receive = createDshEventReceiver(42, '00000000-0000-4000-8000-000000000001', value => received.push(value));
    receive(event('final', 0, { text: '', rounds: 1 }));
    receive(event('status', 1, { status: 'idle', detail: 'late idle' }));
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: 'final', text: '' });
  });

  it('preserves a structured failure and drops later completion events', () => {
    const received: DshRuntimeEvent[] = [];
    const receive = createDshEventReceiver(42, '00000000-0000-4000-8000-000000000001', value => received.push(value));
    receive(event('error', 0, { message: 'child disconnected', fatal: true }));
    receive(event('final', 1, { text: 'must not become success', rounds: 1 }));
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: 'error', message: 'child disconnected', fatal: true });
  });

  it('treats process termination as cancellation and ignores late DSH output', () => {
    const received: DshRuntimeEvent[] = [];
    const receive = createDshEventReceiver(42, '00000000-0000-4000-8000-000000000001', value => received.push(value));
    receive(event('cancelled', 4, { cancellation: 'process-terminated', partialText: 'prefix' }));
    receive(event('final', 5, { text: 'late final', rounds: 1 }));
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: 'cancelled', cancellation: 'process-terminated', partialText: 'prefix' });
  });
});
