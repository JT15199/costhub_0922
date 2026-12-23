import { getDb, getSetting } from './db';
import { invoke } from '@tauri-apps/api/core';
import { normalizeLocalAiBaseUrl } from './securityPolicy';

export type LocalBackend = 'ollama' | 'llama.cpp' | 'openai-compatible';

export function normalizeLocalBackend(value: unknown): LocalBackend {
  return value === 'ollama' || value === 'openai-compatible' ? value : 'llama.cpp';
}

export async function getLocalBackend(): Promise<LocalBackend> {
  return normalizeLocalBackend(await getSetting('local_ai_backend', 'llama.cpp'));
}

export type LocalAiConnection = { backend: LocalBackend; baseUrl: string; model: string };
export const LOCAL_AI_CONNECTION_CHANGED = 'costhub-local-ai-connection-changed';
const connectionKey = (backend:LocalBackend) => `local_ai_connection:${backend}`;
async function readConnections() {
  const rows=await (await getDb()).select<{key:string;value:string}[]>("SELECT key,value FROM settings WHERE key IN ('local_ai_backend','local_ai_base_url','local_ai_model','llama_cpp_port',?,?,?)",['llama.cpp','ollama','openai-compatible'].map(b=>connectionKey(b as LocalBackend)));
  const values=new Map(rows.map(r=>[r.key,r.value])),backend=normalizeLocalBackend(values.get('local_ai_backend'));
  const port=Number(values.get('llama_cpp_port') || 8080);
  const fallback=(b:LocalBackend)=>b==='ollama' ? 'http://localhost:11434' : `http://127.0.0.1:${b==='llama.cpp' && Number.isInteger(port) && port>0 && port<=65535 ? port : 8080}`;
  const active:LocalAiConnection={backend,baseUrl:normalizeLocalAiBaseUrl(values.get('local_ai_base_url') || fallback(backend)),model:values.get('local_ai_model') || ''};
  const profile=(b:LocalBackend):LocalAiConnection=>{
    if(b===backend)return active; // Legacy keys remain the active connection for existing callers and installations.
    const encoded=values.get(connectionKey(b));
    if(!encoded)return {backend:b,baseUrl:normalizeLocalAiBaseUrl(fallback(b)),model:''};
    const saved=JSON.parse(encoded);
    if(!saved || typeof saved.baseUrl!=='string' || typeof saved.model!=='string')throw new Error('该本地服务的连接记录无效，请重新设置');
    return {backend:b,baseUrl:normalizeLocalAiBaseUrl(saved.baseUrl),model:saved.model};
  };
  return {active,profile,values};
}
export async function getLocalAiConnection(backend?:LocalBackend):Promise<LocalAiConnection> {
  const state=await readConnections();return backend ? state.profile(backend) : state.active;
}
let connectionWrite:Promise<unknown>=Promise.resolve();
/** One atomic settings statement; a late response may only update the connection it actually queried. */
export function saveLocalAiConnection(backend:LocalBackend,patch:Partial<Pick<LocalAiConnection,'baseUrl'|'model'>>={},options:{activate?:boolean;expected?:LocalAiConnection}={}):Promise<LocalAiConnection|null> {
  const nextWrite=connectionWrite.catch(()=>{}).then(async()=>{
    if(!['llama.cpp','ollama','openai-compatible'].includes(backend))throw new Error('未知本地服务');
    const state=await readConnections(),before=state.profile(backend),expected=options.expected;
    if(expected && (state.active.backend!==expected.backend || state.active.baseUrl!==normalizeLocalAiBaseUrl(expected.baseUrl) || state.active.model!==expected.model))return null;
    if(patch.baseUrl!==undefined && !patch.baseUrl.trim())throw new Error('请填写本地服务地址');
    const baseUrl=normalizeLocalAiBaseUrl(patch.baseUrl ?? before.baseUrl);
    if(patch.model!==undefined && (typeof patch.model!=='string' || patch.model.length>2048))throw new Error('模型标识无效');
    const connection:LocalAiConnection={backend,baseUrl,model:patch.model ?? (baseUrl===before.baseUrl ? before.model : '')};
    const writes=new Map<string,string>();
    if(options.activate && state.active.backend!==backend)writes.set(connectionKey(state.active.backend),JSON.stringify(state.active));
    writes.set(connectionKey(backend),JSON.stringify(connection));
    const isActive=options.activate || state.active.backend===backend;
    if(isActive){writes.set('local_ai_backend',backend);writes.set('local_ai_base_url',connection.baseUrl);writes.set('local_ai_model',connection.model);}
    const changed=[...writes].filter(([key,value])=>state.values.get(key)!==value);
    if(changed.length)await (await getDb()).execute(`INSERT OR REPLACE INTO settings (key,value) VALUES ${changed.map(()=>'(?,?)').join(',')}`,changed.flat());
    if(changed.length && isActive && typeof window!=='undefined')window.dispatchEvent(new CustomEvent(LOCAL_AI_CONNECTION_CHANGED,{detail:connection}));
    return connection;
  });
  connectionWrite=nextWrite;return nextWrite;
}
export function localModelNames(data:unknown):string[] {
  if(!data || typeof data!=='object')throw new Error('模型列表响应无效');
  const response=data as {models?:unknown;data?:unknown},rows=response.models ?? response.data;
  if(!Array.isArray(rows))throw new Error('服务未返回模型列表');
  return [...new Set(rows.map(item=>typeof item==='string' ? item : item && typeof item==='object' ? item.id || item.name || item.model : '').filter((id):id is string=>typeof id==='string' && !!id.trim() && id.length<=2048))];
}

export function localModelsPath(backend: LocalBackend): string {
  return backend !== 'ollama' ? '/v1/models' : '/api/tags';
}

