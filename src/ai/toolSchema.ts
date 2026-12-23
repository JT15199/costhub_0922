import { Type } from '@earendil-works/pi-ai';
import { Settings } from 'typebox/system';
import { Value } from 'typebox/value';
import type { AiTool } from '../aiTools';

// WebView CSP may differ from the context where TypeBox cached its eval probe.
Settings.Set({ useAcceleration: false });

const optionalText = () => Type.Optional(Type.String());
const optionalNumber = () => Type.Optional(Type.Number({ minimum: 0 }));
const bomRow = Type.Object({ name: Type.String({ minLength: 1 }), model: optionalText(), quantity: Type.Optional(Type.Number({ exclusiveMinimum: 0 })), cost: optionalNumber(), module: optionalText(), mainCat: optionalText(), sub: optionalText() });
const cell = Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()]);
const nested: Record<string, Record<string, any>> = {
  prepare_material_price_review: {regions:Type.Array(Type.Object({sheet:Type.String({minLength:1}),startRow:Type.Integer({minimum:1}),endRow:Type.Optional(Type.Integer({minimum:1})),layout:Type.Union(['long','wide','matrix'].map(v=>Type.Literal(v))),dateColumn:optionalText(),dateRow:Type.Optional(Type.Integer({minimum:1})),priceColumn:optionalText(),priceColumns:Type.Optional(Type.Array(Type.String(),{minItems:1,maxItems:100})),yearCell:optionalText(),frequency:Type.Optional(Type.Union(['auto','day','month','quarter','year'].map(v=>Type.Literal(v)))),...Object.fromEntries(['name','spec','unit','currency','basis'].map(k=>[k,Type.Optional(Type.Object({cell:optionalText(),column:optionalText(),row:Type.Optional(Type.Integer({minimum:1})),value:optionalText()}))]))}),{minItems:1,maxItems:100})},
  save_worklog: {
    record_type: Type.Union(['work_progress', 'decision', 'risk', 'reflection', 'outcome', 'follow_up', 'cost_progress'].map(value => Type.Literal(value))),
  },
  prepare_competitor_import_review: { column_suggestions:Type.Array(Type.Object({sheet:Type.String(),header_row:Type.Integer({minimum:1,maximum:10000}),columns:Type.Object(Object.fromEntries(['name','model','specs','module','quantity','unitPrice','lineTotal','remark'].map(key=>[key,Type.Optional(Type.Integer({minimum:0,maximum:99}))])),{additionalProperties:false})},{additionalProperties:false}),{maxItems:100}), suggestions: Type.Array(Type.Object({sheet:Type.String(),row:Type.Integer({minimum:1}),module:Type.Optional(Type.String({maxLength:200})),note:Type.Optional(Type.String({maxLength:2000}))},{additionalProperties:false}),{maxItems:200}) },
  import_bom_to_project: { items: Type.Array(bomRow) },
  prepare_quote_import_review:{replace_modules:Type.Array(Type.String({minLength:1,maxLength:200}),{minItems:1,maxItems:100,uniqueItems:true})},
  prepare_sku_bom_review:{remove_modules:Type.Array(Type.String({minLength:1,maxLength:200}),{maxItems:100,uniqueItems:true}),remove_items:Type.Array(Type.Object({module:Type.String({minLength:1,maxLength:200}),name:Type.String({minLength:1,maxLength:160}),model:optionalText()},{additionalProperties:false}),{maxItems:100}),add_items:Type.Array(Type.Object({module:Type.String({minLength:1,maxLength:200}),name:Type.String({minLength:1,maxLength:160}),model:optionalText(),specs:optionalText(),quantity:Type.Number({exclusiveMinimum:0}),unit_price:Type.Number({minimum:0}),main_category:optionalText()},{additionalProperties:false}),{maxItems:100})},
  import_competitor_bom: { rows: Type.Array(bomRow) },
  import_supplier_quote: { rows: Type.Array(Type.Object({ name: Type.String({ minLength: 1 }), model: optionalText(), supplier: Type.String({ minLength: 1 }), price: Type.Number({ minimum: 0 }), share: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })) })) },
  import_voice_items: { items: Type.Array(Type.Union([Type.String(), Type.Object({ content: Type.String() }), Type.Object({ text: Type.String() })])) },
  write_excel: { quote_analysis: Type.Object({mode:Type.Union([Type.Literal('compare'),Type.Literal('estimate')]),files:Type.Array(Type.String({minLength:1,maxLength:500}),{minItems:1,maxItems:12,uniqueItems:true}),currency:Type.Optional(Type.String({pattern:'^[A-Z]{3}$'})),collect:Type.Optional(Type.Boolean())},{additionalProperties:false}), sheets: Type.Array(Type.Object({ name: Type.String({ minLength: 1, maxLength: 31 }), rows: Type.Array(Type.Array(cell), { minItems: 1 }) }), { minItems: 1 }), quote_review:Type.Object({project_code:Type.String({minLength:1}),file_hash:Type.String({pattern:'^[a-fA-F0-9]{64}$'}),revision:Type.String({minLength:1})},{additionalProperties:false}), edit_source: Type.Object({ file_name: Type.String({ minLength: 1, maxLength: 500 }), sha256: Type.String({ pattern: '^[a-fA-F0-9]{64}$' }), patches: Type.Array(Type.Object({ sheet: Type.String({ minLength: 1, maxLength: 31 }), range: Type.String({ minLength: 1, maxLength: 40 }), values: Type.Array(Type.Array(Type.Union([cell, Type.Object({ formula: Type.String({ minLength: 1, maxLength: 2000 }) }, { additionalProperties: false })]), { minItems: 1, maxItems: 5000 }), { minItems: 1, maxItems: 5000 }) }, { additionalProperties: false }), { minItems: 1, maxItems: 100 }) }, { additionalProperties: false }) },
  generate_report: { slides: Type.Array(Type.Object({ heading: Type.String(), points: Type.Array(Type.String()) }), { minItems: 1 }) },
  ask_user: { options: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 12 }) },
};

