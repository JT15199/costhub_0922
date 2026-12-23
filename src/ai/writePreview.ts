export type WritePreview = {
  summary:string;
  before:unknown;
  after:unknown;
  targets?:string[];
  sheetRows?:number[];
  info?:import('./catalogBatch').BatchInfo;
  overview?:string;
  projectIds?:number[];
  effects?:{ label?:string }[];
};

export function writeProjectIds(preview?: WritePreview, args?: Record<string, unknown>) {
  if (preview?.projectIds) return preview.projectIds;
  const ids = [args?.project_id];
  for (const value of [preview?.before, preview?.after]) {
    for (const row of Array.isArray(value) ? value : [value]) {
      if (row && typeof row === 'object' && 'project_id' in row) ids.push(row.project_id);
    }
  }
  return [...new Set(ids.filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0))];
}
const labels:Record<string,string> = {
  material:'物料',category:'品类',trendItemId:'物料记录',asOf:'研判时间',direction:'趋势',confidence:'置信度',summary:'结论',action:'建议',sourceCount:'来源总数',completeEvidence:'完整依据',sources:'来源预览',url:'链接',publishedDate:'来源日期',snippet:'摘录',
  code:'代号', name:'名称', project_id:'项目 ID', project_code:'项目代号', sku_code:'SKU 代号', sku_name:'SKU 名称',
  module_name:'模块', part_name:'器件名称', part_model:'器件型号', part_specs:'器件规格', raw_name:'原表名称',
  main_category:'分类', sub_category:'子类', quantity:'单台数量', part_cost:'器件单价', unit_cost:'单价', cost:'成本',
  total:'成本合计', total_cost:'BOM 总额', totalRows:'器件行数', wholeCost:'含平台费成本', fee:'平台费', platform_fee_rate:'平台费率',
  rate:'费率', total_cost_delta:'成本变化', beforePrice:'原价格', afterPrice:'新价格', unit:'单位',
  unit_price:'单价', target_cost:'目标成本', quoted_price:'报价', price:'价格', price_date:'价格日期',
  contact:'联系人',phone:'电话',province:'省份',city:'城市',address:'地址',model:'型号',specs:'规格',brand:'品牌',market_price:'售价',bom_cost:'拆解成本',supplier_name:'供应商', remark:'备注', spec_desc:'差异说明', price_state:'价格状态', effectiveDate:'生效日期',
  changedRows:'原变更行', editedRows:'最新变更行', removedModules:'移除模块', title:'标题', content:'内容',
  forecast_saving:'预计单位降本', realized_saving:'已确认单位降本', plannedQuantity:'预计数量', purchasedQuantity:'实际数量',
};
const display = (value:unknown) => value == null || value === '' ? '未填写 / 未知' : typeof value === 'object' ? JSON.stringify(value) : String(value);
const moneyKeys = new Set(['cost','part_cost','unit_cost','unit_price','target_cost','quoted_price','price','total','total_cost','beforePrice','afterPrice']);
export type WritePreviewRow = {key:string;label:string;before:string;after:string;delta?:number;removed?:boolean};

export function writePreviewRows(before:unknown,after:unknown,path=''): WritePreviewRow[] {
  if (after && typeof after === 'object' && !Array.isArray(after)) {
    const next = after as Record<string,unknown>;
    const previous = before && typeof before === 'object' && !Array.isArray(before) ? before as Record<string,unknown> : {};
    return Object.entries(next).flatMap(([key,value]) => {
      const original = previous[key==='editedRows' && 'changedRows' in previous ? 'changedRows' : key];
      const nextPath = path ? `${path}.${key}` : key;
      // Module replacement can change both row identities and order.
      if (key==='editedRows' && Array.isArray(original) && Array.isArray(value)) return [{key:nextPath,label:'BOM 器件变更',before:display(original),after:display(value)}];
      return writePreviewRows(original,value,nextPath);
    });
  }
  // Root arrays of ordinary operations have one before/after slot per reviewed record.
  if (!path && Array.isArray(before) && Array.isArray(after) && before.length===after.length) {
    return after.flatMap((value,index) => writePreviewRows(before[index],value,`[${index+1}]`));
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  const key = path.split('.').at(-1) || 'record';
  const delta = moneyKeys.has(key) && typeof before === 'number' && typeof after === 'number' && Number.isFinite(before) && Number.isFinite(after) ? after-before : undefined;
  const removed = (!path || /^\[\d+\]$/.test(path)) && after===null && before!=null && typeof before==='object' && !Array.isArray(before);
  const label = path.split('.').map(part=>labels[part] || part.replace(/\[(\d+)\]/g,'第 $1 项')).join(' / ') || '记录';
  return [{key:path || 'record',label,before:display(before),after:removed?'删除':display(after),delta,removed:removed || undefined}];
}
export function writeConfirmLabel(toolId:string,args:Record<string,unknown> = {}) {
  if(toolId==='write_business_data' && args.undo_catalog)return '确认撤销本批';
  if(toolId==='write_business_data' && args.organize_files)return '保存可写入的资料';
  if(toolId==='write_business_data' && args.sheet_rows)return '确认整批保存';
  if (toolId==='write_excel' && (args.quote_analysis as {collect?:boolean}|undefined)?.collect===true) return '生成 Excel 并积累历史单价';
  if (['write_excel','generate_report'].includes(toolId)) return '确认生成文件';
  if (toolId==='canonicalize_project') return '确认规范化物料';
  if (toolId==='import_voice_items') return '确认导入需求原声';
  const ops = Array.isArray(args.operations) ? args.operations as Record<string,any>[] : [];
  if (ops.length>1) return `确认保存 ${ops.length} 项变更`;
  const op = ops[0];
  if (op?.entity==='sku_bom') {
    const changes = Array.isArray(op.values?.changes) ? op.values.changes : [];
    const modules = changes.filter((c:any)=>c.action==='remove_module').map((c:any)=>c.module_name).filter(Boolean);
    if (modules.length) return `确认${changes.some((c:any)=>c.action==='add')?'替换':'移除'}${modules.join('、')}模块`;
    return '确认保存 SKU 器件变更';
  }
  const entities:Record<string,string> = {project:'项目',part:'器件',bom_item:'BOM 器件',sku_info:'SKU 信息',category_platform_fee:'品类平台费',bom_version:'BOM 版本',measure_outcome:'谈价成果',material_import:'原材数据',material_insight:'物料洞察',quote_import:'报价'};
  if (op && entities[String(op.entity)]) return `确认${op.action==='delete'?'删除':'保存'}${entities[String(op.entity)]}`;
  const tools:Record<string,string> = {save_project:'项目',save_part:'器件',save_project_sku:'SKU 信息',save_project_bom_item:'BOM 器件',save_project_target:'成本目标',save_project_measure:'谈价跟进',save_worklog:'工作手账',save_quote_review:'审价记录',save_business_tool:'业务工具定义'};
  return `确认${args.action==='delete'?'删除':'保存'}${tools[toolId] || '这些变更'}`;
}
