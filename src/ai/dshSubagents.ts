import type { AiToolResult } from './contracts';
import type { DshRuntimeEvent } from './dshRuntime';
import { verifyAnswer } from './verifier';
import { SUBAGENT_READ_TOOLS } from './subagentCapabilities';

export const DSH_AGENT_TOOL_LABELS: Record<string, string> = {
  subagent: '启动本地子 agent', subagent_fork: '按已完成历史分工',
  send_message: '向子 agent 追加消息', interrupt_agent: '停止指定子 agent', list_agents: '查看子 agent 状态',
};
export interface DshChildView {
  name: string; thoughts: string; trace: string; text: string; status: 'running' | 'ok' | 'fail';
  receipts: AiToolResult<unknown>[]; calls: Record<string,string>; failedRead: boolean; result?: AiToolResult<unknown>;
}
const textBlocks = (content: unknown): string => Array.isArray(content) ? content.flatMap(block => {
  if (!block || typeof block !== 'object') return [];
  return [block.type !== 'reasoning' && typeof block.text === 'string' ? block.text : '', textBlocks(block.content)];
}).join('') : '';

/** Fold only this child's actual protocol events; its thoughts never enter the parent answer. */
export function foldDshChild(previous: DshChildView | undefined, event: Extract<DshRuntimeEvent, { type: 'subagent' }>): DshChildView | undefined {
  if (event.eventType === 'costhub.model' || event.eventType === 'costhub.context') return previous;
  const view: DshChildView = previous ? { ...previous, receipts: [...previous.receipts], calls: { ...previous.calls } }
    : { name: '本地只读子 agent', thoughts: '', trace: '', text: '', status: 'running', receipts: [], calls: {}, failedRead: false };
  const data = event.payload as any;
  let terminal = event.eventType === 'subagent.finished' ? data : undefined;
  if (event.eventType === 'subagent.started') {
    if (previous && previous.status !== 'running') Object.assign(view, { thoughts: '', trace: '', text: '', receipts: [], calls: {}, failedRead: false, result: undefined });
    if (data.provider) view.name = data.provider === 'fork' ? '子 agent · 历史分工与复核' : '子 agent · 独立分析';
    view.status = 'running';
  } else if (event.eventType === 'session.stream') {
    if (data.kind === 'reasoning-delta') view.thoughts += String(data.text || '');
    else if (data.kind === 'text-delta') view.text += String(data.text || '');
  } else if (event.eventType === 'session.event') {
    const actual = data.event;
    if (actual?.type === 'turn/end' && ['aborted', 'interrupted', 'error', 'max-tokens', 'blocked'].includes(actual.data?.reason?.kind)) {
      terminal = { stopReason: actual.data.reason.kind, status: 'error' };
    }
    if (actual?.type === 'assistant/message') view.text = textBlocks(actual.data?.message?.content) || view.text;
    if (actual?.type === 'tool/call') {
      let args = actual.data?.arguments;
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = undefined; } }
      if (typeof actual.data?.callId === 'string' && actual.data.name === 'mcp__costhub__execute_costhub_readonly_tool' && SUBAGENT_READ_TOOLS.includes(args?.toolId)) view.calls[actual.data.callId] = args.toolId;
      view.trace += `\n读取：${args?.toolId || actual.data?.name || '实际工具'}…`;
    }
    if (actual?.type === 'tool/result' && actual.surfaceOp?.op !== 'replace') {
      const message = actual.data?.message;
      const raw = textBlocks(message?.content);
      let parsed: any;
      try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
      const receipt = parsed?.result && typeof parsed.result === 'object' ? parsed.result : parsed;
      const callId = message?.source?.callId || message?.callId || message?.content?.find((block: any) => block.toolCallId)?.toolCallId;
      if (view.calls[callId] && receipt && typeof receipt.ok === 'boolean') {
        view.receipts.push({ ...receipt, summary: String(receipt.summary || parsed.text || ''), evidence: Array.isArray(receipt.evidence) ? receipt.evidence : [], warnings: Array.isArray(receipt.warnings) ? receipt.warnings : [] });
        view.failedRead ||= !receipt.ok;
      }
      delete view.calls[callId];
      const failed = message?.isError === true || message?.content?.some((block: any) => block.isError === true) || parsed?.ok === false;
      view.failedRead ||= failed;
      view.trace += `\n${failed ? '未完成' : '回执'}：${String(parsed?.text || receipt?.summary || raw).slice(0, 1000)}`;
    }
    if (actual?.type === 'compaction/prune') view.trace += '\n上下文整理：旧工具结果在模型上下文中保留头尾，完整原回执仍保留。';
    if (actual?.type === 'compaction/start') view.trace += '\n上下文压缩：正在用本地模型整理旧历史…';
    if (actual?.type === 'compaction/end') view.trace += actual.data?.error ? '\n上下文压缩未完成，请核对原始记录。' : '\n上下文压缩完成，继续当前子任务。';
  }
  if (terminal) {
    view.text = textBlocks(terminal.lastAssistantMessage) || view.text;
    const complete = terminal.stopReason === 'completed' && terminal.status === 'ok';
    const verified = verifyAnswer(view.text, view.receipts, view.receipts.map(receipt => JSON.stringify(receipt)).join('\n'));
    const checked = complete && !view.failedRead && view.receipts.some(receipt => receipt.ok) && verified.ok;
    view.status = complete ? 'ok' : 'fail';
    view.result = {
      ok: complete,
      summary: complete ? (checked ? '子 agent 执行完成，数字已对照实际回执；结论仍须主对话核验。' : '子 agent 执行完成，结论待主对话核对原始依据。') : '子 agent 尚未完成，部分内容不能当作已核实结果。',
      data: { childId: event.agentId, stopReason: terminal.stopReason, verified, checked, conclusion: view.text, receipts: view.receipts },
      evidence: view.receipts.flatMap(receipt => receipt.evidence || []),
      warnings: [...new Set(view.receipts.flatMap(receipt => receipt.warnings || [])), ...(checked ? [] : ['子 agent 的完成状态仅指执行结束；不能代替数据审核或作为写入授权。'])], freshness: '实际 DSH 子会话读取',
    };
  }
  return view;
}

export function dshChildDetail(view: DshChildView) {
  return `${view.result?.summary || '正在执行本地只读子任务'}${view.trace.slice(-10000)}${view.text ? `\n\n子任务结论：\n${view.text.slice(-10000)}` : ''}${view.thoughts ? `\n\n子任务思考：\n${view.thoughts.slice(-10000)}` : ''}`;
}
