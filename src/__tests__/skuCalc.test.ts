import { describe, it, expect } from 'vitest';
import { calcSkuCost, buildSkuBom,skuComparisonRows } from '../skuCalc';

it('只读配置对照保留重复原行、精度、零价和未知，不把一次移除套用到所有同名器件',()=>{
  const repeated={id:1,module_name:'硬件',part_name:'电阻',part_model:'R1',part_cost:1.255,quantity:2};
  const base=[repeated,{...repeated,id:2},{id:3,module_name:'包装',part_name:'免费标签',part_cost:0,price_state:'confirmed',quantity:.125},{id:4,module_name:'其他',part_name:'缺价',part_cost:null,quantity:null}] as any[];
  const sku={id:11,sku_code:'A'},diffs={11:[{id:1,diff_type:'remove' as const,module_name:'硬件',part_name:'电阻',part_model:'R1',quantity:2},{id:2,diff_type:'add' as const,part_name:'彩盒',unit_cost:.955,quantity:3},{id:3,diff_type:'add' as const,part_name:'彩盒',unit_cost:.955,quantity:3}]};
  const before=JSON.stringify([base,diffs]),rows=skuComparisonRows(base,[sku],diffs);
  expect(rows).toHaveLength(6);expect(rows[0].cells[11]?.status).toBe('removed');expect(rows[1].cells[11]).toMatchObject({status:'base',total:2.51,unitCost:1.255,quantity:2});expect(rows[2].base?.total).toBe(0);expect(rows[3].base?.total).toBeNull();
  expect(rows.slice(4).map(row=>row.cells[11]?.total)).toEqual([.955*3,.955*3]);expect(new Set(rows.map(row=>row.key)).size).toBe(6);
  expect(skuComparisonRows(base,[{...sku,bom_state:'planned'}],diffs)[0].cells[11]?.status).toBe('planned');
  expect(skuComparisonRows(base,[sku],{11:[{id:5,diff_type:'add',part_name:'缺价格',unit_cost:undefined,quantity:1}]}).at(-1)?.cells[11]).toMatchObject({total:null,unitCost:null,quantity:1});
  expect(skuComparisonRows([{part_name:'未确认零价',part_cost:0,quantity:1}],[sku],{})[0].base?.total).toBeNull();
  expect(JSON.stringify([base,diffs])).toBe(before);
});

it('SKU 首页摘要按真实差异概括整模块和器件，不猜未匹配项也不改原值',async()=>{
  const {skuDifferenceSummary}=await import('../skuCalc');
  const base=[{module_name:'支架',part_name:'底座',part_model:'S1',part_cost:5,quantity:1},{module_name:'显示',part_name:'面板',part_model:'P1',part_cost:100,quantity:1}];
  const diffs=[{id:1,diff_type:'remove' as const,module_name:'支架',part_name:'底座',part_model:'S1',quantity:1},{id:2,diff_type:'add' as const,module_name:'包装',part_name:'彩盒',unit_cost:3,quantity:1},{id:3,diff_type:'replace' as const,module_name:'显示',part_name:'面板',part_model:'P1',new_model:'P2',unit_cost:110,quantity:1}];
  const original=JSON.stringify([base,diffs]);
  expect(skuDifferenceSummary(base,[])).toBe('与基础配置 BOM 一致');
  expect(skuDifferenceSummary(base,diffs)).toBe('移除 支架模块；显示：调整 1 项；新增 包装模块');
  expect(skuDifferenceSummary(base,[{id:4,diff_type:'remove',module_name:'硬件',part_name:'不存在'}])).toContain('差异与基础 BOM 不匹配，需核对');
  expect(JSON.stringify([base,diffs])).toBe(original);
});