export function localChatPath(backend: LocalBackend): string {
  return backend !== 'ollama' ? '/v1/chat/completions' : '/api/chat';
}

export interface LocalModelOptions {
  vision?: boolean;
  reasoningEffort?: 'low' | 'medium' | 'xhigh';
  preserveThinking?: boolean;
  temperature?: number;
  maxTokens?: number;
  contextWindow?: number;
}

export function modelOptionsKey(backend: LocalBackend, base: string, model: string): string {
  return `local_model_options:${backend}:${backend === 'openai-compatible' ? normalizeLocalAiBaseUrl(base) : base.replace(/\/$/, '')}:${model}`;
}

export async function loadModelOptions(backend: LocalBackend, base: string, model: string): Promise<LocalModelOptions> {
  let value: LocalModelOptions = {};
  try { value = JSON.parse(await getSetting(modelOptionsKey(backend, base, model), '{}')) || {}; } catch { /* use defaults */ }
  return {
    ...(typeof value.vision === 'boolean' ? { vision: value.vision } : {}),
    reasoningEffort: ['low', 'medium', 'xhigh'].includes(value.reasoningEffort || '') ? value.reasoningEffort : 'medium',
    preserveThinking: typeof value.preserveThinking === 'boolean' ? value.preserveThinking : /qwen[\s._-]*3[._-]*8/i.test(model),
    ...(typeof value.temperature === 'number' && value.temperature >= 0 && value.temperature <= 2 ? { temperature: value.temperature } : {}),
    maxTokens: Number.isSafeInteger(value.maxTokens) && Number(value.maxTokens) > 0 ? value.maxTokens : 0,
    ...(Number.isSafeInteger(value.contextWindow) && Number(value.contextWindow) >= 8192 && Number(value.contextWindow) <= 1048576 ? { contextWindow: value.contextWindow } : {}),
  };
}

// Same image budget as the native DSH boundary; bytes stay images, not prompt text.
export function localImageParts(urls: string[]) {
  if (urls.length > 4 || urls.reduce((n, url) => n + url.length, 0) > 28 * 1024 * 1024) throw new Error('图片最多 4 张，总编码大小不得超过 28 MiB；请移除部分图片或缩小原图');
  return urls.map(url => {
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
    if (!match || match[2].length % 4 !== 0) throw new Error('图片格式无效；请重新选择 PNG、JPEG、WebP 或 GIF 图片');
    return { mimeType: match[1], data: match[2] };
  });
}

export interface LocalChatOptions extends LocalModelOptions {
  stream?: boolean;
  think?: boolean;
  json?: boolean;
  context?: number;
  tools?: unknown[];
}

export function buildLocalChatBody(backend: LocalBackend, model: string, messages: unknown[], opts: LocalChatOptions = {}) {
  const qwen38 = /qwen[\s._-]*3[._-]*8/i.test(model);
  const sampling = {
    ...(opts.temperature === undefined ? {} : { temperature: opts.temperature }),
    ...(qwen38 ? { top_p: opts.think === false ? 0.8 : 0.95, top_k: 20, min_p: 0, presence_penalty: opts.think === false ? 1.5 : 0, repeat_penalty: 1 } : {}),
  };
  const common = { model, messages, stream: opts.stream ?? false, ...(opts.tools?.length ? { tools: opts.tools } : {}) };
  if (backend === 'openai-compatible') return {
    ...common, ...(opts.temperature === undefined ? {} : { temperature: opts.temperature }),
    ...(opts.maxTokens && opts.maxTokens > 0 ? { max_tokens: opts.maxTokens } : {}),
    ...(opts.stream ? { stream_options: { include_usage: true } } : {}),
    ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
    ...(opts.think !== undefined ? { reasoning_effort: opts.think ? (opts.reasoningEffort === 'xhigh' ? 'high' : opts.reasoningEffort || 'medium') : 'none' } : {}),
  };
  if (backend === 'ollama') return {
    ...common, ...(opts.json ? { format: 'json' } : {}),
    ...(opts.think !== undefined ? { think: opts.think } : {}),
    options: { ...sampling, ...(opts.context ? { num_ctx: opts.context } : {}), ...(opts.maxTokens && opts.maxTokens > 0 ? { num_predict: opts.maxTokens } : {}) },
    keep_alive: '30m',
  };
  return {
    ...common, ...sampling,
    ...(opts.maxTokens && opts.maxTokens > 0 ? { max_tokens: opts.maxTokens } : {}),
    ...(opts.stream ? { stream_options: { include_usage: true } } : {}),
    ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
    ...(opts.think !== false ? { reasoning_effort: opts.reasoningEffort || 'medium' } : {}),
    chat_template_kwargs: { ...(opts.think !== undefined ? { enable_thinking: opts.think } : {}), preserve_thinking: opts.preserveThinking ?? false },
  };
}

/** Shared non-streaming path for briefs, advisor and the local/cloud bridge. */
export async function localCompletion(system: string, user: string, temperature = 0.3): Promise<string> {
  const {backend,baseUrl:base,model}=await getLocalAiConnection();
  if (!model) throw new Error('未配置本地模型');
  const options = await loadModelOptions(backend, base, model);
  const response = await invoke<{ success: boolean; status: number; body: string }>('http_post', { request: {
    url: base + localChatPath(backend), backend, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildLocalChatBody(backend, model, [{ role: 'system', content: system }, { role: 'user', content: user }], { ...options, temperature: options.temperature ?? temperature, think: false })),
  } });
  if (!response.success) throw new Error(`本地模型 HTTP ${response.status}`);
  const parsed = JSON.parse(response.body);
  const content = backend !== 'ollama' ? parsed?.choices?.[0]?.message?.content : parsed?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('本地模型没有返回正文');
  return content;
}
