import { expect, test } from 'vitest';
import { above, defaultView, readViewCommand, viewPlan, type QuoteView } from '../quoteView';
import type { QuoteComparisonPlan } from '../quoteFileTask';
import { comparePriceLines, type PriceLine } from '../priceHistory';

const lines=['基础配置','PRO'].flatMap(config=>['包装','加工费','面板','螺丝'].flatMap((name,i)=>['甲','乙'].map((supplier,j)=>({
  hash:supplier,file:supplier,sheet:config,config,offerKey:supplier,supplier,description:name,name,unitPrice:i===3?0:10+i*j,
  model:'ABC-00'+i,companyPart:'ABC-00'+i,row:i+1,cell:'D'+(i+1),manufacturer:'a',specs:'',unit:'件',currency:'CNY',quantity:1,issue:'',taxMode:'excluded'
} satisfies PriceLine))));
const plan={mode:'compare',lines,...comparePriceLines(lines),priorLines:[],sheets:[],checks:{sheets:0,rows:0,groups:0}} as QuoteComparisonPlan;
test('对话连续调整只影响视图，同料同配置整组剔除，不改变原件',()=>{
  const before=JSON.stringify(plan);
  let state=defaultView;
  for(const command of ['只比较 PRO 版本。','把包装和加工费排除。','按差额从大到小排列。','把超过 10% 的差异标出来。']){
    const next=readViewCommand(command,plan,state);
    expect(next).toBeTruthy();expect(typeof next).toBe('object');state=next as QuoteView;
  }
  const filtered=viewPlan(plan,state);
  expect(filtered.comparable.map(g=>g.description)).toEqual(['面板','螺丝']);
  expect(filtered.lines.every(r=>r.config==='PRO')).toBe(true);
  expect(filtered.lines.length).toBe(4);
  expect(above(filtered.comparable[0],state.highlight!)).toBe(true);
  expect(above({low:0,high:3},10)).toBe(false);
  expect(above({low:1,high:1.1},10)).toBe(false);
  expect(viewPlan(plan,{...state,diff:true}).lines.length).toBe(2);
  expect(JSON.stringify(plan)).toBe(before);
});
test('不吞掉普通对话或写入请求，不默默接受未知配置和排除项',()=>{
  expect(readViewCommand('只比较 MAX 版本',plan,defaultView)).toContain('找不到');
  expect(readViewCommand('排除包装和主板',plan,defaultView)).toContain('未匹配');
  expect(readViewCommand('查询面板的成本，保存到项目',plan,defaultView)).toBeNull();
  expect(readViewCommand('只看PRO并入库',plan,defaultView)).toBeNull();
  expect(readViewCommand('撤销上一步',plan,defaultView)).toBe('undo');
});
