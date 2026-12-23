import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
const state=vi.hoisted(()=>({db:null as any,writes:[] as string[]}));
vi.mock('../db',()=>({
  getDb:async()=>({select:async(sql:string,values:unknown[]=[])=>state.db.prepare(sql).all(...values),execute:async(sql:string,values:unknown[]=[])=>{state.writes.push(sql);return state.db.prepare(sql).run(...values);}}),
  getSetting:async(key:string,fallback='')=>state.db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value || fallback,
}));
import { getLocalAiConnection,saveLocalAiConnection,localModelNames } from '../localBackend';
beforeEach(()=>{state.db=new DatabaseSync(':memory:');state.db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);INSERT INTO settings VALUES('local_ai_backend','llama.cpp'),('local_ai_base_url','http://localhost:8080/v1'),('local_ai_model','27B')");state.writes=[];});
afterEach(()=>state.db.close());

it('旧连接保留，三种服务的地址和模型独立切换、保存和恢复',async()=>{
  expect(await getLocalAiConnection()).toEqual({backend:'llama.cpp',baseUrl:'http://127.0.0.1:8080',model:'27B'});
  expect(await getLocalAiConnection('openai-compatible')).toMatchObject({baseUrl:'http://127.0.0.1:8080',model:''});
  await saveLocalAiConnection('openai-compatible',{baseUrl:'http://localhost:8081/v1/',model:'Strata'},{activate:true});
  expect(await getLocalAiConnection('llama.cpp')).toMatchObject({baseUrl:'http://127.0.0.1:8080',model:'27B'});
  expect(await getLocalAiConnection()).toMatchObject({baseUrl:'http://127.0.0.1:8081',model:'Strata'});
  await saveLocalAiConnection('ollama',{model:'ollama-local'},{activate:true});
  expect(await getLocalAiConnection()).toMatchObject({baseUrl:'http://127.0.0.1:11434',model:'ollama-local'});
  await saveLocalAiConnection('openai-compatible',{}, {activate:true});
  expect(await getLocalAiConnection()).toMatchObject({baseUrl:'http://127.0.0.1:8081',model:'Strata'});
  await saveLocalAiConnection('openai-compatible',{baseUrl:'http://127.0.0.1:8082'});
  expect(await getLocalAiConnection()).toMatchObject({baseUrl:'http://127.0.0.1:8082',model:''});
  await saveLocalAiConnection('llama.cpp',{}, {activate:true});
  await saveLocalAiConnection('openai-compatible',{model:'Strata-next'});
  expect(await getLocalAiConnection()).toMatchObject({baseUrl:'http://127.0.0.1:8080',model:'27B'});
  expect(await getLocalAiConnection('openai-compatible')).toMatchObject({baseUrl:'http://127.0.0.1:8082',model:'Strata-next'});
});

it('旧探测及旧手动选择不能覆盖新地址或模型，并发保存按提交顺序生效',async()=>{
  const old=await getLocalAiConnection();
  await saveLocalAiConnection('llama.cpp',{baseUrl:'http://127.0.0.1:8081'});
  expect(await saveLocalAiConnection('llama.cpp',{model:'old'},{expected:old})).toBeNull();
  const current=await getLocalAiConnection();
  await saveLocalAiConnection('llama.cpp',{model:'manual'});
  expect(await saveLocalAiConnection('llama.cpp',{model:'probe'},{expected:current})).toBeNull();
  await Promise.all([saveLocalAiConnection('llama.cpp',{baseUrl:'http://localhost:8082'}),saveLocalAiConnection('openai-compatible',{baseUrl:'http://localhost:8090',model:'new'},{activate:true})]);
  expect(await getLocalAiConnection()).toMatchObject({backend:'openai-compatible',baseUrl:'http://127.0.0.1:8090',model:'new'});
  expect(await getLocalAiConnection('llama.cpp')).toMatchObject({baseUrl:'http://127.0.0.1:8082',model:''});
});

it('连接切换一个原子语句，数据库失败和非法外部地址不留下半套配置',async()=>{
  const before=await getLocalAiConnection();
  state.db.exec("CREATE TRIGGER reject_connection BEFORE INSERT ON settings WHEN NEW.key='local_ai_base_url' BEGIN SELECT RAISE(ABORT,'save failed'); END");
  await expect(saveLocalAiConnection('openai-compatible',{baseUrl:'http://localhost:8081',model:'strata'},{activate:true})).rejects.toThrow('save failed');
  expect(state.writes).toHaveLength(1);expect(await getLocalAiConnection()).toEqual(before);
  expect(state.db.prepare("SELECT * FROM settings WHERE key LIKE 'local_ai_connection:%'").all()).toHaveLength(0);
  state.db.exec('DROP TRIGGER reject_connection');
  for(const url of ['','https://example.com','http://127.0.0.1:8081?token=secret'])await expect(saveLocalAiConnection('llama.cpp',{baseUrl:url})).rejects.toThrow();
  expect(await getLocalAiConnection()).toEqual(before);
  await saveLocalAiConnection('llama.cpp',{baseUrl:'http://127.0.0.1:8080/v1/'});
  expect(await getLocalAiConnection()).toEqual(before);
  expect(localModelNames({data:[{id:'strata'},'other',{id:'strata'},null,{id:27}]})).toEqual(['strata','other']);
  expect(()=>localModelNames({models:'27B'})).toThrow();
});
