import {expect,it} from 'vitest';
import {detectComparisonLayouts,readSheetComparison,summarizeSheetComparison,type ComparisonLayout} from '../competitorSheetComparison';
import type {QuoteWorkbook} from '../quoteImportReview';

const header=['模块','我方名称','我方型号','我方规格','我方单台金额','竞品名称','竞品型号','竞品规格','竞品单台金额'];
const book=(rows:unknown[][]):QuoteWorkbook=>({name:'对照.xlsx',hash:'source',base64:'',sheets:[{name:'对照',rows:[[...header],...rows],mapping:{row:0,map:{}},formulaGaps:[]}]});
const parse=(source:QuoteWorkbook)=>readSheetComparison(source,detectComparisonLayouts(source));

it('粗拆解保留原格、等价规格变化、真实零价和重复明细，自动排除总计',()=>{
  const source=book([
    ['显示','面板','A','QHD',320,'面板','B','FHD',300],
    ['主板','电阻','R','10K',.0276,'电阻','R','10K',.02],
    ['主板','电阻','R','10K',.0276,'电阻','R','10K',.02],
    ['随货','校准文件','','',0,'校准文件','','',0],
    ['结构','后壳','H1','黑',21,'后壳','H2','白',21],
    ['总计','','','',341.0552,'','','',321.04],
  ]);
  const comparison=parse(source),summary=summarizeSheetComparison(comparison);
  expect(comparison.rows).toHaveLength(5);
  expect(comparison.excluded).toEqual([{sheet:'对照',row:7,reason:'合计或小计行，保留原稿'}]);
  expect(comparison.rows[3].our?.amount).toBe(0);
  expect(comparison.rows[4]).toMatchObject({sheet:'对照',row:6,our:{model:'H1'},competitor:{model:'H2'}});
  expect(summary.our.amount).toBeCloseTo(341.0552,8);
  expect(summary.delta).toBeCloseTo(20.0152,8);
  expect(summary.modules.find(m=>m.module==='结构')?.delta).toBe(0);
});

it('未列一侧与缺价不按零比较，单价模式缺用量也保留未知',()=>{
  const source=book([['结构','后壳','','',20,'后壳','','',''],['附件','线缆','','',3,'','','','']]);
  const result=parse(source),summary=summarizeSheetComparison(result);
  expect(summary.competitor).toMatchObject({amount:null,known:null,missing:2});
  expect(summary.delta).toBeNull();
  expect(summary.modules.every(m=>m.delta===null)).toBe(true);
  const layout=detectComparisonLayouts(source)[0];layout.our!.amount_basis='unit_price';
  expect(summarizeSheetComparison(readSheetComparison(source,[layout])).our.amount).toBeNull();
});

it('汇总明细重复、公式缺结果、负价以及税币冲突能定位原行',()=>{
  const source=book([['主板','主板','','',30,'主板','','',29],['主板','IC','U1','',10,'IC','U2','',12]]);
  expect(parse(source).rows.every(r=>r.issues.some(x=>x.includes('同时纳入')))).toBe(true);
  source.sheets[0].formulaGaps=['E3'];source.sheets[0].rows[1][4]=-5;
  const rows=parse(source).rows;
  expect(rows[0].issues.join()).toContain('E2');
  expect(rows[1].issues.join()).toContain('E3');
  source.sheets[0].rows[0][4]='我方成本(USD)';
  const layout=detectComparisonLayouts(book([['主板','IC','','',1,'IC','','',2]]));
  // Explicit model mapping cannot reinterpret foreign-currency source headers as CNY.
  layout[0].end_row=3;
  expect(readSheetComparison(source,layout).rows[0].issues.join()).toContain('USD');
});

it('拒绝重叠区域、双方共用金额列、颠倒列和模型附加数值',()=>{
  const source=book([['主板','IC','A','',10,'IC','B','',12]]);
  const layout=detectComparisonLayouts(source)[0];
  expect(()=>readSheetComparison(source,[layout,layout])).toThrow('重复纳入');
  expect(()=>readSheetComparison(source,[{...layout,competitor:layout.our}])).toThrow('同一原列');
  expect(()=>readSheetComparison(source,[{...layout,our:layout.competitor,competitor:layout.our}])).toThrow('对应相反');
  expect(()=>readSheetComparison(source,[{...layout,price:5} as ComparisonLayout])).toThrow('区域');
  expect(()=>readSheetComparison(source,[{...layout,our:{amount_basis:'unit_price'} as any}])).toThrow('双方列');
  const neutral=book([['主板','IC','A','',10,'IC','B','',12]]);neutral.sheets[0].rows[0]=['模块','名称','型号','规格','单台金额','另一名称','另一型号','另一规格','另一金额'];
  expect(()=>readSheetComparison(neutral,[{...layout,competitor:undefined},{...layout,our:undefined,competitor:layout.our}])).toThrow('同一原列');
});

it('不同工作表可按已列模块分别归集两侧，数量和单价按原始精度核算',()=>{
  const source:QuoteWorkbook={name:'分表.xlsx',hash:'source',base64:'',sheets:[
    {name:'新品',mapping:{row:0,map:{}},formulaGaps:[],rows:[['模块','名称','用量','单价'],['主板','电阻',2,1.255],['主板','电阻',2,1.255]]},
    {name:'拆机',mapping:{row:0,map:{}},formulaGaps:[],rows:[['模块','名称','用量','单价'],['主板','电阻',3,.955]]},
  ]};
  const side={columns:{name:1,quantity:2,price:3},amount_basis:'unit_price' as const};
  const plans:ComparisonLayout[]=[
    {sheet:'新品',header_row:1,start_row:2,end_row:3,module_column:0,granularity:'detail',our:side},
    {sheet:'拆机',header_row:1,start_row:2,end_row:2,module_column:0,granularity:'detail',competitor:side},
  ];
  const result=summarizeSheetComparison(readSheetComparison(source,plans)).modules[0];
  expect(result.our.amount).toBeCloseTo(5.02,10);
  expect(result.competitor.amount).toBeCloseTo(2.865,10);
  source.sheets[1].rows[1][0]='其他模块';
  expect(summarizeSheetComparison(readSheetComparison(source,plans)).delta).toBeNull();
});
