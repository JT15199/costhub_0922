import { listTools, type AiTool, type AiToolParam } from '../aiTools';
import type { AiToolManifest } from './contracts';
import { schemaFor } from './toolSchema';

const RESIDENT = ['ask_user', 'calc', 'now'];
const DISCOVERY_IDS = ['discover_tools', 'activate_tools'];

const DOMAIN_ALIASES: Record<string, string[]> = {
  project: ['project', '项目', 'bom', 'sku', '配置', '子项目', '成本', '目标', '降本', '模块', 'module', '竞品', 'competitor', '健康'],
  tender: ['tender', 'quote', '报价', '供应商', '议价', '谈价', '招标', '投标'],
  material: ['material', 'part', '物料', '器件', '行情', '价格', '趋势', '洞察', '原材', '大宗'],
  worklog: ['worklog', '手账', '工作', '待办', '跟进', '沟通', '历史'],
  voice: ['voice', '原声', '评论', '评价', '反馈'],
  file: ['file', 'excel', 'xlsx', 'csv', 'ppt', 'pptx', 'powerpoint', '演示', '幻灯', '表格', '文件', '附件', '报告', '导出', '明细表', '清单', '材料', '结果表', '模板'],
  write: ['write', 'import', 'save', 'create', '导入', '录入', '保存', '写入', '创建', '修改', '删除', '批量', '自定义工具', '生成', '导出', '明细表', '清单', '材料', '结果表'],
};

const internalManifest = (id: string, outputSchema: string): AiToolManifest => ({
  id,
  kind: 'calculate',
  risk: 'low',
  requiresConfirmation: false,
  requiredData: [],
  outputSchema,
  evidencePolicy: 'optional',
});

const internalParam = (key: string, type: AiToolParam['type'], desc: string, required = false): AiToolParam => ({ key, type, desc, required });

export const DISCOVERY_TOOL_IDS = DISCOVERY_IDS;

export function isDiscoveryTool(id: string): boolean {
  return DISCOVERY_IDS.includes(id);
}

function normalize(value: unknown): string {
  return String(value || '').trim().toLocaleLowerCase();
}

function domainTerms(domains: string): string[] {
  return normalize(domains).split(/[\s,，、;；|]+/).filter(Boolean).flatMap(domain => DOMAIN_ALIASES[domain] || [domain]);
}

function toolHaystack(tool: AiTool): string {
  const manifest = tool.manifest;
  return normalize([tool.id, tool.name, tool.desc, ...(manifest?.requiredData || [])].join(' '));
}

function queryTerms(query: string): string[] {
  const raw = query.split(/[\s,，、;；|]+/).filter(Boolean);
  const aliases = Object.values(DOMAIN_ALIASES).flat();
  return [...new Set([...raw, ...aliases.filter(alias => alias.length > 1 && query.includes(alias))])];
}

function inferredDomainTerms(query: string): string[] {
  const fileSignals = DOMAIN_ALIASES.file.filter(alias => alias.length > 1 && query.includes(alias));
  if (fileSignals.length) return DOMAIN_ALIASES.file;
  return Object.entries(DOMAIN_ALIASES)
    .filter(([, aliases]) => aliases.some(alias => alias.length > 1 && query.includes(alias)))
    .flatMap(([, aliases]) => aliases);
}

/** Search the complete catalog; domain queries are intentionally uncapped. */
export function discoverTools(query: string, domains = ''): AiTool[] {
  const q = normalize(query);
  const qTerms = queryTerms(q);
  const hasFileSignal = DOMAIN_ALIASES.file.some(alias => alias.length > 1 && q.includes(alias));
  const dTerms = hasFileSignal ? DOMAIN_ALIASES.file : [...new Set([...domainTerms(domains), ...inferredDomainTerms(q)])];
  if (!qTerms.length && !dTerms.length) return [];
  const all = listTools().filter(tool => tool.manifest);
  const ranked = all.map(tool => {
    const hay = toolHaystack(tool);
    let score = 0;
    for (const term of qTerms) {
      if (hay.includes(term)) score += tool.id.toLocaleLowerCase().includes(term) ? 6 : tool.name.toLocaleLowerCase().includes(term) ? 4 : 1;
    }
    if (dTerms.length && dTerms.some(term => hay.includes(term))) score += 3;
    if (hasFileSignal && ['read_excel','write_excel'].includes(tool.id)) score += 20;
    if(/ppt|powerpoint|演示|幻灯|报告/.test(q) && tool.id==='generate_report')score+=40;
    if(/bom|报价|模块/.test(q) && /模板|复核|参考|划分/.test(q) && ['prepare_quote_import_review','query_quote_review_draft','query_projects','query_project_bom'].includes(tool.id))score+=30;
    if(/原材|大宗|历史.*价格|公司.*走势/.test(q) && tool.id==='prepare_material_price_review')score+=40;
    if (!hasFileSignal && /sku|多配置|配置管理|子项目/.test(q) && ['query_projects', 'query_project_skus'].includes(tool.id)) score += 20;
    if(/sku|子项目|配置/.test(q) && /合并|已有项目|扫描/.test(q) && ['query_sku_merge_candidates','prepare_sku_bom_review'].includes(tool.id))score+=30;
    if(/sku|配置/.test(q) && /改名|名称|重命名|代号/.test(q) && tool.id==='save_project_sku')score+=30;
    if(/sku|配置/.test(q) && /删除|移除|增加|添加|增删/.test(q) && tool.id==='prepare_sku_bom_review')score+=30;
    if(/自定义工具|自建工具|创建工具|业务工具|全部数据|所有数据|可写字段/.test(q) && ['query_business_data','save_business_tool'].includes(tool.id))score+=40;
    if(/删除|移除|维护|批量|写入|可写|业务数据/.test(q) && ['query_business_data','write_business_data'].includes(tool.id))score+=30;
    return { tool, score };
  }).filter(item => item.score > 0 && (!dTerms.length || dTerms.some(term => toolHaystack(item.tool).includes(term))));
  ranked.sort((a, b) => b.score - a.score || a.tool.id.localeCompare(b.tool.id));
  // A query plus a domain is a focused lookup; keep the prompt small enough
  // for local models while domain-only discovery still exposes the full list.
  const matches = dTerms.length && qTerms.length ? ranked.slice(0, 8) : dTerms.length ? ranked : ranked.slice(0, 12);
  return matches.map(item => item.tool);
}

