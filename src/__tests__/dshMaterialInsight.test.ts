import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  receipt: undefined as undefined | ((value: unknown) => void),
  skipTool: false,
  cloudBeforeSearch: false,
  cloudAfterSearch: false,
  cloudRawMaterial: false,
  cloudTwice: false,
  moreSearches: false,
  sufficient: true,
  lowConfidence: false,
  receipts: [] as any[],
  search: vi.fn(async () => ({
    query: '液晶面板 公开价格趋势', sourceQuality: '1 条直接相关来源', direct: true,
    results: [{ title: '面板公开行情', url: 'https://example.com/panel', snippet: '液晶面板价格变化', publishedDate: new Date().toISOString().slice(0, 10) }],
  })),
}));

vi.mock('../ai/materialInsightWrite',()=>({prepareMaterialInsightSave:vi.fn(async (material,category,research)=>({review_id:'00000000-0000-4000-8000-000000000014',material,category,summary:research.summary,save:'待审核保存完整洞察'}))}));
vi.mock('../db', () => ({ getSetting: vi.fn(async (key: string) => key === 'local_ai_base_url' ? 'http://127.0.0.1:8080' : key === 'local_ai_model' ? 'qwen-local' : '') }));
vi.mock('../localBackend', () => ({ getLocalBackend: vi.fn(async () => 'llama.cpp'), loadModelOptions: vi.fn(async () => ({ maxTokens: 0, reasoningEffort: 'medium' })) }));
vi.mock('../trendService', () => ({ searchApprovedPublicMaterial: state.search, PUBLIC_TREND_QUESTION: '公开价格趋势' }));
vi.mock('../aiTools', () => ({ executeTool: vi.fn(async () => ({ ok: true, text: '云端抽象建议（未核验）：补充直接报价' })) }));
vi.mock('../ai/dshToolBridge', () => ({
  handleDshToolRequest: vi.fn(async (request: any, options: any) => {
    expect(options.allowedToolIds).toEqual(['insight_material_trend', 'cloud_abstract_analysis']);
    const response = await options.execute(request.args.toolId, request.args.args, { signal: options.signal });
    await options.resolve(request.requestId, response);
  }),
}));
vi.mock('../ai/dshRuntime', () => ({
  cancelDshRuntime: vi.fn(async () => true),
  resolveDshTool: vi.fn(async (_id: string, response: unknown) => { state.receipt?.(response); return true; }),
  runDshRuntimeTurn: vi.fn(async (request: any, onEvent: (event: any) => void) => {
    const call = async (toolId: string, args: Record<string, unknown>, requestId: string) => {
      const receipt = new Promise(resolve => { state.receipt = resolve; });
      onEvent({ type: 'tool_request', runId: request.runId, sessionId: request.sessionId,
        requestId, toolId: 'execute_costhub_tool', args: { toolId, args } });
      const result = await receipt;
      state.receipts.push(result);
      return result;
    };
    onEvent({ type: 'thought', runId: request.runId, sessionId: request.sessionId, text: '核对公开证据' });
    const cloudArgs = { domain: '显示器行业', features: '{"supply_signal":"unknown"}', question: '公开供需风险' };
    if (state.cloudBeforeSearch) await call('cloud_abstract_analysis', cloudArgs, 'dsh:cloud-before');
    if (!state.skipTool) {
      await call('insight_material_trend', { material_name: '液晶面板', category: '硬件类', search_question: '公开价格趋势' }, 'dsh:fixture');
      if (state.moreSearches) {
        for (const [index, search_question] of ['近期供需', '公开产能', '公开产能', '第四个问题', '第五个问题', '第六个问题', '第七个问题'].entries()) {
          await call('insight_material_trend', { material_name: '液晶面板', category: '硬件类', search_question }, `dsh:search-${index}`);
        }
        await call('insight_material_trend', { material_name: '其他物料', category: '硬件类', search_question: '公开价格趋势' }, 'dsh:other-material');
      }
    }
    if (state.cloudAfterSearch) {
      if (state.cloudRawMaterial) await call('cloud_abstract_analysis', { ...cloudArgs, domain: '液晶面板' }, 'dsh:cloud-raw');
      await call('cloud_abstract_analysis', cloudArgs, 'dsh:cloud-after');
      if (state.cloudTwice) await call('cloud_abstract_analysis', cloudArgs, 'dsh:cloud-twice');
    }
    return { outcome: 'completed', elapsedMs: 1, text: JSON.stringify({
      trend_direction: '上涨', confidence_level: state.lowConfidence ? '低' : '中', magnitude_min: 9, magnitude_max: 12, magnitude_reference: '模型估计',
      summary: '公开来源显示面板价格变化', suggested_action: '继续观察',
      info_sufficiency: { sufficient: state.sufficient, missing_dimensions: state.sufficient ? [] : ['来源一致性'], reason: state.sufficient ? '直接且近期的公开来源' : '公开来源观点冲突' },
    }) };
  }),
}));

