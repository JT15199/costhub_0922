import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@tauri-apps/api/core',()=>({invoke:vi.fn(async(command:string)=>{
  if(command==='begin_ai_write')return {name:'isolated-before-write.db'};
  if(command==='finish_ai_write')return;
  throw new Error(command);
})}));

const db = vi.hoisted(() => {
  const state: any = { parts: [], projects: [], boms: [], targets: [], measures: [], worklogs: [], quoteReviews: [], hidePartAfterWrite: false, managedFee: null };
  let next = 1;
  return {
    state,
    reset() { state.parts = []; state.projects = []; state.boms = []; state.targets = []; state.measures = []; state.worklogs = []; state.quoteReviews = []; state.hidePartAfterWrite = false; state.managedFee=null; next = 1; },
    getCategoryPlatformFeeRate: vi.fn(async () => state.managedFee),
    getProjects: vi.fn(async () => state.projects),
    getProjectBOMs: vi.fn(async (projectId: number) => state.boms.filter((row: any) => row.project_id === projectId)),
    getTargets: vi.fn(async (projectId: number) => state.targets.filter((row: any) => row.project_id === projectId)),
    getProjectCostSnapshots: vi.fn(async () => []), getTenderOverview: vi.fn(async () => ({})), getTenderMatrix: vi.fn(async () => []), localNow: vi.fn(() => '2026-09-23 10:00:00'),
    getParts: vi.fn(async (search = '') => state.parts.filter((row: any) => !search || row.name.includes(search))),
    getPart: vi.fn(async (id: number) => state.hidePartAfterWrite ? null : state.parts.find((row: any) => row.id === id) || null),
    savePart: vi.fn(async (row: any) => { if (row.id) Object.assign(state.parts.find((item: any) => item.id === row.id), row); else { row = { id: next++, ...row }; state.parts.push(row); } return row.id; }),
    getProject: vi.fn(async (id: number) => state.projects.find((row: any) => row.id === id) || null),
    saveProject: vi.fn(async (row: any) => { if (row.id) Object.assign(state.projects.find((item: any) => item.id === row.id), row); else { row = { id: next++, ...row }; state.projects.push(row); } return row.id; }),
    addBOMItem: vi.fn(async (projectId: number, partId: number, quantity: number, moduleName: string, remark: string) => { const part = state.parts.find((row: any) => row.id === partId); const row = { id: next++, project_id: projectId, part_id: partId, part_name: part.name, part_model: part.model, quantity, module_name: moduleName, remark }; state.boms.push(row); return row.id; }),
    updateBOMItem: vi.fn(async (id: number, quantity: number, moduleName: string, remark: string) => { Object.assign(state.boms.find((row: any) => row.id === id), { quantity, module_name: moduleName, remark }); return id; }),
    getProjectTargets: vi.fn(async (projectId: number) => state.targets.filter((row: any) => row.project_id === projectId)),
    saveTarget: vi.fn(async (row: any) => { if (row.id) Object.assign(state.targets.find((item: any) => item.id === row.id), row); else { row = { id: next++, ...row }; state.targets.push(row); } return row.id; }),
    getMeasures: vi.fn(async (projectId: number) => state.measures.filter((row: any) => row.project_id === projectId)),
    saveMeasure: vi.fn(async (row: any) => { if (row.id) Object.assign(state.measures.find((item: any) => item.id === row.id), row); else { row = { id: next++, ...row }; state.measures.push(row); } return row.id; }),
    getWorkLog: vi.fn(async (id: number) => state.worklogs.find((row: any) => row.id === id) || null),
    saveWorkLog: vi.fn(async (row: any) => { if (row.id) Object.assign(state.worklogs.find((item: any) => item.id === row.id), row); else { row = { id: next++, ...row }; state.worklogs.push(row); } return row.id; }),
    saveQuoteReviewLog: vi.fn(async (quoteInput: string, verdictSummary: string) => { const row = { id: next++, quote_input: quoteInput, verdict_summary: verdictSummary }; state.quoteReviews.push(row); return row.id; }),
    getQuoteReviewLogs: vi.fn(async (limit = 10) => [...state.quoteReviews].sort((a: any, b: any) => b.id - a.id).slice(0, limit)),
  };
});