function paramDescription(param: AiToolParam): string {
  const suffix = [
    param.required ? '必填' : '可选',
    param.enum?.length ? `枚举=${param.enum.join('|')}` : '',
    param.minimum !== undefined ? `最小=${param.minimum}` : '',
    param.maximum !== undefined ? `最大=${param.maximum}` : '',
  ].filter(Boolean).join('，');
  return `${param.key}:${param.type}${suffix ? `（${suffix}）` : ''}—${param.desc}`;
}

export function formatToolCatalog(tools: AiTool[], includeSchemas = false): string {
  if (!tools.length) return '工具目录没有匹配项。请换一个关键词，或用 domains 指定领域（project/tender/material/worklog/voice/file/write）。';
  return tools.map(tool => {
    const manifest = tool.manifest;
    const schema = includeSchemas ? `｜inputSchema=${JSON.stringify(schemaFor(tool))}` : '';
    const permission = includeSchemas && manifest
      ? `｜数据=${manifest.requiredData.join(',')}｜privacy=${manifest.privacyLevel}｜需确认=${manifest.requiresConfirmation}`
      : '';
    return `${tool.id}｜${tool.name}｜${manifest?.kind || 'unknown'}｜${tool.desc}${tool.params.length ? `｜参数：${tool.params.map(paramDescription).join('；')}` : '｜无参数'}${permission}${schema}`;
  }).join('\n');
}

export function parseActivatedToolIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).map(id => id.trim()).filter(Boolean);
  const raw = String(value || '').trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(String).map(id => id.trim()).filter(Boolean);
  } catch { /* comma-separated fallback */ }
  return raw.split(/[\s,，、;；]+/).map(id => id.trim()).filter(Boolean);
}

export function createDiscoveryTools(): AiTool[] {
  return [
    {
      id: 'discover_tools',
      name: '发现业务工具',
      desc: '按用户任务关键词或领域查找 CostHub 业务工具，返回少量匹配工具和参数摘要；实际嵌套参数以原生 schema 为准。发现后工具会在下一轮原生调用中激活。',
      params: [internalParam('query', 'string', '任务关键词，如项目 BOM、报价谈价、物料行情、手账', true), internalParam('domains', 'string', '领域：project/tender/material/worklog/voice/file/write，可逗号分隔')],
      manifest: internalManifest('discover_tools', 'ToolCatalog'),
      execute: async args => formatToolCatalog(discoverTools(String(args.query || ''), String(args.domains || ''))),
    },
    {
      id: 'activate_tools',
      name: '激活业务工具',
      desc: '把 discover_tools 返回的工具 ID 加载到下一次模型请求；只接受目录中存在且有 Manifest 的工具。tool_ids 可以传字符串数组。',
      params: [{ ...internalParam('tool_ids', 'array', '工具 ID 数组，如 ["query_projects","query_project_bom"]', true), items: 'string' }],
      manifest: internalManifest('activate_tools', 'ActivatedToolIds'),
      execute: async args => {
        const ids = parseActivatedToolIds(args.tool_ids);
        const known = new Set(listTools().filter(tool => tool.manifest).map(tool => tool.id));
        return `已请求激活：${ids.filter(id => known.has(id)).join('、') || '无'}；未知或无权限工具：${ids.filter(id => !known.has(id)).join('、') || '无'}。下一轮将使用已激活 schema。`;
      },
    },
  ];
}

