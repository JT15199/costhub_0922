import { afterEach, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => bridge);
let db: DatabaseSync;
afterEach(() => { db?.close(); vi.resetModules(); });

it('fresh SQLite: concurrent locked reads and immediate default login wait for schema; existing password survives; I/O errors are not wrong-password results', async () => {
  db = new DatabaseSync(':memory:');
  let fail = false;
  bridge.invoke.mockImplementation(async (command: string, args: any) => {
    await new Promise(resolve => setTimeout(resolve, 0));
    if (command === 'get_db_path' || command === 'sql_load') return 'sqlite:test';
    if (command === 'sql_close') return true;
    const { query, values } = args.request;
    if (fail && query.includes('auth_password') || fail && values?.includes('auth_password_hash')) throw new Error('disk read failed');
    const statement = db.prepare(query);
    if (command === 'sql_select') return statement.all(...values);
    const result = statement.run(...values);
    return { rowsAffected: result.changes, lastInsertId: Number(result.lastInsertRowid) };
  });
  const core = await import('../db/core');
  const auth = await import('../db/auth');
  const results = await Promise.all([
    core.getDb().then(d => d.select('SELECT * FROM projects')),
    auth.ensureAuthPassword(), auth.verifyPassword('666666'), auth.verifyPassword('wrong'),
  ]);
  expect(results).toEqual([[], undefined, true, false]);
  expect(db.prepare("SELECT key, value FROM settings WHERE key IN ('local_ai_backend', 'local_ai_base_url') ORDER BY key").all()).toEqual([
    { key: 'local_ai_backend', value: 'llama.cpp' },
    { key: 'local_ai_base_url', value: 'http://127.0.0.1:8080' },
  ]);
  expect(await auth.getUsername()).toBe('admin');
  expect(await auth.changePassword('666666', 'custom-secret')).toMatchObject({ ok: true });
  await core.closeDbConnections();
  await Promise.all([auth.ensureAuthPassword(), core.getDb()]);
  expect(await auth.verifyPassword('666666')).toBe(false);
  expect(await auth.verifyPassword('custom-secret')).toBe(true);
  fail = true;
  await expect(auth.verifyPassword('666666')).rejects.toThrow('disk read failed');
  fail = false;
  expect(await auth.verifyPassword('custom-secret')).toBe(true);
  await core.closeDbConnections();
  db.close(); db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); INSERT INTO settings VALUES ('local_ai_base_url', 'http://localhost:11434')");
  await core.getDb();
  expect(db.prepare("SELECT value FROM settings WHERE key = 'local_ai_backend'").get()?.value).toBe('ollama');
  expect(db.prepare("SELECT value FROM settings WHERE key = 'local_ai_base_url'").get()?.value).toBe('http://localhost:11434');
}, 20000);
