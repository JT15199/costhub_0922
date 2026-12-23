// SKU 成本计算纯函数（v2.3.19 从 Projects.tsx 抽出，供页面与单元测试共用）
import { bomExtendedCostStrict, sumBomCostStrict } from './ai/contracts';
// 口径：SKU 成本 = 基座 BOM 成本 + Σ差异（原始值计算，展示层才舍入）
//   add     = 新增器件：+ 单价 × 数量
//   remove  = 移除基座器件：- 基座行小计
//   replace = 替换型号/单价/数量：+ 新单价 × 新数量 - 基座行小计
// 按 名称+型号+模块 匹配基座，匹配不到 → 记入 issues（不计算该条）

export interface SkuDiff {
  id: number;
  diff_type: 'add' | 'remove' | 'replace';
  module_name?: string;
  part_name: string;
  part_model?: string;
  new_model?: string; // replace 时替换后的新型号（8GB→16GB）；空=只换单价/数量
  new_specs?: string | null;
  main_category?: string;
  sub_category?: string | null; // null/旧记录沿用基座，空字符串明确清空。
  quantity?: number | null;
  unit_cost?: number;
  remark?: string;
}

export interface BomRow {
  part_name: string;
  part_model?: string;
  module_name?: string;
  part_cost?: number;
  quantity?: number;
  [k: string]: any;
}

export interface SkuCostResult {
  cost: number | null;
  delta: number | null;
  issues: string[];
  planned?: boolean;
}

// 同料分行只合并比较用量；原始行、规格与价格保留，不平均不同价格。
export function sameSkuMaterial(rows: BomRow[]) {
  return rows.length > 0 && new Set(rows.map(b=>JSON.stringify([b.module_name || '',b.part_name,b.part_model || '',b.part_specs || '',b.part_cost ?? null,b.main_category || '其他',b.sub_category || '',b.unit || '']))).size === 1;
}

export function calcSkuCost(boms: BomRow[], diffs: SkuDiff[], bomTotal: number, sku?: {bom_state?: string}): SkuCostResult {
  if (sku?.bom_state === 'planned') return {cost:null,delta:null,issues:['BOM 待录入'],planned:true};
  const {delta,issues}=buildSkuBom(boms,diffs);
  return { cost: bomTotal + delta, delta, issues };
}

// SKU 合并 BOM（基座 + 差异合成，含新增模块）：供详情展示——只展示不落库
export function buildSkuBom(boms: BomRow[], diffs: SkuDiff[], sku?: {bom_state?: string}) {
  if (sku?.bom_state === 'planned') return {rows:[] as any[],byMod:{} as Record<string,{items:any[];subtotal:number}>,total:0,delta:0,issues:[] as string[]};
  const rows: any[] = boms.map(b=>({...b,_skuStatus:'base',_newCost:null,_newQty:null,_newModel:null}));
  let delta=0;
  const issues:string[]=[];
  for(const [diffIndex,d] of diffs.entries()){
    if(d.diff_type==='add'){
      rows.push({
      id: `add-${d.id}`, _skuDiffIndex:diffIndex, module_name: d.module_name || '新增模块', part_name: d.part_name, part_model: d.part_model,
      part_cost: d.unit_cost || 0, quantity: d.quantity ?? 1, part_specs:d.new_specs || '',main_category: d.main_category || '', sub_category: d.sub_category ?? '', _skuStatus: 'added',
      });
      delta+=(d.unit_cost || 0)*(d.quantity ?? 1);continue;
    }
    let matches=rows.filter(b=>b._skuStatus==='base' && b.part_name===d.part_name && (b.part_model || '')===(d.part_model || '') && (!d.module_name || b.module_name===d.module_name));
    if(d.diff_type==='remove' && d.sub_category!=null)matches=matches.filter(b=>(b.sub_category || '')===d.sub_category);
    if(d.diff_type==='remove' && matches.length>1 && d.quantity!=null)matches=matches.filter(b=>(b.quantity ?? 1)===d.quantity);
    if(matches.length>1 && (!sameSkuMaterial(matches) || new Set(matches.map(b=>b.quantity ?? 1)).size>1)){issues.push(`基座中「${d.part_name} ${d.part_model || ''}」对应不同成本或规格的多行，请核对原行，不能猜单行替换`);continue;}
    const row=matches[0];
    if(!row){issues.push(`基座中找不到「${d.part_name} ${d.part_model || ''}」对应的未处理原行`);continue;}
    const baseAmount=(row.part_cost || 0)*(row.quantity ?? 1);
    if(d.diff_type==='remove'){row._skuStatus='removed';delta-=baseAmount;}
    else {
      row._skuDiffIndex=diffIndex;
      row._skuStatus='replaced';row._newCost=d.unit_cost || 0;row._newQty=d.quantity ?? row.quantity ?? 1;row._newModel=d.new_model || '';
      row.part_specs=d.new_specs ?? row.part_specs;row.main_category=d.main_category || row.main_category;row.sub_category=d.sub_category ?? row.sub_category;
      delta+=row._newCost*row._newQty-baseAmount;
    }
  }
  // 按模块分组，模块小计（removed 不计入成本）
  const byMod: Record<string, { items: any[]; subtotal: number }> = Object.create(null);
  rows.forEach(r => {
    const k = r.module_name || '未分模块';
    (byMod[k] = byMod[k] || { items: [], subtotal: 0 });
    byMod[k].items.push(r);
    if (r._skuStatus !== 'removed') byMod[k].subtotal += (r._skuStatus === 'replaced' ? (r._newCost || 0) : (r.part_cost || 0)) * (r._skuStatus === 'replaced' ? (r._newQty ?? r.quantity ?? 1) : (r.quantity ?? 1));
  });
  const total = Object.values(byMod).reduce((s, m) => s + m.subtotal, 0);
  return { rows, byMod, total,delta,issues };
}

