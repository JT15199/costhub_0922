import { describe, expect, it, vi } from 'vitest';
import { Compile } from 'typebox/compile';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { schemaFor, validateNestedArgs } from '../ai/toolSchema';
import { createDiscoveryTools, discoverTools, formatToolCatalog, parseActivatedToolIds, selectedToolIds } from '../ai/toolSelection';

describe('dynamic business tool catalog', () => {
  it('keeps native discovery and nested SKU validation strict without runtime code evaluation', () => {
    const discovery = createDiscoveryTools()[0];
    const parameters = schemaFor(discovery);
    expect(Compile(parameters).IsAccelerated()).toBe(false);
    const evalProbe = vi.spyOn(globalThis, 'Function').mockImplementation(() => { throw new EvalError('CSP blocks code evaluation'); });
    try {
      expect(validateToolArguments({ name: discovery.id, description: discovery.desc, parameters }, { type: 'toolCall', id: 'discovery', name: discovery.id, arguments: { query: 'query_sku_merge_candidates' } })).toEqual({ query: 'query_sku_merge_candidates' });
      const tool = discoverTools('prepare_sku_bom_review').find(t => t.id === 'prepare_sku_bom_review')!;
      const args = { project_code: 'P', sku_code: 'S', add_items: [{ module: '包装', name: '标签', quantity: 1, unit_price: 0 }] };
      expect(() => validateNestedArgs(tool, args)).not.toThrow();
      for (const item of [{ ...args.add_items[0], quantity: 0 }, { ...args.add_items[0], unit_price: -1 }, { ...args.add_items[0], approved: true }, ...[null, '', false, undefined].map(unit_price => ({ ...args.add_items[0], unit_price }))]) {
        expect(() => validateNestedArgs(tool, { ...args, add_items: [item] })).toThrow(/Validation failed/);
      }
      expect(evalProbe).not.toHaveBeenCalled();
    } finally { evalProbe.mockRestore(); }
  });
  it('preloads a small read-only set for an explicit project query', () => {
    const ids = selectedToolIds('查询项目 M270 的 BOM 成本');
    expect(ids).toEqual(expect.arrayContaining(['discover_tools', 'activate_tools', 'ask_user', 'calc', 'now']));
    expect(ids).toContain('query_project_bom');
    expect(ids).not.toContain('import_supplier_quote');
    expect(ids.length).toBeLessThan(10);
  });

  it('loads public material research only when the query asks for current or external evidence', () => {
    expect(selectedToolIds('查询 DDR3 最新公开市场价格')).toContain('insight_material_trend');
    expect(selectedToolIds('查询项目 M270 的物料价格')).not.toContain('insight_material_trend');
  });

  it('keeps attachment reading resident while business writers remain discoverable', () => {
    const ids = selectedToolIds('分析这份附件', '供应商管理', ['supplier']);
    expect(ids).toContain('read_excel');
    expect(ids).not.toContain('write_excel');
    expect(ids).not.toContain('import_supplier_quote');
  });

  it('preloads the confirmed file writer only for requested deliverables', () => {
    const ids = selectedToolIds('比较附件并生成谈价材料和明细表', '', ['supplier']);
    expect(ids).toEqual(expect.arrayContaining(['read_excel', 'write_excel']));
  });

  it('finds real PPTX delivery and validates exact draft-backed Excel references', () => {
    expect(selectedToolIds('根据报价附件制作 PowerPoint 演示')).toContain('generate_report');
    expect(discoverTools('输出 PPTX', 'tender').map(t=>t.id)).toContain('generate_report');
    expect(selectedToolIds('参考历史项目模块划分，生成复核模板并导入', '', ['quote'])).toEqual(expect.arrayContaining(['prepare_quote_import_review','query_quote_review_draft','write_excel']));
    const tool=discoverTools('write_excel').find(t=>t.id==='write_excel')!,quote_review={project_code:'P',file_hash:'a'.repeat(64),revision:'real-revision'};
    expect(tool.params.find(p=>p.key==='quote_review')?.type).toBe('object');
    expect(()=>validateNestedArgs(tool,{quote_review})).not.toThrow();
    for(const value of [{...quote_review,file_hash:'wrong'}, {...quote_review,revision:''}, {...quote_review,approved:true},null,[]])expect(()=>validateNestedArgs(tool,{quote_review:value})).toThrow('Validation failed');
  });

  it('discovers matching tools and lists a whole domain when requested', () => {
    const projectIds = discoverTools('项目 BOM 成本').map(tool => tool.id);
    expect(projectIds).toContain('query_project_bom');
    expect(projectIds).toContain('query_project_cost');
    const fileIds = discoverTools('', 'file').map(tool => tool.id);
    expect(fileIds).toContain('read_excel');
    expect(fileIds).toContain('write_excel');
  });

  it('extracts directory terms from natural Chinese without requiring BOM wording', () => {
    const ids = discoverTools('这个项目便宜了一点但该降的还没降').map(tool => tool.id);
    expect(ids).toContain('query_project_cost');
  });

  it('finds project inventory and SKU readers for a natural configuration question', () => {
    for (const question of ['哪个项目可以用sku管理', '哪些项目适合多配置管理', '查询子项目配置']) {
      expect(discoverTools(question, 'project').slice(0, 8).map(tool => tool.id)).toEqual(expect.arrayContaining(['query_projects', 'query_project_skus']));
      const ids = selectedToolIds(question);
      expect(ids).toContain('query_project_skus');
      expect(ids).not.toContain('prepare_quote_import_review');
    }
  });

  it('keeps requested file output discoverable from natural Chinese deliverables', () => {
    const ids = discoverTools('比较附件报价，给我谈价材料和明细表，先不要写入项目数据库').map(tool => tool.id);
    expect(ids).toEqual(expect.arrayContaining(['read_excel', 'write_excel']));
  });
  it('发现 SKU 合并和改名工具，不把 BOM 文件导入强制当父项替换',()=>{
    expect(selectedToolIds('扫描已有项目并建议合并为 SKU')).toEqual(expect.arrayContaining(['query_sku_merge_candidates','prepare_sku_bom_review']));
    expect(discoverTools('给 SKU 改名和代号','project').map(t=>t.id)).toContain('save_project_sku');
    expect(selectedToolIds('给 SKU 改名和代号')).toContain('save_project_sku');
  });

  it('prioritizes file tools when a model supplies a conflicting business domain', () => {
    const ids = discoverTools('附件报价', 'project,tender').map(tool => tool.id);
    expect(ids).toEqual(expect.arrayContaining(['read_excel', 'write_excel']));
  });

  it('parses structured and fallback activation arguments', () => {
    expect(parseActivatedToolIds(['query_projects', ' query_project_bom '])).toEqual(['query_projects', 'query_project_bom']);
    expect(parseActivatedToolIds('["query_projects","query_project_bom"]')).toEqual(['query_projects', 'query_project_bom']);
    expect(parseActivatedToolIds('query_projects,query_project_bom')).toEqual(['query_projects', 'query_project_bom']);
    expect(formatToolCatalog(createDiscoveryTools())).toContain('discover_tools');
  });
});
