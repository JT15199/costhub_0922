import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const actions = new Map<string, any>();
  const executeTool = vi.fn(async (_toolId: string, args: any, options: any) => ({
    ok: true,
    text: '手账已写入并读回',
    result: { ok: true, summary: '手账已写入并读回', data: { writeStatus: 'succeeded', actionId: options.actionId, id: 7, after: { title: args.title } }, evidence: [{ source: 'work_logs', id: 7 }] },
  }));
  const previewStructuredWrite = vi.fn(async (_toolId: string, args: any) => ({
    summary: `新建手账：${args.title}`,
    token: 'preview-token-1',
    before: null,
    after: { title: args.title, content: args.content },
  }));
  const reset = () => { actions.clear(); executeTool.mockClear(); previewStructuredWrite.mockClear(); };
  return {
    actions, executeTool, previewStructuredWrite, reset,
    getPiAction: vi.fn(async (id: string) => actions.get(id) ? { ...actions.get(id) } : null),
    preparePiAction: vi.fn(async (id: string, sessionId: number, runId: string, toolId: string, args: unknown) => {
      if (!actions.has(id)) actions.set(id, { action_id: id, session_id: sessionId, run_id: runId, tool_id: toolId, args_json: JSON.stringify(args), status: 'prepared', result_json: '' });
      return { ...actions.get(id) };
    }),
    claimPiAction: vi.fn(async (id: string) => {
      const action = actions.get(id);
      if (action?.status !== 'prepared') return false;
      action.status = 'executing';
      return true;
    }),
    updatePiAction: vi.fn(async (id: string, status: string, result: unknown) => {
      const action = actions.get(id);
      if (action) { action.status = status; action.result_json = JSON.stringify(result); }
    }),
    logWriteAudit: vi.fn(async () => true),
    setApprovalBinding: vi.fn(), clearApprovalBinding: vi.fn(),
  };
});

vi.mock('../aiPanelChat', () => ({
  getPiAction: state.getPiAction, preparePiAction: state.preparePiAction,
  claimPiAction: state.claimPiAction, updatePiAction: state.updatePiAction,
}));
vi.mock('../ai/toolRegistry', () => ({ previewStructuredWrite: state.previewStructuredWrite }));
vi.mock('../aiTools', () => ({ executeTool: state.executeTool }));
vi.mock('../db/dataImport', () => ({ logWriteAudit: state.logWriteAudit }));
vi.mock('../cloudConfirm', () => ({ setApprovalBinding: state.setApprovalBinding, clearApprovalBinding: state.clearApprovalBinding }));

import { handleDshWorklogProposal, makeDshWorklogActionId, type DshWorklogProposal } from '../ai/dshWriteApproval';

const args = { action: 'create', project_code: 'P-TEST', title: '报价跟进', content: '已联系供应商' };
const proposal = (overrides: Partial<DshWorklogProposal> = {}): DshWorklogProposal => ({
  runId: '00000000-0000-4000-8000-000000000061',
  sessionId: 42,
  actionId: 'dsh:42:save_worklog:a8489c20cacac84677424ff47c24cd50848c920a09dbf7f43696806896131276',
  toolId: 'save_worklog',
  args,
  ...overrides,
});

beforeEach(() => { state.reset(); vi.clearAllMocks(); });

