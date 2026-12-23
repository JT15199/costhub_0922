import { describe, expect, it } from 'vitest';
import { buildLocalChatBody, normalizeLocalBackend, localModelsPath, localChatPath, modelOptionsKey, localImageParts } from '../localBackend';
import { runLocalProductionSampleAcceptance, runLocalSampleAcceptance } from '../ai/piCapability';

describe('local backend contracts', () => {
  it('preserves native image bytes and rejects remote, malformed and oversized attachments', () => {
    expect(localImageParts(['data:image/png;base64,YQ=='])).toEqual([{mimeType:'image/png',data:'YQ=='}]);
    for(const urls of [['https://example.com/private.png'],['data:text/html;base64,YQ=='],['data:image/png;base64,bad'],Array(5).fill('data:image/png;base64,YQ=='),['data:image/png;base64,'+'a'.repeat(28*1024*1024)]])expect(()=>localImageParts(urls)).toThrow();
  });
  it('defaults new settings to llama.cpp while respecting an explicit Ollama selection', () => {
    expect(normalizeLocalBackend(undefined)).toBe('llama.cpp');
    expect(normalizeLocalBackend('ollama')).toBe('ollama');
  });
  it('forwards the saved output cap while only Ollama receives a per-request context size', () => {
    const options = { context: 32768, maxTokens: 4096 };
    const llama = buildLocalChatBody('llama.cpp', 'test-model', [], options) as any;
    expect(llama.max_tokens).toBe(4096);
    expect(llama).not.toHaveProperty('num_ctx');
    expect(llama).not.toHaveProperty('options');
    const ollama = buildLocalChatBody('ollama', 'test-model', [], options) as any;
    expect(ollama.options).toMatchObject({ num_ctx: 32768, num_predict: 4096 });
    expect(buildLocalChatBody('llama.cpp', 'test-model', [], { maxTokens: 0 })).not.toHaveProperty('max_tokens');
  });
  it('uses the OpenAI body for llama.cpp and omits an unset output cap', () => {
    const body: any = buildLocalChatBody('llama.cpp', 'qwen3.8-27b', [{ role: 'user', content: '你好' }], { stream: true, think: true });
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
    expect(body).toHaveProperty('chat_template_kwargs.enable_thinking', true);
    expect(buildLocalChatBody('llama.cpp', 'qwen3.8-27b', [], { temperature: 0.4 })).toHaveProperty('temperature', 0.4);
  });

  it('自定义本地 API 使用标准 OpenAI 协议，兼容 /v1 地址且不混入引擎专用参数', () => {
    expect(normalizeLocalBackend('openai-compatible')).toBe('openai-compatible');
    expect(localModelsPath('openai-compatible')).toBe('/v1/models');
    expect(localChatPath('openai-compatible')).toBe('/v1/chat/completions');
    expect(modelOptionsKey('openai-compatible', 'http://localhost:8080/v1/', 'strata')).toBe(modelOptionsKey('openai-compatible', 'http://127.0.0.1:8080', 'strata'));
    const body = buildLocalChatBody('openai-compatible', 'qwen3.8-strata', [], { stream: true, think: false, context: 65536, temperature: 0.2 });
    expect(body).toMatchObject({ stream: true, reasoning_effort: 'none', temperature: 0.2, stream_options: { include_usage: true } });
    for (const key of ['chat_template_kwargs', 'options', 'top_k', 'repeat_penalty', 'num_ctx', 'max_tokens']) expect(body).not.toHaveProperty(key);
  });

  it('keeps the synthetic acceptance independent of the database', () => {
    expect(runLocalSampleAcceptance()).toMatchObject({ ok: true, rows: 450, pages: 3, total: 450, compare: true, exportRows: 450 });
  });

  it('runs the production sample through task files, native read and XLSX round-trip', async () => {
    const files = new Map<string, string | Uint8Array>();
    const env = {
      absolutePath: async (path: string) => ({ ok: true, value: path }),
      writeFile: async (path: string, content: string | Uint8Array) => { files.set(path, content); return { ok: true, value: undefined }; },
      readTextFile: async (path: string) => ({ ok: true, value: String(files.get(path) || '') }),
      readBinaryFile: async (path: string) => ({ ok: true, value: files.get(path) as Uint8Array }),
    };
    const result = await runLocalProductionSampleAcceptance({ workspace: 'C:\\acceptance', env, dependencies: {}, diagnostics: [], skills: [], shellEnabled: false } as any);
    expect(result.ok).toBe(true);
    expect(result).toMatchObject({ rows: 450, total: 450, compare: true, exportRows: 450 });
    expect(result.pages).toBeGreaterThan(1);
    expect(files.has('acceptance-export.xlsx')).toBe(true);
  });
});
