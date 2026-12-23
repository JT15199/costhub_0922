export type DshAskUserResult =
  | { ok: true; text: string }
  | { ok: false; failureKind: 'cancelled' | 'timeout'; text: string };

export function createDshAskUserWait(signal?: AbortSignal) {
  let settled = false;
  let resolveResult!: (result: DshAskUserResult) => void;
  const promise = new Promise<DshAskUserResult>(resolve => { resolveResult = resolve; });
  const abort = () => finish();
  const finish = (answer?: string) => {
    if (settled) return false;
    settled = true;
    signal?.removeEventListener('abort', abort);
    const timedOut = signal?.reason === 'dsh_tool_timeout';
    resolveResult(answer === undefined
      ? { ok: false, failureKind: timedOut ? 'timeout' : 'cancelled', text: timedOut ? '等待回答超时，这个问题没有得到答案；请保留文字，重新提问后继续。' : '用户取消了本轮；这个问题没有得到答案。' }
      : { ok: true, text: `用户回答：${answer}` });
    return true;
  };
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  return { promise, answer: finish };
}

export interface UserInputReceipt {
  id: string;
  mode: 'answer' | 'steer' | 'queue';
  status: 'sending' | 'received' | 'pending' | 'read' | 'withdrawn' | 'unconfirmed';
  question?: string;
}

export function readSavedUserInput(artifacts: unknown): UserInputReceipt | undefined {
  if (!Array.isArray(artifacts)) return;
  const value = artifacts.find(item => item?.userInput)?.userInput;
  if (!value || typeof value.id !== 'string' || !value.id || value.id.length > 160
    || !['answer', 'steer', 'queue'].includes(value.mode) || !['sending', 'received', 'pending', 'read', 'withdrawn', 'unconfirmed'].includes(value.status)
    || value.question !== undefined && typeof value.question !== 'string') return;
  return value;
}

export function userInputStatus(receipt: UserInputReceipt) {
  if (receipt.status === 'sending') return '正在发送…';
  if (receipt.status === 'read') return '已进入 AI 输入';
  if (receipt.status === 'withdrawn') return '已撤回，未交给 AI';
  if (receipt.status === 'unconfirmed') return '未确认送达，请核对后再继续';
  if (receipt.mode === 'answer') return '回答已收到，AI 将据此继续';
  return receipt.mode === 'queue' ? '已排队 · 当前任务结束后读取' : '已插入 · 等待下一步读取';
}

export function formatUserAnswer(option: string, text: string) {
  return option ? option + (text.trim() ? `\n补充：${text.trim()}` : '') : text.trim();
}
