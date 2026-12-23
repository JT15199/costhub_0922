import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  sha256: async (text: string) => (await import('node:crypto')).createHash('sha256').update(text).digest('hex'),
  // ⚠️ 2026-09-21：`cloud_auto_approve_clean` 从一开始就显式返回 '0'（=每次都要我确认），
  // 否则这个文件里的"要出卡"用例会被新的默认自动放行策略吞掉。自动放行的默认行为由专门用例覆盖。
  getSetting: vi.fn(async (key: string) => (key === 'cloud_auto_approve_clean' ? '0' : 'auto')),
  setSetting: vi.fn(async () => undefined),
}));
const grantCalls = vi.hoisted(() => ({ calls: [] as any[] }));
vi.mock('../db/ai', () => ({
  approvalPayloadHash: vi.fn(async () => 'hash'),
  getValidApprovalGrant: vi.fn(async (input: any) => {
    const grant = grantCalls.calls.find(row => row.material === input.material && row.category === input.category && row.question === input.question
      && row.payload_hash === input.payloadHash && row.scopeLevel === input.scopeLevel && row.requestUrl === input.requestUrl
      && (!input.grantClass || row.grantClass === input.grantClass));
    return grant ? { id: grant.id, payload_hash: grant.payload_hash, expires_at: grant.expires_at } : null;
  }),
  createApprovalGrant: vi.fn(async (input: any) => {
    const grant = { ...input, id: grantCalls.calls.length + 1, payload_hash: input.payloadHash || 'hash', expires_at: '2099-01-01 00:00:00' };
    grantCalls.calls.push(grant);
    return grant;
  }),
}));

import { clearAllPending, applySuggestedQuery, approvePending, getPendingConfirms, isCleanAutoApproveEnabled, isTopicApproved, markTopicApproved, requestCloudConfirm, switchPendingToPublicModel, waitForC2Approval, waitForCloudApproval } from '../cloudConfirm';
import { getSetting } from '../db';
import { getValidApprovalGrant } from '../db/ai';

