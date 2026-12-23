import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ empty:true, backend: 'llama.cpp', invoke: vi.fn(async (_command: string, _args: { request: { url: string } }) => ({ success: true })) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: state.invoke }));
vi.mock('../db', () => ({
  getSetting: vi.fn(async (key: string, fallback = '') => key === 'local_ai_model' ? 'fixture' : key === 'local_ai_backend' ? state.backend : fallback),
  getProjects: vi.fn(async () => state.empty?[]:[{id:1,code:'A',category:'Dock'},{id:2,code:'B',category:'Dock'}]),
  getProjectBOMs:vi.fn(async(id:number)=>[{module_name:'结构',part_name:`外壳${id}`,part_model:'H1',part_cost:1,quantity:1,price_state:'confirmed'}]),
  getPartAliases:async()=>[],getCompareCache:async()=>null,getPartsSpecsMap:async()=>({}),saveCompareCache:async()=>{},upsertInsight:async()=>0,normalizePartName:(v:string)=>v,filterStoredInsightGroups:()=>[],
}));
vi.mock('../ollama', () => ({ startOllamaStream: vi.fn(async(_url:any,_model:any,_messages:any,onDelta:any,_think:any,onDone:any)=>{onDelta('无');onDone();return ()=>{};}), logLocalAICall: vi.fn() }));

import { runAutoCompare } from '../autoCompare';

it('background comparison checks only the selected local backend', async () => {
  await runAutoCompare();
  expect(state.invoke).not.toHaveBeenCalled(); // No work, no service probe.
  state.empty=false;
  await runAutoCompare();
  expect(state.invoke.mock.calls.map(call => call[1].request.url)).toEqual(['http://127.0.0.1:8080/v1/models']);
  state.invoke.mockClear();
  state.backend = 'ollama';
  await runAutoCompare();
  expect(state.invoke.mock.calls.map(call => call[1].request.url)).toEqual(['http://127.0.0.1:11434/api/tags']);
});