import { runDshInsightText, runDshMaterialInsight } from '../ai/dshMaterialInsight';
import { runDshRuntimeTurn } from '../ai/dshRuntime';
import { executeTool } from '../aiTools';
import { executeAiPanelDshBusinessTool } from '../components/ai/dshBusinessExecutor';
import { getLocalBackend, loadModelOptions } from '../localBackend';

beforeEach(() => { state.receipt = undefined; state.skipTool = false; state.cloudBeforeSearch = false; state.cloudAfterSearch = false; state.cloudRawMaterial = false; state.cloudTwice = false; state.moreSearches = false; state.receipts = []; state.sufficient = true; state.lowConfidence = false; state.search.mockReset().mockImplementation(async () => ({
    query: '液晶面板 公开价格趋势', sourceQuality: '1 条直接相关来源', direct: true,
    results: [{ title: '面板公开行情', url: 'https://example.com/panel', snippet: '液晶面板价格变化', publishedDate: new Date().toISOString().slice(0, 10) }],
  })); vi.mocked(runDshRuntimeTurn).mockClear(); vi.mocked(executeTool).mockClear(); });

it('两处结构化研判保留原生模型失败原因，不冒充洞察结论', async () => {
  const failure = { outcome: 'failed' as const, text: '', elapsedMs: 1, errorMessage: '服务上下文不足：fixture' };
  vi.mocked(runDshRuntimeTurn).mockResolvedValueOnce(failure);
  await expect(runDshInsightText('只按证据回答', '你好')).rejects.toThrow(failure.errorMessage);
  vi.mocked(runDshRuntimeTurn).mockResolvedValueOnce(failure);
  await expect(runDshMaterialInsight('液晶面板', '硬件类', '公开价格趋势')).rejects.toThrow(failure.errorMessage);
});

it('自定义本地 API 仍走 DSH 研究循环，传递该接口模型的上下文配置', async () => {
  vi.mocked(getLocalBackend).mockResolvedValueOnce('openai-compatible');
  vi.mocked(loadModelOptions).mockResolvedValueOnce({ maxTokens: 0, contextWindow: 32768 });
  await runDshMaterialInsight('液晶面板', '显示器', '近期价格趋势');
  expect(runDshRuntimeTurn).toHaveBeenCalledWith(expect.objectContaining({ localApi: { contextWindow: 32768 } }), expect.any(Function));
  expect(loadModelOptions).toHaveBeenCalledWith('openai-compatible', 'http://127.0.0.1:8080', 'qwen-local');
});

it('collects up to six approved distinct searches, deduplicates evidence and blocks repeats or changed materials', async () => {
  state.moreSearches = true;
  state.search.mockResolvedValueOnce({ query: '液晶面板 公开价格趋势', sourceQuality: '缺日期', direct: true,
    results: [{ title: '直接来源', url: 'https://example.com/panel', snippet: '液晶面板', publishedDate: '' }] });
  state.search.mockResolvedValueOnce({ query: '液晶面板 近期供需', sourceQuality: '近期直接来源', direct: true,
    results: [{ title: '直接来源', url: 'https://example.com/panel#date', snippet: '液晶面板', publishedDate: new Date().toISOString().slice(0, 10) }] });
  state.search.mockResolvedValueOnce({ query: '液晶面板 公开产能', sourceQuality: '产能', direct: true,
    results: [{ title: '产能来源', url: 'https://example.com/capacity', snippet: '液晶面板', publishedDate: '' }] });
  const result = await runDshMaterialInsight('液晶面板', '硬件类', '公开价格趋势');
  expect(state.search).toHaveBeenCalledTimes(6);
  expect((state.search.mock.calls as unknown[][]).map(args => args[2])).toEqual(['公开价格趋势', '近期供需', '公开产能', '第四个问题', '第五个问题', '第六个问题']);
  expect(result.searchRounds).toBe(6);
  expect(result.allSources).toHaveLength(2);
  expect(result.infoSufficiency?.sufficient).toBe(true);
  expect(state.receipts.slice(-2).every(reply => reply.ok === false)).toBe(true);
});

