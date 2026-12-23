import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ action: null as any }));

vi.mock('../db', () => ({
  getDb: async () => ({
    execute: async (sql: string, args: unknown[] = []) => {
      if (sql.includes('INSERT OR IGNORE INTO local_ai_action_ledger')) {
        if (!state.action) state.action = { action_id: args[0], session_id: args[1], run_id: args[2], tool_id: args[3], args_json: args[4], status: args[5] };
        return { rowsAffected: state.action.action_id === args[0] ? 0 : 1 };
      }
      if (sql.includes("SET status='executing'") && sql.includes("AND status='prepared'")) {
        if (state.action?.action_id === args[0] && state.action.status === 'prepared') {
          state.action.status = 'executing';
          return { rowsAffected: 1 };
        }
        return { rowsAffected: 0 };
      }
      return { rowsAffected: 0 };
    },
    select: async (sql: string, args: unknown[] = []) => sql.includes('FROM local_ai_action_ledger') && state.action?.action_id === args[0] ? [state.action] : [],
  }),
}));

import { claimPiAction, preparePiAction } from '../aiPanelChat';

beforeEach(() => { state.action = null; });

describe('Pi write action claim', () => {
  it('atomically permits only one execution for a stable actionId', async () => {
    await preparePiAction('session:call', 1, 'run', 'save_part', { action: 'create' });

    const claims = await Promise.all([claimPiAction('session:call'), claimPiAction('session:call')]);

    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(state.action.status).toBe('executing');
  });

  it('does not reclaim an action already executing or unknown', async () => {
    await preparePiAction('session:call', 1, 'run', 'save_part', {});
    expect(await claimPiAction('session:call')).toBe(true);
    expect(await claimPiAction('session:call')).toBe(false);
  });
});
