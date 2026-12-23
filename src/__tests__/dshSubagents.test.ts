import { expect, it } from 'vitest';
import { foldDshChild } from '../ai/dshSubagents';
import { createDshEventReceiver, type DshRuntimeEvent } from '../ai/dshRuntime';

it('native child lifecycle keeps actual receipts, rejects unsupported numbers and clears completed output on continuation', () => {
  let seq = 0;
  const event = (eventType: string, payload: Record<string, unknown>): Extract<DshRuntimeEvent, { type: 'subagent' }> => ({
    type: 'subagent', runId: '00000000-0000-4000-8000-000000000001', sessionId: 42, seq: seq++, at: 1,
    agentId: 'actual-child', eventType, payload,
  });
  let child = foldDshChild(undefined, event('subagent.started', { provider: 'spawn' }))!;
  child = foldDshChild(child, event('session.stream', { kind: 'reasoning-delta', text: '独立核算' }))!;
  child = foldDshChild(child, event('session.event', { event: { type: 'tool/result', data: { message: { content: [{ text: JSON.stringify({ ok: true, text: '模板示例 999.99 元' }) }] } } } }))!;
  expect(child.receipts).toEqual([]);
  child = foldDshChild(child, event('session.event', { event: { type: 'tool/call', data: { callId: 'read-1', name: 'mcp__costhub__execute_costhub_readonly_tool', arguments: JSON.stringify({toolId:'query_project_bom'}) } } }))!;
  child = foldDshChild(child, event('session.event', { event: { type: 'tool/result', data: { message: { source: { callId: 'read-1' }, content: [{ text: JSON.stringify({
    ok: true, result: { ok: true, summary: '原始核算', data: { cost: 14.09375 }, evidence: [], warnings: ['原始依据待核对'] },
  }) }] } } } }))!;
  const originalReceipt = child.receipts[0];
  child = foldDshChild(child, event('session.event', { event: { type: 'compaction/prune', data: { shadowedSeqs: [9] } } }))!;
  child = foldDshChild(child, event('session.event', { event: { type: 'tool/result', surfaceOp: { op: 'replace', startSeq: 9, endSeq: 9 }, data: { message: { source: { callId: 'read-1' }, content: [{ text: 'pruned unsupported 999.99' }] } } } }))!;
  expect(child.receipts).toEqual([originalReceipt]);
  expect(child.trace).toContain('完整原回执仍保留');
  expect(child.trace).not.toContain('pruned unsupported');
  expect(foldDshChild(child, event('costhub.context', { tokens: 500 }))).toBe(child);
  child = foldDshChild(child, event('subagent.finished', { status: 'ok', stopReason: 'completed', lastAssistantMessage: [{ type: 'reasoning', text: '不属于结论的思考' }, { type: 'text', text: '单台成本 999.99 元' }] }))!;
  expect(child.text).toBe('单台成本 999.99 元');
  expect(child.status).toBe('ok');
  expect((child.result?.data as any).checked).toBe(false);
  expect(child.result?.warnings).toContain('原始依据待核对');
  expect(child.thoughts).toBe('独立核算');
  expect((child.result?.data as any).receipts[0].data.cost).toBe(14.09375);
  child = foldDshChild(child, event('subagent.started', { provider: 'spawn' }))!;
  expect(child).toMatchObject({ status: 'running', text: '', thoughts: '', receipts: [], result: undefined });
  child = foldDshChild(child, event('session.event', { event: { type: 'turn/end', data: { reason: { kind: 'aborted' } } } }))!;
  expect(child.result?.ok).toBe(false);
  expect(child.status).toBe('fail');
  const accepted: DshRuntimeEvent[] = [];
  const receive = createDshEventReceiver(42, '00000000-0000-4000-8000-000000000001', value => accepted.push(value));
  const actual = event('costhub.model', { type: 'request', body: 'actual bytes' });
  receive(actual); receive(actual); receive({ ...actual, seq: seq++, runId: 'foreign-run' });
  expect(accepted).toEqual([actual]);
});
