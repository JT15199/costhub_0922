import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: null as DatabaseSync | null, model: '', memory: '', progress: '', aiTitle: '',
  projects: [{ id: 1, code: 'P1', category: '显示器', name: '项目一', project_type: '在研' }],
  boms: {} as Record<number, any[]>, thinkCalls: 0,
  afterAuditRead: null as (() => void) | null,
  projectReadGate: null as Promise<void> | null, projectReads: 0,
}));
vi.mock('../db/core', () => ({ getDb: async () => ({
  select: async (sql: string, values: any[] = []) => {
    const rows = state.db!.prepare(sql).all(...values);
    if (sql === 'SELECT * FROM audit_findings ORDER BY id' && state.afterAuditRead) {
      const callback = state.afterAuditRead; state.afterAuditRead = null; callback();
    }
    return rows;
  },
  execute: async (sql: string, values: any[] = []) => {
    const result = state.db!.prepare(sql).run(...values);
    return { rowsAffected: result.changes, lastInsertId: result.lastInsertRowid };
  },
}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => ({ success: true })) }));
vi.mock('../db', async () => {
  const compare = await import('../db/compare');
  const settings = await import('../db/settings');
  return {
    ...compare, ...settings,
    getProjects: async () => { state.projectReads++; await state.projectReadGate; return state.projects; },
    getProjectBOMs: async (id: number) => state.boms[id] || [],
    getTargets: async () => [{ domain: '硬件类', target_cost: 1000 }],
    getProjectCostSnapshots: async () => [], getInsights: compare.getInsights,
    getAllSkuDiffs: async () => ({}), getAllSkus: async () => [],
    getPartSuppliers: async () => [], getPartsSpecsMap: async () => ({}),
  };
});
vi.mock('../ollama', () => ({
  logLocalAICall: vi.fn(),
  startOllamaStream: vi.fn((_url, _model, _messages, token, _thinking, done) => {
    token(JSON.stringify({ findings: [{ title: state.aiTitle, detail: '核对原表税运口径', objects: ['P1'], suggestion: '联系供应商确认' }] }));
    done();
  }),
}));
vi.mock('../db/advisor', () => ({ getAdvisorInsights: async () => [] }));
vi.mock('../db/goals', () => ({
  getActiveGoals: async () => [{ id: 1, text: '复核报价', progress: state.progress }],
  appendGoalProgress: async (_id: number, text: string) => { state.progress = text; },
}));
vi.mock('../db/memory', () => ({
  getMemoryContext: async () => state.memory,
  setMemory: async (_key: string, text: string) => { state.memory = text; },
}));
vi.mock('../db/think', () => ({ getThinkLogs: async () => [], saveThinkLog: async () => 1 }));
vi.mock('../aiTools', () => ({ listTools: () => [], executeTool: vi.fn() }));
vi.mock('../thinkEngine', () => ({
  buildThinkSystemPrompt: () => '后台分析', cleanProtocolText: (text: string) => text,
  runThinkLoop: async () => { state.thinkCalls++; return { finalText: 'P1 应先核对报价税运口径，再分析成本。', rounds: 1, clouds: [] }; },
}));
vi.mock('../verifyConclusion', () => ({ verifyConclusionNumbers: () => ({ unverified: [] }) }));

import { getAuditFindings, replaceAuditFindings, dismissAuditFinding, markAuditRead } from '../auditStore';
import { runAutoAudit, isDuplicateFinding, computeAuditFingerprint } from '../autoAudit';
import { runAutoCompare } from '../autoCompare';
import { upsertInsight, markInsightRead } from '../db/compare';
import { runAutoThink } from '../autoThink';
import { setSetting } from '../db/settings';

beforeEach(() => {
  state.db = new DatabaseSync(':memory:');
  state.db.exec(`CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE part_aliases(module_name TEXT, alias_name TEXT, alias_model TEXT, source TEXT);
    CREATE TABLE part_compare_cache(category TEXT, module_name TEXT, fingerprint TEXT, result_json TEXT, identified_at TEXT);
    CREATE TABLE part_insights(id INTEGER PRIMARY KEY, category TEXT, module_name TEXT, insight_json TEXT, status TEXT, updated_at TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);`);
  state.projects = [{ id: 1, code: 'P1', category: '显示器', name: '项目一', project_type: '在研' }];
  state.boms = { 1: [
    { part_id: 1, part_name: '面板', part_model: 'A', part_cost: 100, quantity: 1, module_name: '显示', main_category: '硬件类' },
    { part_id: 2, part_name: '电源', part_model: 'B', part_cost: 100, quantity: 1, module_name: '电源', main_category: '硬件类' },
  ] };
  state.memory = ''; state.progress = ''; state.thinkCalls = 0;
  state.afterAuditRead = null;
  state.projectReadGate = null; state.projectReads = 0;
  state.aiTitle = 'P1 缺少税运条件';
  vi.stubGlobal('window', new EventTarget());
});
afterEach(() => { state.db?.close(); vi.unstubAllGlobals(); });

it('忽略的巡检历史继续参与去重，数据变更后的换说法不会生成新的未读项', async () => {
  await setSetting('local_ai_model', 'test-model');
  await runAutoAudit();
  const initial = (await getAuditFindings()).find(f => f.source === 'ai')!;
  expect(initial).toBeTruthy();
  await dismissAuditFinding(initial.id!);
  expect(await getAuditFindings()).toEqual([]);
  state.boms[1].forEach(b => { b.part_cost = 110; });
  state.aiTitle = 'P1 采购条件缺失，需核对税运条件';
  await runAutoAudit();
  expect(await getAuditFindings()).toEqual([]);
  expect(state.db!.prepare("SELECT COUNT(*) n FROM audit_findings WHERE source='ai'").get()).toMatchObject({ n: 1 });
});

