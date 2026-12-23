import { describe, expect, it } from 'vitest';
import { createDshAskUserWait, formatUserAnswer, readSavedUserInput, userInputStatus } from '../components/ai/dshAskUser';

describe('DSH ask_user cancellation', () => {
  it('cancellation is not represented as a user answer', async () => {
    const controller = new AbortController();
    const ask = createDshAskUserWait(controller.signal);
    controller.abort();
    await expect(ask.promise).resolves.toEqual({
      ok: false,
      failureKind: 'cancelled',
      text: '用户取消了本轮；这个问题没有得到答案。',
    });
  });

  it('only an explicit answer is represented as a user answer', async () => {
    const ask = createDshAskUserWait();
    ask.answer('QH-321');
    await expect(ask.promise).resolves.toEqual({ ok: true, text: '用户回答：QH-321' });
  });

  it('answers once with both the choice and custom text; late answers and cancellation cannot replace it', async () => {
    const controller = new AbortController(), ask = createDshAskUserWait(controller.signal);
    const answer = formatUserAnswer('按最新报价（推荐）', '  只分析包装模块\n保留其他模块  ');
    expect(ask.answer(answer)).toBe(true);
    expect(ask.answer('错误的重复提交')).toBe(false);
    controller.abort();
    await expect(ask.promise).resolves.toEqual({ ok: true, text: '用户回答：按最新报价（推荐）\n补充：只分析包装模块\n保留其他模块' });
    const cancelled = createDshAskUserWait(controller.signal);
    expect(cancelled.answer('过期回答')).toBe(false);
    await expect(cancelled.promise).resolves.toMatchObject({ ok: false, failureKind: 'cancelled' });
    const receipt = { id: 'input-1', mode: 'queue' as const, status: 'pending' as const };
    expect(readSavedUserInput([{ userInput: receipt }])).toEqual(receipt);
    expect(readSavedUserInput([{ userInput: { ...receipt, status: 'adopted' } }])).toBeUndefined();
    expect(userInputStatus(receipt)).toContain('当前任务结束后');
    expect(userInputStatus({ ...receipt, status: 'read' })).toBe('已进入 AI 输入');
    expect(formatUserAnswer('', ' 自由回答 ')).toBe('自由回答');
  });
});