vi.mock('../db', () => ({
  getProjects: db.getProjects, getProjectBOMs: db.getProjectBOMs, getTargets: db.getTargets,
  getProjectCostSnapshots: db.getProjectCostSnapshots, getTenderOverview: db.getTenderOverview,
  getTenderMatrix: db.getTenderMatrix, localNow: db.localNow,
}));
vi.mock('../db/parts', () => ({ getPart: db.getPart, getParts: db.getParts, savePart: db.savePart }));
vi.mock('../db/projects', () => ({
  getCategoryPlatformFeeRate: db.getCategoryPlatformFeeRate,
  getProject: db.getProject, addBOMItem: db.addBOMItem, updateBOMItem: db.updateBOMItem,
  getMeasures: db.getMeasures, getTargets: db.getProjectTargets, saveMeasure: db.saveMeasure,
  saveProject: db.saveProject, saveTarget: db.saveTarget,
  saveQuoteReviewLog: db.saveQuoteReviewLog, getQuoteReviewLogs: db.getQuoteReviewLogs,
}));
vi.mock('../db/worklog', () => ({ getWorkLog: db.getWorkLog, saveWorkLog: db.saveWorkLog }));

import { executeStructuredTool, previewStructuredWrite, STRUCTURED_WRITE_TOOL_IDS } from '../ai/toolRegistry';

async function save(name: string, args: Record<string, unknown>) {
  const preview = await previewStructuredWrite(name, args);
  return executeStructuredTool({ name, args }, { confirmed: true, actionId: 'session-1:call-1', previewToken: preview.token });
}

beforeEach(() => { db.reset(); vi.clearAllMocks(); });

