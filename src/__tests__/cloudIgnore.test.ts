import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ settings: new Map<string, string>(), grants: [] as any[], failSave: false, existingGrant: null as any }));
vi.mock('../db', () => ({
  getSetting: vi.fn(async (key: string, fallback = '') => state.settings.get(key) ?? fallback),
  setSetting: vi.fn(async (key: string, value: string) => {
    if (state.failSave) throw new Error('database is locked');
    state.settings.set(key, value);
  }),
  sha256: async (text: string) => (await import('node:crypto')).createHash('sha256').update(text).digest('hex'),
}));
vi.mock('../db/ai', () => ({
  approvalPayloadHash: vi.fn(async () => 'theme-hash'),
  getValidApprovalGrant: vi.fn(async () => state.existingGrant),
  createApprovalGrant: vi.fn(async (input: any) => {
    const grant = { ...input, id: state.grants.length + 1, payload_hash: input.payloadHash || 'theme-hash', expires_at: '2099-01-01 00:00:00' };
    state.grants.push(grant);
    return grant;
  }),
}));

beforeEach(() => {
  vi.resetModules();
  state.settings.clear(); state.grants = []; state.failSave = false; state.existingGrant = null;
  state.settings.set('cloud_network_mode', 'preview');
  state.settings.set('cloud_auto_approve_clean', '0');
  vi.stubGlobal('window', new EventTarget());
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const topic = { material: 'HDI PCB板', category: '电器件', question: '公开价格趋势', sessionId: 'session-a', runId: 'run-a', requestId: 'request-a' };

it('30 天忽略同一物料的待处理请求和新问题，不取消其他物料或误变为授权', async () => {
  const cloud = await import('../cloudConfirm');
  const waiting = cloud.waitForCloudApproval(topic);
  const stopped = expect(waiting).rejects.toMatchObject({ name: 'CloudApprovalError', message: expect.stringContaining('30 天') });
  await vi.waitFor(() => expect(cloud.getPendingConfirms()).toHaveLength(1));
  const otherWaiting = cloud.waitForCloudApproval({ ...topic, requestId: 'request-b', question: '公开供需变化' });
  const otherStopped = expect(otherWaiting).rejects.toMatchObject({ name: 'CloudApprovalError', message: expect.stringContaining('30 天') });
  await vi.waitFor(() => expect(cloud.getPendingConfirms()).toHaveLength(2));
  await cloud.requestCloudConfirm({ material: '铜', category: '原材', question: '公开价格趋势' });
  const id = cloud.getPendingConfirms()[0].id;
  expect(await cloud.skipPending(id, { longTerm: true })).toBe(true);
  await stopped;
  await otherStopped;
  expect(cloud.getPendingConfirms().map(item => item.material)).toEqual(['铜']);
  expect(await cloud.requestCloudConfirm({ ...topic, question: '公开库存变化', sessionId: 'new-session', runId: 'new-run', requestId: 'new-request' })).toBe(false);
  expect(await cloud.requestCloudConfirm({ ...topic, material: 'ＨＤＩ   pcb板', category: '公开型号', scopeLevel: 'C1_PUBLIC_MODEL', requestId: 'model-request' })).toBe(false);
  expect(cloud.getPendingConfirms().map(item => item.material)).toEqual(['铜']);
  expect((await cloud.approvePending(id)).ok).toBe(false);
  expect(state.grants).toHaveLength(0);
});

it('忽略优先于旧授权和自动放行，也覆盖原生搜索与同主题的公开模型分析', async () => {
  const cloud = await import('../cloudConfirm');
  await cloud.requestCloudConfirm(topic);
  await cloud.approvePending(cloud.getPendingConfirms()[0].id);
  await cloud.requestCloudConfirm({ ...topic, question: '公开库存变化', runId: 'new-run', requestId: 'reject-this' });
  await cloud.skipPending(cloud.getPendingConfirms()[0].id, { longTerm: true });
  const before = state.grants.length;
  state.settings.set('cloud_auto_approve_clean', '1');
  state.existingGrant = { id: 1, payload_hash: 'theme-hash', expires_at: '2099-01-01 00:00:00' };
  expect(await cloud.requestCloudConfirm(topic)).toBe(false);
  expect(cloud.getCloudApproval(topic.material, topic.category)).toBeNull();
  for (const payload of [
    { ...topic, scopeLevel: 'C1_NATIVE_SEARCH' as const, previewJson: '{"input":"公开问题"}', requestUrl: 'https://api.deepseek.com/responses' },
    { ...topic, material: '公开上下文', category: '公开模型上下文', scopeLevel: 'C1_PUBLIC_CONTEXT' as const, topicMaterial: topic.material, previewJson: '{"messages":[]}', publicProjection: true },
  ]) {
    expect(await cloud.requestCloudConfirm(payload)).toBe(false);
    await expect(cloud.waitForCloudApproval(payload)).rejects.toMatchObject({ name: 'CloudApprovalError', message: expect.stringContaining('本次未外发') });
  }
  expect(state.grants).toHaveLength(before);
  expect(cloud.getPendingConfirms()).toHaveLength(0);
});

it('应用重启仍保留忽略，30 天到期才重新进入正常审批', async () => {
  const cloud = await import('../cloudConfirm');
  await cloud.requestCloudConfirm(topic);
  const started = Date.now();
  await cloud.skipPending(cloud.getPendingConfirms()[0].id, { longTerm: true });
  const stored = state.settings.get('ai_insight_skipped_keys_v1');
  expect(stored).toBeTruthy();
  vi.resetModules();
  const restarted = await import('../cloudConfirm');
  await expect(restarted.waitForCloudApproval({ ...topic, requestId: 'after-restart', runId: 'after-restart' })).rejects.toMatchObject({ name: 'CloudApprovalError' });
  expect(restarted.getPendingConfirms()).toHaveLength(0);
  vi.useFakeTimers(); vi.setSystemTime(started + 30 * 86400000 + 1000);
  expect(await restarted.requestCloudConfirm({ ...topic, requestId: 'expired' })).toBe(false);
  expect(restarted.getPendingConfirms()).toHaveLength(1);
});

it('升级读取旧版精确请求忽略记录，不重置原来的到期时间', async () => {
  const expires = Date.now() + 86400000;
  const legacyKey = ['C1', 'old-session', 'old-run', '', 'old-request', '1', 'tool_request', topic.material, topic.category, topic.question, 'POST', 'https://google.serper.dev/search', '{"q":"HDI PCB板"}'].join('||');
  state.settings.set('ai_insight_skipped_keys_v1', JSON.stringify({ [legacyKey]: expires }));
  const storage = new Map([['costhub-pending-approvals-v1', JSON.stringify([
    { ...topic, id: 'stale-a', addedAt: '12:00' },
    { ...topic, id: 'stale-b', requestId: 'other-old-request', question: '公开库存变化', addedAt: '12:01' },
  ])]]);
  Object.assign(window, { localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } });
  const cloud = await import('../cloudConfirm');
  expect(await cloud.requestCloudConfirm({ ...topic, question: '公开需求变化', requestId: 'new-request' })).toBe(false);
  expect(cloud.getPendingConfirms()).toHaveLength(0);
  expect(JSON.parse(storage.get('costhub-pending-approvals-v1')!)).toHaveLength(0);
  vi.useFakeTimers(); vi.setSystemTime(expires + 1);
  expect(await cloud.requestCloudConfirm(topic)).toBe(false);
  expect(cloud.getPendingConfirms()).toHaveLength(1);
});

it('只拒绝本次不会变成长期忽略，C2 和空主题不接受长期忽略', async () => {
  const cloud = await import('../cloudConfirm');
  await cloud.requestCloudConfirm(topic);
  await cloud.skipPending(cloud.getPendingConfirms()[0].id);
  await cloud.requestCloudConfirm({ ...topic, requestId: 'again' });
  expect(cloud.getPendingConfirms()).toHaveLength(1);
  cloud.clearAllPending();
  const input = { domain: '电子器件行业', features: { tier_band: 'medium' as const }, question: '公开供需变化', previewJson: '{"messages":[]}' };
  await cloud.requestC2Approval(input);
  await cloud.skipPending(cloud.getPendingConfirms()[0].id, { longTerm: true });
  expect(state.settings.has('ai_insight_skipped_keys_v1')).toBe(false);
  await cloud.requestC2Approval(input);
  expect(cloud.getPendingConfirms()).toHaveLength(1);
  cloud.clearAllPending();
  await cloud.requestCloudConfirm({ material: '', category: '电器件', question: '公开供需变化' });
  await expect(cloud.skipPending(cloud.getPendingConfirms()[0].id, { longTerm: true })).rejects.toThrow('明确的物料主题');
  expect(state.settings.has('ai_insight_skipped_keys_v1')).toBe(false);
});

it('忽略落库失败仍停止本次并明确说明未持久化，不伪报 30 天保存成功', async () => {
  const cloud = await import('../cloudConfirm');
  await cloud.requestCloudConfirm(topic);
  state.failSave = true;
  await expect(cloud.skipPending(cloud.getPendingConfirms()[0].id, { longTerm: true })).rejects.toThrow('重启');
  expect(cloud.getPendingConfirms()).toHaveLength(0);
  await expect(cloud.waitForCloudApproval({ ...topic, requestId: 'after-save-error' })).rejects.toMatchObject({ name: 'CloudApprovalError' });
  expect(state.grants).toHaveLength(0);
});

it('旧授权查询与忽略并发时，迟到的授权不能恢复外发', async () => {
  const cloud = await import('../cloudConfirm');
  await cloud.requestCloudConfirm(topic);
  const { getValidApprovalGrant } = await import('../db/ai');
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  vi.mocked(getValidApprovalGrant).mockImplementationOnce(async () => {
    entered = true; await held;
    return { id: 7, payload_hash: 'late-hash', expires_at: '2099-01-01 00:00:00' } as never;
  });
  const late = cloud.requestCloudConfirm({ ...topic, requestId: 'late-request' });
  await vi.waitFor(() => expect(entered).toBe(true));
  await cloud.skipPending(cloud.getPendingConfirms()[0].id, { longTerm: true });
  release();
  expect(await late).toBe(false);
  expect(cloud.getCloudApproval(topic.material, topic.category)).toBeNull();
  expect(cloud.getPendingConfirms()).toHaveLength(0);
});