describe('云端确认队列', () => {
  beforeEach(() => {
    clearAllPending();
    grantCalls.calls.length = 0;
    vi.mocked(getSetting).mockImplementation(async (key: string) => (key === 'cloud_auto_approve_clean' ? '0' : 'auto'));
  });

  it('纯本地模式不会进入云端确认队列', async () => {
    vi.mocked(getSetting).mockResolvedValue('local_only');
    expect(await requestCloudConfirm({ material: '适配器', category: '电源类' })).toBe(false);
    expect(getPendingConfirms()).toHaveLength(0);
  });

  it('没有入队时明确说明未生成审批卡', async () => {
    vi.mocked(getSetting).mockResolvedValue('local_only');
    await expect(waitForCloudApproval({ material: '适配器', category: '电源类' })).rejects.toMatchObject({
      name: 'CloudApprovalUnavailableError',
      message: expect.stringContaining('未生成待审批卡'),
    });
  });

  it('自动模式下同一物料和品类只保留一条待确认项', async () => {
    expect(await requestCloudConfirm({ material: '适配器', category: '电源类' })).toBe(false);
    expect(await requestCloudConfirm({ material: '适配器', category: '电源类' })).toBe(false);
    expect(getPendingConfirms()).toHaveLength(1);
  });

  it('数据库授权失效后清理旧会话票并重新进入待确认', async () => {
    vi.mocked(getValidApprovalGrant)
      .mockResolvedValueOnce({ id: 7, payload_hash: 'hash', expires_at: '2099-01-01 00:00:00' } as any)
      .mockResolvedValueOnce(null);
    const payload = { material: '适配器', category: '电源类', question: '公开行情' };
    expect(await requestCloudConfirm(payload)).toBe(true);
    expect(await requestCloudConfirm(payload)).toBe(false);
    expect(getPendingConfirms()).toHaveLength(1);
  });

  it('does not merge same content from different request ids', async () => {
    const base = { material: '适配器', category: '电源类', question: '公开行情', requestId: 'request-a', sessionId: 'session-a', runId: 'run-a' };
    await requestCloudConfirm(base);
    await requestCloudConfirm({ ...base, requestId: 'request-b', sessionId: 'session-b', runId: 'run-b' });
    expect(getPendingConfirms().map(item => item.requestId)).toEqual(['request-a', 'request-b']);
  });

  it('后台重启后的同一精确请求复用审批卡，并由新 run 的等待者接续', async () => {
    const target = new EventTarget();
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    Object.assign(target, { localStorage: storage });
    vi.stubGlobal('window', target);
    let restarted: typeof import('../cloudConfirm') | undefined;
    const oldRun = {
      sourceType: 'background_task' as const, material: '铜', category: '原材料', question: '公开价格趋势',
      requestUrl: 'https://api.tavily.com/search', runId: 'auto-old-run', messageId: 'auto-old-message', requestId: 'auto-old-request',
    };
    try {
      expect(await requestCloudConfirm(oldRun)).toBe(false);
      const original = getPendingConfirms()[0];
      expect(original.runId).toBe('auto-old-run');
      expect(JSON.parse(values.get('costhub-pending-approvals-v1') || '[]')).toHaveLength(1);

      vi.resetModules();
      restarted = await import('../cloudConfirm');
      expect(restarted.getPendingConfirms()).toHaveLength(1);
      expect(await restarted.requestCloudConfirm({ ...oldRun, question: '公开供需变化', runId: 'auto-new-run', requestId: 'different-payload' })).toBe(false);

      const newWait = restarted.waitForCloudApproval({ ...oldRun, runId: 'auto-new-run', messageId: 'auto-new-message', requestId: 'auto-new-request' });
      const result = newWait.then(value => {
        expect(value).toMatchObject({ reviewed: true, runId: 'auto-new-run', requestId: 'auto-new-request' });
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(restarted.getPendingConfirms()).toHaveLength(2);
      expect(restarted.getPendingConfirms().find(item => item.question === oldRun.question)?.id).toBe(original.id);

      expect((await restarted.approvePending(original.id)).ok).toBe(true);
      await result;
      expect(restarted.getPendingConfirms().map(item => item.question)).toEqual(['公开供需变化']);

      const nextRun = await restarted.waitForCloudApproval({ ...oldRun, runId: 'auto-after-approval', requestId: 'auto-after-request' });
      expect(nextRun).toMatchObject({ reviewed: true, runId: 'auto-after-approval', requestId: 'auto-after-request' });
      expect(restarted.getPendingConfirms()).toHaveLength(1);
    } finally {
      restarted?.clearAllPending();
      clearAllPending();
      storage.removeItem('costhub-pending-approvals-v1');
      vi.unstubAllGlobals();
    }
  });

  it('命中敏感规则时不静默丢弃，而是生成可读的审批卡（标出规则、命中文字与替代方案）', async () => {
    expect(await requestCloudConfirm({ material: 'M270 驱动板', category: '显示器', question: '成本 ¥128 是否偏高' })).toBe(false);
    const items = getPendingConfirms();
    expect(items).toHaveLength(1);
    expect(items[0].riskLevel).toBe('hard');
    expect(items[0].riskItems?.some(risk => risk.level === 'hard')).toBe(true);
    expect(items[0].riskVerdict).toContain('不可外发');
    expect(items[0].suggestedQuery?.material).toBeTruthy();
    expect(items[0].localAudit?.status).toBe('blocked');
  });

  it('硬命中不允许直接批准；采用建议通用名后可以正常批准', async () => {
    await requestCloudConfirm({ material: 'M270 驱动板', category: '显示器', question: '成本 ¥128 是否偏高' });
    const blocked = getPendingConfirms()[0];
    const denied = await approvePending(blocked.id);
    expect(denied.ok).toBe(false);
    expect(denied.reason).toContain('建议通用名');

    const applied = await applySuggestedQuery(blocked.id);
    expect(applied.ok).toBe(true);
    const revised = getPendingConfirms()[0];
    expect(revised.riskLevel).not.toBe('hard');
    expect(revised.gatewayAcceptable).not.toBe(false);
    const approved = await approvePending(revised.id);
    expect(approved.ok).toBe(true);
    expect(getPendingConfirms()).toHaveLength(0);
  });

  it('硬命中即使调用强制批准也不能签发授权', async () => {
    grantCalls.calls.length = 0;
    await requestCloudConfirm({ material: 'M270 驱动板', category: '显示器', question: '成本 ¥128 是否偏高' });
    const item = getPendingConfirms()[0];
    const denied = await approvePending(item.id, { force: true });
    expect(denied).toMatchObject({ ok: false });
    expect(denied.reason).toContain('建议通用名');
    expect(grantCalls.calls).toHaveLength(0);
    expect(getPendingConfirms()).toHaveLength(1);
  });

  it('物料名含型号数字时普通通道不放行，可切到「公开型号」通道', async () => {
    await requestCloudConfirm({ material: 'SC8562 芯片', category: '显示器', question: '公开价格趋势' });
    const item = getPendingConfirms()[0];
    expect(item.gatewayAcceptable).toBe(false);
    const denied = await approvePending(item.id);
    expect(denied.ok).toBe(false);
    expect(denied.reason).toContain('公开型号');
    const switched = await switchPendingToPublicModel(item.id);
    expect(switched.ok).toBe(true);
    expect(getPendingConfirms()[0].scopeLevel).toBe('C1_PUBLIC_MODEL');
    expect(getPendingConfirms()[0].gatewayAcceptable).toBe(true);
  });

  it('同一轮洞察：搜索主题批准后，公开投影的模型分析票自动放行（不再问第二次）', async () => {
    await requestCloudConfirm({ material: '整流器', category: '电源类', question: '公开行情', runId: 'insight-run-1' });
    const searchTicket = getPendingConfirms()[0];
    expect((await approvePending(searchTicket.id)).ok).toBe(true);

    const second = await requestCloudConfirm({
      material: '公开上下文', category: '公开模型上下文', question: '仅依据已批准公开内容回答用户问题',
      scopeLevel: 'C1_PUBLIC_CONTEXT', previewJson: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'system', content: '公开投影正文' }] }),
      requestUrl: 'https://api.deepseek.com/v1/chat/completions', requestMethod: 'POST',
      runId: 'insight-run-1', topicRunId: 'insight-run-1',
      topicMaterial: '整流器', topicCategory: '电源类', publicProjection: true,
    });
    expect(second).toBe(true);
    expect(getPendingConfirms()).toHaveLength(0);
  });

  it('公开投影主题复用必须匹配同一 runId、物料与品类', async () => {
    markTopicApproved('整流器', '电源类', 'run-1');
    const request = (runId: string, topicRunId: string, category = '电源类') => requestCloudConfirm({
      material: '公开上下文', category: '公开模型上下文', question: '仅依据本轮已批准的公开内容回答',
      scopeLevel: 'C1_PUBLIC_CONTEXT', previewJson: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: '公开正文' }] }),
      requestUrl: 'https://api.deepseek.com/v1/chat/completions', requestMethod: 'POST',
      runId, topicRunId, topicMaterial: '整流器', topicCategory: category, publicProjection: true,
    });

    expect(await request('run-1', 'run-1')).toBe(true);
    expect(await request('run-2', 'run-2')).toBe(false);
    expect(await request('run-1', 'run-1', '结构类')).toBe(false);
    expect(await request('', 'run-1')).toBe(false);
    expect(getPendingConfirms()).toHaveLength(3);
  });

  it('同一 run 的已批准公开主题允许后续安全查询，但每个不同载荷签发独立票据', async () => {
    grantCalls.calls.length = 0;
    const base = { material: '铜', category: '原材料', runId: 'run-topic-1', requestUrl: 'https://api.tavily.com/search' };
    expect(await requestCloudConfirm({ ...base, question: '公开价格趋势', requestId: 'request-1' })).toBe(false);
    expect((await approvePending(getPendingConfirms()[0].id)).ok).toBe(true);

    expect(await requestCloudConfirm({ ...base, question: '公开供需变化', requestId: 'request-2' })).toBe(true);
    expect(getPendingConfirms()).toHaveLength(0);
    expect(grantCalls.calls).toHaveLength(2);
    expect(grantCalls.calls.map(call => call.payloadHash)).toHaveLength(2);
    expect(new Set(grantCalls.calls.map(call => call.payloadHash)).size).toBe(2);
    expect(grantCalls.calls.every(call => call.grantClass === 'payload' && call.requestUrl === base.requestUrl)).toBe(true);

    expect(await requestCloudConfirm({ ...base, question: '新的公开问题', runId: 'run-topic-2', requestId: 'request-3' })).toBe(false);
    expect(getPendingConfirms()).toHaveLength(1);
  });

  it('C2 抽象分析批准不会授权同一 run 的 C1 公开主题', async () => {
    const runId = 'c2-isolation-run';
    expect(await requestCloudConfirm({
      material: '铜', category: '原材料', question: '抽象行业特征分析',
      scopeLevel: 'C2', previewJson: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: '公开抽象问题' }] }),
      requestUrl: 'https://api.deepseek.com/v1/chat/completions', requestMethod: 'POST', runId,
    })).toBe(false);
    const c2 = getPendingConfirms()[0];
    expect(c2.scopeLevel).toBe('C2');
    expect((await approvePending(c2.id)).ok).toBe(true);
    expect(isTopicApproved('铜', '原材料', runId)).toBe(false);

    expect(await requestCloudConfirm({
      material: '铜', category: '原材料', question: '公开价格趋势',
      requestUrl: 'https://api.tavily.com/search', runId, requestId: 'c1-after-c2',
    })).toBe(false);
    expect(getPendingConfirms()).toHaveLength(1);
    expect(getPendingConfirms()[0].scopeLevel).toBe('C1');

    clearAllPending();
    const storedRun = 'c2-existing-grant-run';
    vi.mocked(getValidApprovalGrant).mockResolvedValueOnce({ id: 88, payload_hash: 'hash', expires_at: '2099-01-01 00:00:00' } as any);
    expect(await requestCloudConfirm({
      material: '铜', category: '原材料', question: '抽象行业特征分析', scopeLevel: 'C2', runId: storedRun,
      previewJson: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: '公开抽象问题' }] }),
      requestUrl: 'https://api.deepseek.com/v1/chat/completions', requestMethod: 'POST',
    })).toBe(true);
    expect(isTopicApproved('铜', '原材料', storedRun)).toBe(false);
  });

  it('批准只唤醒原等待调用，不广播按物料重启事件', async () => {
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    let restartCount = 0;
    target.addEventListener('costhub-insight-request', () => restartCount++);
    try {
      const waiting = waitForCloudApproval({ material: '整流器', category: '电源类', question: '公开行情' });
      await vi.waitFor(() => expect(getPendingConfirms()).toHaveLength(1));
      const ticket = getPendingConfirms()[0];
      expect((await approvePending(ticket.id)).ok).toBe(true);
      await expect(waiting).resolves.toMatchObject({ reviewed: true, material: '整流器' });
      expect(restartCount).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('审批等待被取消或超时后清理队列，不替原请求重放', async () => {
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    const controller = new AbortController();
    const cancelled = waitForCloudApproval({ material: '适配器', category: '电源类', question: '公开行情', runId: 'cancel-run', requestId: 'cancel-request' }, controller.signal);
    const cancelledError = expect(cancelled).rejects.toMatchObject({ name: 'CloudApprovalError' });
    await vi.waitFor(() => expect(getPendingConfirms()).toHaveLength(1));
    controller.abort();
    await cancelledError;
    expect(getPendingConfirms()).toHaveLength(0);

    vi.useFakeTimers();
    try {
      const timedOut = waitForCloudApproval({ material: '适配器', category: '电源类', question: '公开行情', runId: 'timeout-run', requestId: 'timeout-request' });
      const timeoutError = expect(timedOut).rejects.toMatchObject({ name: 'CloudApprovalError' });
      for (let i = 0; i < 30 && getPendingConfirms().length === 0; i++) await Promise.resolve();
      expect(getPendingConfirms()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await timeoutError;
      expect(getPendingConfirms()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('C2 精确审批唤醒原请求并消费单次授权', async () => {
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    const input = {
      domain: '显示器行业',
      features: { size_band: 'medium' as const },
      question: '行业供需走势',
      previewJson: '{"model":"test"}',
      requestUrl: 'https://api.deepseek.com/v1/chat/completions',
    };
    try {
      const waiting = waitForC2Approval(input);
      await vi.waitFor(() => expect(getPendingConfirms()).toHaveLength(1));
      const ticket = getPendingConfirms()[0];
      expect((await approvePending(ticket.id)).ok).toBe(true);
      await expect(waiting).resolves.toMatchObject({ reviewed: true, scopeLevel: 'C2', requestMethod: 'POST' });
      expect(getPendingConfirms()).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('C2 只对 30 分钟内人工批准的相同正文和端点免重复弹窗，每次重新签发单次票', async () => {
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    const input = {
      domain: '显示器行业', features: { size_band: 'medium' as const }, question: '行业供需走势',
      previewJson: '{"model":"test"}', requestUrl: 'https://api.deepseek.com/v1/chat/completions',
    };
    try {
      const waiting = waitForC2Approval(input);
      await vi.waitFor(() => expect(getPendingConfirms()).toHaveLength(1));
      expect((await approvePending(getPendingConfirms()[0].id)).ok).toBe(true);
      const first = await waiting;
      expect(grantCalls.calls[0].grantClass).toBe('repeat_exact');
      const repeated = await waitForC2Approval(input);
      expect(repeated.grantId).not.toBe(first.grantId);
      expect(grantCalls.calls[1].grantClass).toBe('payload');
      expect(getPendingConfirms()).toHaveLength(0);
      const changed = waitForC2Approval({ ...input, previewJson: '{"model":"changed"}' });
      await vi.waitFor(() => expect(getPendingConfirms()).toHaveLength(1));
      const changedCard = getPendingConfirms()[0];
      expect(changedCard.previewJson).toContain('changed');
      expect((await approvePending(changedCard.id)).ok).toBe(true);
      await changed;
      const otherEndpoint = waitForC2Approval({ ...input, requestUrl: 'https://api.deepseek.com/other' });
      await vi.waitFor(() => expect(getPendingConfirms()).toHaveLength(1));
      expect((await approvePending(getPendingConfirms()[0].id)).ok).toBe(true);
      await otherEndpoint;
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('C2 请求取消后移除待审批项，迟到的批准不能唤醒云请求', async () => {
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    const controller = new AbortController();
    const input = {
      domain: '显示器行业', features: { size_band: 'medium' as const }, question: '行业供需走势',
      previewJson: '{"model":"test"}', requestUrl: 'https://api.deepseek.com/v1/chat/completions',
    };
    try {
      const waiting = waitForC2Approval(input, controller.signal);
      const rejected = expect(waiting).rejects.toMatchObject({ name: 'CloudApprovalError' });
      await vi.waitFor(() => expect(getPendingConfirms()).toHaveLength(1));
      const ticket = getPendingConfirms()[0];
      controller.abort();
      await rejected;
      expect(getPendingConfirms()).toHaveLength(0);
      expect((await approvePending(ticket.id)).ok).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('自动放行默认开启（用户：像铜这种有什么敏感的，可以直接自己通过），设置关掉后立即恢复每次确认', async () => {
    vi.mocked(getSetting).mockImplementation(async (key: string, fallback?: string) => (key === 'cloud_auto_approve_clean' ? (fallback ?? '1') : 'auto'));
    expect(await isCleanAutoApproveEnabled()).toBe(true);
    vi.mocked(getSetting).mockImplementation(async (key: string) => (key === 'cloud_auto_approve_clean' ? '0' : 'auto'));
    expect(await isCleanAutoApproveEnabled()).toBe(false);
    // 默认（未设置过）时：像「铜」这种零命中的公开行情查询不再出卡
    vi.mocked(getSetting).mockImplementation(async (key: string, fallback?: string) => (key === 'cloud_auto_approve_clean' ? (fallback ?? '1') : 'auto'));
    expect(await requestCloudConfirm({ material: '铜', category: '原材料', question: '价格 行情 报价 涨价 供需' })).toBe(true);
    expect(getPendingConfirms()).toHaveLength(0);
  });

  it('自动放行设置读取失败时 fail-closed，公开内容仍进入人工审批', async () => {
    vi.mocked(getSetting).mockImplementation(async key => {
      if (key === 'cloud_auto_approve_clean') throw new Error('settings unavailable');
      if (key === 'cloud_network_mode') return 'auto';
      return '{}';
    });
    expect(await isCleanAutoApproveEnabled()).toBe(false);
    expect(await requestCloudConfirm({ material: '铜', category: '原材料', question: '公开市场价格趋势' })).toBe(false);
    expect(getPendingConfirms()).toHaveLength(1);
  });

  it('未经批准的物料主题 + 非公开投影正文：仍然要出卡', async () => {
    const queued = await requestCloudConfirm({
      material: '公开上下文', category: '公开模型上下文', question: '仅依据已批准公开内容回答用户问题',
      scopeLevel: 'C1_PUBLIC_CONTEXT', previewJson: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: '任意正文' }] }),
      requestUrl: 'https://api.deepseek.com/v1/chat/completions', requestMethod: 'POST',
      topicMaterial: '未经批准的物料', publicProjection: false,
    });
    expect(queued).toBe(false);
    expect(getPendingConfirms()).toHaveLength(1);
  });

  it('记住此主题时签发长效主题票（grantClass=theme + 7 天有效期）', async () => {
    grantCalls.calls.length = 0;
    await requestCloudConfirm({ material: '适配器', category: '电源类', question: '公开行情' });
    const item = getPendingConfirms()[0];
    const approved = await approvePending(item.id, { remember: true });
    expect(approved.ok).toBe(true);
    expect(getPendingConfirms()).toHaveLength(0);
    expect(grantCalls.calls.at(-1)?.grantClass).toBe('theme');
    expect(grantCalls.calls.at(-1)?.expiresMinutes).toBe(10080);

    await requestCloudConfirm({ material: '整流器', category: '电源类', question: '公开行情' });
    const once = await approvePending(getPendingConfirms()[0].id);
    expect(once.ok).toBe(true);
    expect(grantCalls.calls.at(-1)?.grantClass).toBe('payload');
    expect(grantCalls.calls.at(-1)?.expiresMinutes).toBe(30);
  });
});
