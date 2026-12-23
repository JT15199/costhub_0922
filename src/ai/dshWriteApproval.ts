import { executeTool } from '../aiTools';
import { clearApprovalBinding, setApprovalBinding } from '../cloudConfirm';
import { logWriteAudit } from '../db/dataImport';
import { claimPiAction, getPiAction, preparePiAction, updatePiAction } from '../aiPanelChat';
import { previewStructuredWrite } from './toolRegistry';
import type { WritePreview } from './writePreview';

export interface DshWorklogProposal {
  runId: string;
  sessionId: number;
  actionId: string;
  toolId: string;
  args: Record<string, unknown>;
}

const inFlight = new Set<string>();
const stableJson = (value: any): string => JSON.stringify(value, (_key, nested) => nested && typeof nested === 'object' && !Array.isArray(nested)
  ? Object.fromEntries(Object.keys(nested).sort().map(key => [key, nested[key]]))
  : nested);

export async function makeDshWorklogActionId(sessionId: number, args: Record<string, unknown>) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stableJson(args)));
  const suffix = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `dsh:${sessionId}:save_worklog:${suffix}`;
}

export async function handleDshWorklogProposal(
  proposal: DshWorklogProposal,
  options: {
    isActive: () => boolean;
    requestApproval: (summary: string,preview?:WritePreview) => Promise<boolean>;
    resolve: (actionId: string, result: Record<string, unknown>) => Promise<boolean>;
    markInterrupted: () => void;
  },
) {
  const reply = async (result: Record<string, unknown>) => {
    try { return await options.resolve(proposal.actionId, result); } catch { return false; }
  };
  const fail = (status: string, text: string, data: Record<string, unknown> | null = null) => ({ ok: false, status, text, data, evidence: [] });

  if (proposal.toolId !== 'save_worklog' || !proposal.actionId.startsWith(`dsh:${proposal.sessionId}:save_worklog:`)) {
    await reply(fail('rejected', 'DSH 手账提议身份无效；未写入。'));
    return;
  }
  if (inFlight.has(proposal.actionId)) return;
  inFlight.add(proposal.actionId);
  try {
    if (proposal.actionId !== await makeDshWorklogActionId(proposal.sessionId, proposal.args)) {
      await reply(fail('rejected', '手账提议 actionId 与参数校验值不符；未写入。'));
      return;
    }
    if (!options.isActive()) {
      await reply(fail('cancelled', '本轮已结束；手账未执行。'));
      return;
    }
    const previous = await getPiAction(proposal.actionId);
    if (previous) {
      let oldArgs: unknown;
      try { oldArgs = JSON.parse(previous.args_json || '{}'); } catch { oldArgs = null; }
      if (previous.tool_id !== 'save_worklog' || stableJson(oldArgs) !== stableJson(proposal.args)) {
        options.markInterrupted();
        await reply(fail('unknown', 'actionId 与已保存的手账参数不一致；已阻止写入，请人工核对。'));
        return;
      }
      if (previous.status === 'succeeded') {
        try {
          const saved = JSON.parse(previous.result_json || '{}');
          await reply(saved.response || saved);
        }
        catch { options.markInterrupted(); await reply(fail('unknown', '该 actionId 已完成但回执损坏，请核对手账后再继续。')); }
        return;
      }
      if (previous.status !== 'failed' && previous.status !== 'cancelled') {
        options.markInterrupted();
        await reply(fail('unknown', '该手账动作存在未核实状态，已禁止自动重放；请核对实际记录。'));
        return;
      }
      await reply(fail(previous.status, '该 actionId 已结束；为避免重复写入，本次没有重试。'));
      return;
    }

    await preparePiAction(proposal.actionId, proposal.sessionId, proposal.runId, 'save_worklog', proposal.args);
    let preview: Awaited<ReturnType<typeof previewStructuredWrite>>;
    try { preview = await previewStructuredWrite('save_worklog', proposal.args); }
    catch (error) {
      const text = '无法安全预览本次手账：' + String((error as Error)?.message || error).slice(0, 300) + '；未修改数据。';
      await updatePiAction(proposal.actionId, 'failed', { text });
      await reply(fail('rejected', text));
      return;
    }
    if (!options.isActive()) {
      await updatePiAction(proposal.actionId, 'cancelled', 'run_ended_before_approval');
      await reply(fail('cancelled', '本轮已结束；手账未执行。'));
      return;
    }

    let approved = false;
    try { approved = await options.requestApproval(preview.summary,preview); } catch { approved = false; }
    if (!approved || !options.isActive()) {
      await updatePiAction(proposal.actionId, 'cancelled', approved ? 'run_ended_before_claim' : 'user_denied_or_timeout');
      await reply(fail('denied', '用户未批准本次手账写入；未修改数据。'));
      return;
    }
    if (!await claimPiAction(proposal.actionId)) {
      options.markInterrupted();
      await reply(fail('unknown', '该手账动作无法原子领取，已禁止重试；请核对实际记录。'));
      return;
    }

    const approvalContext = {
      sessionId: String(proposal.sessionId), runId: proposal.runId,
      messageId: `${proposal.runId}:${proposal.actionId}`, requestId: proposal.actionId,
      payloadVersion: 1, sourceType: 'tool_request' as const,
    };
    let result: Awaited<ReturnType<typeof executeTool>>;
    try {
      setApprovalBinding(approvalContext);
      result = await executeTool('save_worklog', proposal.args, {
        confirmed: true, actionId: proposal.actionId, previewToken: preview.token, approvalContext,
      });
    } catch (error) {
      const text = '手账执行结果未知：' + String((error as Error)?.message || error).slice(0, 300);
      await updatePiAction(proposal.actionId, 'unknown', { error: text });
      options.markInterrupted();
      await reply(fail('unknown', text));
      return;
    } finally { clearApprovalBinding(); }

    const after = (result.result?.data as any)?.after ?? null;
    let auditWritten = false;
    try {
      auditWritten = await logWriteAudit('save_worklog', JSON.stringify({ actionId: proposal.actionId, args: proposal.args }), result.text, '', {
        source: 'dsh_ai_panel', actor: 'local_user', actionId: proposal.actionId, before: preview.before, after,
      });
    } catch { auditWritten = false; }
    const writeUnknown = (result.result?.data as any)?.writeStatus === 'unknown';
    const status = writeUnknown || (result.ok && !auditWritten) ? 'unknown' : result.ok ? 'succeeded' : 'failed';
    const response = status === 'unknown'
      ? fail('unknown', auditWritten ? result.text : '写入结果或审计状态未知；已禁止自动重放，请核对数据与审计。', result.result?.data as any)
      : { ok: result.ok, status, text: result.text, data: result.result?.data ?? null, evidence: result.result?.evidence ?? [] };
    await updatePiAction(proposal.actionId, status, status === 'succeeded' ? { response, auditWritten } : { ok: result.ok, text: result.text, result: result.result, auditWritten });
    if (status === 'unknown') options.markInterrupted();
    if (!await reply(response) && status === 'succeeded') {
      await updatePiAction(proposal.actionId, 'unknown', { ok: result.ok, text: result.text, result: result.result, auditWritten, bridgeReplyMissing: true });
      options.markInterrupted();
    }
  } finally {
    inFlight.delete(proposal.actionId);
  }
}