it('lets a DSH local turn request one approved public search and returns only observed sources', async () => {
  const result = await runDshMaterialInsight('液晶面板', '硬件类', '公开价格趋势');
  expect(state.search).toHaveBeenCalledTimes(1);
  expect(result.source).toBe('dsh-local-search');
  expect(result.allSources.map(source => source.url)).toEqual(['https://example.com/panel']);
  expect(result.trend_direction).toBe('上涨');
  expect(result.magnitude_min).toBeNull();
  expect(result.magnitude_max).toBeNull();
  expect(result.infoSufficiency?.sufficient).toBe(true);
  expect(vi.mocked(runDshRuntimeTurn).mock.calls[0][0]).toEqual(expect.objectContaining({ model: 'qwen-local', baseUrl: 'http://127.0.0.1:8080' }));
});

it('does not borrow a recent background date to upgrade an undated direct source on the same URL', async () => {
  state.moreSearches = true;
  state.search.mockResolvedValueOnce({ query: '液晶面板 公开价格趋势', sourceQuality: '直接但缺日期', direct: true,
    results: [{ title: '直接来源', url: 'https://example.com/panel', snippet: '液晶面板', publishedDate: '' }] });
  const background = { query: '液晶面板 近期供需', sourceQuality: '通用名背景', direct: false,
    results: [{ title: '背景', url: 'https://example.com/panel', snippet: '面板', weak: true, publishedDate: new Date().toISOString().slice(0, 10) }] };
  state.search.mockResolvedValue(background);
  state.search.mockResolvedValueOnce({ query: '液晶面板 公开价格趋势', sourceQuality: '直接但缺日期', direct: true,
    results: [{ title: '直接来源', url: 'https://example.com/panel', snippet: '液晶面板', publishedDate: '' }] });
  const result = await runDshMaterialInsight('液晶面板', '硬件类', '公开价格趋势');
  expect(result.allSources).toHaveLength(1);
  expect(result.allSources[0].publishedDate).toBe('');
  expect(result.confidence_level).toBe('低');
  expect(result.infoSufficiency?.sufficient).toBe(false);
});

it('performs an approved search when the model prematurely skips research', async () => {
  state.skipTool = true;
  const result = await runDshMaterialInsight('液晶面板', '硬件类', '公开价格趋势');
  expect(state.search).toHaveBeenCalledTimes(1);
  expect(result.allSources).toHaveLength(1);
  expect(runDshRuntimeTurn).toHaveBeenCalledTimes(2);
});

it('does not treat a generic approved search as evidence for the exact material', async () => {
  state.search.mockResolvedValue({
    query: '液晶面板 公开价格趋势', sourceQuality: '只检索了通用名', direct: false,
    results: [{ title: '面板公开行情', url: 'https://example.com/panel', snippet: '面板资料', publishedDate: '' }],
  });
  const result = await runDshMaterialInsight('液晶面板', '硬件类', '公开价格趋势');
  expect(result.trend_direction).toBe('信号不明确');
  expect(result.confidence_level).toBe('低');
  expect(result.directEvidence).toBe(false);
  expect(result.summary).toContain('不能证明原物料规格');
});

it('does not infer a current price direction from an undated search result', async () => {
  state.search.mockResolvedValue({
    query: '液晶面板 公开价格趋势', sourceQuality: '日期未知', direct: true,
    results: [{ title: '面板公开行情', url: 'https://example.com/panel', snippet: '面板资料', publishedDate: '' }],
  });
  const result = await runDshMaterialInsight('液晶面板', '硬件类', '公开价格趋势');
  expect(result.trend_direction).toBe('信号不明确');
  expect(result.confidence_level).toBe('低');
  expect(result.summary).toContain('时效限制');
  expect(result.infoSufficiency?.sufficient).toBe(false);
});

it('requires an explicit local sufficiency assessment before treating a trend as supported', async () => {
  state.sufficient = false;
  vi.mocked(runDshRuntimeTurn).mockImplementationOnce(async (request: any, onEvent: (event: any) => void) => {
    const receipt = new Promise(resolve => { state.receipt = resolve; });
    onEvent({ type: 'tool_request', runId: request.runId, sessionId: request.sessionId,
      requestId: 'dsh:fixture', toolId: 'execute_costhub_tool',
      args: { toolId: 'insight_material_trend', args: { material_name: '液晶面板', category: '硬件类', search_question: '公开价格趋势' } } });
    await receipt;
    return { outcome: 'completed', elapsedMs: 1, text: JSON.stringify({ trend_direction: '上涨', confidence_level: '高', summary: '资料互相矛盾',
      info_sufficiency: { sufficient: false, missing_dimensions: ['来源一致性'], reason: '公开来源观点冲突' } }) };
  });
  const result = await runDshMaterialInsight('液晶面板', '硬件类', '公开价格趋势');
  expect(result.trend_direction).toBe('信号不明确');
  expect(result.confidence_level).toBe('低');
  expect(result.infoSufficiency).toEqual({ sufficient: false, missing_dimensions: ['来源一致性'], reason: '公开来源观点冲突' });
});

