// AI 状态探测（v2.3.19，2026-08-16）：Ollama 连接状态 + 模型名
// 供 AIStatusBar（状态条）与 dailyBrief（今日速览）共用
// 连接只探测用户选定的本机服务，不回退到其他端口。
import { invoke } from '@tauri-apps/api/core';
import { getLocalAiConnection, saveLocalAiConnection, localModelNames, localModelsPath, type LocalBackend } from './localBackend';
import { pickLocalModel } from './ai/localModelPick';
import { normalizeLocalAiBaseUrl } from './securityPolicy';

export interface OllamaStatus {
  connected: boolean;
  baseUrl: string;
  model: string;
  reason: 'ok' | 'no-model' | 'model-missing' | 'offline' | 'error';
  backend?: LocalBackend;
  /** 本次探测自动选定了模型（原设置为空），UI 可据此提示用户。 */
  autoSelected?: boolean;
  models?: string[];
}

/** 探测当前本地服务；localhost 统一为 127.0.0.1，绕过公司代理。 */
export async function detectOllama(): Promise<OllamaStatus> {
  try {
    const connection=await getLocalAiConnection(),backend=connection.backend;
    const configured = connection.model;
    let model = configured;
    const base = normalizeLocalAiBaseUrl(connection.baseUrl);
    const candidates = [base];
    for (const u of candidates) {
      try {
        const r = await invoke<{ status: number; body: string; success: boolean }>('http_get', { request: { url: u + localModelsPath(backend), headers: {}, body: null, backend } });
        if (!r?.success) continue;
        // 检查模型是否已下载（Ollama 在线但模型未 pull 是常见坑，提前区分出来）
        let list: string[] = [];
        let parsed = true;
        try {
          list = localModelNames(JSON.parse(r.body || '{}'));
        } catch { parsed = false; }
        if (!parsed) return { connected: false, baseUrl: u, model, reason: 'error', backend };
        // ⚠️ 2026-09-21：原设置为空时**不再直接判 no-model**——服务在线就从模型列表里自动挑一个并落库。
        // 之前「改过 Base URL → 模型选择被清空 → 洞察研判静默回落云端」就是这里缺了自愈。
        if (parsed && list.length === 0) return { connected: false, baseUrl: u, model, reason: configured ? 'model-missing' : 'no-model', backend,models:list };
        let autoSelected = false;
        if (!model && parsed) {
          model = pickLocalModel(list);
          if (model) {
            const saved=await saveLocalAiConnection(backend,{model},{expected:connection});
            if(!saved){const current=await getLocalAiConnection();if(current.backend!==backend || current.baseUrl!==base || current.model!==model)return {connected:false,baseUrl:base,model:'',reason:'error',backend};}
            autoSelected = !!saved;
          }
        }
        if (!model) return { connected: false, baseUrl: u, model, reason: 'no-model', backend };
        const short = model.split(':')[0];
        const hasModel = backend !== 'ollama' ? list.includes(model) : list.some(n => n === model || n === short || n.startsWith(short + ':'));
        const current=await getLocalAiConnection();
        if(current.backend!==backend || current.baseUrl!==base || current.model!==model)return {connected:false,baseUrl:base,model:'',reason:'error',backend};
        if (!hasModel) return { connected: false, baseUrl: u, model, reason: 'model-missing', backend,models:list };
        return { connected: true, baseUrl: u, model, reason: 'ok', backend, models:list,...(autoSelected ? { autoSelected: true } : {}) };
      } catch { /* 试下一个候选 */ }
    }
    return { connected: false, baseUrl: base, model, reason: 'offline', backend };
  } catch {
    return { connected: false, baseUrl: '', model: '', reason: 'error' };
  }
}
