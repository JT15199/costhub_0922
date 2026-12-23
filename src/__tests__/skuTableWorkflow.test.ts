import {expect,it} from 'vitest';
import {pasteSkuTable,skuTableValue} from '../skuTableEditing';
import {bomQuoteSource,locateQuoteRows,quoteSourceColumns} from '../quoteProvenance';
import {skuComparisonRows,skuComparisonChanges,skuComparisonTotal,type SkuDiff} from '../skuCalc';

const rows=[{_editId:'r1',part_name:'电阻',part_model:'R01',part_specs:'10k',module_name:'主板',quantity:2,part_cost:1.255,price_state:'confirmed'}, {_editId:'r2',part_name:'电阻',part_model:'R01',part_specs:'10k',module_name:'主板',quantity:2,part_cost:1.255,price_state:'confirmed'}];
it('SKU 多行粘贴只准备整批草稿，保留重复行、真实零价、原始精度和未知值',()=>{
  const before=JSON.stringify(rows),result=pasteSkuTable(rows,['r1','r2'],'r1','quantity','3\t0.955\r\n0.125\t0\r\n');
  expect(result.count).toBe(2);expect(result.rows.map(row=>[row.quantity,row.part_cost,row.price_state])).toEqual([[3,.955,'confirmed'],[.125,0,'confirmed']]);
  const unknown=pasteSkuTable(result.rows,['r1','r2'],'r1','part_cost',' ');
  expect(unknown.rows[0]).toMatchObject({quantity:3,part_cost:null,price_state:'unknown'});
  expect(skuTableValue('quantity','')).toBeNull();expect(JSON.stringify(rows)).toBe(before);
});
it('非法数字、零数量及越界粘贴全部拒绝，不出现半批修改或静默截断',()=>{
  const before=JSON.stringify(rows);
  for(const text of ['3\t0.955\n2\t￥?','3\t0.955\n0\t1','3\t0.955\n2\t-1']){
    try{pasteSkuTable(rows,['r1','r2'],'r1','quantity',text);throw Error('expected rejection');}catch(error){expect((error as any).pasteIssues).toHaveLength(1);}
  }
  expect(()=>pasteSkuTable(rows,['r1','r2'],'r2','quantity','1\t1\n2\t2')).toThrow('仅余 1 行');
  expect(()=>pasteSkuTable(rows,['r1','r2'],'r1','sub_category','1\t2')).toThrow('粘贴列超出');
  expect(JSON.stringify(rows)).toBe(before);
});
it('Excel 原样文本含引号、换行、前导零以及中间空行时不串行或猜数字',()=>{
  const result=pasteSkuTable(rows,['r1','r2'],'r1','part_name','"原名\n第二行"\t0010\n另一个\tR02');
  expect(result.rows[0].part_name).toBe('原名\n第二行');expect(result.rows[0].part_model).toBe('0010');
  expect(result.rows[1].part_name).toBe('另一个');expect(()=>skuTableValue('quantity','=1+2')).toThrow();expect(()=>skuTableValue('part_cost','1,23')).toThrow();
  const three=[...rows,{...rows[0],_editId:'r3'}],blank=pasteSkuTable(three,['r1','r2','r3'],'r1','quantity','3\t.955\n\t\n2\t1.255');
  expect(blank.rows).toHaveLength(3);expect(blank.rows[1]).toMatchObject({quantity:null,part_cost:null,price_state:'unknown'});expect(()=>skuTableValue('part_cost','$1.255')).toThrow('人民币未税');
});
it('对照解释等成本的型号、规格、数量、分类差异，未知不按零且原行不变',()=>{
  const base=[rows[0]],skus=[{id:1,sku_code:'A'},{id:2,sku_code:'待录',bom_state:'planned'}],diffs={1:[{id:1,diff_type:'replace',module_name:'主板',part_name:'电阻',part_model:'R01',new_model:'R02',new_specs:'20k',sub_category:'精密电阻',unit_cost:2.51,quantity:1} as SkuDiff]};
  const before=JSON.stringify([base,diffs]),data=skuComparisonRows(base,skus,diffs),change=skuComparisonChanges(data[0].base,data[0].cells[1]);
  expect(change).toEqual(expect.arrayContaining(['型号 R01 → R02','规格 10k → 20k','数量 2 → 1','单价 1.255 → 2.51']));
  expect(skuComparisonTotal(data.map(row=>row.base))).toBe(2.51);expect(skuComparisonTotal(data.map(row=>row.cells[1]))).toBe(2.51);
  expect(skuComparisonTotal(data.map(row=>row.cells[2]))).toBeNull();expect(skuComparisonTotal([null])).toBeNull();
  expect(skuComparisonTotal(skuComparisonRows([{...rows[0],part_cost:null} as any],[],{}) .map(row=>row.base))).toBeNull();
  expect(JSON.stringify([base,diffs])).toBe(before);
});
it('两个 SKU 相同的新增重复原行逐行对照，不能制造虚假新增／移除',()=>{
  const add=(id:number,cost=.955):SkuDiff=>({id,diff_type:'add',module_name:'包装',part_name:'彩盒',part_model:'B1',unit_cost:cost,quantity:3});
  const data=skuComparisonRows([rows[0]],[{id:1,sku_code:'A'},{id:2,sku_code:'B'}],{1:[add(1),add(2)],2:[add(3),add(4)]});
  expect(data).toHaveLength(3);expect(data.slice(1).map(row=>skuComparisonChanges(row.cells[1],row.cells[2]))).toEqual([[],[]]);
  expect(skuComparisonTotal(data.map(row=>row.cells[1]))).toBe(2.51+.955*3+.955*3);
});
it('逐行来源区分基础和 SKU 新增／替换，不能把基础原稿误作新器件依据',()=>{
  const row={...rows[0],custom_data:JSON.stringify({quote_batch_id:7,source_sheet:'基础',source_row:31})},sku={id:9,sku_code:'NEW',source_batch_id:12};
  expect(bomQuoteSource(row,sku)).toMatchObject({batchId:7,sheet:'基础',row:31,skuId:undefined});
  expect(bomQuoteSource({...row,_skuStatus:'replaced'},sku)).toMatchObject({batchId:12,skuId:9,sheet:undefined,row:undefined});
  expect(bomQuoteSource({...row,_skuStatus:'added'},{...sku,source_batch_id:undefined}).batchId).toBeUndefined();
  expect(bomQuoteSource({...row,custom_data:'broken'}).batchId).toBeUndefined();
});
it('原稿定位只用明确原行或可核对候选，同料多行和未映射列不自动猜配',()=>{
  const line={review_id:'a',included:true,config:'原配置',source_sheet:'真正原表',source_row:31,raw_name:'电阻',raw_model:'R01',raw_specs:'10k',module_name:'主板',quantity:2,unit_price:1.255};
  const review={skuTarget:{sourceConfig:'原配置'},reviewedRows:[line,{...line,review_id:'b',source_row:32},{...line,review_id:'other',config:'别的'}],mappings:[{name:'真正原表',mapping:{row:4,map:{name:1,quantity:3,unitPrice:4,lineTotal:5}}}]};
  expect(locateQuoteRows(review,rows[0],undefined,'改名后的SKU')).toHaveLength(2);
  expect(locateQuoteRows(review,{...rows[0],part_name:'人工改名'},{sheet:'真正原表',row:32})[0].review_id).toBe('b');
  expect(locateQuoteRows(review,rows[0],{sheet:'真正原表',row:999})).toEqual([]);
  expect([...quoteSourceColumns(review,'真正原表').highlight]).toEqual([1,3,4,5]);expect(quoteSourceColumns(review,'未知表').highlight.size).toBe(0);
});
