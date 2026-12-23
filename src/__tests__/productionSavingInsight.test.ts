import { expect, it } from 'vitest';
import { productionSavingBenefit, productionSavingContributions, productionSavingGroup } from '../productionSavingInsight';
import type { ProductionCostSaving } from '../types';

it('groups actual project categories, sums each project and preserves folded detail keys without guessing manual projects', () => {
  const projects = new Map([
    [1, { category: '显示器', code: 'A', name: '显示器 A' }], [2, { category: '显示器', code: 'B', name: '显示器 B' }],
    [3, { category: 'Dock' }], [4, { category: '键盘' }], [5, { category: '自定义仪器' }], [6, { category: '鼠标' }], [7, { category: '' }],
  ]);
  const row = (project_id: number, value: number, extra: Partial<ProductionCostSaving> = {}): ProductionCostSaving =>
    ({ project_id, saving_year: 2026, module_name: '整机', unit_saving: value, annual_shipments: 1, ...extra });
  const rows = [row(1, 200), row(1, 100, { module_name: '电源' }), row(2, 100), row(3, 300), row(4, 200), row(5, 150), row(6, 100), row(7, 50),
    row(-1, 25, { project_name: '显示器 A', project_code: 'A' }), row(1, 999, { annual_benefit: 0 }), row(1, Infinity)];
  const category = productionSavingContributions(rows, projects, 'category');
  expect(category.map(group => [group.name, group.value])).toEqual([['显示器', 400], ['Dock', 300], ['键盘', 200], ['自定义仪器', 150], ['其余品类', 175]]);
  expect(category[0].projects.map(project => [project.code, project.value])).toEqual([['A', 300], ['B', 100]]);
  expect(category[4].keys).toEqual(['鼠标', '未分类']);
  expect(category[4].projects.map(project => [project.id, project.value])).toEqual([[6, 100], [7, 50], [-1, 25]]);
  expect(productionSavingGroup(rows[8], projects, 'category')).toBe('未分类');
  expect(rows.filter(row => category[4].keys.includes(productionSavingGroup(row, projects, 'category')))).toHaveLength(3);
  const projectGroups = productionSavingContributions(rows, projects, 'project');
  expect(projectGroups.reduce((sum, group) => sum + group.value, 0)).toBe(1225);
  expect(projectGroups.find(group => group.keys.includes('id:1'))?.value).toBe(300);
  expect(projectGroups.at(-1)?.name).toBe('其余项目');
  expect(projectGroups.at(-1)?.projects.some(project => project.id === -1)).toBe(true);
  expect(productionSavingBenefit(rows[9])).toBe(0);
  expect(productionSavingContributions([], projects, 'category')).toEqual([]);
});
