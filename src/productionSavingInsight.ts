import type { ProductionCostSaving } from './types';

export type SavingDimension = 'category' | 'project';
export type MeasureAnnualSync = { savingId: number; workLogId: number; year: number; quantity: number; sourceType: 'quote_line' | 'bom_version'; sourceId: number; quantityUnit: '件' | '台' };
export function measureAnnualSync(value: unknown): MeasureAnnualSync | null {
  const record = typeof value === 'string' ? JSON.parse(value || '{}') : value;
  const sync = (record as { annualSync?: MeasureAnnualSync } | null)?.annualSync;
  if (sync == null) return null;
  if (!['quote_line', 'bom_version'].includes(sync.sourceType) || !['件', '台'].includes(sync.quantityUnit) || ![sync.savingId, sync.workLogId, sync.sourceId].every(v => Number.isSafeInteger(v) && v > 0) || !Number.isSafeInteger(sync.year) || sync.year < 2000 || sync.year > 2100 || !Number.isFinite(sync.quantity) || sync.quantity <= 0) throw new Error('年度测算关联记录无效，请先核对原跟进');
  return sync;
}
type Project = { category?: string; code?: string; name?: string };
export const productionSavingBenefit = (row: ProductionCostSaving) => Number(row.annual_benefit ?? row.unit_saving * row.annual_shipments);
const savingProject = (row: ProductionCostSaving, projects: Map<number, Project>) => {
  const project = projects.get(row.project_id), code = row.project_code || project?.code || '', name = row.project_name || project?.name || '未关联项目';
  return { key: row.project_id > 0 ? `id:${row.project_id}` : `manual:${row.project_id}:${code}:${name}`, id: row.project_id, code, name };
};
export const productionSavingGroup = (row: ProductionCostSaving, projects: Map<number, Project>, dimension: SavingDimension) =>
  dimension === 'category' ? String(projects.get(row.project_id)?.category || '').trim() || '未分类' : savingProject(row, projects).key;

export function productionSavingContributions(rows: ProductionCostSaving[], projects: Map<number, Project>, dimension: SavingDimension) {
  const groups = new Map<string, ProductionCostSaving[]>();
  for (const row of rows) {
    const value = productionSavingBenefit(row);
    if (!Number.isFinite(value) || value <= 0) continue;
    const name = productionSavingGroup(row, projects, dimension);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(row);
  }
  const total = (records: ProductionCostSaving[]) => records.reduce((sum, row) => sum + productionSavingBenefit(row), 0);
  const sorted = [...groups].map(([key, records]) => {
    const project = savingProject(records[0], projects);
    return { name: dimension === 'category' ? key : project.id > 0 ? project.code || project.name : `手账 · ${project.name}`, keys: [key], records, value: total(records) };
  }).sort((a, b) => b.value - a.value);
  const visible = sorted.length > 5 ? [...sorted.slice(0, 4), {
    name: dimension === 'category' ? '其余品类' : '其余项目', keys: sorted.slice(4).flatMap(group => group.keys),
    records: sorted.slice(4).flatMap(group => group.records), value: sorted.slice(4).reduce((sum, group) => sum + group.value, 0),
  }] : sorted;
  return visible.map(group => {
    const contributions = new Map<string, { id: number; code: string; name: string; value: number }>();
    for (const row of group.records) {
      const { key, id, code, name } = savingProject(row, projects);
      const contribution = contributions.get(key) || { id, code, name, value: 0 };
      contribution.value += productionSavingBenefit(row);
      contributions.set(key, contribution);
    }
    return { ...group, projects: [...contributions.values()].sort((a, b) => b.value - a.value) };
  });
}