it('SKU 校验明细保留原行和完整数值，不猜重复行、不忽略细小金额变化',async()=>{
  const {skuBomMismatches,skuBomFacts,skuBomMismatchError}=await import('../quoteImportReview');
  const item={module_name:'主板',part_name:'电阻',part_model:'R1',part_specs:'10kΩ',part_cost:.3,quantity:1,main_category:'电子料',source_sheet:'原报价',source_row:37};
  const before=JSON.stringify(item);expect(skuBomMismatches([item,item],[{...item,id:33},{...item,id:12}])).toEqual([]);
  const changed=skuBomMismatches([item],[{...item,part_cost:.3+Number.EPSILON,quantity:2,part_specs:'20kΩ'}]);
  expect(changed).toHaveLength(1);expect(changed[0]).toMatchObject({kind:'changed',expectedIndex:0,actualIndex:0,fields:['part_specs','quantity','part_cost']});
  expect(skuBomMismatchError([item],[{...item,part_cost:.3+Number.EPSILON}],'SKU 保存读回',true).message).toContain(String(.3+Number.EPSILON));
  expect(skuBomFacts([item])).not.toBe(skuBomFacts([{...item,part_cost:.3+Number.EPSILON}]));
  const missing=skuBomMismatches([item,item],[item]);expect(missing).toHaveLength(1);expect(missing[0]).toMatchObject({kind:'missing',expectedIndex:1,actual:null});
  const ambiguous=skuBomMismatches([item,item],[{...item,part_cost:.4},{...item,part_cost:.5}]);expect(ambiguous.map(i=>i.kind)).toEqual(['missing','missing','extra','extra']);
  expect(skuBomMismatches([item],[{...item,part_model:'R2'}])[0].fields).toEqual(['part_model']);expect(skuBomMismatches([item],[{...item,module_name:'电源'}])[0].fields).toEqual(['module_name']);
  expect(skuBomMismatches([{...item,part_model:'',main_category:''}],[{...item,part_model:undefined,main_category:'其他'}])).toEqual([]);
  expect(JSON.stringify(item)).toBe(before);
});

it('真实同料分行保留每行：数量/价格/规格/模块/行数变化与 SKU 成本精确一致',async()=>{
  const {planSkuBom,skuBomFacts}=await import('../quoteImportReview'),{effectiveSkuBom}=await import('../skuCalc');
  const item={module_name:'主板',part_name:'电阻',part_model:'R10K',part_specs:'10kΩ',part_cost:.25,quantity:1,price_state:'confirmed',main_category:'电子料'};
  const repeated=[{...item,id:1},{...item,id:2}],before=JSON.stringify(repeated);
  const scenarios=[
    {base:repeated,target:repeated,total:.5},
    {base:repeated,target:[{...item,quantity:2}],total:.5},
    {base:repeated,target:[item],total:.25},
    {base:repeated,target:[item,item,item],total:.75},
    {base:repeated,target:[{...item,quantity:.5},{...item,quantity:.5}],total:.25},
    {base:repeated,target:[{...item,part_cost:.2},{...item,part_cost:.2}],total:.4},
    {base:repeated,target:[{...item,part_specs:'20kΩ'},{...item,part_specs:'20kΩ'}],total:.5},
    {base:repeated,target:[{...item,module_name:'电源板'},{...item,module_name:'电源板'}],total:.5},
    {base:repeated,target:[],total:0},
    {base:[],target:repeated,total:.5},
    {base:[item],target:repeated,total:.5},
    {base:[{...item,part_model:undefined},{...item,part_model:undefined}],target:[{...item,part_model:'',quantity:3}],total:.75},
    {base:[{...item,part_cost:0},{...item,part_cost:0}],target:[{...item,part_cost:0}],total:0},
  ];
  for(const {base,target,total} of scenarios){
    const plan=planSkuBom(base,target),diffs=plan.diffs.map((d,id)=>({...d,id})),actual=effectiveSkuBom(base,diffs);
    expect(skuBomFacts(actual)).toBe(skuBomFacts(target));expect(actual).toHaveLength(target.length);
    const cost=calcSkuCost(base,diffs,base.reduce((sum,b)=>sum+b.part_cost*b.quantity,0));
    expect(cost.issues).toEqual([]);expect(cost.cost).toBeCloseTo(total,12);expect(plan.total).toBeCloseTo(total,12);expect(buildSkuBom(base,diffs).total).toBeCloseTo(total,12);
  }
  expect(JSON.stringify(repeated)).toBe(before);
  for(const mismatch of [{part_cost:.3},{part_specs:'100kΩ'},{main_category:'其他'}])expect(()=>planSkuBom(repeated,[item,{...item,...mismatch}])).toThrow(/目标 SKU.*第 1 行.*第 2 行/);
  expect(()=>planSkuBom(repeated,[{...item,source_sheet:'供应商原表',source_row:33},{...item,part_specs:'100kΩ',source_sheet:'供应商原表',source_row:57}])).toThrow(/供应商原表 第 33 行.*供应商原表 第 57 行/);
  expect(()=>planSkuBom(repeated,[{...item,price_state:'unknown'},item])).toThrow('未知');
  const singleRemove=[{id:1,diff_type:'remove' as const,module_name:'主板',part_name:'电阻',part_model:'R10K',quantity:1}];
  expect(calcSkuCost(repeated,singleRemove,.5).cost).toBe(.25);expect(effectiveSkuBom(repeated,singleRemove)).toHaveLength(1);
  const singleReplace=[{id:1,diff_type:'replace' as const,module_name:'主板',part_name:'电阻',part_model:'R10K',quantity:1,unit_cost:.2}];
  expect(calcSkuCost(repeated,singleReplace,.5).cost).toBeCloseTo(.45,12);expect(buildSkuBom(repeated,singleReplace).rows.filter(r=>r._skuStatus==='replaced')).toHaveLength(1);
  const ambiguous=calcSkuCost([item,{...item,part_specs:'100kΩ'}],singleReplace,.5);
  expect(ambiguous.cost).toBe(.5);expect(ambiguous.issues).toHaveLength(1);
  expect(buildSkuBom([item,{...item,part_specs:'100kΩ'}],singleReplace).total).toBe(.5);
  const differentModules=[item,{...item,module_name:'电源板'}];expect(calcSkuCost(differentModules,[{id:1,diff_type:'remove',part_name:'电阻',part_model:'R10K'}],.5).issues).toHaveLength(1);
});

