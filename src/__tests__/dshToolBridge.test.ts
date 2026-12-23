import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const actions = new Map<string, any>();
  const manifests: Record<string, any> = {
    query_projects: { id: 'query_projects', kind: 'read', requiredData: ['projects'], privacyLevel: 'internal', requiresConfirmation: false },
    ask_user: { id: 'ask_user', kind: 'read', requiredData: [], privacyLevel: 'internal', requiresConfirmation: false },
    save_worklog: { id: 'save_worklog', kind: 'write', requiredData: ['work_logs'], privacyLevel: 'sensitive', requiresConfirmation: true },
    save_part: { id: 'save_part', kind: 'write' },
    write_business_data: { id: 'write_business_data', kind: 'write' },
    insight_material_trend: { id: 'insight_material_trend', kind: 'cloud', requiredData: ['public market data'], privacyLevel: 'public', requiresConfirmation: true },
    cloud_abstract_analysis: { id: 'cloud_abstract_analysis', kind: 'cloud', requiredData: ['abstract feature bands'], privacyLevel: 'public', requiresConfirmation: true },
  };
  const executeTool = vi.fn(async (_toolId: string, args: any, options: any) => ({
    ok: true,
    text: '写入并读回完成',
    result: { ok: true, summary: '写入并读回完成', data: { writeStatus: 'succeeded', actionId: options.actionId, id: 17, after: { title: args.title } }, evidence: [{ source: 'work_logs', id: 17 }], warnings: [], freshness: 'fixture' },
  }));
  const previewStructuredWrite = vi.fn((_toolId: string, args: any) => ({ summary: `新建手账：${args.title}`, token: 'preview-17' }));
  const reset = () => {
    actions.clear();
    executeTool.mockClear();
    previewStructuredWrite.mockClear();
    getPiAction.mockClear(); preparePiAction.mockClear(); claimPiAction.mockClear(); updatePiAction.mockClear();
    logWriteAudit.mockClear(); setApprovalBinding.mockClear(); clearApprovalBinding.mockClear();
    discoverTools.mockClear(); formatToolCatalog.mockClear();
  };
  const getPiAction = vi.fn(async (id: string) => actions.get(id) ? { ...actions.get(id) } : null);
  const preparePiAction = vi.fn(async (id: string, sessionId: number, runId: string, toolId: string, args: unknown) => {
    if (!actions.has(id)) actions.set(id, { action_id: id, session_id: sessionId, run_id: runId, tool_id: toolId, args_json: JSON.stringify(args), status: 'prepared', result_json: '' });
  });
  const claimPiAction = vi.fn(async (id: string) => {
    const action = actions.get(id);
    if (action?.status !== 'prepared') return false;
    action.status = 'executing';
    return true;
  });
  const updatePiAction = vi.fn(async (id: string, status: string, result: unknown) => {
    const action = actions.get(id);
    if (action) { action.status = status; action.result_json = JSON.stringify(result); }
  });
  const logWriteAudit = vi.fn(async () => true);
  const setApprovalBinding = vi.fn();
  const clearApprovalBinding = vi.fn();
  const discoverTools = vi.fn(() => [{ id: 'query_projects' }]);
  const formatToolCatalog = vi.fn((tools: any[], schemas: boolean) => `${tools[0]?.id || 'empty'} schemas=${schemas}`);
  return {
    actions, manifests, executeTool, previewStructuredWrite, reset,
    getPiAction, preparePiAction, claimPiAction, updatePiAction,
    logWriteAudit, setApprovalBinding, clearApprovalBinding, discoverTools, formatToolCatalog,
  };
});

