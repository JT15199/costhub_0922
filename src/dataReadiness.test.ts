// 数据就绪度纯函数测试（v2.3.19，2026-08-18）
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

const select = vi.hoisted(() => vi.fn());
const detectLocal = vi.hoisted(() => vi.fn());
const localBackend = vi.hoisted(() => vi.fn());
vi.mock('./db/core', () => ({ getDb: async () => ({ select }) }));
vi.mock('./aiStatus', () => ({ detectOllama: detectLocal }));
vi.mock('./localBackend', () => ({ getLocalBackend: localBackend }));

import { getDataReadiness, readinessToText, type ReadinessItem } from './dataReadiness';

const mk = (level: 'ok' | 'partial' | 'missing'): ReadinessItem => ({
  key: 'k', name: '能力', level, have: '现状', impact: '影响描述', suggestion: '',
});

describe('readinessToText', () => {
  it('ok 项用「现在能」前缀', () => {
    const t = readinessToText([mk('ok')]);
    expect(t).toContain('✅ 有');
    expect(t).toContain('现在能：影响描述');
  });
  it('missing/partial 项用「缺了会」前缀', () => {
    expect(readinessToText([mk('missing')])).toContain('❌ 缺');
    expect(readinessToText([mk('missing')])).toContain('缺了会：影响描述');
    expect(readinessToText([mk('partial')])).toContain('⚠️ 半');
    expect(readinessToText([mk('partial')])).toContain('缺了会：影响描述');
  });
  it('有建议时追加建议行', () => {
    const t = readinessToText([{ ...mk('missing'), suggestion: '去补原声' }]);
    expect(t).toContain('建议：去补原声');
  });
  it('多行之间空行分隔，每项含名称', () => {
    const t = readinessToText([mk('ok'), { ...mk('missing'), name: '原声' }]);
    expect(t.split('\n\n')).toHaveLength(2);
    expect(t).toContain('【能力】');
    expect(t).toContain('【原声】');
  });
  it('空数组返回空串', () => {
    expect(readinessToText([])).toBe('');
  });
  it('检查失败与缺数据分开', () => {
    expect(readinessToText([{ ...mk('missing'), level: 'unknown' }])).toContain('❓待检查');
    expect(readinessToText([{ ...mk('missing'), level: 'unknown' }])).toContain('检查状态：影响描述');
  });
});

describe('getDataReadiness', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE projects (id INTEGER, category TEXT, is_deleted INTEGER);
      CREATE TABLE project_boms (id INTEGER, project_id INTEGER, is_deleted INTEGER);
      CREATE TABLE parts (id INTEGER);
      CREATE TABLE part_suppliers (part_id INTEGER);
      CREATE TABLE project_targets (project_id INTEGER, status TEXT);
      CREATE TABLE competitors (id INTEGER);
      CREATE TABLE competitor_boms (competitor_id INTEGER);
      CREATE TABLE voice_item (id INTEGER);
      CREATE TABLE project_spec_templates (project_id INTEGER);
      INSERT INTO projects VALUES (1, '显示器', 0), (2, '显示器', 0), (3, '显示器', 1);
      INSERT INTO project_boms VALUES (1, 1, 0), (2, 2, 1), (3, 3, 0);
      INSERT INTO parts VALUES (1), (2);
      INSERT INTO part_suppliers VALUES (1), (1);
      INSERT INTO project_targets VALUES (1, 'draft'), (1, 'superseded'), (3, 'draft');
      INSERT INTO competitors VALUES (1), (2);
      INSERT INTO competitor_boms VALUES (1);
      INSERT INTO voice_item VALUES (1);
      INSERT INTO project_spec_templates VALUES (1), (3);
    `);
    select.mockReset().mockImplementation(async (sql: string) => db.prepare(sql).all());
    detectLocal.mockReset().mockResolvedValue({ connected: false, reason: 'offline', backend: 'llama.cpp', model: '' });
    localBackend.mockReset().mockResolvedValue('llama.cpp');
  });
  afterEach(() => db.close());

  it('固定两次查询汇总有效项目、BOM、竞品和可选表', async () => {
    const items = await getDataReadiness();
    expect(select).toHaveBeenCalledTimes(2);
    expect(items.find(item => item.key === 'cost')?.have).toBe('项目 2 个，其中有 BOM 的 1 个');
    expect(items.find(item => item.key === 'compare')?.have).toBe('有 1 个品类有 ≥2 个项目');
    expect(items.find(item => item.key === 'review')?.have).toBe('器件 2 种，有供应商报价的 1 种');
    expect(items.find(item => item.key === 'target')?.have).toBe('1 个项目设了目标成本');
    expect(items.find(item => item.key === 'bench')?.have).toBe('竞品 2 个，有 BOM 估算的 1 个');
    expect(items.find(item => item.key === 'spec')?.have).toBe('已设 1 个规格分类');
    expect(items.find(item => item.key === 'brain')?.have).toBe('llama.cpp 服务未连接');
  });

  it('可选表未创建时为零，数据库错误则上报检查失败', async () => {
    db.exec('DROP TABLE voice_item; DROP TABLE project_spec_templates;');
    const items = await getDataReadiness();
    expect(items.find(item => item.key === 'voice')?.have).toBe('已导入原声 0 条');
    expect(items.find(item => item.key === 'spec')?.have).toBe('未设规格分类');
    select.mockRejectedValueOnce(new Error('database is locked'));
    await expect(getDataReadiness()).rejects.toThrow('database is locked');
  });

  it('探测异常显示待检查，而不是误报模型未配置', async () => {
    detectLocal.mockResolvedValue({ connected: false, reason: 'error', model: '' });
    const brain = (await getDataReadiness()).find(item => item.key === 'brain');
    expect(brain?.level).toBe('unknown');
    expect(brain?.have).toBe('本地模型状态检查失败');
    expect(brain?.suggestion).toContain('llama-server');
  });
});