const comparisonSide=Type.Object({
  columns:Type.Object(Object.fromEntries(['name','model','specs','quantity','price','amount','remark'].map(key=>[key,Type.Optional(Type.Integer({minimum:0,maximum:99}))])),{additionalProperties:false}),
  amount_basis:Type.Union([Type.Literal('unit_price'),Type.Literal('per_machine')]),
},{additionalProperties:false});
nested.prepare_competitor_import_review.comparison_layouts=Type.Array(Type.Object({
  sheet:Type.String({minLength:1}),header_row:Type.Integer({minimum:1}),start_row:Type.Integer({minimum:2}),end_row:Type.Integer({minimum:2}),
  module_column:Type.Optional(Type.Integer({minimum:0,maximum:99})),granularity:Type.Union([Type.Literal('module'),Type.Literal('detail')]),
  exclude_rows:Type.Optional(Type.Array(Type.Integer({minimum:2}),{maxItems:20000})),
  our:Type.Optional(comparisonSide),competitor:Type.Optional(comparisonSide),
},{additionalProperties:false}),{minItems:1,maxItems:100});

export function withNativeSchema(tool: AiTool): AiTool {
  const paged = ['query_competitor_bom','query_competitor_review_draft','compare_project_competitor','query_parts','query_competitors','query_project_skus','query_project_followups','query_quote_versions','query_projects', 'query_project_bom', 'query_target_status', 'query_tender_analysis', 'query_cost_snapshots'].includes(tool.id);
  const params = tool.params.map(param => ({ ...param }));
  if (['query_project_skus','query_project_followups','query_quote_versions','query_project_bom','query_tender_analysis','compare_project_competitor'].includes(tool.id)) {
    const identity = params.find(param => param.key === 'project_code');
    if (identity) { identity.required = false; identity.desc += '；与 project_id 至少提供一个，优先使用项目列表返回的 ID'; }
    params.push({ key: 'project_id', type: 'number', minimum: 1, desc: 'query_projects 返回的准确 projectId；同时给代号时必须对应同一项目' });
  }
  if (tool.id === 'query_tender_analysis' || tool.id === 'rank_quote_negotiations') params.push({ key: 'config', type: 'string', desc: '报价配置全名，使用 availableConfigs 返回的名称；空时使用默认配置' });
  if (paged) params.push({ key: 'offset', type: 'number', minimum: 0, desc: '分页起点，从 0 开始；使用上次返回的 nextOffset' }, { key: 'limit', type: 'number', minimum: 1, maximum: 200, desc: tool.id === 'query_project_bom' ? '明细页大小或排名/分组前N项（统计默认5），最大200' : '每页最多 200 行' });
  return { ...tool, desc: tool.desc.replace(/JSON 数组字符串/g, '数组') + (paged ? ' 大结果使用 offset/limit 分页；不得把单页当成全部。' : ''), params: params.filter((p, i) => params.findIndex(other => other.key === p.key) === i).map(param => nested[tool.id]?.[param.key]
    ? { ...param, type: nested[tool.id][param.key].type || param.type, schema: nested[tool.id][param.key], desc: param.desc.replace(/JSON 数组字符串/g, '数组') }
    : param) };
}

/** Accept old saved string arguments, but advertise real arrays to new native calls. */
export function prepareBusinessArgs(id: string, args: unknown): any {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const result = { ...args } as Record<string, unknown>;
  for (const key of Object.keys(nested[id] || {})) {
    if (typeof result[key] === 'string') { try { result[key] = JSON.parse(result[key] as string); } catch { /* validator returns the error */ } }
  }
  return result;
}

export function schemaFor(tool: AiTool) {
  return Type.Object(Object.fromEntries(tool.params.map(param => {
    let schema: any;
    if (param.schema) schema = param.schema;
    else if (param.enum?.length) schema = Type.Union(param.enum.map(value => Type.Literal(value)));
    else if (param.type === 'number') schema = Type.Number({ ...(param.minimum !== undefined ? { minimum: param.minimum } : {}), ...(param.maximum !== undefined ? { maximum: param.maximum } : {}) });
    else if (param.type === 'boolean') schema = Type.Boolean();
    else if (param.type === 'array') schema = Type.Array(param.items === 'number' ? Type.Number() : param.items === 'boolean' ? Type.Boolean() : Type.String());
    else if (param.type === 'object') schema = Type.Record(Type.String(), Type.Unknown());
    else schema = Type.String();
    schema = { ...schema, description: param.desc };
    return [param.key, param.required ? schema : Type.Optional(schema)];
  })), tool.params.some(param => param.key === 'project_code') && tool.params.some(param => param.key === 'project_id') ? { anyOf: [{ required: ['project_code'] }, { required: ['project_id'] }] } : {});
}

export function validateNestedArgs(tool: AiTool, args: unknown): void {
  if (!nested[tool.id] || !args || typeof args !== 'object' || Array.isArray(args)) return;
  for (const [key, schema] of Object.entries(nested[tool.id])) {
    const value = (args as Record<string, unknown>)[key];
    if (value === undefined || Value.Check(schema, value)) continue;
    throw new Error(`Validation failed for tool "${tool.id}":\n${Value.Errors(schema, value).map(error => `${key}${error.instancePath}: ${error.message}`).join('\n')}`);
  }
}

export function parseToolArray(value: unknown, field: string): any[] {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(parsed)) throw new Error(`${field} 必须是数组`);
  return parsed;
}