vi.mock('../aiTools', () => ({
  executeTool: state.executeTool,
  getTool: (id: string) => state.manifests[id] ? { id, name: id === 'save_worklog' ? '保存手账' : '查询项目' } : undefined,
  getToolManifest: (id: string) => state.manifests[id],
  previewStructuredWrite: state.previewStructuredWrite,
  STRUCTURED_WRITE_TOOL_IDS: ['save_worklog'],
  WRITE_TOOL_IDS: ['save_worklog', 'save_part', 'write_business_data'],
}));
vi.mock('../aiPanelChat', () => ({
  getPiAction: state.getPiAction, preparePiAction: state.preparePiAction,
  claimPiAction: state.claimPiAction, updatePiAction: state.updatePiAction,
}));
vi.mock('../db/dataImport', () => ({ logWriteAudit: state.logWriteAudit }));
vi.mock('../cloudConfirm', () => ({ setApprovalBinding: state.setApprovalBinding, clearApprovalBinding: state.clearApprovalBinding }));
vi.mock('../ai/toolSelection', () => ({ discoverTools: state.discoverTools, formatToolCatalog: state.formatToolCatalog }));

import { DSH_TOOL_TIMEOUT_MS, formatDshWritePreview, handleDshToolRequest } from '../ai/dshToolBridge';
import { createDshAskUserWait } from '../components/ai/dshAskUser';

const writeArgs = { action: 'create', project_code: 'P-TEST', title: '报价复盘', content: '确认后的记录' };
const request = (toolId: string, args: Record<string, unknown> = {}, requestId = 'bridge-1') => ({
  runId: '00000000-0000-4000-8000-000000000071', sessionId: 42, requestId, toolId, args,
});
const options = (overrides: any = {}): any => ({
  isActive: () => true,
  isInterrupted: () => false,
  requestApproval: vi.fn(async () => true),
  resolve: vi.fn(async () => true),
  markInterrupted: vi.fn(),
  execute: state.executeTool,
  ...overrides,
});

beforeEach(() => state.reset());
afterEach(() => vi.useRealTimers());

