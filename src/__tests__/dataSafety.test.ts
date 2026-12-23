import { beforeEach, expect, it, vi } from 'vitest';
const host=vi.hoisted(()=>({mode:'review',failBackup:false,failFinish:false,records:[] as any[],invoke:vi.fn()}));
vi.mock('@tauri-apps/api/core',()=>({invoke:host.invoke}));
import { protectAiWrite } from '../ai/dataSafety';
import { getTool, executeTool, listTools, WRITE_TOOL_IDS } from '../aiTools';

beforeEach(()=>{
  host.mode='review';host.failBackup=false;host.failFinish=false;host.records=[];host.invoke.mockReset();
  host.invoke.mockImplementation(async(command:string,args:any)=>{
    if(command==='begin_ai_write'){
      if(host.mode==='read_only' || host.failBackup)throw new Error('snapshot or policy refused');
      if(host.records.some(r=>r.actionId===args.request.actionId))throw new Error('duplicate action');
      host.records.push({...args.request,status:'attempted'});return {name:'test-before.db'};
    }
    if(command==='finish_ai_write'){
      if(host.failFinish)throw new Error('audit persistence failed');
      const record=host.records.find(r=>r.actionId===args.actionId);Object.assign(record,args);return;
    }
    throw new Error(command);
  });
});
const run=(actionId:string,write:()=>Promise<any>)=>protectAiWrite('save_project', {project_id:7,name:'用户指定名称'}, {confirmed:true,actionId,previewToken:'approved'}, {before:{name:'旧名称'},after:{name:'用户指定名称'}},write,value=>({ok:true,text:value}));

it('snapshot/policy refusal never calls the mutation; confirmed action cannot replay',async()=>{
  const write=vi.fn(async()=> 'saved');host.failBackup=true;await expect(run('one',write)).rejects.toMatchObject({failureKind:'blocked'});expect(write).not.toHaveBeenCalled();
  host.failBackup=false;host.mode='read_only';await expect(run('one',write)).rejects.toMatchObject({failureKind:'blocked'});expect(write).not.toHaveBeenCalled();
  host.mode='review';await run('one',write);expect(host.records[0].status).toBe('succeeded');expect(JSON.parse(host.records[0].argsJson)).toEqual({project_id:7,name:'用户指定名称'});
  await expect(run('one',write)).rejects.toMatchObject({failureKind:'blocked'});expect(write).toHaveBeenCalledTimes(1);
});
it('large UTF-8 result keeps the confirmed preview and a bounded native receipt',async()=>{
  const large='已写入'.repeat(120000);
  expect(await run('large',async()=>large)).toBe(large);
  expect(JSON.parse(host.records[0].result)).toMatchObject({abbreviated:true,status:'succeeded'});
  expect(new TextEncoder().encode(host.records[0].result).length).toBeLessThan(1_000_000);
  expect(JSON.parse(host.records[0].previewJson).before.name).toBe('旧名称');
});
it('unexpected mutation error or failed audit keeps an unknown/attempted record, never reports success',async()=>{
  const changes:string[]=[];vi.stubGlobal('window',{dispatchEvent:()=>{changes.push(host.records.at(-1)?.status);}});
  try{
  await expect(run('error',async()=>{throw new Error('write failed');})).rejects.toMatchObject({failureKind:'unknown'});expect(host.records[0].status).toBe('unknown');
  host.failFinish=true;await expect(run('finalize',async()=> 'saved')).rejects.toMatchObject({failureKind:'unknown'});expect(host.records[1].status).toBe('attempted');
  expect(changes).toEqual(['attempted','unknown','attempted','attempted']);
  }finally{vi.unstubAllGlobals();}
});
it('every public tool handle goes through confirmation; no SQL, delete, rollback or model-controlled approval input',async()=>{
  const ids=listTools().map(tool=>tool.id);expect(new Set(ids).size).toBe(ids.length);expect(ids).toEqual(expect.arrayContaining(['query_parts','query_competitors','query_project_skus','query_quote_versions','query_project_followups','save_project_sku']));
  expect(ids.some(id=>/sql|delete|restore_database|set_ai_write/.test(id))).toBe(false);
  for(const id of WRITE_TOOL_IDS){const result=await executeTool(id,{});expect(result.requiresConfirmation).toBe(true);await expect(getTool(id)!.execute({})).rejects.toThrow('确认');}
  expect(host.invoke).not.toHaveBeenCalled();
  expect((await executeTool('query_parts',{confirmed:true,query:'DROP TABLE projects'})).ok).toBe(false);
});