describe('DSH 手账审批边界', () => {
  it('批准后绑定预览参数、原子领取、写一次并记录操作人/前后值/actionId', async () => {
    const replies: any[] = [];
    await handleDshWorklogProposal(proposal(), {
      isActive: () => true,
      requestApproval: vi.fn(async summary => summary.includes('报价跟进')),
      resolve: vi.fn(async (_id, result) => { replies.push(result); return true; }),
      markInterrupted: vi.fn(),
    });
    expect(state.executeTool).toHaveBeenCalledTimes(1);
    expect(state.executeTool).toHaveBeenCalledWith('save_worklog', args, expect.objectContaining({
      confirmed: true, actionId: proposal().actionId, previewToken: 'preview-token-1',
    }));
    expect(state.logWriteAudit).toHaveBeenCalledWith('save_worklog', expect.stringContaining(proposal().actionId), '手账已写入并读回', '', {
      source: 'dsh_ai_panel', actor: 'local_user', actionId: proposal().actionId,
      before: null, after: { title: '报价跟进' },
    });
    expect(state.actions.get(proposal().actionId).status).toBe('succeeded');
    expect(replies[0]).toMatchObject({ ok: true, status: 'succeeded', data: { id: 7 } });
  });

  it('用户拒绝、审批超时或窗口关闭时均不领取动作、不写入', async () => {
    for (const outcome of ['denied', 'timeout', 'window_closed'] as const) {
      state.reset();
      let active = true;
      const replies: any[] = [];
      await handleDshWorklogProposal(proposal(), {
        isActive: () => active,
        requestApproval: async () => {
          if (outcome === 'window_closed') active = false;
          return false;
        },
        resolve: async (_id, result) => { replies.push(result); return true; },
        markInterrupted: vi.fn(),
      });
      expect(state.executeTool, outcome).not.toHaveBeenCalled();
      expect(state.claimPiAction, outcome).not.toHaveBeenCalled();
      expect(state.actions.get(proposal().actionId).status, outcome).toBe('cancelled');
      expect(replies[0].ok, outcome).toBe(false);
    }
  });

  it('取消发生在确认返回后也不会领取或执行', async () => {
    let active = true;
    const markInterrupted = vi.fn();
    const replies: any[] = [];
    await handleDshWorklogProposal(proposal(), {
      isActive: () => active,
      requestApproval: async () => { active = false; return true; },
      resolve: async (_id, result) => { replies.push(result); return true; },
      markInterrupted,
    });
    expect(state.claimPiAction).not.toHaveBeenCalled();
    expect(state.executeTool).not.toHaveBeenCalled();
    expect(state.actions.get(proposal().actionId).status).toBe('cancelled');
    expect(replies[0].status).toBe('denied');
  });

  it('同一重复事件只执行一次，重开会话用同一 actionId 返回已完成回执', async () => {
    const replies: any[] = [];
    const options = {
      isActive: () => true,
      requestApproval: async () => true,
      resolve: async (_id: string, result: Record<string, unknown>) => { replies.push(result); return true; },
      markInterrupted: vi.fn(),
    };
    await Promise.all([handleDshWorklogProposal(proposal(), options), handleDshWorklogProposal(proposal(), options)]);
    expect(state.executeTool).toHaveBeenCalledTimes(1);
    const reopened = proposal({ runId: '00000000-0000-4000-8000-000000000062' });
    await handleDshWorklogProposal(reopened, options);
    expect(state.executeTool).toHaveBeenCalledTimes(1);
    expect(replies.filter(reply => reply.status === 'succeeded')).toHaveLength(2);
  });

  it('重开时未完成动作、actionId 参数篡改和审计失败都禁止重放', async () => {
    const item = proposal();
    state.actions.set(item.actionId, { action_id: item.actionId, session_id: 42, run_id: item.runId, tool_id: 'save_worklog', args_json: JSON.stringify(args), status: 'executing', result_json: '' });
    const markInterrupted = vi.fn();
    const resolve = vi.fn(async () => true);
    await handleDshWorklogProposal(item, { isActive: () => true, requestApproval: async () => true, resolve, markInterrupted });
    expect(markInterrupted).toHaveBeenCalledOnce();
    expect(state.executeTool).not.toHaveBeenCalled();

    state.reset();
    const tampered: any[] = [];
    await handleDshWorklogProposal(proposal({ args: { ...args, content: '篡改后参数' } }), {
      isActive: () => true, requestApproval: async () => true,
      resolve: async (_id, result) => { tampered.push(result); return true; }, markInterrupted,
    });
    expect(tampered[0].status).toBe('rejected');
    expect(state.previewStructuredWrite).not.toHaveBeenCalled();
    expect(state.executeTool).not.toHaveBeenCalled();

    state.reset();
    state.logWriteAudit.mockResolvedValue(false);
    const auditFailureInterrupted = vi.fn();
    await handleDshWorklogProposal(item, { isActive: () => true, requestApproval: async () => true, resolve, markInterrupted: auditFailureInterrupted });
    expect(auditFailureInterrupted).toHaveBeenCalledOnce();
    expect(state.actions.get(item.actionId).status).toBe('unknown');
  });

  it('uses the deterministic Rust-compatible actionId hash for the original parameters', async () => {
    await expect(makeDshWorklogActionId(42, args)).resolves.toBe(proposal().actionId);
    await expect(makeDshWorklogActionId(42, { ...args, content: '不同内容' })).resolves.not.toBe(proposal().actionId);
  });
});
