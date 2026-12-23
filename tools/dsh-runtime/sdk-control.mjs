import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const name = 'costhub-sdk-control';
export const inject = ['agents', 'sdkAppStartup', 'loader', 'compaction', 'costhubToolBoundary'];

// Extend the installed SDK transport; Agent.steer owns delivery and persistence.
export async function apply(ctx, config = {}) {
  const require = createRequire(process.env.COSTHUB_DSH_ENTRY);
  const { followServerOutput = false, ...sdkConfig } = config;
  const modelContext = new AsyncLocalStorage();
  const originalFetch = globalThis.fetch;
  const audit = payload => {
    // Write the exact transport bytes before delivering them; an audit failure fails the model request.
    try { appendFileSync(join(process.env.DSH_HOME, 'costhub-model-transport.jsonl'), JSON.stringify({ at: Date.now(), ...payload }) + '\n'); }
    catch (error) {
      const message = '本地模型日志写入失败，已停止本轮；请检查应用资料目录的权限和剩余空间后重试。';
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'costhub.model', params: {
        sessionId: payload.sessionId, requestId: payload.requestId, model: payload.model, provider: payload.provider, type: 'audit_error', message,
      } }) + '\n');
      throw new Error(message, { cause: error });
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'costhub.model', params: payload }) + '\n');
  };
  globalThis.fetch = async (input, init) => {
    const owner = modelContext.getStore();
    if (!owner) return originalFetch(input, init);
    const request = new Request(input, { ...init, redirect: 'manual' });
    const requestId = randomUUID();
    const base = { sessionId: owner.sessionId, requestId, model: owner.model, provider: 'costhub-local', purpose: owner.purpose };
    audit({ ...base, type: 'request', method: request.method, url: request.url, body: await request.clone().text() });
    try {
      const response = await originalFetch(request);
      audit({ ...base, type: 'response', status: response.status, contentType: response.headers.get('content-type') });
      if (!response.body) { audit({ ...base, type: 'response_end' }); return response; }
      const reader = response.body.getReader();
      return new Response(new ReadableStream({
        async pull(stream) {
          try {
            const part = await reader.read();
            if (part.done) { audit({ ...base, type: 'response_end' }); stream.close(); }
            else { audit({ ...base, type: 'response_bytes', base64: Buffer.from(part.value).toString('base64') }); stream.enqueue(part.value); }
          } catch (error) { stream.error(error); }
        },
        async cancel(reason) { audit({ ...base, type: 'response_cancelled' }); await reader.cancel(reason); },
      }), { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) { audit({ ...base, type: 'request_error', message: String(error) }); throw error; }
  };
  {
    // ponytail: pinned DSH adapter seam; native activation/session persistence owns child lifecycle.
    const { PiAiAdapter } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm-pi-ai')).href);
    const streamWithSnapshot = PiAiAdapter.prototype.streamWithSnapshot;
    PiAiAdapter.prototype.streamWithSnapshot = async function* (options, snapshot) {
      // The pinned adapter inserts a default cap even when the user left it unset.
      // Summary calls have an explicit cap and must keep it.
      if (options.provider !== 'costhub-local') { yield* streamWithSnapshot.call(this, options, snapshot); return; }
      const models = {
        getModel: (...args) => snapshot.models.getModel(...args),
        // A checkpoint only summarizes history. Keep original tool calls/results,
        // but omit callable declarations that consume its finite context budget.
        streamSimple: (model, context, streamOptions) => modelContext.run({ sessionId: String(options.sessionId || ''), model: options.model, purpose: options.purpose || 'agent' }, () => snapshot.models.streamSimple(model, options.purpose === 'compaction' ? { ...context, tools: [] } : context, {
          ...streamOptions,
          onPayload(payload) {
            // Native DSH already reserves this bounded summary budget. pi-ai's
            // additional fixed 4096-token reserve must not silently reduce it to 1.
            if (options.purpose === 'compaction' && options.maxTokens > 0) payload.max_tokens = options.maxTokens;
            if (followServerOutput && options.maxTokens === undefined) {
              delete payload.max_tokens;
              delete payload.max_completion_tokens;
            }
          },
        })),
      };
      const callSnapshot = { ...snapshot, models };
      let hasAnswer = false;
      for await (const chunk of streamWithSnapshot.call(this, options, callSnapshot)) {
        if (chunk.type === 'text-delta' && chunk.text?.trim()
          || chunk.type === 'block-end' && (chunk.block?.type === 'tool-call' || chunk.block?.type === 'text' && chunk.block.text?.trim())) hasAnswer = true;
        // A thinking-only stop is empty output, not a completed user answer.
        if (chunk.type === 'finish' && chunk.reason?.kind === 'stop' && !hasAnswer) {
          yield { ...chunk, reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: '本机模型只返回思考，没有回答或工具调用' } } };
        } else yield chunk;
      }
    };
  }
  const sdk = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-sdk-jsonrpc-server')).href);
  const { ManualCompactionError } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-compaction')).href);
  const { createUserMessage } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href);
  const prototype = sdk.HarnessSdkJsonRpcServer.prototype;
  const original = prototype.handleRequest;
  prototype.handleRequest = async function (method, params) {
    if (method === 'session/prompt' && Array.isArray(params?.costhubInitialTools) && ctx.costhubToolBoundary.setTurnTools) {
      const agent = await this.workingDirectoryAgent(params.sessionId);
      ctx.costhubToolBoundary.setTurnTools(agent, params.costhubInitialTools);
    }
    if (method === 'session/compact') {
      if (typeof params?.sessionId !== 'string' || !params.sessionId.startsWith('costhub-session-') || params.sessionId.length > 160) throw new Error('Invalid compaction session');
      const agent = await this.workingDirectoryAgent(params.sessionId);
      try {
        const result = await ctx.compaction.compactNow(agent, new AbortController().signal);
        return { text: result ? `已压缩 ${result.shadowedSeqs.length} 项旧历史，约整理 ${result.shadowedTokenCount} tokens；原始对话与工具回执仍保留，可继续当前会话。` : '暂无可安全压缩的旧历史，可以继续当前对话。' };
      } catch (error) {
        if (!(error instanceof ManualCompactionError)) throw error;
        const hints = {
          busy: '当前会话仍在执行或压缩，请等本轮结束后再压缩。', cancelled: '上下文压缩已取消，先核对当前会话状态再继续。',
          changed: '压缩时所选历史发生变化，原始记录保留；等当前操作结束后再试。', summary: '本地模型未生成有效摘要，原始历史保留；可稍后重试或减少单次附件内容。',
          commit: '压缩记录未完整提交，请先核对当前会话和本机运行日志，不要重复业务写入。', persistence: '压缩已完成，但会话保存失败；请检查资料目录权限和磁盘空间。',
        };
        throw new Error(hints[error.code] || '上下文压缩失败，请核对本机运行日志。', { cause: error });
      }
    }
    if (method !== 'session/steer') return original.call(this, method, params);
    const mode = params?.mode ?? 'steer';
    if (!['steer', 'queue', 'withdraw'].includes(mode)) throw new Error('Invalid input mode');
    if (mode !== 'withdraw' && (typeof params?.text !== 'string' || !params.text.trim() || params.text.length > 32000)) throw new Error('Invalid steering text');
    if (mode === 'withdraw' && (typeof params?.messageId !== 'string' || !params.messageId || params.messageId.length > 160)) throw new Error('Invalid queued message');
    const record = this.sessions.get(params.sessionId);
    if (!record) throw new Error('This turn is no longer running');
    this.assertLiveAgent(record, params.sessionId);
    if (mode === 'withdraw') {
      const inbox = record.handle.agent.inbox;
      const pending = inbox.nextTurn.find(message => message.id === params.messageId && message.source?.kind === 'user');
      if (!pending || !inbox.remove(params.messageId)) throw new Error('这条排队消息已被读取或已结束，无法撤回；可补充一条更正说明。');
      return { messageId: params.messageId, withdrawn: true };
    }
    const message = createUserMessage({ content: [{ type: 'text', text: params.text }], source: { kind: 'user' } });
    if (mode === 'queue') record.handle.agent.followup(message);
    else record.handle.agent.steer(message);
    return { messageId: message.id };
  };
  return sdk.apply(ctx, { maxTokensAsSuccess: false, ...sdkConfig });
}