// 基座 BOM（模拟）
const boms = [
  { id: 1, module_name: '显示模块', part_name: '面板', part_model: 'M270', part_cost: 500, quantity: 1 },
  { id: 2, module_name: '显示模块', part_name: '驱动板', part_model: 'DRV-100', part_cost: 30, quantity: 1 },
  { id: 3, module_name: '结构模块', part_name: '外壳', part_model: 'SH-1', part_cost: 40, quantity: 2 },
];
const bomTotal = 500 * 1 + 30 * 1 + 40 * 2; // 610

describe('calcSkuCost — SKU 成本 = 基座 BOM + Σ差异（原始值）', () => {
  it('无差异：成本 = 基座成本', () => {
    const r = calcSkuCost(boms, [], bomTotal);
    expect(r.cost).toBe(610);
    expect(r.delta).toBe(0);
    expect(r.issues).toEqual([]);
  });

  it('add：新增器件 + 单价×数量', () => {
    const r = calcSkuCost(boms, [
      { id: 101, diff_type: 'add', module_name: '电源模块', part_name: '适配器', part_model: 'AD-65', unit_cost: 20, quantity: 1 },
    ], bomTotal);
    expect(r.cost).toBe(630);
    expect(r.delta).toBe(20);
  });

  it('remove：移除基座器件 - 基座行小计', () => {
    const r = calcSkuCost(boms, [
      { id: 102, diff_type: 'remove', module_name: '结构模块', part_name: '外壳', part_model: 'SH-1' },
    ], bomTotal);
    expect(r.cost).toBe(610 - 80); // 外壳数量 2 × 40
    expect(r.delta).toBe(-80);
  });

  it('replace：新单价×新数量 - 基座行小计', () => {
    const r = calcSkuCost(boms, [
      { id: 103, diff_type: 'replace', module_name: '显示模块', part_name: '驱动板', part_model: 'DRV-100', unit_cost: 25, quantity: 1 },
    ], bomTotal);
    expect(r.cost).toBe(610 - 30 + 25);
  });

  it('组合：add + remove + replace 同时生效', () => {
    const r = calcSkuCost(boms, [
      { id: 101, diff_type: 'add', module_name: '电源模块', part_name: '适配器', part_model: 'AD-65', unit_cost: 20, quantity: 1 },
      { id: 102, diff_type: 'remove', module_name: '结构模块', part_name: '外壳', part_model: 'SH-1' },
      { id: 103, diff_type: 'replace', module_name: '显示模块', part_name: '驱动板', part_model: 'DRV-100', unit_cost: 25, quantity: 1 },
    ], bomTotal);
    expect(r.cost).toBe(610 + 20 - 80 + (25 - 30));
    expect(r.delta).toBe(20 - 80 - 5);
  });

  it('replace 未指定数量：默认用基座数量', () => {
    const r = calcSkuCost(boms, [
      { id: 104, diff_type: 'replace', module_name: '结构模块', part_name: '外壳', part_model: 'SH-1', unit_cost: 45 },
    ], bomTotal);
    expect(r.cost).toBe(610 - 80 + 45 * 2); // 基座数量 2
  });

  it('匹配不到基座器件：记入 issues 不计算', () => {
    const r = calcSkuCost(boms, [
      { id: 105, diff_type: 'remove', module_name: '显示模块', part_name: '不存在的器件', part_model: 'XXX' },
    ], bomTotal);
    expect(r.delta).toBe(0);
    expect(r.issues.length).toBe(1);
    expect(r.issues[0]).toContain('不存在的器件');
  });

  it('基座涨价联动：基座 cost 变化 → SKU 成本自动跟随', () => {
    const boms2 = boms.map(b => b.id === 1 ? { ...b, part_cost: 740 } : b); // 面板 500 → 740
    const total2 = boms2.reduce((s, b) => s + (b.part_cost || 0) * (b.quantity || 1), 0);
    const r = calcSkuCost(boms2, [], total2);
    expect(total2).toBe(610 + 240);
    expect(r.cost).toBe(total2);
  });
});

