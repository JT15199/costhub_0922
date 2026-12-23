import {expect,it} from 'vitest';
import {renderToStaticMarkup} from 'react-dom/server';
import ProjectSkuOverview from '../components/ProjectSkuOverview';

it('配置表分列 BOM、分摊与整机成本，保留未知和真实零价',()=>{
  const boms=[{part_name:'控制板',module_name:'硬件',quantity:2,part_cost:1.255,price_state:'confirmed'}];
  const skus=[{id:3,sku_code:'PRO',sku_name:'高配版',spec_desc:'升降支架',target_cost:5,current_quote:{price:4,currency:'CNY',supplier:'原供应商',date:'2026-11-01'}},{
    id:4,sku_code:'WAIT',bom_state:'planned'
  },{id:5,sku_code:'MISSING'},{id:6,sku_code:'ZERO'}];
  const before=JSON.stringify([boms,skus]);
  const html=renderToStaticMarkup(<ProjectSkuOverview projectId={1} project={{base_config:'STD',financial_target_cost:3}} selectedSkuId={3} skus={skus} boms={boms} diffs={{}} platformFeeRate={10} loading={false} error="" costFor={sku=>sku.id===5?{cost:1,delta:0,issues:['SKU 单价待补']}:sku.id===6?{cost:0,delta:0,issues:[]}:{cost:4.065,delta:1.555,issues:[]}} onOpen={()=>{}} onRefresh={async()=>{}}/>);
  const row=(id:number)=>html.match(new RegExp(`<tr[^>]*data-sku-id="${id}"[^>]*>(.*?)</tr>`,'s'))?.[1] ?? '';
  const amounts=(id:number)=>row(id).match(/¥[\d.]+/g) || [];
  expect(html).toMatch(/BOM 成本[\s\S]*平台分摊费[\s\S]*整机成本/);
  expect(html).not.toContain('当前招标价');
  expect(html).toContain('查看 基础配置 BOM');
  expect(html).toContain('查看 PRO BOM');
  expect(row(3)).toContain('原供应商');
  expect(row(3)).toContain('2026-11-01');
  expect(amounts(0)).toEqual(['¥3.00','¥2.51','¥0.25','¥2.76','¥0.24']);
  expect(row(0)).toContain('低于目标 ¥0.24');
  expect(amounts(3)).toEqual(['¥5.00','¥4.07','¥0.41','¥4.47','¥0.53']);
  expect(row(3)).toContain('低于目标 ¥0.53');
  expect(row(4)).toContain('待导入 BOM');
  expect(row(4).match(/>待录入</g)).toHaveLength(3);
  expect(row(5).match(/>待核对</g)?.length).toBeGreaterThanOrEqual(3);
  expect(amounts(5)).toEqual([]);
  expect(amounts(6)).toEqual(['¥0.00','¥0.00','¥0.00']);
  expect(html).toContain('is-selected');
  expect(JSON.stringify([boms,skus])).toBe(before);
});
