import { expect, it } from 'vitest';
import { classificationBasis,classificationPatches,planBomClassification,classificationExportRows,isClassificationWorkbook } from '../bomClassification';
import {readQuoteWorkbook,reviewSheet} from '../quoteImportReview';
import * as XLSX from 'xlsx';
import { formatMoney } from '../formatMoney';
import { formatQuoteMoney } from '../tenderQuote';
import { platformMoney } from '../platformFee';
import { formatMoney as chartMoney } from '../chartTheme';

it('分类补充对多行歧义高亮、人工对应与整组同分类安全对应；金额一致且原精度保留',async()=>{
  const boms=[{part_name:'电阻',part_model:'R1',part_specs:'1K',module_name:'A',quantity:2,part_cost:1.255},{part_name:'电阻',part_model:'R1',part_specs:'1K',module_name:'B',quantity:3,part_cost:.955}];
  const item=(id:string,sub_category:string)=>({line:{review_id:id,source_sheet:'研发',source_row:2,raw_name:'电阻',raw_model:'R1',raw_specs:'1K'} as any,patch:{sub_category}});
  expect(planBomClassification(boms,[item('r1','精密')]).issues).toHaveLength(1);
  expect(planBomClassification([{...boms[0],part_specs:'1mΩ'}],[{...item('case','精密'),line:{...item('case','精密').line,raw_specs:'1MΩ'}}]).issues).toHaveLength(1);
  const chosen=planBomClassification(boms,[item('r1','精密')],{r1:1});expect(chosen.issues).toHaveLength(0);expect(chosen.rows[1]).toMatchObject({sub_category:'精密',quantity:3,part_cost:.955});expect(chosen.rows[0]).toEqual(boms[0]);
  expect(()=>planBomClassification(boms,[item('r1','精密')],{r1:8})).toThrow('对应无效');
  expect(planBomClassification(boms,[item('r1','统一'),item('r2','统一')]).issues).toHaveLength(0);
  expect(planBomClassification(boms,[item('r1','一种'),item('r2','另一种')]).issues).toHaveLength(2);
  const sourced=classificationBasis(boms.map((row,index)=>({...row,custom_data:JSON.stringify({quote_batch_id:8,source_sheet:'研发',source_row:index+2})})),[{id:8,sourceFileHash:'a'.repeat(64),sourceFileName:'原报价.xlsx'}]);
  expect(planBomClassification(sourced,[item('r1','精密')]).issues).toHaveLength(1); // 同名工作表/行号不足以证明原稿身份。
  const linked={...item('r1','精密'),origin:{hash:'a'.repeat(64),sheet:'研发',row:2}};
  expect(planBomClassification(sourced,[linked]).changes[0].index).toBe(0);expect(planBomClassification(sourced,[{...linked,origin:{...linked.origin,hash:'b'.repeat(64)}}]).issues).toHaveLength(1);
  const sheet={name:'研发',rows:[['名称','型号','规格','子类','原文件SHA256','原工作表','原行'],['电阻','R1','1K','精密','a'.repeat(64),'研发',2]],formulaGaps:[],mapping:{row:0,map:{name:0,model:1,specs:2,subCategory:3}}};
  const extracted=classificationPatches({name:'新研发文件.xlsx',hash:'c'.repeat(64),base64:'unused',sheets:[sheet]},reviewSheet(sheet));expect(extracted[0].origin).toEqual(linked.origin);expect(planBomClassification(sourced,extracted).changes[0].index).toBe(0);
  const exported=classificationExportRows(sourced,'Pro');exported[0].子类='一种';exported[1].子类='另一种';expect(exported[0].规格).toBe('1K');expect(exported[0]).not.toHaveProperty('单价');
  const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(exported),'分类补充');const bytes=XLSX.write(wb,{type:'array',bookType:'xlsx'}),book=await readQuoteWorkbook({name:'研发返回.xlsx',arrayBuffer:async()=>bytes} as File);
  expect(isClassificationWorkbook(book)).toBe(true);const returned=planBomClassification(sourced,classificationPatches(book,book.sheets.flatMap(reviewSheet)));expect(returned.issues).toHaveLength(0);expect(returned.rows.map(row=>row.sub_category)).toEqual(['一种','另一种']);expect(returned.rows.map(row=>[row.quantity,row.part_cost])).toEqual([[2,1.255],[3,.955]]);
  book.sheets[0].rows[1][0]='普通报价';expect(isClassificationWorkbook(book)).toBe(false);
  expect([formatMoney(11.885),platformMoney(11.885),formatQuoteMoney(11.885),chartMoney(11.885)]).toEqual(['11.89','11.89','¥11.89','¥11.89']);
  expect(formatMoney(-11.885)).toBe('-11.89');expect(formatMoney(null)).toBe('待补证据');expect(formatMoney(1.255,4)).toBe('1.2550');expect(boms[0].part_cost).toBe(1.255);
  const large=Array.from({length:10000},(_,index)=>({...boms[0],part_name:`器件${index}`})),changes=large.map((row,index)=>({line:{...item(String(index),'精密').line,raw_name:row.part_name},patch:{sub_category:'精密'}})),started=performance.now(),plan=planBomClassification(large,changes);expect(plan.changed).toBe(10000);expect(plan.issues).toHaveLength(0);expect(plan.rows[9999].part_cost).toBe(1.255);console.log(`10,000-row classification lookup: ${Math.round(performance.now()-started)}ms`);
});