// 将合并结果投影为该 SKU 实际使用的器件，供本机工具统计；不修改父项目 BOM。
export function effectiveSkuBom(boms:BomRow[],diffs:SkuDiff[],sku?: {bom_state?:string}) {
  return buildSkuBom(boms,diffs,sku).rows.filter(r=>r._skuStatus!=='removed').map(r=>r._skuStatus==='base' ? r : {...r,id:0,part_model:r._newModel || r.part_model,part_cost:r._newCost ?? r.part_cost,cost:r._newCost ?? r.part_cost,quantity:r._newQty ?? r.quantity,price_state:'confirmed'});
}

// Read-only comparison follows the merged original row order; identical source rows remain separate.
export function skuComparisonRows(boms: BomRow[], skus: {id:number;sku_code:string;bom_state?:string}[], diffs: Record<number,SkuDiff[]>) {
  const columns=skus.map(sku=>{
    const source=diffs[sku.id] || [],merged=buildSkuBom(boms,source,sku);
    merged.rows.forEach(row=>{const raw=source[row._skuDiffIndex];if(raw){row._newCost=raw.unit_cost;row._newQty=raw.quantity;row.part_cost=raw.unit_cost;row.quantity=raw.quantity;}});
    const incomplete=source.some(d=>d.diff_type!=='remove' && (typeof d.unit_cost!=='number' || !Number.isFinite(d.unit_cost) || d.unit_cost<0 || typeof d.quantity!=='number' || !Number.isFinite(d.quantity) || d.quantity<=0));
    return {sku,rows:merged.rows,issue:merged.issues[0] || (incomplete?'差异单价或用量待核对':'')};
  });
  const cell=(row: any,issue='',planned=false)=>{
    if(planned)return {status:'planned',quantity:null,unitCost:null,total:null,issue:'BOM 待录入',record:null as BomRow|null};
    if(!row)return null;
    const status=String(row._skuStatus || 'base');
    const quantity=row._newQty ?? row.quantity,unitCost=row._newCost ?? row.part_cost;
    const total=issue?null:status==='removed'?0:bomExtendedCostStrict({...row,quantity,part_cost:unitCost,...(status==='replaced' || status==='added'?{price_state:'confirmed'}:{})});
    return {status,quantity:quantity ?? null,unitCost:unitCost ?? null,total:total!=null && Number.isFinite(total)?total:null,issue:issue || (total==null?'原行价格或用量待核对':''),record:{...row,part_model:row._newModel || row.part_model,quantity,part_cost:unitCost} as BomRow|null};
  };
  const rows=boms.map((row,index)=>({key:`base-${index}`,module:row.module_name || '未分模块',name:row.part_name,model:row.part_model || '',source:'基础原行',base:cell(row),cells:Object.fromEntries(columns.map(c=>[c.sku.id,cell(c.rows[index],c.issue,c.sku.bom_state==='planned')]))}));
  const addedKey=(row:BomRow)=>JSON.stringify([row.module_name || '新增模块',row.part_name,row.part_model || '',row.part_specs || '',row.main_category || '',row.sub_category || '']);
  const counts=columns.map(column=>{const map=new Map<string,number>();column.rows.slice(boms.length).forEach(row=>map.set(addedKey(row),(map.get(addedKey(row)) || 0)+1));return map;});
  const added:typeof rows=[],addedGroups=new Map<string,typeof rows>();
  columns.forEach(column=>{const cursors=new Map<string,number>();column.rows.slice(boms.length).forEach((row,index)=>{
    const key=addedKey(row),value=cell(row,column.issue),unique=counts.every(count=>(count.get(key) || 0)<=1);
    const groupKey=unique?key:JSON.stringify([key,value?.quantity,value?.unitCost]),group=addedGroups.get(groupKey) || [];
    let next=cursors.get(groupKey) || 0;while(next<group.length && group[next].cells[column.sku.id])next++;
    const matching=group[next];cursors.set(groupKey,next+1);
    if(matching)matching.cells[column.sku.id]=value;
    else {const output={key:`add-${column.sku.id}-${index}`,module:row.module_name || '新增模块',name:row.part_name,model:row.part_model || '',source:'SKU 新增原行',base:null,cells:Object.fromEntries(columns.map(c=>[c.sku.id,c===column?value:null]))};added.push(output);group.push(output);addedGroups.set(groupKey,group);}
  });});
  rows.push(...added);
  return rows;
}

