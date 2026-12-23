import { expect, it } from 'vitest';
import { dshToolCatalog, dshInitialTools, isQuoteComparisonExport, quoteComparisonFileName } from '../ai/dshToolCatalog';
import { createExecutionEnv, type PiExecutionContext } from '../ai/piExecution';
import { createPiNativeTool } from '../ai/piRuntime';

it('uses the real typed schemas, keeps writes outside child scope and reports script failures', async () => {
  const env = { ...createExecutionEnv('private-task'), absolutePath:async (path:string)=>({ok:true as const,value:`private-task/${path}`}), exec: async () => ({ ok: true as const, value: { stdout:'partial',stderr:'controlled failure',exitCode:7,fullOutputPath:'private-task/log.txt' } }) };
  const execution: PiExecutionContext = { workspace:'private-task',env,pythonEnv:env,nodeEnv:env,dependencies:{},skills:[],diagnostics:[],shellEnabled:true };
  const catalog = dshToolCatalog(execution);
  expect(new Set(catalog.map(tool => tool.id)).size).toBe(catalog.length);
  expect(catalog.length).toBeLessThanOrEqual(128);
  expect(JSON.stringify(catalog).length).toBeLessThan(512*1024);
  expect(catalog.find(tool => tool.id === 'query_projects')?.readOnly).toBe(true);
  expect(catalog.find(tool => tool.id === 'write_business_data')?.readOnly).toBe(false);
  expect(catalog.find(tool => tool.id === 'python')?.readOnly).toBe(false);
  expect(dshInitialTools('请分析 Excel 附件，生成 PPT')).toContain('python');
  expect(dshInitialTools('按第二行表头批量写入供应商资料，同时新增器件蓝牙芯片',true)).toEqual(expect.arrayContaining(['save_part','query_parts','write_business_data']));
  await expect(createPiNativeTool(execution,'python')!.execute('script-failure',{code:'raise RuntimeError()'})).rejects.toThrow('controlled failure');
  await expect(createPiNativeTool(execution,'write')!.execute('original-write',{path:'attachments-case/original.txt',content:'bad'})).rejects.toThrow('原稿只读');
  execution.env.fileInfo = async (path:string) => ({ok:true as const,value:{name:'cost.pptx',path,kind:'file' as const,size:100,mtimeMs:0}});
  const delivered=await createPiNativeTool(execution,'present_file')!.execute('deliver-ppt',{path:'cost.pptx'});
  expect((delivered.details as any).file).toMatchObject({name:'cost.pptx',type:'pptx',path:'private-task/cost.pptx'});
});

it('starts an attached quote comparison with its native export and inspection tools', () => {
  const request = '对两家供应商比价，生成比价结果.xlsx';
  expect(isQuoteComparisonExport(request)).toBe(true);
  expect(quoteComparisonFileName(request)).toBe('比价结果.xlsx');
  expect(dshInitialTools(request, true, true)).toEqual(['write_excel', 'analyze_spreadsheet']);
  expect(isQuoteComparisonExport('按原表比价并入库，导出审核结果')).toBe(false);
  expect(isQuoteComparisonExport('比价并生成 PPT')).toBe(false);
  expect(isQuoteComparisonExport('派两个子 agent 并行比价并出表')).toBe(false);
  expect(isQuoteComparisonExport('原表比价出表到项目 A 的文件夹')).toBe(false);
});
