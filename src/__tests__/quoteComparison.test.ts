import { expect, it } from 'vitest';
import { buildQuoteReviewRows,previousComparableQuoteVersion } from '../quoteComparison';

it('compares sourced module costs without turning missing prices or modules into savings', () => {
  const line = (module_name: string, line_total: number | null, price_state = 'confirmed') => ({ module_name, line_total, quantity: 1, unit_cost: line_total, price_state });
  const rows = buildQuoteReviewRows([line('面板', 100.1), line('面板', 20.2), line('免费项', 0), line('待报价', null), line('新增', 8)], [line('面板', 110.1), line('免费项', 0), line('待报价', 7), line('移除', 9)]);
  expect(rows.find(r => r.module === '面板')).toMatchObject({ difference: 10.2, status: '高于参考' });
  expect(rows.find(r => r.module === '免费项')).toMatchObject({ current: 0, difference: 0, status: '与参考一致' });
  expect(rows.find(r => r.module === '待报价')).toMatchObject({ current: null, difference: null });
  expect(rows.find(r => r.module === '新增')).toMatchObject({ reference: null, difference: null });
  expect(rows.find(r => r.module === '移除')).toMatchObject({ current: null, difference: null });
  expect(buildQuoteReviewRows([line('面板', 100)], null)[0].status).toBe('待询价');
  expect(buildQuoteReviewRows([line('面板', 100)], [line('面板', 90, 'unknown')])[0]).toMatchObject({ reference: null, difference: null });
});

it('selects the previous sourced comparable quote, excluding the current freeze and mismatched supplier, config, terms or specs',()=>{
  const line=(price:number)=>({part_name:'面板',part_model:'P1',module_name:'显示模组',quantity:1,part_cost:price,price_state:'confirmed'});
  const terms={currency:'CNY',tax_mode:'exclusive',pricing_mode:'one_time',freight_mode:'included',terms_confirmed:1};
  const batch=(id:number,extra:any={})=>({id,supplierName:'ODM A',...terms,reviewSummary:{baseConfig:'标准'},...extra});
  const version=(id:number,extra:any={})=>({id,version_no:id,source_type:'supplier_quote',source_ref_id:id,project_snapshot_json:JSON.stringify({category:'显示器',specs:'FHD'}),...extra});
  const rounds=[version(5),version(4),version(3),version(2),version(1)],rows=new Map(rounds.map(v=>[v.id,[line(v.id===5 ? 80 : 100)]]));
  const quotes=[batch(5),batch(4,{supplierName:'ODM B'}),batch(3,{order_quantity:100}),batch(2,{reviewSummary:{baseConfig:'高配'}}),batch(1)];
  expect(previousComparableQuoteVersion(rounds,quotes,[line(80)],rows)).toBe(1);
  expect(previousComparableQuoteVersion(rounds,[...quotes.slice(0,4),batch(1,{terms_confirmed:0})],[line(80)],rows)).toBeUndefined();
  expect(previousComparableQuoteVersion(rounds.map(v=>v.id===1 ? {...v,project_snapshot_json:'{"category":"显示器","specs":"4K"}'} : v),quotes,[line(80)],rows)).toBeUndefined();
  expect(previousComparableQuoteVersion(rounds,quotes,[line(75)],rows)).toBeUndefined();
});