export type SkuComparisonCell = ReturnType<typeof skuComparisonRows>[number]['base'];
// Compare actual content, including equal-cost model/specification and quantity changes.
export function skuComparisonChanges(before:SkuComparisonCell,after:SkuComparisonCell) {
  const absent=(value:SkuComparisonCell)=>!value || value.status==='removed';
  if(before?.status==='planned' || after?.status==='planned')return ['BOM 待录入'];
  if(absent(before) && absent(after))return [];
  if(absent(before))return ['新增器件'];
  if(absent(after))return ['移除器件'];
  const changes:string[]=[];
  for(const [field,label]of [['part_model','型号'],['part_specs','规格'],['main_category','大类'],['sub_category','子类']] as const){
    const a=String(before?.record?.[field] || ''),b=String(after?.record?.[field] || '');
    if(a!==b)changes.push(`${label} ${a || '空'} → ${b || '空'}`);
  }
  if(before?.quantity!==after?.quantity)changes.push(`数量 ${before?.quantity ?? '未知'} → ${after?.quantity ?? '未知'}`);
  if(before?.unitCost!==after?.unitCost)changes.push(`单价 ${before?.unitCost ?? '未知'} → ${after?.unitCost ?? '未知'}`);
  if(before?.issue || after?.issue)changes.push('价格或用量待核对');
  return changes;
}

export function skuComparisonTotal(cells:SkuComparisonCell[],planned=false) {
  if(planned || !cells.some(Boolean) || cells.some(cell=>cell?.status==='planned' || cell && cell.status!=='removed' && cell.total==null))return null;
  const total=cells.reduce((sum,cell)=>sum+(cell?.total ?? 0),0);
  return Number.isFinite(total)?total:null;
}

// 只概括实际合成的差异，不把价差当成已实现降本，也不推测模块功能。
export function skuDifferenceSummary(boms:BomRow[],diffs:SkuDiff[],sku?: {bom_state?:string}) {
  if(sku?.bom_state==='planned')return '规格已设置，BOM 待录入';
  if(!diffs.length)return '与基础配置 BOM 一致';
  const {byMod,issues}=buildSkuBom(boms,diffs);
  const parts=Object.entries(byMod).flatMap(([module,{items}])=>{
    const added=items.filter(row=>row._skuStatus==='added').length,removed=items.filter(row=>row._skuStatus==='removed').length,changed=items.filter(row=>row._skuStatus==='replaced').length;
    if(!added && !removed && !changed)return [];
    if(items.every(row=>row._skuStatus==='added'))return [`新增 ${module}模块`];
    if(items.every(row=>row._skuStatus==='removed'))return [`移除 ${module}模块`];
    return [`${module}：${[added?`新增 ${added} 项`:'',removed?`移除 ${removed} 项`:'',changed?`调整 ${changed} 项`:''].filter(Boolean).join('、')}`];
  });
  return [...parts.slice(0,3),...(parts.length>3?[`另 ${parts.length-3} 个模块有变化`]:[]),...(issues.length?['部分差异与基础 BOM 不匹配，需核对']:[])].join('；');
}

// A module is a configuration instance: removed modules remain visible as differences.
export function skuModuleSummaries(boms: BomRow[], diffs: SkuDiff[], sku?: {bom_state?:string}) {
  if(sku?.bom_state==='planned')return [];
  const merged=buildSkuBom(boms,diffs),effective=effectiveSkuBom(boms,diffs);
  const diffIssues=diffs.filter(d=>d.diff_type!=='remove' && (typeof d.unit_cost!=='number' || !Number.isFinite(d.unit_cost) || d.unit_cost<0 || typeof d.quantity!=='number' || !Number.isFinite(d.quantity) || d.quantity<0)).map(d=>`「${d.part_name}」差异单价或数量未知，请在 SKU BOM 核对`);
  return Object.entries(merged.byMod).map(([name,{items}])=>{
    const moduleName=name==='未分模块'?'未归类':name;
    const actual=effective.filter(row=>(row.module_name || '未分模块')===name);
    const base=boms.filter(row=>(row.module_name || '未分模块')===name);
    const currentCost=sumBomCostStrict(actual),baseCost=sumBomCostStrict(base);
    const issues=[...merged.issues,...diffIssues,...currentCost.missing.map(row=>`「${(row as BomRow).part_name || '器件'}」价格或数量待补` ),...(!Number.isFinite(currentCost.total)?['模块金额超出有效范围，请核对单价与数量']:[])];
    const status=!actual.length?'removed':!base.length?'added':items.some(row=>row._skuStatus!=='base')?'modified':'unchanged';
    const cost=issues.length?null:currentCost.total;
    const baseCostKnown=!baseCost.missing.length && Number.isFinite(baseCost.total);
    return {name:moduleName,items:actual,itemCount:actual.length,status,issues,cost,totalCost:cost,baseCost:baseCostKnown?baseCost.total:null,delta:cost===null || !baseCostKnown?null:cost-baseCost.total};
  });
}
