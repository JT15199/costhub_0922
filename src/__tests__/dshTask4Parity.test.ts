import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const data = vi.hoisted(() => ({ projects: [] as any[], boms: [] as any[], targets: [] as any[], overview: {} as any, matrix: [] as any[] }));
vi.mock('../db', () => ({
  getProjects: async () => data.projects,
  getProjectBOMs: async () => data.boms,
  getTargets: async () => data.targets,
  getProjectCostSnapshots: async () => [],
  getTenderOverview: async () => data.overview,
  getTenderComparison: async (_projectId: number, config = '标准版') => ({
    config, configs: ['标准版'], matrix: data.matrix,
    suppliers: data.overview.batches.filter((batch: any) => batch.id >= 3).map((batch: any) => ({
      name: batch.supplierName, batchId: batch.id, price: batch.totalAmount, currency: 'CNY',
    })),
  }),
  localNow: () => '2026-09-24 10:00:00',
}));

import { executeStructuredTool } from '../ai/toolRegistry';

const fixture = JSON.parse(readFileSync(new URL('../../tools/dsh-runtime/task4/fixture.json', import.meta.url), 'utf8'));

describe('任务 4 DSH 与 Pi 只读金额口径', () => {
  it('在共享 fixture 上保持 BOM 和有值报价一致，并把缺报价作为 null', async () => {
    data.projects = [{
      id: fixture.project.id, code: fixture.project.code, name: fixture.project.name,
      project_type: fixture.project.projectType, tier: fixture.project.tier, status: fixture.project.status,
      category: fixture.project.category, is_deleted: 0, created_at: fixture.project.createdAt,
    }];
    data.boms = fixture.bom.map((row: any) => ({
      id: row.id, project_id: row.projectId, part_id: row.partId, module_name: row.module,
      quantity: row.quantity, cost: row.cost, part_cost: row.partCost, price_state: row.priceState,
      part_name: row.partName, part_model: row.partModel, main_category: row.mainCategory, is_deleted: 0,
    }));
    data.targets = fixture.targets.map((row: any) => ({
      id: row.id, project_id: row.projectId, version_id: row.versionId,
      domain: row.domain, target_cost: row.targetCost, status: row.status,
    }));
    data.overview = {
      batches: fixture.batches.map((row: any) => ({ id: row.id, supplierName: row.supplier, totalAmount: row.total, quotedAt: row.quotedAt, createdAt: row.quotedAt })),
      currentRound: { id: 2, roundNo: 2, name: '目标价' },
      summary: { supplierCount: 3, lineCount: 3, comparableCoverage: 1, theoreticalLow: 8, opportunity: 2 },
    };
    data.matrix = [{
      key: 'PANEL-11|panel-11|显示模块', moduleName: '显示模块', materialName: '面板', model: 'PANEL-11', specs: '', quantity: 2,
      offers: Object.fromEntries(fixture.quoteLines.filter((line: any) => line.batchId >= 3).map((line: any) => {
        const supplierName = fixture.batches.find((batch: any) => batch.id === line.batchId).supplier;
        return [supplierName, {
          quoteLineId: line.id, batchId: line.batchId, supplierName, unitPrice: line.unitPrice,
          lineTotal: line.lineTotal, quantity: line.quantity, relationType: line.relation, confidence: line.confidence,
          terms: { currency: 'CNY' }, priceState: line.unitPrice == null ? 'unknown' : 'confirmed',
          comparisonIssues: line.unitPrice == null ? ['价格待补'] : [],
        }];
      })),
      comparableLow: { supplierName: 'Supplier A', unitPrice: 4, lineTotal: 8, quoteLineId: 3 }, opportunity: 2,
    }];

    const bom = await executeStructuredTool({ name: 'query_project_bom', args: { project_code: fixture.project.code } });
    const bomData = bom.data as any;
    expect(bomData.total).toBeNull();
    expect(bomData.rows.map((row: any) => [row.bomId, row.unitCost, row.extendedCost])).toEqual([[1, 3, 6], [2, null, null]]);

    const quote = await executeStructuredTool({ name: 'query_tender_analysis', args: { project_code: fixture.project.code } });
    const quoteData = quote.data as any;
    expect(quoteData.rows[0].offers.find((row: any) => row.supplier === 'Supplier A')).toMatchObject({ unitPrice: 4, lineTotal: 8 });
    expect(quoteData.rows[0].offers.find((row: any) => row.supplier === 'Supplier C')).toMatchObject({ unitPrice: 5, lineTotal: 10 });
    expect(quoteData.rows[0].opportunity).toBe(2);
    expect(quoteData.config).toBe('标准版');
    expect(quoteData.rows[0].offers.find((row: any) => row.supplier === 'Supplier B')).toMatchObject({ unitPrice: null, lineTotal: null, priceState: 'unknown' });

    const targets = await executeStructuredTool({ name: 'query_target_status', args: { project_code: fixture.project.code } });
    expect(targets.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ domain: '硬件类', actual: 6, target: 5, gap: 1, achievementRate: 80, missed: true }),
      expect.objectContaining({ domain: '电源类', actual: null, gap: null, achievementRate: null }),
    ]));
  });
});
