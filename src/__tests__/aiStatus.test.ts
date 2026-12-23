import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  backend: 'llama.cpp' as 'llama.cpp' | 'ollama' | 'openai-compatible',
  base: 'http://localhost:8080',
  model: 'qwen3.8-27b-q4',
  invoke: vi.fn(),
  save: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: state.invoke }));
vi.mock('../localBackend', async importOriginal => ({
  ...await importOriginal<typeof import('../localBackend')>(),
  getLocalAiConnection: async () => ({backend:state.backend,baseUrl:state.base.replace('localhost','127.0.0.1').replace(/\/v1\/?$/,''),model:state.model}),
  saveLocalAiConnection: state.save,
}));

import { detectOllama } from '../aiStatus';

beforeEach(() => { state.invoke.mockReset(); state.save.mockReset().mockImplementation(async (backend,patch,{expected})=>{if(backend!==state.backend || expected.model!==state.model || expected.baseUrl!==state.base.replace('localhost','127.0.0.1').replace(/\/v1\/?$/,''))return null;state.model=patch.model;return {...expected,model:patch.model};});state.backend = 'llama.cpp'; state.base = 'http://localhost:8080'; state.model = 'qwen3.8-27b-q4'; });

describe('llama.cpp readiness', () => {
  it('自定义本地 API 接受带 /v1 的地址，仅访问所选服务的模型清单', async () => {
    state.backend = 'openai-compatible'; state.base = 'http://localhost:8399/v1'; state.model = 'strata';
    state.invoke.mockResolvedValue({ success: true, body: JSON.stringify({ data: [{ id: 'strata', context_window: 32768 }] }) });
    expect(await detectOllama()).toMatchObject({ connected: true, backend: 'openai-compatible', model: 'strata' });
    expect(state.invoke.mock.calls[0][1].request.url).toBe('http://127.0.0.1:8399/v1/models');
  });
  it('probes the configured port and exact model, never a different service on 11434', async () => {
    state.invoke.mockResolvedValue({ success: true, body: JSON.stringify({ data: [{ id: state.model }] }) });
    expect(await detectOllama()).toMatchObject({ connected: true, model: state.model });
    expect(state.invoke).toHaveBeenCalledTimes(1);
    expect(state.invoke.mock.calls[0][1].request.url).toBe('http://127.0.0.1:8080/v1/models');

    state.invoke.mockReset().mockRejectedValue(new Error('llama-server offline'));
    expect(await detectOllama()).toMatchObject({ connected: false, reason: 'offline' });
    expect(state.invoke.mock.calls.every(([, args]) => !args.request.url.includes(':11434'))).toBe(true);

    state.invoke.mockReset().mockResolvedValue({ success: true, body: JSON.stringify({ data: [{ id: 'qwen3.8-27b-other' }] }) });
    expect(await detectOllama()).toMatchObject({ connected: false, reason: 'model-missing' });
  });
  it('返回当前完整模型列表，空配置只选择服务实际报告的模型',async()=>{
    state.backend='openai-compatible';state.model='';
    state.invoke.mockResolvedValue({success:true,body:JSON.stringify({data:[{id:'strata-a'},{id:'strata-b'},{id:'strata-a'}]})});
    expect(await detectOllama()).toMatchObject({connected:true,model:'strata-a',models:['strata-a','strata-b'],autoSelected:true});
    expect(state.model).toBe('strata-a');
    state.invoke.mockResolvedValue({success:true,body:JSON.stringify({data:[]})});
    expect(await detectOllama()).toMatchObject({connected:false,reason:'model-missing',models:[]});
  });
  it('慢探测不得将旧服务的模型保存到切换后的连接',async()=>{
    state.backend='openai-compatible';state.model='';
    let release!:(value:unknown)=>void;state.invoke.mockImplementation(()=>new Promise(resolve=>{release=resolve;}));
    const pending=detectOllama();await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
    state.base='http://127.0.0.1:8081';state.model='strata-new';
    release({success:true,body:JSON.stringify({data:[{id:'old-27b'}]})});
    expect(await pending).toMatchObject({connected:false,reason:'error'});expect(state.model).toBe('strata-new');
  });
  it('设置页与侧栏同时探测选中同一个实际模型时均可继续，不误报连接失败',async()=>{
    state.backend='openai-compatible';state.model='';
    state.invoke.mockResolvedValue({success:true,body:JSON.stringify({data:[{id:'strata'}]})});
    const result=await Promise.all([detectOllama(),detectOllama()]);
    expect(result.every(status=>status.connected && status.model==='strata')).toBe(true);
  });
  it('Ollama 同样不回退到另一个端口，非法模型响应明确失败',async()=>{
    state.backend='ollama';state.base='http://localhost:8081';state.invoke.mockRejectedValue(new Error('offline'));
    expect(await detectOllama()).toMatchObject({connected:false,reason:'offline'});expect(state.invoke).toHaveBeenCalledTimes(1);
    expect(state.invoke.mock.calls[0][1].request.url).toBe('http://127.0.0.1:8081/api/tags');
    state.invoke.mockResolvedValue({success:true,body:'{"object":"list"}'});
    expect(await detectOllama()).toMatchObject({connected:false,reason:'error'});
  });
});
