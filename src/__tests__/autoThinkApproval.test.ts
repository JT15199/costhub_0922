import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  agentSearchLoop: vi.fn(),
  waitForCloudApproval: vi.fn(async () => undefined),
  runThinkLoop: vi.fn(),
}));

vi.mock('../db', () => ({
  getProjects: vi.fn(async () => []),
  getProjectBOMs: vi.fn(async () => []),
  getSetting: vi.fn(async (key: string, fallback?: string) => key === 'local_ai_model' ? 'test-model' : (fallback ?? '')),
  setSetting: vi.fn(),
  getInsights: vi.fn(async () => []),
}));
vi.mock('../db/advisor', () => ({
  getAdvisorInsights: vi.fn(async () => []),
  materialKey: vi.fn(() => 'material-key'),
  getRecentBridgeLog: vi.fn(async () => null),
  saveBridgeLog: vi.fn(),
}));
vi.mock('../db/think', () => ({ getThinkLogs: vi.fn(async () => []), saveThinkLog: vi.fn(async () => 42) }));
vi.mock('../db/goals', () => ({ getActiveGoals: vi.fn(async () => []), appendGoalProgress: vi.fn() }));
vi.mock('../db/memory', () => ({ setMemory: vi.fn() }));
vi.mock('../ai/contracts', () => ({ bomExtendedCostStrict: vi.fn(() => null) }));
vi.mock('../cloudConfirm', () => ({ waitForCloudApproval: mocks.waitForCloudApproval }));
vi.mock('../dailyBrief', () => ({ hashString: vi.fn(() => 'overview-hash') }));
vi.mock('../aiTools', () => ({ listTools: vi.fn(() => []), executeTool: vi.fn() }));
vi.mock('../aiRouter', () => ({ decideCloudRoute: vi.fn(() => ({ reason: 'public market query' })) }));
vi.mock('../thinkEngine', () => ({
  buildThinkSystemPrompt: vi.fn(() => 'system'),
  cleanProtocolText: (text: string) => text,
  runThinkLoop: mocks.runThinkLoop,
}));
vi.mock('../trendService', () => ({
  agentSearchLoop: mocks.agentSearchLoop,
  PUBLIC_TREND_QUESTION: '默认公开问题',
}));
vi.mock('../verifyConclusion', () => ({ verifyConclusionNumbers: vi.fn(() => ({ unverified: [] })) }));

import { runAutoThink } from '../autoThink';
import { saveThinkLog } from '../db/think';
import { setMemory } from '../db/memory';

it('AutoThink 只经实际搜索入口审批，拒绝时不重试同一云端请求', async () => {
  const call = { material_name: '铜', category: '原材料', question: '铜库存与价格趋势' };
  mocks.waitForCloudApproval.mockResolvedValue(undefined);
  mocks.agentSearchLoop.mockRejectedValue(Object.assign(new Error('用户拒绝'), { name: 'CloudApprovalError' }));
  mocks.runThinkLoop.mockImplementation(async (options: any) => {
    if (!options.approveCloud || await options.approveCloud(call)) {
      try { await options.runCloud(call); } catch { /* thinkEngine records the failed cloud result */ }
    }
    return { finalText: '未采用未获批准的云端内容。', rounds: 1, clouds: [{ call, ok: false }] };
  });

  await runAutoThink({ force: true });

  expect(mocks.waitForCloudApproval).not.toHaveBeenCalled();
  expect(mocks.agentSearchLoop).toHaveBeenCalledTimes(1);
  const args = mocks.agentSearchLoop.mock.calls[0];
  expect(args[5]).toMatchObject({ sourceType: 'background_task', runId: 'auto-think:42', messageId: 'auto-think:42' });
  expect(args[5].requestId).toMatch(/^[0-9a-f-]{36}$/i);
  expect(args[6]).toBe(call.question);
});

it('前台对话打断后台分析时不保存部分结论', async () => {
  const controller = new AbortController();
  vi.mocked(saveThinkLog).mockClear();
  vi.mocked(setMemory).mockClear();
  mocks.runThinkLoop.mockImplementationOnce(async () => {
    controller.abort();
    return { finalText: '部分结论', rounds: 1, clouds: [] };
  });
  expect(await runAutoThink({ force: true, signal: controller.signal })).toBeNull();
  expect(vi.mocked(saveThinkLog).mock.calls.at(-1)?.[0]).toMatchObject({ status: 'error', conclusion: '后台分析已停止，未生成结论。' });
  expect(setMemory).not.toHaveBeenCalled();
});
