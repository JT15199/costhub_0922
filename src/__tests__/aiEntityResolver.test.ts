import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  getProjects: async () => [
    { id: 1, code: 'M270', name: '27英寸项目', is_deleted: 0 },
    { id: 2, code: 'M271', name: '27英寸项目升级版', is_deleted: 0 },
    { id: 3, code: 'D1', name: '重复名称', is_deleted: 0 },
    { id: 4, code: 'D2', name: '重复名称', is_deleted: 0 },
    { id: 5, code: 'A-B', name: '短横线项目', is_deleted: 0 },
    { id: 6, code: 'AB', name: '无短横线项目', is_deleted: 0 },
    { id: 7, code: 'OTHER', name: 'M270', is_deleted: 0 },
    { id: 8, code: 'DELETED', name: '删除项目', is_deleted: 1 },
  ],
}));

import { resolveProject } from '../ai/entityResolver';

describe('项目实体解析', () => {
  it('完全匹配自动选择，模糊匹配要求确认', async () => {
    expect((await resolveProject('M270')).selected?.id).toBe(1);
    expect((await resolveProject('27英寸')).selected).toBeNull();
  });
  it('uses exact codes before names and refuses normalized collisions or duplicate names', async () => {
    expect((await resolveProject('M270')).selected?.id).toBe(1);
    expect((await resolveProject('Ｍ２７０')).selected?.id).toBe(1);
    expect((await resolveProject('M270 · 27英寸项目')).selected?.id).toBe(1);
    expect((await resolveProject('A-B')).selected?.id).toBe(5);
    expect((await resolveProject('AB')).selected?.id).toBe(6);
    expect((await resolveProject('A B')).selected).toBeNull();
    expect((await resolveProject('重复名称')).selected).toBeNull();
    expect((await resolveProject('不存在')).candidates).toEqual([]);
    expect((await resolveProject('DELETED')).selected).toBeNull();
    expect((await resolveProject('')).candidates).toEqual([]);
  });
});
