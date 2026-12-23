import { listTools } from '../aiTools';
import { Type } from '@earendil-works/pi-ai';
import { discoverTools } from './toolSelection';
import { schemaFor } from './toolSchema';
import { createPiNativeTool } from './piRuntime';
import type { PiExecutionContext } from './piExecution';
import { SUBAGENT_READ_TOOLS } from './subagentCapabilities';

export interface DshCatalogTool { id: string; description: string; parameters: object; readOnly: boolean; }
export const DSH_TASK_TOOL_IDS = ['read', 'write', 'edit', 'search_files', 'present_file', 'result_read', 'analyze_spreadsheet', 'render_analysis_chart', 'list_skills', 'read_skill', 'search_history', 'read_evidence', 'python', 'node', 'powershell', 'load_workspace_dependencies'];

export function dshToolCatalog(execution: PiExecutionContext) {
  const tools: DshCatalogTool[] = listTools().filter(tool => tool.manifest && tool.id !== 'delegate_readonly_task').map(tool => ({ id: tool.id,
    description: `${tool.name}：${tool.desc}`, parameters: schemaFor(tool), readOnly: SUBAGENT_READ_TOOLS.some(id => id === tool.id),
  }));
  for (const id of DSH_TASK_TOOL_IDS) {
    const tool = createPiNativeTool(execution, id);
    if (tool) tools.push({ id, description: tool.description, parameters: { ...tool.parameters, additionalProperties: false }, readOnly: SUBAGENT_READ_TOOLS.some(value => value === id) });
  }
  const extra: [string, string, object][] = [
    ['list_skills', '列出随包技能的名称和摘要，按需读取完整说明。', Type.Object({})],
    ['read_skill', '读取 list_skills 中一个技能的完整说明。', Type.Object({ name: Type.String({ minLength: 1 }) })],
    ['search_history', '按字面关键词查找本对话的原始依据。', Type.Object({ query: Type.String({ minLength: 1, maxLength: 1000 }), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })) })],
    ['read_evidence', '读取 search_history 返回的本对话 reference。', Type.Object({ reference: Type.String({ minLength: 1, maxLength: 1000 }) })],
    ['load_workspace_dependencies', '读取隔离执行环境的实际解释器、Office 库和转换引擎路径及可用状态；缺失不代表已安装。', Type.Object({})],
  ];
  for (const [id, description, parameters] of extra) tools.push({ id, description, parameters: { ...parameters, additionalProperties: false }, readOnly: false });
  return tools;
}

export function isQuoteComparisonExport(text: string) {
  return /比价|(?:对比|比较).{0,12}报价|报价.{0,8}(?:对比|比较)/i.test(text)
    && /出表|导出|交付|另存|(?:生成|做成|整理成|给我).{0,24}(?:\.xlsx\b|Excel|工作簿|表格|比价表)/i.test(text)
    && !/(?:不需要|不用|不要|无需|先别|暂不|不必|不).{0,4}(?:出表|导出|另存)|入库|录入|估价|估算|积累|历史成本|历史单价|历史库|项目|目录|文件夹|图表|脚本|分派|并行|子\s*agent|\b(?:subagent|pptx?|word|pdf)\b/i.test(text);
}

export function quoteComparisonFileName(text: string) {
  return /(?:生成|导出(?:为)?|另存为)\s*[「“"']?([\p{L}\p{N} _.-]+\.xlsx)\b/iu.exec(text)?.[1].trim();
}

export function dshInitialTools(text: string, hasAttachments = false, quoteComparisonExport = false) {
  if (quoteComparisonExport) return ['write_excel', 'analyze_spreadsheet'];
  const delivery = /导出|交付|另存|生成.{0,12}(表格|文件|报告|Excel|PPT|Word)|python|脚本/i.test(text);
  const quoteAnalysis=hasAttachments && /比价|对比.{0,6}报价|比较.{0,6}报价|估价|估算|历史单价/.test(text);
  const quoteIntake=hasAttachments && /报价|open\s*bom/i.test(text) && /入库|导入|录入|写入/.test(text);
  const chart = /绘图|图表|画.{0,8}图|瀑布|走势.{0,4}图|成本区间图/i.test(text);
  const businessWrite = /入库|写入|录入|存入|记到|记一笔|新增|修改|更新|改成|改为|补录|保存到/.test(text) && !/不要|暂不|先别|只查/.test(text);
  const simpleSkuRead = !businessWrite && !hasAttachments && !delivery && !chart && /sku|配置/i.test(text)
    && /查|看|列出|多少|比较|超过|成本/.test(text)
    && !/改|增|删|保存|导入|竞品|合并|替换|供应商|报价|原材/.test(text);
  if (simpleSkuRead) return ['query_projects','query_project_skus','query_project_bom','query_project_cost'];
  return [...new Set([
    ...discoverTools(text).filter(tool => delivery || !['write_excel','generate_report'].includes(tool.id)).slice(0, 6).map(tool => tool.id),
    ...(quoteAnalysis?['write_excel','query_business_data']:[]),
    ...(quoteIntake?['prepare_quote_import_review','write_business_data']:[]),
    ...(businessWrite || hasAttachments && /批量|资料库|器件库|供应商档案/.test(text)?['query_business_data','write_business_data']:[]),
    ...(businessWrite && /器件库|器件成本基线|(?:新增|修改|更新|补录)器件|\bsave_part\b/i.test(text)?['query_parts','save_part']:[]),
    ...(hasAttachments || /读取.{0,10}(文件|附件|工作表)|excel|xlsx|表格/i.test(text) ? ['read','read_excel','search_files','analyze_spreadsheet'] : []),
    ...(delivery ? ['read','read_skill','write','edit','python','node','powershell','present_file','load_workspace_dependencies'] : []),
    ...(chart ? ['render_analysis_chart'] : []),
  ])];
}
