import { beforeEach,expect,it,vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { loadPreviousComparableQuoteVersion } from '../quoteComparison';
import { comparableMeasurePrices,savingDetail,type MeasurePriceBasis } from '../savingConfirmation';
import { writeConfirmLabel,writePreviewRows } from '../ai/writePreview';
import WriteChangePreview from '../components/ai/WriteChangePreview';

const state=vi.hoisted(()=>({projects:[{id:1,code:'A',category:'Dock'},{id:2,code:'B',category:'Dock'},{id:3,code:'C',category:'平板'},{id:4,code:'D',category:'平板'}],reads:[] as number[],cache:new Map<string,any>(),streams:0,models:0,fail:false}));
vi.mock('../db',()=>({
  getProjects:async()=>state.projects,
  getProjectBOMs:async(id:number)=>{state.reads.push(id);return ['板卡','结构','线材','包装'].map((module_name,index)=>({module_name,part_name:`件${id}`,part_model:`P${id}`,quantity:1,part_cost:1.255+index,price_state:'confirmed',part_id:id}));},
  getSetting:async(key:string,fallback:string)=>key==='local_ai_model'?'local-fixture':fallback,
  getPartsSpecsMap:async()=>({}),getPartAliases:async()=>[],
  getCompareCache:async(cat:string,mod:string)=>state.cache.get(`${cat}:${mod}`),
  saveCompareCache:async(cat:string,mod:string,fingerprint:string,result_json:string)=>state.cache.set(`${cat}:${mod}`,{fingerprint,result_json}),
  upsertInsight:async()=>0,normalizePartName:(s:string)=>s || '',filterStoredInsightGroups:()=>[],
}));
vi.mock('../localBackend',()=>({getLocalBackend:async()=>'custom',localModelsPath:()=>'/v1/models'}));
vi.mock('@tauri-apps/api/core',()=>({invoke:async()=>{state.models++;return {success:true};}}));
vi.mock('../ollama',()=>({logLocalAICall:async()=>{},startOllamaStream:async(_u:any,_m:any,_messages:any,onDelta:any,_thinking:any,onDone:any)=>{state.streams++;if(state.fail)throw new Error('超时');onDelta('无');onDone();return ()=>{};}}));
import { runAutoCompare } from '../autoCompare';
beforeEach(()=>{state.reads=[];state.cache.clear();state.models=0;state.streams=0;state.fail=false;});

it('change comparison only loads affected category once per batch, cached work makes no model requests, failed batches advance',async()=>{
  const first=await runAutoCompare(undefined,undefined,{projectIds:[1]});
  expect(first).toMatchObject({scanned:3,remaining:1,nextOffset:3});expect(state.reads).toEqual([1,2]);expect(state.models).toBe(1);
  const next=await runAutoCompare(undefined,undefined,{projectIds:[1],offset:first!.nextOffset});expect(next).toMatchObject({scanned:1,remaining:0,nextOffset:4});
  state.reads=[];state.models=0;state.streams=0;
  await runAutoCompare(undefined,undefined,{projectIds:[2]});expect(state.reads).toEqual([1,2]);expect(state.models).toBe(0);expect(state.streams).toBe(0);
  state.fail=true;state.cache.clear();const failed=await runAutoCompare(undefined,undefined,{categories:['平板']});expect(failed).toMatchObject({failed:3,remaining:1,nextOffset:3});
  expect(await runAutoCompare(undefined,undefined,{categories:['平板'],offset:failed!.nextOffset})).toMatchObject({failed:1,remaining:0,nextOffset:4});
});

it('quote history reads one current candidate and chooses older reference by metadata; manual changes never masquerade as a historical quote',async()=>{
  const line=(cost:number)=>({part_name:'板卡',part_model:'P1',quantity:1,part_cost:cost,price_state:'confirmed'});
  const versions=Array.from({length:100},(_,i)=>({id:i+1,version_no:i+1,status:'frozen',source_type:'supplier_quote',source_ref_id:i+1,project_snapshot_json:'{"category":"Dock","specs":"USB4"}'}));
  const batches=versions.map(v=>({id:v.id,supplierName:'A厂',terms_confirmed:1,currency:'CNY',tax_mode:'exclusive',pricing_mode:'one_time',freight_mode:'included',reviewSummary:{baseConfig:'标准'}}));
  const read=vi.fn(async()=>[line(1.255)]);
  expect(await loadPreviousComparableQuoteVersion(versions,batches,[line(1.255)],read)).toBe(99);expect(read).toHaveBeenCalledExactlyOnceWith(100);
  read.mockClear();expect(await loadPreviousComparableQuoteVersion(versions,batches,[line(2)],read)).toBeUndefined();expect(read).toHaveBeenCalledExactlyOnceWith(100);
  read.mockClear();expect(await loadPreviousComparableQuoteVersion(versions,[],[line(1.255)],read)).toBeUndefined();expect(read).not.toHaveBeenCalled();
});

it('price autofill preserves exact quotes and refuses mixed objects, basis, unknown values and reused evidence',()=>{
  const basis:MeasurePriceBasis={type:'quote_line',id:1,price:1.255,identity:'标准/P1/数量1',terms:'CNY未税同批量',fingerprint:'a'.repeat(64),label:'A厂 R1'};
  const next={...basis,id:2,price:0.955};const prices=comparableMeasurePrices(basis,next);
  expect(prices).toMatchObject({beforePrice:1.255,afterPrice:.955,beforeSource:{id:1,fingerprint:'a'.repeat(64)}});
  for(const changed of [{...next,identity:'高配/P1/数量1'},{...next,terms:'USD'},{...next,type:'bom_version' as const},{...next,id:1},{...next,price:NaN}])expect(()=>comparableMeasurePrices(basis,changed)).toThrow();
  expect(comparableMeasurePrices(basis,{...next,price:0}).afterPrice).toBe(0);
  expect(savingDetail({phase:'effective',...prices,sameBasisConfirmed:true,effectiveDate:'2026-10-13'})).toMatchObject({beforeSource:prices.beforeSource});
  expect(()=>savingDetail({phase:'effective',beforeSource:{type:'quote_line',id:1,fingerprint:'invalid'}})).toThrow('原价格依据无效');
});

it('approval renders actual before and after values, retains full receipt, never computes unknown as zero and names the module action',()=>{
  const rows=writePreviewRows({quantity:2,part_cost:1.255,remark:'原备注'},{quantity:3,part_cost:.955,remark:'原备注'});
  expect(rows).toHaveLength(2);expect(rows.find(r=>r.key==='part_cost')).toMatchObject({before:'1.255',after:'0.955',delta:-.29999999999999993});
  expect(writePreviewRows({cost:null},{cost:0})[0]).not.toHaveProperty('delta',0);
  expect(writePreviewRows({cost:1},{cost:null})[0].after).toBe('未填写 / 未知');
  const replaced=writePreviewRows({changedRows:[{part_name:'旧包装',part_cost:10}]},{editedRows:[{part_name:'新包装',part_cost:20}]});
  expect(replaced).toHaveLength(1);expect(replaced[0].before).toContain('旧包装');expect(replaced[0].after).toContain('新包装');expect(replaced[0]).not.toHaveProperty('delta');
  expect(writeConfirmLabel('write_business_data',{operations:[{entity:'sku_bom',action:'update',values:{changes:[{action:'remove_module',module_name:'包装'},{action:'add',values:{part_name:'新箱'}}]}}]})).toBe('确认替换包装模块');
  expect(writeConfirmLabel('canonicalize_project')).toBe('确认规范化物料');expect(writeConfirmLabel('import_voice_items')).toBe('确认导入需求原声');
  const html=renderToStaticMarkup(createElement(WriteChangePreview,{summary:'RAW_RECEIPT',preview:{summary:'RAW_RECEIPT',before:{part_cost:1.255},after:{part_cost:.955}}}));
  expect(html).toContain('当前值');expect(html).toContain('1.255');expect(html).toContain('0.955');expect(html).toContain('RAW_RECEIPT');
  const before = [{ name:'旧价格记录', cost:0 },{ price:2, quantity:1, remark:'旧说明', title:'旧标题', content:'旧内容' }];
  const after = [null,{ price:3, quantity:2, remark:'新说明', title:'新标题', content:'新内容' }];
  const batch = renderToStaticMarkup(createElement(WriteChangePreview,{summary:'批量依据',preview:{summary:'批量依据',before,after,
    targets:['旧价格记录','新标题'],effects:[{label:'同步更新参考价'}]}}));
  const [quick, expanded] = batch.split('<details');
  expect(quick).toContain('将删除 1 条记录');
  expect(quick).toContain('同步更新参考价');
  expect(quick).toContain('旧价格记录');
  expect(quick).toContain('变化 +1 元');
  expect(quick).not.toContain('新说明');
  expect(expanded).toContain('查看全部 6 项变更与依据');
  expect(expanded).toContain('新说明');
  expect(writePreviewRows({ sources:[{url:'a'},{url:'b'}] },{ sources:[{url:'a'}] })[0]).toMatchObject({
    before:'[{"url":"a"},{"url":"b"}]',after:'[{"url":"a"}]',
  });
});
