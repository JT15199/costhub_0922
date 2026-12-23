import { describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  let rejectProviderRequest: ((error: Error) => void) | undefined;
  const state = {
    invoke: vi.fn(async (command: string, _args: any = {}) => {
      if (command === 'provider_cloud_http_request') return new Promise((_resolve, reject) => { rejectProviderRequest = reject; });
      if (command === 'cancel_provider_cloud_http_request') {
        rejectProviderRequest?.(new Error('fixture cloud request aborted by provider'));
        return true;
      }
      throw new Error(`unexpected network command: ${command}`);
    }),
    getApiProviders: vi.fn(async () => [{ id: 77, provider_type: 'llm', provider_name: 'OpenAI compatible fixture', model_name: 'fixture-model', base_url: 'https://fixture.invalid/v1/chat/completions', credential_configured: true, is_active: true }]),
    logOutboundRequest: vi.fn(async () => true),
    getValidApprovalGrant: vi.fn(async (input: any) => ({ id: 91, payload_hash: input.payloadHash, expires_at: '2099-01-01T00:00:00Z' })),
    waitForC2Approval: vi.fn(async () => ({
      material: '显示器行业', category: '公开行业信息', question: '公开走势', reviewed: true,
      scopeLevel: 'C2', requestId: 'c2-fixture-request', requestUrl: 'https://fixture.invalid/v1/chat/completions',
      requestMethod: 'POST', payloadHash: 'approved-c2-payload-hash', runId: 'c2-fixture-run', sessionId: '42', sourceType: 'tool_request',
    })),
  };
  return state;
});

vi.mock('@tauri-apps/api/core', () => ({ invoke: harness.invoke }));
vi.mock('../db', () => ({ getApiProviders: harness.getApiProviders, logOutboundRequest: harness.logOutboundRequest }));
vi.mock('../db/ai', () => ({
  approvalPayloadHash: vi.fn(async () => 'approved-c2-payload-hash'),
  getValidApprovalGrant: harness.getValidApprovalGrant,
}));
vi.mock('../cloudConfirm', () => ({
  approveSafeConnectionTest: vi.fn(), findCloudApprovalForRequest: vi.fn(), getCloudApproval: vi.fn(),
  requestCloudConfirm: vi.fn(), waitForCloudApproval: vi.fn(), waitForC2Approval: harness.waitForC2Approval,
}));

import { runC2AbstractAnalysis } from '../trendService';

describe('DSH C2 cancellation against a fake provider service', () => {
  it('propagates abort to the provider cancel command and returns an uncertain failure, never success', async () => {
    const controller = new AbortController();
    const pending = runC2AbstractAnalysis({
      domain: '显示器行业', features: { size_band: 'medium' }, question: '公开走势',
    }, undefined, controller.signal);
    await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledWith('provider_cloud_http_request', expect.anything()));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ failureKind: 'unknown' });
    expect(harness.invoke).toHaveBeenCalledWith('cancel_provider_cloud_http_request', { requestId: 'c2-fixture-request' });
    expect(harness.logOutboundRequest).toHaveBeenCalledOnce();
  });
});
