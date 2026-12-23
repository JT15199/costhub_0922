import { expect, it } from 'vitest';
import { businessReviewKey, businessTaskProgress, readBusinessTaskState, type BusinessStep } from '../ai/businessTask';
import type { AiToolManifest } from '../ai/contracts';

it('业务进度只认实际回执，审核稿和文件不计写库，重复读取采用最后结果，取消及未知不报成功', () => {
  const tools = ['prepare_quote_import_review', 'query_quote_review_draft', 'query_material_price_history', 'save_project', 'write_excel'].map(id => ({ id, name: id,
    manifest: { kind: ['save_project', 'write_excel'].includes(id) ? 'write' : 'read' } as AiToolManifest }));
  const step = (name: string, data: unknown, status: BusinessStep['status'] = 'ok', ok = true): BusinessStep => ({ name, ok, status, detail: JSON.stringify(data) });
  const progress = businessTaskProgress([
    step('prepare_quote_import_review', { projectId: 1, project: 'P1', sheets: [{ kind: 'configuration' }, { kind: 'pending' }], baseCandidate: '基础配置' }),
    step('query_quote_review_draft', { project: 'P1', totalRows: 10, pendingModuleRows: 3, unconfirmedIssueRows: 2 }),
    step('query_quote_review_draft', { project: 'P1', totalRows: 12, pendingModuleRows: 1, unconfirmedIssueRows: 0 }),
    step('query_material_price_history', { series: { id: 4 }, total: 93, projectImpactTotal: 2, projectImpacts: [{ gaps: ['原价已修订'] }, { gaps: [] }] }),
    step('write_excel', { writes: 500 }), step('save_project', { writeStatus: 'succeeded' }),
    { ...step('save_project', {}), detail: '用户取消了本次写入（新增项目），未修改任何数据。' },
    step('save_project', { writeStatus: 'unknown' }, 'unknown', false),
    step('read_excel', { writes: 999, projectId: 9 }),
  ], tools);
  expect(progress.writes).toBe(1); expect(progress.unknown).toBe(1);
  expect(progress.facts.join(' ')).toContain('审核稿 12 行'); expect(progress.facts.join(' ')).not.toContain('审核稿 10 行');
  expect(progress.facts.join(' ')).toContain('1 行模块待研发'); expect(progress.facts.join(' ')).toContain('0 行疑点待确认');
  expect(progress.reviews).toHaveLength(1); expect(progress.materials).toEqual([4]); expect(progress.reviews[0]).toMatchObject({ projectCode: 'P1' });
  const duplicate = step('save_project', { writeStatus: 'succeeded', actionId: 'same-action' });
  expect(businessTaskProgress([duplicate, duplicate], tools).writes).toBe(1);
  const interrupted = { ...duplicate, status: 'unknown' as const, ok: false };
  expect(businessTaskProgress([duplicate, interrupted], tools)).toMatchObject({ writes: 0, unknown: 1 });
  expect(businessTaskProgress([step('query_quote_review_draft', {}, 'unknown', false)], tools).unknown).toBe(0);
  expect(businessTaskProgress([step('query_quote_review_draft', {}, 'running')], tools).activeStage).toBe('核对报价草稿');
  expect(readBusinessTaskState([{ businessTask: { version: 1, runId: 'r1', outcome: 'cancelled' } }])?.outcome).toBe('cancelled');
  expect(readBusinessTaskState([{ businessTask: { version: 1, runId: 'r1', outcome: 'fake success' } }])).toBeUndefined();
  const separateSources = businessTaskProgress([
    step('prepare_quote_import_review', { projectId: 1, project: 'P1', fileHash: 'source-a' }),
    step('prepare_quote_import_review', { projectId: 1, project: 'P1', fileHash: 'source-b' }),
    step('query_quote_review_draft', { projectId: 1, project: 'P1', hash: 'source-a' }),
  ], tools);
  expect(separateSources.reviews).toHaveLength(2);
  expect(separateSources.reviews.map(review => review.fileHash).sort()).toEqual(['source-a', 'source-b']);
  expect(new Set(separateSources.reviews.map(businessReviewKey)).size).toBe(2);
  const sameFile=businessTaskProgress([[1,4],[2,5],[1,7]].map(([projectId,batchId])=>step('query_quote_review_draft',{projectId,batchId,hash:'same-file'})),tools);
  expect(sameFile.reviews.map(row=>[row.projectId,row.batchId])).toEqual([[1,4],[2,5],[1,7]]);
  expect(new Set(sameFile.reviews.map(businessReviewKey)).size).toBe(3);
});