/** Small resident set; business tools are loaded by discover_tools. */
export function selectAgentTools(question: string, pageContext = '', attachmentTypes: string[] = []): AiTool[] {
  const q = normalize(`${question} ${pageContext}`);
  const all = listTools().filter(tool => tool.manifest);
  const ids = new Set(RESIDENT);
  if (/子\s*agent|子任务|分工|独立复核|多家|多轮|多个供应商|不同配置|多个工作表|多(?:个)?\s*sheet|多个\s*sku/i.test(q)) ids.add('delegate_readonly_task');
  if(/修改|删除|移除|新增|更新|维护|批量|写入|自定义工具|自建工具|创建工具|所有数据|全部数据/.test(q))['query_business_data','write_business_data'].forEach(id=>ids.add(id));
  if(/自定义工具|自建工具|创建工具|复用工具/.test(q))ids.add('save_business_tool');
  if (attachmentTypes.length || /附件|excel|xlsx|csv|表格|文件/.test(q)) ids.add('read_excel');
  const competitorTask=/竞品|competitor/.test(q) || attachmentTypes.includes('competitor');
  const priceHistoryTask=/历史成本库|历史单价|缺价.*(?:估价|估算)|按历史.*估/.test(q);
  const materialTask=/原材|大宗|公司.*走势/.test(q) || !priceHistoryTask && /历史.*价格/.test(q) || attachmentTypes.includes('material');
  if(priceHistoryTask)ids.add('query_business_data');
  if(!competitorTask && !materialTask && /报价|open\s*bom|bom/.test(q) && /录入|入库|写入|导入|保存/.test(q))ids.add('write_business_data');
  if (/导入|录入|入库|识别|整理|审核.*报价/.test(q) && (attachmentTypes.length || /excel|表格|附件/.test(q))) ids.add(materialTask?'prepare_material_price_review':competitorTask?'prepare_competitor_import_review':'prepare_quote_import_review');
  if(materialTask)ids.add('prepare_material_price_review');
  if(competitorTask)['query_competitors','query_competitor_bom','query_competitor_review_draft','compare_project_competitor','prepare_competitor_import_review'].forEach(id=>ids.add(id));
  if (!competitorTask && /分模块|模块划分|研发|补模块|模块归属|继续.*审核|复核.*模板|模板.*导入/.test(q)) ['query_quote_review_draft','prepare_quote_import_review','query_projects','query_project_bom'].forEach(id=>ids.add(id));
  if (/sku|多配置|配置管理|子项目/.test(q)) ['query_projects','query_project_skus','query_project_bom'].forEach(id=>ids.add(id));
  if(/sku|子项目|配置/.test(q) && /合并|已有项目|扫描/.test(q))['query_sku_merge_candidates','prepare_sku_bom_review'].forEach(id=>ids.add(id));
  if(/sku|配置/.test(q) && /改名|名称|重命名|代号/.test(q))ids.add('save_project_sku');
  if(/sku|配置/.test(q) && /删除|移除|增加|添加|增删/.test(q))ids.add('prepare_sku_bom_review');
  if (/创建.*项目|新建.*项目|生成.*主项目/.test(q)) ids.add('save_project');
  if (/成本经理|决策|审核|变化解释|优先事项/.test(q)) ids.add('query_cost_decision_summary');
  if (/生成|导出|明细表|清单|材料|结果表|excel|xlsx|表格/.test(q) || attachmentTypes.length>0 && /比价|估价|缺价|单价对比/.test(q)) ids.add('write_excel');
  if (/ppt|powerpoint|演示|幻灯|报告/.test(q)) ids.add('generate_report');
  if (/项目|bom|成本|目标|降本|模块|竞品|健康|最贵|最便宜|最高|最低|均价|排名|前\s*\d+/.test(q)) ['query_projects', 'query_project_bom', 'query_project_cost', 'query_target_status'].forEach(id => ids.add(id));
  if (/报价|供应商|招标|谈价|议价/.test(q)) ['query_tender_analysis', 'query_supplier_profile'].forEach(id => ids.add(id));
  if (/物料|器件|行情|价格|趋势|洞察/.test(q)) ['query_material_insight', 'query_part_suppliers'].forEach(id => ids.add(id));
  if (/洞察/.test(q) && /保存|写入|录入|同步/.test(q)) ['insight_material_trend','query_business_data','write_business_data'].forEach(id=>ids.add(id));
  if (materialTask || !priceHistoryTask && /价格历史/.test(q)) ids.add('query_material_price_history');
  if (/实时|最新|公开资料|市场行情|联网|网页|网上|网络搜索|外部搜索|行情|趋势/.test(q)) ids.add('insight_material_trend');
  if (/原声|评论|评价|反馈/.test(q)) ids.add('query_voice_dims');
  if (/手账|待办|工作记录|历史/.test(q)) ids.add('query_worklog');
  return [...createDiscoveryTools(), ...all.filter(tool => ids.has(tool.id))];
}

export function selectedToolIds(question: string, pageContext = '', attachmentTypes: string[] = []): string[] {
  return selectAgentTools(question, pageContext, attachmentTypes).map(tool => tool.id);
}