describe('SKU 变体减/换器件（2026-08-18：outbox/inbox 简包装、8GB→16GB 内存场景）', () => {
  it('remove：outbox → inbox 简包装（移除包装盒）', () => {
    const boms2 = [
      { id: 1, module_name: '包装模块', part_name: '外包装盒', part_model: 'BOX-OUT', part_cost: 12, quantity: 1 },
      { id: 2, module_name: '结构模块', part_name: '内衬', part_model: 'IN-1', part_cost: 3, quantity: 1 },
    ];
    const r = calcSkuCost(boms2, [{ id: 201, diff_type: 'remove', module_name: '包装模块', part_name: '外包装盒', part_model: 'BOX-OUT' }], 15);
    expect(r.cost).toBe(15 - 12);
    expect(r.delta).toBe(-12);
    const { rows } = buildSkuBom(boms2, [{ id: 201, diff_type: 'remove', module_name: '包装模块', part_name: '外包装盒', part_model: 'BOX-OUT' }]);
    expect(rows.find((x: any) => x.part_name === '外包装盒')?._skuStatus).toBe('removed');
  });

  it('replace 带 new_model：8GB 内存 → 16GB（换型号 + 换单价）', () => {
    const boms2 = [
      { id: 1, module_name: '核心模块', part_name: '内存', part_model: '8GB DDR4', part_cost: 45, quantity: 1 },
    ];
    const diff = { id: 202, diff_type: 'replace' as const, module_name: '核心模块', part_name: '内存', part_model: '8GB DDR4', new_model: '16GB DDR4', unit_cost: 85, quantity: 1 };
    const r = calcSkuCost(boms2, [diff], 45);
    expect(r.cost).toBe(85); // -45 + 85
    const { rows } = buildSkuBom(boms2, [diff]);
    const row = rows.find((x: any) => x.part_name === '内存');
    expect(row?._skuStatus).toBe('replaced');
    expect(row?._newModel).toBe('16GB DDR4');
    expect(row?._newCost).toBe(85);
  });

  it('replace 不带 new_model：只换单价/数量，型号沿用基座', () => {
    const boms2 = [
      { id: 1, module_name: '核心模块', part_name: '内存', part_model: '8GB DDR4', part_cost: 45, quantity: 1 },
    ];
    const diff = { id: 203, diff_type: 'replace' as const, module_name: '核心模块', part_name: '内存', part_model: '8GB DDR4', unit_cost: 40, quantity: 2 };
    const { rows } = buildSkuBom(boms2, [diff]);
    const row = rows.find((x: any) => x.part_name === '内存');
    expect(row?._newModel).toBe('');
    expect(row?._newQty).toBe(2);
  });
});

describe('buildSkuBom — 合并 BOM 展示', () => {
  it('差异合成：added/removed/replaced 标注正确', () => {
    const { rows } = buildSkuBom(boms, [
      { id: 101, diff_type: 'add', module_name: '电源模块', part_name: '适配器', part_model: 'AD-65', unit_cost: 20, quantity: 1 },
      { id: 102, diff_type: 'remove', module_name: '结构模块', part_name: '外壳', part_model: 'SH-1' },
      { id: 103, diff_type: 'replace', module_name: '显示模块', part_name: '驱动板', part_model: 'DRV-100', unit_cost: 25, quantity: 1 },
    ]);
    const added = rows.find(r => r._skuStatus === 'added');
    const removed = rows.find(r => r._skuStatus === 'removed');
    const replaced = rows.find(r => r._skuStatus === 'replaced');
    expect(added.part_name).toBe('适配器');
    expect(removed.part_name).toBe('外壳');
    expect(replaced.part_name).toBe('驱动板');
    expect(replaced._newCost).toBe(25);
    // 模块小计：removed 不计入
    const structMod = rows.filter(r => r.module_name === '结构模块');
    expect(structMod.every(r => r._skuStatus === 'removed')).toBe(true);
  });

  it('模块小计与总成本（removed 不计入）', () => {
    const { byMod, total } = buildSkuBom(boms, [
      { id: 101, diff_type: 'add', module_name: '电源模块', part_name: '适配器', part_model: 'AD-65', unit_cost: 20, quantity: 1 },
    ]);
    expect(byMod['显示模块'].subtotal).toBe(500 + 30);
    expect(byMod['电源模块'].subtotal).toBe(20);
    expect(total).toBe(610 + 20);
  });
});