describe('有限结构化业务写入', () => {
  it('项目写入预览采用品类统一平台分摊费，拒绝覆盖及过期费率预览',async()=>{
    db.state.managedFee=3.25;
    const args={action:'create',code:'FEE',name:'统一费率项目',category:'显示器'};
    const preview=await previewStructuredWrite('save_project',args);expect(preview.after.platform_fee_rate).toBe(3.25);
    db.state.managedFee=4;
    expect((await executeStructuredTool({name:'save_project',args},{confirmed:true,actionId:'fee1',previewToken:preview.token})).ok).toBe(false);expect(db.saveProject).not.toHaveBeenCalled();
    await expect(previewStructuredWrite('save_project',{...args,platform_fee_rate:1})).rejects.toThrow('统一管理');
    expect((await save('save_project',args)).ok).toBe(true);expect(db.state.projects[0].platform_fee_rate).toBe(4);
  });
  it('将专用及通用写工具都纳入同一结构化工具链', () => {
    expect(STRUCTURED_WRITE_TOOL_IDS).toEqual(['write_business_data', 'save_business_tool', 'save_part', 'save_project', 'save_project_bom_item', 'save_project_target', 'save_project_measure', 'save_worklog', 'save_quote_review', 'save_competitor', 'save_supplier_profile','save_project_sku']);
  });

  it('没有本次确认、actionId 或预览凭据时拒绝写入', async () => {
    const args = { action: 'create', name: 'Driver IC', model: 'D1', cost: 2.5 };
    const preview = await previewStructuredWrite('save_part', args);
    const result = await executeStructuredTool({ name: 'save_part', args }, { confirmed: false, actionId: 'a', previewToken: preview.token });
    expect(result.ok).toBe(false);
    expect(db.savePart).not.toHaveBeenCalled();
  });

  it('新建器件后读回核对，并在确认前后数据变化时拒绝过期预览', async () => {
    const create = { action: 'create', name: 'Driver IC', model: 'D1', cost: 2.5 };
    const saved = await save('save_part', create);
    expect(saved).toMatchObject({ ok: true, data: { writeStatus: 'succeeded', id: 1 } });
    expect(db.state.parts[0]).toMatchObject({ name: 'Driver IC', model: 'D1', cost: 2.5 });

    const update = { action: 'update', part_id: 1, cost: 3 };
    const preview = await previewStructuredWrite('save_part', update);
    db.state.parts[0].cost = 2.75;
    const stale = await executeStructuredTool({ name: 'save_part', args: update }, { confirmed: true, actionId: 's:c2', previewToken: preview.token });
    expect(stale.ok).toBe(false);
    expect(stale.summary).toContain('已变化');
    expect(db.state.parts[0].cost).toBe(2.75);
  });

  it('项目创建/修改只作用于显式 project_id，且读回成功', async () => {
    const created = await save('save_project', { action: 'create', code: 'P100', name: '项目一' });
    expect(created).toMatchObject({ ok: true, data: { writeStatus: 'succeeded', id: 1 } });
    const updated = await save('save_project', { action: 'update', project_id: 1, name: '项目一改名' });
    expect(updated.ok).toBe(true);
    expect(db.state.projects[0].name).toBe('项目一改名');
  });

  it('BOM 增改受项目范围约束，目标与降本措施需精确指向项目', async () => {
    db.state.projects = [{ id: 1, code: 'P100', name: '项目一' }, { id: 2, code: 'P200', name: '项目二' }];
    db.state.parts = [{ id: 3, name: 'Driver IC', model: 'D1', cost: 2.5 }];
    const added = await save('save_project_bom_item', { action: 'add', project_code: 'P100', part_id: 3, quantity: 2, module_name: 'Panel' });
    expect(added).toMatchObject({ ok: true, data: { writeStatus: 'succeeded', id: 1 } });
    expect((await save('save_project_bom_item', { action: 'update', project_code: 'P100', bom_id: 1, quantity: 4 })).ok).toBe(true);
    await expect(previewStructuredWrite('save_project_bom_item', { action: 'update', project_code: 'P200', bom_id: 1, quantity: 5 })).rejects.toThrow('不属于指定项目');

    const target = await save('save_project_target', { action: 'create', project_code: 'P100', domain: 'Panel', target_cost: 100 });
    expect(target.ok).toBe(true);
    const targetId = Number((target.data as any).id);
    expect((await save('save_project_target', { action: 'update', project_code: 'P100', target_id: targetId, domain: 'Panel', target_cost: 90 })).ok).toBe(true);
    const measure = await save('save_project_measure', { action: 'create', project_code: 'P100', measure: '统一Driver IC', realized_saving: 0 });
    expect(measure.ok).toBe(true);
    const measureId = Number((measure.data as any).id);
    expect((await save('save_project_measure', { action: 'update', project_code: 'P100', measure_id: measureId, measure: '统一Driver IC', forecast_saving: 12 })).ok).toBe(true);
    expect(db.state.measures[0].forecast_saving).toBe(12);
  });

  it('手账更新不能跨项目，且写入后校验失败会标记结果未知', async () => {
    db.state.projects = [{ id: 1, code: 'P100', name: '项目一' }, { id: 2, code: 'P200', name: '项目二' }];
    const log = await save('save_worklog', { action: 'create', project_code: 'P100', title: '报价跟进', content: '已联系供应商', category: '跟进' });
    expect(log.ok).toBe(true);
    await expect(previewStructuredWrite('save_worklog', { action: 'update', project_code: 'P200', worklog_id: 1, title: '越界修改' })).rejects.toThrow('不属于指定项目');
    db.state.hidePartAfterWrite = true;
    const unknown = await save('save_part', { action: 'create', name: 'Panel IC', model: 'A1', cost: 1 });
    expect(unknown.ok).toBe(false);
    expect(unknown.data).toMatchObject({ writeStatus: 'unknown' });
  });

  it('审价分析不再声明为写操作，保存历史必须预览确认并读回', async () => {
    const { getToolManifest } = await import('../ai/toolRegistry');
    expect(getToolManifest('quote_review')).toMatchObject({ kind: 'calculate', requiresConfirmation: false });
    const args = { action: 'create', quote_input: 'Panel IC：¥12', verdict_summary: 'Panel IC：待补证据' };
    const preview = await previewStructuredWrite('save_quote_review', args);
    const denied = await executeStructuredTool({ name: 'save_quote_review', args }, { confirmed: false, actionId: 's:c3', previewToken: preview.token });
    expect(denied.ok).toBe(false);
    expect(db.saveQuoteReviewLog).not.toHaveBeenCalled();

    const saved = await save('save_quote_review', args);
    expect(saved).toMatchObject({ ok: true, data: { writeStatus: 'succeeded', id: 1 } });
    expect(db.state.quoteReviews[0]).toMatchObject({ quote_input: args.quote_input, verdict_summary: args.verdict_summary });
  });
});
