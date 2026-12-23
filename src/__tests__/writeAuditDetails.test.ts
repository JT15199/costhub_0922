import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const columns = new Set(['id', 'tool_id', 'args_summary', 'result_summary', 'source', 'undo_json', 'created_at']);
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  const rows: Record<string, unknown>[] = [];
  return {
    columns, statements, rows,
    reset() { statements.length = 0; rows.length = 0; },
    execute: vi.fn(async (sql: string, values: unknown[] = []) => {
      statements.push({ sql, values });
      const alter = /ALTER TABLE write_audit_logs ADD COLUMN ([a-z_]+)/i.exec(sql);
      if (alter) {
        if (columns.has(alter[1])) throw new Error('duplicate column');
        columns.add(alter[1]);
      }
      if (/INSERT INTO write_audit_logs/i.test(sql)) {
        const names = /\(([^)]+)\)/.exec(sql)?.[1].split(',').map(name => name.trim()) || [];
        rows.push(Object.fromEntries(names.map((name, index) => [name, values[index]])));
      }
      return { rowsAffected: 1, lastInsertId: 1 };
    }),
    select: vi.fn(async () => []),
  };
});

vi.mock('../db/core', () => ({ getDb: async () => state }));

import { logWriteAudit } from '../db/dataImport';

beforeEach(() => { state.reset(); vi.clearAllMocks(); });

it('adds DSH operator, action, before and after fields to an existing audit table', async () => {
  const before = null;
  const after = { id: 7, title: '报价跟进', content: '已联系供应商' };
  await expect(logWriteAudit(
    'save_worklog',
    JSON.stringify({ actionId: 'dsh:42:save_worklog:hash', args: { title: after.title } }),
    '手账已写入并读回',
    '',
    { source: 'dsh_ai_panel', actor: 'local_user', actionId: 'dsh:42:save_worklog:hash', before, after },
  )).resolves.toBe(true);
  const row = state.rows[0];
  expect(row).toMatchObject({
    tool_id: 'save_worklog', source: 'dsh_ai_panel', actor: 'local_user',
    action_id: 'dsh:42:save_worklog:hash', before_json: 'null',
    after_json: JSON.stringify(after),
  });
  expect(state.columns.has('actor')).toBe(true);
  expect(state.columns.has('action_id')).toBe(true);
  expect(state.columns.has('before_json')).toBe(true);
  expect(state.columns.has('after_json')).toBe(true);
  expect(state.statements.some(({ sql }) => /created_at TEXT DEFAULT \(datetime\('now','localtime'\)\)/.test(sql))).toBe(true);
});
