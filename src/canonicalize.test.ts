import { describe, it, expect, vi } from 'vitest';
const runtime=vi.hoisted(()=>({execute:vi.fn(),stream:vi.fn(),boms:[] as any[]}));
vi.mock('./db',()=>({getDb:async()=>({execute:runtime.execute}),getProjectBOMs:async()=>runtime.boms,getSetting:async(key:string)=>key==='local_ai_model'?'fixture':'http://127.0.0.1:8080'}));
vi.mock('./aiStatus',()=>({detectOllama:async()=>({connected:true})}));
vi.mock('./ollama',()=>({startOllamaStream:runtime.stream}));
import { parseCanonicalResult, buildCanonicalPrompt, buildCanonicalUndo, canonicalizeProject, canonicalizePartBatch } from './canonicalize';

describe('parseCanonicalResult', () => {
  it('解析标准 JSON 数组', () => {
    const r = parseCanonicalResult('[{"original":"10KΩ 0603 1%","category":"被动元件","standard":"被动元件 电阻 10KΩ 0603 1%","specs":["10KΩ","0603","1%"],"model":""}]');
    expect(r.length).toBe(1);
    expect(r[0].category).toBe('被动元件');
    expect(r[0].specs).toContain('0603');
  });
  it('带前缀包裹也能解析', () => {
    const r = parseCanonicalResult('好的，结果如下：\n[{"original":"支架","category":"结构件","standard":"结构件 支架","specs":[],"model":""}]');
    expect(r.length).toBe(1);
    expect(r[0].specs).toEqual([]); // 笼统物料规格空
  });
  it('截断时逐个抠出已生成对象', () => {
    const r = parseCanonicalResult('[{"original":"A","category":"结构件","standard":"结构件 A","specs":[],"model":""},{"original":"B","categor');
    expect(r.some(x => x.original === 'A')).toBe(true);
  });
  it('无法解析返回空', () => {
    expect(parseCanonicalResult('模型没输出')).toEqual([]);
  });
  it('提示词包含品类词表和规则', () => {
    const p = buildCanonicalPrompt(['支架']);
    expect(p).toContain('被动元件');
    expect(p).toContain('笼统');
    expect(p).toContain('绝不编造');
  });
});

it('counts only successful writes and preserves distinct parts with the same name/model',async()=>{
  runtime.boms=[1,2,2,3].map(part_id=>({part_id,part_name:'支架',part_model:''}));
  runtime.execute.mockImplementation(async(sql:string,values:any[])=>{if(sql.startsWith('UPDATE') && values.at(-1)===3)throw new Error('write refused');return {rowsAffected:1};});
  runtime.stream.mockImplementation(async(_b,_m,_messages,onToken,_thinking,onDone)=>{onToken('[{"original":"支架","standard":"结构件 支架","category":"结构件","specs":[]}]');onDone();return ()=>{};});
  expect(await canonicalizeProject(1)).toMatchObject({total:3,done:2,kept:0,failed:1});
  expect(runtime.execute.mock.calls.filter(([sql])=>sql.startsWith('UPDATE')).map(([,values])=>values.at(-1))).toEqual([1,2,3]);
  runtime.stream.mockImplementation(async()=>{throw new Error('setup failure');});
  expect(await canonicalizePartBatch([{id:4,name:'支架'}])).toEqual({done:0,kept:0,failed:1});
});

it('cancellation during generation stops writes and later batches',async()=>{
  runtime.execute.mockClear();runtime.stream.mockClear();
  runtime.boms=Array.from({length:21},(_,i)=>({part_id:i+1,part_name:'支架',part_model:''}));
  const controller=new AbortController();
  runtime.stream.mockImplementation(async(_b,_m,_messages,_token,_thinking,_done,onError,options)=>{options.signal.addEventListener('abort',()=>onError('cancelled'),{once:true});controller.abort();return ()=>{};});
  await expect(canonicalizeProject(1,undefined,controller.signal)).rejects.toMatchObject({name:'AbortError'});
  expect(runtime.stream).toHaveBeenCalledTimes(1);
  expect(runtime.execute.mock.calls.some(([sql])=>sql.startsWith('UPDATE'))).toBe(false);
});

describe('buildCanonicalUndo', () => {
  it('构造撤销数据：只保留有效 id 的原始影子值', () => {
    const undo = buildCanonicalUndo([
      { id: 5, canonical_name: '被动元件 电阻 10KΩ', canonical_category: '被动元件', canonical_specs: '["10KΩ"]', canonical_updated_at: '2026-08-27 19:50:00' },
      { id: 0, canonical_name: 'x', canonical_category: 'x', canonical_specs: '[]', canonical_updated_at: '' },
      null,
    ]);
    expect(undo.__restore_parts.length).toBe(1);
    expect(undo.__restore_parts[0]).toEqual({ id: 5, canonical_name: '被动元件 电阻 10KΩ', canonical_category: '被动元件', canonical_specs: '["10KΩ"]', canonical_updated_at: '2026-08-27 19:50:00' });
  });
  it('空输入返回空数组', () => {
    expect(buildCanonicalUndo([]).__restore_parts).toEqual([]);
  });
});
