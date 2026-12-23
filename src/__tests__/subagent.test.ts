import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ stream: vi.fn(), event: vi.fn(), message: vi.fn(), execute: vi.fn() }));
vi.mock('../ollama', () => ({ startOllamaStream: mocks.stream }));
vi.mock('../aiPanelChat', () => ({ appendPiEvent: mocks.event, appendPiMessage: mocks.message }));
vi.mock('../aiTools', async importOriginal => ({ ...await importOriginal<typeof import('../aiTools')>(), executeTool: mocks.execute }));
import { createReadOnlyDelegate, SUBAGENT_BUSINESS_TOOLS, SUBAGENT_NATIVE_TOOLS } from '../ai/subagent';
import { listTools } from '../aiTools';
import { runPiAgent } from '../ai/piRuntime';
import { PiTaskHost } from '../ai/piHarness';
import { selectedToolIds } from '../ai/toolSelection';
import { createModelProfile } from '../ai/modelProfile';

const call = (args: any[], name: string, parameters: unknown = {}) => args[7].onToolCalls([{ id: crypto.randomUUID(), function: { name, arguments: parameters } }]);
const delegate = (signal = new AbortController().signal) => createReadOnlyDelegate({ sessionId: 22, parentRunId: 'parent', signal,
  context: async () => ({ baseUrl: 'http://127.0.0.1:8081', model: 'strata-test', backend: 'openai-compatible', profile: createModelProfile('http://127.0.0.1:8081', 'strata-test', 65536, 'openai-compatible'), scope: '项目 ID 77', files: [] }), onProgress: vi.fn() });
beforeEach(() => {
  vi.clearAllMocks(); mocks.event.mockResolvedValue({ id: 1 }); mocks.message.mockResolvedValue({ id: 2 });
  mocks.execute.mockResolvedValue({ ok: true, text: '实际 BOM 核算 15.37 元', result: { ok: true, summary: '实际 BOM 核算 15.37 元', data: { total: 15.37 }, evidence: [], warnings: ['缺少正式报价依据'], freshness: '本轮读取' } });
});

it('uses actual reads in a fresh local child, filters discovery and activation, preserves parent host and records full evidence', async () => {
  const parent = PiTaskHost.create('parent-host', { streamFn: vi.fn(), initialState: { model: {} as any, systemPrompt: 'parent secret' } }, undefined, 22); parent.retain();
  let requests = 0;
  mocks.stream.mockImplementation(async (...args: any[]) => {
    const names = args[7].tools.map((tool: any) => tool.function.name), serialized = JSON.stringify(args[2]);
    expect(args[0]).toBe('http://127.0.0.1:8081'); expect(args[1]).toBe('strata-test');
    expect(serialized).not.toContain('parent secret'); expect(serialized).toContain('项目 ID 77');
    for (const forbidden of ['write', 'edit', 'bash', 'python', 'node', 'save_project', 'write_business_data', 'prepare_quote_import_review', 'delegate_readonly_task', 'insight_material_trend', 'ask_user']) expect(names).not.toContain(forbidden);
    if (requests === 0) call(args, 'discover_tools', { query: 'save_project', domains: 'write' });
    else if (requests === 1) call(args, 'activate_tools', { tool_ids: ['save_project', 'query_project_bom', 'delegate_readonly_task', 'insight_material_trend'] });
    else if (requests === 2) call(args, 'query_project_bom', { project_id: 77, view: 'summary' });
    else args[3]('实际 BOM 为 15.37 元，尚待主对话核对报价口径。');
    requests++; args[5]();
  });
  try {
    const result = await delegate()({ task: '核对项目 BOM 的报价口径', role: 'review' });
    expect(result.ok, result.text).toBe(true); expect((result.result?.data as any).status).toBe('complete');
    expect(result.result?.warnings).toContain('缺少正式报价依据');
    expect(mocks.execute).toHaveBeenCalledTimes(1); expect(mocks.execute.mock.calls[0][2]).not.toHaveProperty('confirmed');
    expect(PiTaskHost.forSession(22)).toBe(parent);
    expect(mocks.event.mock.calls.some(call => call[4] === 'subagent_started')).toBe(true);
    expect(mocks.event.mock.calls.some(call => call[4] === 'subagent_finished')).toBe(true);
    expect(JSON.stringify(mocks.message.mock.calls)).toContain('15.37');
    const all = listTools(); for (const id of SUBAGENT_BUSINESS_TOOLS) expect(all.find(tool => tool.id === id)?.manifest?.kind).toMatch(/read|calculate/);
    expect(SUBAGENT_NATIVE_TOOLS).toEqual(['read', 'search_files', 'analyze_spreadsheet', 'result_read']);
  } finally { parent.release(); }
}, 15000);