describe('DSH CostHub tool bridge', () => {
  it('delivers validated native read images without loosening the text limit or silently waiting on rejected images', async () => {
    const image={mimeType:'image/png',data:'YQ=='};
    const bridge=options({execute:vi.fn(async()=>({ok:true,text:'actual local image',images:[image]}))});
    await handleDshToolRequest(request('execute_costhub_tool',{toolId:'read',args:{path:'actual.png'}}),bridge);
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1',expect.objectContaining({ok:true,images:[image]}));
    bridge.execute.mockResolvedValueOnce({ok:true,text:'x'.repeat(42000),images:[image]});
    await handleDshToolRequest(request('execute_costhub_tool',{toolId:'read',args:{path:'actual.png'}},'long-image'),bridge);
    expect(bridge.resolve).toHaveBeenLastCalledWith('long-image',expect.objectContaining({ok:false,status:'rejected',text:expect.stringContaining('文字回执超过上限')}));
    bridge.execute.mockResolvedValueOnce({ok:true,text:'bad image',images:[{mimeType:'text/html',data:'YQ=='}]});
    await handleDshToolRequest(request('execute_costhub_tool',{toolId:'read',args:{path:'actual.png'}},'bad-image'),bridge);
    expect(bridge.resolve).toHaveBeenLastCalledWith('bad-image',expect.objectContaining({ok:false,status:'rejected'}));
  });
  it('keeps a human question open beyond ordinary tool timeout, then delivers the actual answer once without approving writes', async () => {
    vi.useFakeTimers();
    let ask: ReturnType<typeof createDshAskUserWait> | undefined;
    const bridge = options({ execute: vi.fn(async (_id, _args, execution) => { ask = createDshAskUserWait(execution.signal); return ask.promise; }) });
    const pending = handleDshToolRequest(request('execute_costhub_tool', { toolId: 'ask_user', args: { question: '要哪个配置？', options: [] } }), bridge);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(ask).toBeDefined();
    expect(bridge.resolve).not.toHaveBeenCalled();
    expect(ask!.answer('包装配置，其他信息不变')).toBe(true);
    expect(ask!.answer('重复提交')).toBe(false);
    await pending;
    expect(bridge.resolve).toHaveBeenCalledOnce();
    expect(bridge.resolve).toHaveBeenCalledWith('bridge-1', expect.objectContaining({ ok: true, text: '用户回答：包装配置，其他信息不变' }));
    expect(bridge.requestApproval).not.toHaveBeenCalled();
    expect(state.claimPiAction).not.toHaveBeenCalled();
    expect(state.logWriteAudit).not.toHaveBeenCalled();
  });
  it('spills an oversized successful read once with exact original values and keeps writes on the ledger path', async () => {
    const data = { price: 14.09375, quantity: 0.333333333, note: '原始中文'.repeat(10000) };
    const storeResult = vi.fn(async (_toolId: string, _result: Record<string, unknown>) => ({ id: 'result_fixture', fullContentPath: '.costhub-results/fixture.txt' }));
    const bridge = options({ storeResult, execute: vi.fn(async () => ({ ok: true, text: '原始 BOM', result: { ok: true, summary: '原始 BOM', data, evidence: [], warnings: [], freshness: 'fixture' } })) });
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'query_projects', args: {} }), bridge);
    expect(storeResult).toHaveBeenCalledTimes(1);
    expect(storeResult.mock.calls[0][1]).toMatchObject({ ok: true, status: 'succeeded', result: { data } });
    expect(bridge.execute).toHaveBeenCalledTimes(1);
    const reply = bridge.resolve.mock.calls[0][1];
    expect(reply).toMatchObject({ ok: true, status: 'succeeded', result: { data: { resultId: 'result_fixture', truncated: true } } });
    expect(new TextEncoder().encode(JSON.stringify(reply)).length).toBeLessThan(40 * 1024);
    expect(state.actions.size).toBe(0);
  });

  it('does not claim a large read succeeded when full-result persistence fails, or grant child history access', async () => {
    const bridge = options({ storeResult: vi.fn(async () => { throw new Error('磁盘已满'); }), execute: vi.fn(async () => ({ ok: true, text: 'X'.repeat(60000) })) });
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'query_projects', args: {} }), bridge);
    expect(bridge.resolve.mock.calls[0][1]).toMatchObject({ ok: false, status: 'failed', text: expect.stringContaining('磁盘已满') });
    await handleDshToolRequest(request('execute_costhub_readonly_tool', { toolId: 'read_evidence', args: { reference: 'message:7' } }, 'child-history'), bridge);
    expect(bridge.resolve.mock.calls[1][1]).toMatchObject({ ok: false, status: 'rejected' });
    expect(bridge.execute).toHaveBeenCalledTimes(1);
  });
  it('native child discovery and execution remain read-only before approval and failures are not unknown writes', async () => {
    const bridge = options();
    await handleDshToolRequest(request('execute_costhub_readonly_tool', { toolId: 'save_worklog', args: writeArgs }), bridge);
    await handleDshToolRequest(request('execute_costhub_readonly_tool', { toolId: 'insight_material_trend', args: {} }), bridge);
    expect(state.executeTool).not.toHaveBeenCalled();
    expect(bridge.requestApproval).not.toHaveBeenCalled();
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ ok: false, status: 'rejected' }));
    const read = options({ execute: vi.fn(async () => { throw new Error('fixture read failed'); }) });
    await handleDshToolRequest(request('execute_costhub_readonly_tool', { toolId: 'query_projects', args: {} }), read);
    expect(read.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ ok: false, status: 'failed' }));
    expect(read.markInterrupted).not.toHaveBeenCalled();
    await handleDshToolRequest(request('discover_costhub_readonly_tools', { query: '项目' }), bridge);
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ text: expect.not.stringContaining('save_worklog') }));
  });
  it('discovers only manifest tools and includes their schema', async () => {
    const bridge = options();
    await handleDshToolRequest(request('discover_costhub_tools', { query: '项目 BOM', domains: 'project' }), bridge);
    expect(state.discoverTools).toHaveBeenCalledWith('项目 BOM', 'project');
    expect(state.formatToolCatalog).toHaveBeenCalledWith([{ id: 'query_projects' }], true);
    expect(bridge.resolve).toHaveBeenCalledWith('bridge-1', expect.objectContaining({ text: expect.stringContaining('query_projects schemas=true') }));
  });

  it('scopes a material insight DSH turn to its public search tool', async () => {
    const bridge = options({ allowedToolIds: ['insight_material_trend'] });
    await handleDshToolRequest(request('discover_costhub_tools', { query: '项目' }), bridge);
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ text: expect.stringContaining('empty schemas=true') }));
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'query_projects', args: {} }, 'bridge-read'), bridge);
    expect(state.executeTool).not.toHaveBeenCalled();
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-read', expect.objectContaining({ ok: false, status: 'rejected' }));
  });

  it('routes reads through the existing executor and rejects unknown or network tools', async () => {
    const bridge = options();
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'query_projects', args: { project_type: '在研' } }), bridge);
    expect(state.executeTool).toHaveBeenCalledWith('query_projects', { project_type: '在研' }, expect.objectContaining({ confirmed: false }));
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ ok: true, status: 'succeeded' }));

    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'web_fetch', args: { url: 'https://example.invalid' } }, 'bridge-2'), bridge);
    expect(state.executeTool).toHaveBeenCalledTimes(1);
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-2', expect.objectContaining({ ok: false, status: 'rejected' }));
    const data = { projectImpactTotal: 2, source: '本机原稿', detail: '完整依据'.repeat(200) };
    const legacy = options({ execute: vi.fn(async () => ({ ok: true, text: JSON.stringify(data) })) });
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'query_projects', args: {} }, 'legacy-json'), legacy);
    expect(legacy.resolve).toHaveBeenLastCalledWith('legacy-json', expect.objectContaining({ result: expect.objectContaining({ data, evidence: [] }) }));
  });

  it('allows only the named task-directory search and delivery tools through the native bridge', async () => {
    const bridge = options();
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'search_files', args: { query: 'quote' } }), bridge);
    expect(state.executeTool).toHaveBeenCalledWith('search_files', { query: 'quote' }, expect.objectContaining({ confirmed: false }));
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ ok: true, status: 'succeeded' }));

    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'present_file', args: { path: 'quote.csv' } }, 'bridge-present'), bridge);
    expect(state.executeTool).toHaveBeenCalledWith('present_file', { path: 'quote.csv' }, expect.objectContaining({ confirmed: false }));

    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'shell', args: { command: 'whoami' } }, 'bridge-shell'), bridge);
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-shell', expect.objectContaining({ ok: false, status: 'rejected' }));
  });

  it('routes public search through CostHub cloud approval context and never creates a direct HTTP capability', async () => {
    const bridge = options();
    await handleDshToolRequest(request('execute_costhub_tool', {
      toolId: 'insight_material_trend', args: { material_name: '显示器面板' },
    }), bridge);
    expect(state.executeTool).toHaveBeenCalledWith('insight_material_trend', { material_name: '显示器面板' }, expect.objectContaining({
      actionId: expect.stringMatching(/^dsh:42:insight_material_trend:/), approvalContext: expect.objectContaining({ sourceType: 'tool_request' }),
    }));
    expect(state.setApprovalBinding).toHaveBeenCalledWith(expect.objectContaining({ sourceType: 'tool_request', sessionId: '42' }));
    expect(state.executeTool).not.toHaveBeenCalledWith('web_fetch', expect.anything(), expect.anything());
  });

  it('routes C2 through the same scoped CostHub bridge without granting direct network access', async () => {
    const bridge = options({ allowedToolIds: ['insight_material_trend', 'cloud_abstract_analysis'] });
    const args = { domain: '显示器行业', features: '{"supply_signal":"unknown"}', question: '公开供需风险' };
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'cloud_abstract_analysis', args }), bridge);
    expect(state.executeTool).toHaveBeenCalledWith('cloud_abstract_analysis', args, expect.objectContaining({
      actionId: expect.stringMatching(/^dsh:42:cloud_abstract_analysis:/),
      approvalContext: expect.objectContaining({ sourceType: 'tool_request', sessionId: '42' }),
    }));
    expect(bridge.requestApproval).not.toHaveBeenCalled();
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ ok: true, status: 'succeeded' }));
  });

  it('previews writes and performs no claim or write when approval is denied', async () => {
    const bridge = options({ requestApproval: vi.fn(async () => false) });
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'save_worklog', args: writeArgs }), bridge);
    expect(state.previewStructuredWrite).toHaveBeenCalledWith('save_worklog', writeArgs);
    expect(bridge.requestApproval).toHaveBeenCalledWith('save_worklog', '新建手账：报价复盘', expect.any(AbortSignal),expect.objectContaining({summary:'新建手账：报价复盘'}),writeArgs);
    expect(state.claimPiAction).not.toHaveBeenCalled();
    expect(state.executeTool).not.toHaveBeenCalled();
    expect(state.actions.values().next().value.status).toBe('cancelled');
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ ok: false, status: 'denied' }));
    expect(formatDshWritePreview('save_worklog', writeArgs)).toContain(JSON.stringify(writeArgs, null, 2));
  });

  it('only reopens a declined write on a new turn, then reuses the successful receipt',async()=>{
    const call=request('execute_costhub_tool',{toolId:'save_worklog',args:writeArgs});
    const denied=options({requestApproval:vi.fn(async()=>false)});
    await handleDshToolRequest(call,denied);
    await handleDshToolRequest(call,denied);
    expect(denied.requestApproval).toHaveBeenCalledTimes(1);
    const ok=options();
    await handleDshToolRequest({...call,runId:'next-turn'},ok);
    await handleDshToolRequest({...call,runId:'later-turn'},ok);
    expect(ok.requestApproval).toHaveBeenCalledTimes(1);
    expect(state.executeTool).toHaveBeenCalledTimes(1);
    expect(Array.from(state.actions.values()).map(row=>row.status)).toEqual(['cancelled','succeeded']);
  });

  it('uses attachment contents to distinguish two revisions under the same filename',async()=>{
    const file='报价.xlsx',attachment={name:file,sourceBase64:btoa('revision one')};
    vi.stubGlobal('window',{__costhub_attachment_data:[attachment]});
    try{
      const call=request('execute_costhub_tool',{toolId:'write_business_data',args:{sheet_rows:{file}}});
      const bridge=options();
      await handleDshToolRequest(call,bridge);
      await handleDshToolRequest(call,bridge);
      expect(state.executeTool).toHaveBeenCalledTimes(1);
      attachment.sourceBase64=btoa('revision two');
      await handleDshToolRequest(call,bridge);
      expect(bridge.requestApproval).toHaveBeenCalledTimes(2);
      expect(state.executeTool).toHaveBeenCalledTimes(2);
    }finally{vi.unstubAllGlobals();}
  });

  it('does not start a write if the run is cancelled while approval is returning', async () => {
    let active = true;
    const bridge = options({ requestApproval: vi.fn(async () => { active = false; return true; }), isActive: () => active });
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'save_worklog', args: writeArgs }), bridge);
    expect(state.claimPiAction).not.toHaveBeenCalled();
    expect(state.executeTool).not.toHaveBeenCalled();
    expect(state.actions.values().next().value.status).toBe('cancelled');
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ ok: false, status: 'cancelled' }));
  });

  it('executes an approved write once, records the result and audit, then returns the saved receipt on retry', async () => {
    const bridge = options();
    const writeRequest = request('execute_costhub_tool', { toolId: 'save_worklog', args: writeArgs });
    await handleDshToolRequest(writeRequest, bridge);
    const firstResponse = (bridge.resolve as any).mock.calls[0][1];
    expect(state.executeTool).toHaveBeenCalledTimes(1);
    expect(state.executeTool).toHaveBeenCalledWith('save_worklog', writeArgs, expect.objectContaining({
      confirmed: true, previewToken: 'preview-17', actionId: expect.stringMatching(/^dsh:42:save_worklog:/),
    }));
    expect(state.logWriteAudit).toHaveBeenCalledOnce();
    expect(firstResponse).toMatchObject({ ok: true, status: 'succeeded', result: { data: { id: 17 } }, evidence: [{ id: 17 }] });
    expect(state.actions.values().next().value.status).toBe('succeeded');

    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'save_worklog', args: writeArgs }, 'bridge-retry'), bridge);
    expect(state.executeTool).toHaveBeenCalledTimes(1);
    expect(bridge.requestApproval).toHaveBeenCalledTimes(1);
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-retry', firstResponse);
  });

  it('blocks an inactive run and marks an interrupted write outcome unknown without replay', async () => {
    const inactive = options({ isActive: () => false });
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'query_projects', args: {} }), inactive);
    expect(state.executeTool).not.toHaveBeenCalled();

    const interrupted = options({ execute: vi.fn(async () => ({ ok: false, text: 'fixture write result uncertain' })) });
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'save_worklog', args: writeArgs }), interrupted);
    expect(interrupted.markInterrupted).toHaveBeenCalledOnce();
    expect(state.actions.values().next().value.status).toBe('unknown');
    expect(interrupted.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ ok: false, status: 'unknown' }));
  });

  it('bounds large tool replies without turning a completed write into a read success or replay', async () => {
    const largeRead = options({ execute: vi.fn(async () => ({ ok: true, text: 'R'.repeat(50_000), result: { ok: true, summary: 'large', data: { rows: Array(300).fill('large row') }, evidence: [], warnings: [], freshness: 'fixture' } })) });
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'query_projects', args: {} }), largeRead);
    const readReply = (largeRead.resolve as any).mock.calls[0][1];
    expect(readReply).toMatchObject({ ok: false, status: 'too_large', result: null });
    expect(new TextEncoder().encode(JSON.stringify(readReply)).length).toBeLessThan(40 * 1024);

    const largeWrite = options({ execute: vi.fn(async (_id: string, _args: any, executeOptions: any) => ({
      ok: true, text: 'W'.repeat(50_000), result: { ok: true, summary: 'saved', data: { writeStatus: 'succeeded', actionId: executeOptions.actionId, id: 19, full: 'W'.repeat(50_000) }, evidence: [], warnings: [], freshness: 'fixture' },
    })) });
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'save_worklog', args: writeArgs }), largeWrite);
    const writeReply = (largeWrite.resolve as any).mock.calls[0][1];
    expect(writeReply).toMatchObject({ ok: true, status: 'succeeded', result: { data: { writeStatus: 'succeeded', id: 19 } } });
    expect(state.actions.values().next().value.status).toBe('succeeded');
    expect(new TextEncoder().encode(JSON.stringify(writeReply)).length).toBeLessThan(40 * 1024);
  });

  it('times out delayed approval and ignores a late approval', async () => {
    vi.useFakeTimers();
    let approve!: (value: boolean) => void;
    let reachedApproval!: () => void;
    const approvalStarted = new Promise<void>(resolve => { reachedApproval = resolve; });
    const approval = new Promise<boolean>(resolve => { approve = resolve; });
    const bridge = options({
      timeoutMs: DSH_TOOL_TIMEOUT_MS,
      requestApproval: vi.fn(() => { reachedApproval(); return approval; }),
    });
    const pending = handleDshToolRequest(request('execute_costhub_tool', { toolId: 'save_worklog', args: writeArgs }), bridge);
    await approvalStarted;
    await vi.advanceTimersByTimeAsync(DSH_TOOL_TIMEOUT_MS);
    await pending;
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ ok: false, status: 'timeout' }));
    approve(true);
    await Promise.resolve();
    expect(state.executeTool).not.toHaveBeenCalled();
    expect(state.claimPiAction).not.toHaveBeenCalled();
    expect((bridge.resolve as any).mock.calls.every(([, result]: any[]) => result.ok !== true || result.status === 'succeeded')).toBe(true);
  });

  it.each(['save_part', 'write_business_data'])('keeps %s open for a human after the ordinary tool timeout', async toolId => {
    vi.useFakeTimers();
    let approve!: (value: boolean) => void;
    const bridge = options({ requestApproval: vi.fn(() => new Promise<boolean>(resolve => { approve = resolve; })) });
    const pending = handleDshToolRequest(request('execute_costhub_tool', { toolId, args: { action: 'update' } }), bridge);
    await vi.waitFor(() => expect(bridge.requestApproval).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(DSH_TOOL_TIMEOUT_MS + 5000);
    expect(bridge.resolve).not.toHaveBeenCalled();
    expect(state.claimPiAction).not.toHaveBeenCalled();
    approve(true);
    await pending;
    expect(state.executeTool).toHaveBeenCalledOnce();
    expect(bridge.resolve).toHaveBeenCalledWith('bridge-1', expect.objectContaining({ ok: true, status: 'succeeded' }));
  });

  it('aborts the executor on run cancellation and never returns success', async () => {
    const controller = new AbortController();
    let reachedExecutor!: () => void;
    const executorStarted = new Promise<void>(resolve => { reachedExecutor = resolve; });
    let executorSignal: AbortSignal | undefined;
    const bridge = options({
      signal: controller.signal,
      execute: vi.fn((_id: string, _args: any, executeOptions: any) => new Promise(resolve => {
        executorSignal = executeOptions.signal;
        reachedExecutor();
        executeOptions.signal.addEventListener('abort', () => resolve({ ok: false, failureKind: 'cancelled', text: 'cancelled' }), { once: true });
      })),
    });
    const pending = handleDshToolRequest(request('execute_costhub_tool', { toolId: 'query_projects', args: {} }), bridge);
    await executorStarted;
    controller.abort();
    await pending;
    expect(executorSignal?.aborted).toBe(true);
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ ok: false, status: 'cancelled' }));
  });

  it('times out an executing write, sends cancellation, and records an unknown outcome', async () => {
    vi.useFakeTimers();
    let started!: () => void;
    const executorStarted = new Promise<void>(resolve => { started = resolve; });
    let executorSignal: AbortSignal | undefined;
    const bridge = options({
      timeoutMs: DSH_TOOL_TIMEOUT_MS,
      execute: vi.fn((_id: string, _args: any, executeOptions: any) => new Promise(resolve => {
        executorSignal = executeOptions.signal;
        started();
        executeOptions.signal.addEventListener('abort', () => resolve({ ok: false, failureKind: 'unknown', text: 'fixture write interrupted' }), { once: true });
      })),
    });
    const pending = handleDshToolRequest(request('execute_costhub_tool', { toolId: 'save_worklog', args: writeArgs }), bridge);
    await executorStarted;
    await vi.advanceTimersByTimeAsync(DSH_TOOL_TIMEOUT_MS);
    await pending;
    expect(executorSignal?.aborted).toBe(true);
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ ok: false, status: 'unknown' }));
    expect(state.actions.values().next().value.status).toBe('unknown');
  });

  it('maps executor errors to a failed state, never a successful receipt', async () => {
    const bridge = options({ execute: vi.fn(async () => ({ ok: false, failureKind: 'failed', text: 'fixture database failure' })) });
    await handleDshToolRequest(request('execute_costhub_tool', { toolId: 'query_projects', args: {} }), bridge);
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1', expect.objectContaining({ ok: false, status: 'failed' }));
  });

  it('lets isolated scripts finish within their requested runtime budget and still cancels at that boundary', async () => {
    vi.useFakeTimers();
    const bridge=options({execute:vi.fn((_id:string,_args:any,opts:any)=>new Promise(resolve=>opts.signal.addEventListener('abort',()=>resolve({ok:false,text:'cancelled'}),{once:true})))});
    const pending=handleDshToolRequest(request('execute_costhub_tool',{toolId:'python',args:{code:'work()',timeout:90}}),bridge);
    await vi.advanceTimersByTimeAsync(DSH_TOOL_TIMEOUT_MS);
    expect(bridge.resolve).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(35_000);await pending;
    expect(bridge.resolve).toHaveBeenLastCalledWith('bridge-1',expect.objectContaining({ok:false,status:'timeout'}));
  });
});