it('allows one sanitized C2 consultation only after public search, without using it as price evidence', async () => {
  state.cloudBeforeSearch = true;
  state.cloudAfterSearch = true;
  state.cloudRawMaterial = true;
  state.cloudTwice = true;
  const result = await runDshMaterialInsight('液晶面板', '硬件类', '公开价格趋势');
  expect(state.search).toHaveBeenCalledTimes(1);
  expect(executeTool).toHaveBeenCalledTimes(1);
  expect(executeTool).toHaveBeenCalledWith('cloud_abstract_analysis', expect.objectContaining({ domain: '显示器行业' }), expect.objectContaining({ networkTrace: undefined }));
  expect(result.magnitude_min).toBeNull();
  expect(result.infoSufficiency?.sufficient).toBe(true);
  expect(result.summary).toContain('C2 脱敏抽象建议');
});


it('continues after a low-confidence conclusion, stops after two unchanged searches and keeps confidence low', async () => {
  state.lowConfidence = true;
  const result = await runDshMaterialInsight('液晶面板', '硬件类', '公开价格趋势');
  expect(state.search).toHaveBeenCalledTimes(3);
  expect(result.confidence_level).toBe('低');
  expect(result.summary).toContain('连续两次检索未增加证据');
  expect(new Set((state.search.mock.calls as unknown[][]).map(args => args[2])).size).toBe(3);
});

it('stops immediately when the actual request cannot be finalized in the audit log', async () => {
  state.search.mockRejectedValueOnce(new Error('EGRESS_AUDIT_FINALIZE_UNKNOWN'));
  await expect(runDshMaterialInsight('液晶面板', '硬件类', '公开价格趋势')).rejects.toThrow('EGRESS_AUDIT_FINALIZE_UNKNOWN');
  expect(state.search).toHaveBeenCalledTimes(1);
});

it('does not send any search after cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(runDshMaterialInsight('液晶面板', '硬件类', '公开价格趋势', undefined, undefined, { signal: controller.signal })).rejects.toThrow('已取消');
  expect(state.search).not.toHaveBeenCalled();
});


it('keeps researching until the budget expires when each search adds sources but the local model remains uncertain', async () => {
  state.sufficient = false;
  let index = 0;
  state.search.mockImplementation(async () => ({ query: '液晶面板 公开资料', sourceQuality: '近期直接来源', direct: true,
    results: [{ title: '直接来源', url: `https://example.com/${++index}`, snippet: '液晶面板', publishedDate: new Date().toISOString().slice(0, 10) }] }));
  const result = await runDshMaterialInsight('液晶面板', '硬件类', '公开价格趋势');
  expect(state.search).toHaveBeenCalledTimes(6);
  expect(result.allSources).toHaveLength(6);
  expect(result.confidence_level).toBe('低');
  expect(result.summary).toContain('已达到 6 次公开检索上限');
});

it('uses the same research loop from the sidebar and binds every search to the parent run', async () => {
  state.lowConfidence = true;
  const progress = { onProgress: vi.fn(), onThought: vi.fn() };
  const result = await executeAiPanelDshBusinessTool('insight_material_trend', { material_name: '液晶面板', category: '硬件类', search_question: '公开价格趋势' }, { approvalContext: { runId: 'parent-run', sessionId: 'parent-session' } }, progress);
  expect(result.ok).toBe(true);
  expect(state.search).toHaveBeenCalledTimes(3);
  expect(JSON.parse(result.text)).toMatchObject({ confidence: '低', searchRounds: 3 });
  expect(progress.onThought).toHaveBeenCalledWith('核对公开证据');
  expect(progress.onProgress).toHaveBeenCalledWith(expect.stringContaining('自动补充'));
  for (const args of state.search.mock.calls as unknown[][]) expect(args[3]).toMatchObject({ runId: 'parent-run', sessionId: 'parent-session' });
});