it('denies restored and hallucinated write capabilities before the executor and never accepts an unproven child number', async () => {
  mocks.stream.mockImplementation(async (...args: any[]) => { args[3]('成本为 999.99 元。'); args[5](); });
  const result = await delegate()({ task: '核验真实 BOM' });
  expect(result.ok).toBe(false); expect((result.result?.data as any).verified.ok).toBe(false); expect(mocks.execute).not.toHaveBeenCalled();
  let rounds = 0; const execute = vi.fn(), failedTool = vi.fn();
  mocks.stream.mockImplementation(async (...args: any[]) => {
    expect(args[7].tools.map((tool: any) => tool.function.name)).not.toContain('save_project');
    if (!rounds++) call(args, 'save_project', { project_code: 'BAD', name: 'forbidden' }); else args[3]('权限不足，未修改。'); args[5]();
  });
  await runPiAgent({ baseUrl: 'http://localhost', model: 'test', systemPrompt: '', userContent: 'readonly', tools: listTools(),
    profile: createModelProfile('http://localhost', 'test', 65536, 'openai-compatible'),
    toolAllowlist: { business: SUBAGENT_BUSINESS_TOOLS, native: SUBAGENT_NATIVE_TOOLS }, executeTool: execute, onEvent: { onToolResult: failedTool },
    agentMessages: [{ role: 'assistant', content: [{ type: 'toolCall', name: 'save_project', id: 'old', arguments: {} }], stopReason: 'toolUse', timestamp: Date.now() } as any] });
  expect(execute).not.toHaveBeenCalled();
  expect(failedTool).toHaveBeenCalledWith('save_project', expect.anything(), false, expect.stringContaining('未执行'), expect.objectContaining({ data: { writeStatus: 'blocked' } }), expect.any(String));
}, 15000);

it('fails closed on logging failure, enforces arguments and per-turn bounds, and interrupts child model calls on cancel', async () => {
  mocks.event.mockRejectedValueOnce(new Error('audit unavailable'));
  expect((await delegate()({ task: '复核报价' })).text).toContain('日志保存失败'); expect(mocks.stream).not.toHaveBeenCalled();
  expect((await delegate()({ task: '复核', model: 'cloud' })).failureKind).toBe('blocked');
  mocks.stream.mockImplementation(async (...args: any[]) => { call(args, 'now'); args[5](); });
  const bounded = await delegate()({ task: '查看时间，只读' }); expect(bounded.ok).toBe(false); expect(mocks.stream.mock.calls.length).toBeLessThanOrEqual(7);
  const controller = new AbortController();
  mocks.stream.mockImplementation(async (...args: any[]) => {
    args[7].signal?.addEventListener('abort', () => args[6]('cancelled'), { once: true });
    controller.abort(); args[6]('cancelled');
  });
  expect((await delegate(controller.signal)({ task: '分析多家报价' })).failureKind).toBe('cancelled');
  mocks.stream.mockImplementation(async (...args: any[]) => {
    if (args[2].some((message: any) => message.role === 'tool')) args[3]('已读取实际项目，待核对报价口径。');
    else call(args, 'query_projects'); args[5]();
  });
  const serial = delegate(), previous = mocks.stream.mock.calls.length;
  for (let i = 0; i < 3; i++) expect((await serial({ task: '核对项目' })).ok).toBe(true);
  expect((await serial({ task: '第四个任务' })).failureKind).toBe('blocked'); expect(mocks.stream.mock.calls.length - previous).toBe(6);
  expect(selectedToolIds('你好')).not.toContain('delegate_readonly_task');
  expect(selectedToolIds('多家多轮报价，分工独立复核')).toContain('delegate_readonly_task');
}, 15000);