it('同轮重复发现只保存一次，旧重复未读项不盖过人工已读／忽略状态', async () => {
  const finding = { type: 'ai_insight', title: 'P1 缺少税运条件', detail: '核对原报价', objects: '["P1"]', source: 'ai' as const, status: 'unread' as const, level: 'info' as const };
  expect(await replaceAuditFindings([finding, { ...finding, title: 'P1 需核对税运条件' }])).toBe(1);
  const initial = (await getAuditFindings())[0];
  await markAuditRead(initial.id!);
  state.db!.prepare("INSERT INTO audit_findings(type,title,objects,status,source) VALUES(?,?,?,?,?)").run('ai_insight','P1 税运条件不全','["P1"]','unread','ai');
  await replaceAuditFindings([]);
  expect((await getAuditFindings()).every(f => f.status === 'read')).toBe(true);
});

it('相似问题在不同项目上仍是独立发现，项目代号的数字不会被去掉', () => {
  expect(isDuplicateFinding('P2 成本偏高', [{ title: 'P1 成本偏高' }])).toBe(false);
  expect(isDuplicateFinding('MNT-3202「电源」成本偏高', [{ title: 'MNT-3201「电源」成本偏高' }])).toBe(false);
  expect(isDuplicateFinding('MNT-3201「电源」供应商未确认', [{ title: 'MNT-3201「电源」成本偏高' }])).toBe(false);
});

it('报价情报只改已读状态不触发 AI 重算，实际情报内容变化才触发', () => {
  const fingerprint = (status: string, insight_json = '[{"diff":20}]') => computeAuditFingerprint(state.projects, state.boms, {}, [], [{ id: 1, status, insight_json }], []);
  expect(fingerprint('read')).toBe(fingerprint('unread'));
  expect(fingerprint('read', '[{"diff":30}]')).not.toBe(fingerprint('read'));
});

it('巡检已读取旧状态后人工标记已读，后台保存不能把它重置为未读', async () => {
  const finding = { type: 'rule_no_target', title: 'P1 未设目标', detail: '', objects: '["P1"]', source: 'rule' as const, status: 'unread' as const, level: 'info' as const };
  await replaceAuditFindings([finding]);
  state.afterAuditRead = () => { state.db!.prepare("UPDATE audit_findings SET status='read'").run(); };
  await replaceAuditFindings([finding]);
  expect((await getAuditFindings())[0].status).toBe('read');
});

it('手动与后台同时触发只执行一轮，结束后下一轮仍可正常检查', async () => {
  let release!: () => void;
  state.projectReadGate = new Promise<void>(resolve => { release = resolve; });
  const first = runAutoAudit();
  await vi.waitFor(() => expect(state.projectReads).toBe(1));
  const second = runAutoAudit();
  release();
  expect((await Promise.all([first, second]))[1]).toBeNull();
  expect(state.projectReads).toBe(1);
  state.projectReadGate = null;
  expect(await runAutoAudit()).not.toBeNull();
  expect(state.projectReads).toBe(2);
});

it('标题未写项目代号时，实际涉及项目仍区分保存', async () => {
  const finding = { type: 'ai_insight', title: '缺少税运条件', detail: '', objects: '["P1"]', source: 'ai' as const, status: 'unread' as const, level: 'info' as const };
  expect(await replaceAuditFindings([finding, { ...finding, objects: '["P2"]' }])).toBe(2);
  expect((await getAuditFindings()).length).toBe(2);
});

it('报价缓存和同一组换名称／顺序不算新发现，真实改价仍提醒', async () => {
  const rows = [
    { project: 'P1', projectId: 1, name: '面板', model: 'A', cost: 100, quantity: 1 },
    { project: 'P2', projectId: 2, name: '面板', model: 'A', cost: 120, quantity: 1 },
  ];
  expect(await upsertInsight('显示器', '显示', JSON.stringify([{ name: '面板', rows }]))).toBe(1);
  await markInsightRead('显示器', '显示');
  expect(await upsertInsight('显示器', '显示', JSON.stringify([{ name: '液晶面板', reason: '模型换说法', rows: [...rows].reverse() }]))).toBe(0);
  expect(state.db!.prepare('SELECT status FROM part_insights').get()).toMatchObject({ status: 'read' });
  rows[1].cost = 130;
  expect(await upsertInsight('显示器', '显示', JSON.stringify([{ name: '液晶面板', rows }]))).toBe(1);
  expect(state.db!.prepare('SELECT status FROM part_insights').get()).toMatchObject({ status: 'unread' });
});

it('自动比价的完成回执只统计实际新增，而非每分钟把缓存结果再报一遍', async () => {
  await setSetting('local_ai_model', 'test-model');
  state.projects.push({ id: 2, code: 'P2', category: '显示器', name: '项目二', project_type: '在研' });
  state.boms[2] = state.boms[1].map(b => ({ ...b, part_cost: b.part_cost + 20 }));
  const first = await runAutoCompare();
  expect(first?.insights).toBeGreaterThan(0);
  expect((await runAutoCompare())?.insights).toBe(0);
});

it('后台分析的历史记忆和自身进度不触发下一轮，真实成本变化仍触发', async () => {
  await setSetting('local_ai_model', 'test-model');
  expect(await runAutoThink()).not.toBeNull();
  expect(state.memory).not.toBe(''); expect(state.progress).not.toBe('');
  expect(await runAutoThink()).toBeNull();
  expect(state.thinkCalls).toBe(1);
  state.boms[1][0].part_cost = 120;
  expect(await runAutoThink()).not.toBeNull();
  expect(state.thinkCalls).toBe(2);
});
