import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
export const name = 'costhub-live-stream';
export const inject = ['sessionProjections', 'tokenMeter'];

// The SDK forwards durable messages, but not DSH's live assistant frames.
export async function apply(ctx) {
  const require = createRequire(process.env.COSTHUB_DSH_ENTRY);
  const { carrierKeyOf } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-scope')).href);
  const contextUpdate = (session, event) => {
    const sessionId = String(session.id), parent = String(session.header.parentSession || '');
    if (!sessionId.startsWith('costhub-session-') && !parent.startsWith('costhub-session-')) return;
    const compaction = event?.type.startsWith('compaction/');
    const userMessage = event?.type === 'user/message' && event.data?.source?.kind === 'user';
    if (event && !compaction && !userMessage && !['request/header', 'assistant/message'].includes(event.type)) return;
    const pressure = ctx.sessionProjections.snapshot(session, ['contextPressure']).values.contextPressure || {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'costhub.context', params: {
      sessionId, eventType: event?.type || 'restored', sourceSeq: event?.seq ?? session.seq,
      tokens: ctx.tokenMeter.measure(session).totalTokens,
      ...(pressure.contextWindow ? { contextWindow: pressure.contextWindow } : {}),
      ...(compaction ? { data: event.data } : {}),
      ...(userMessage ? { data: { messageId: event.data.id } } : {}),
    } }) + '\n');
  };
  ctx.on('session/created', session => contextUpdate(session));
  ctx.on('session/event', contextUpdate);
  ctx.on('subagent/start', function (info) {
    const parent = carrierKeyOf(this);
    if (!info.local || !String(parent?.session?.id).startsWith('costhub-session-')) return;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'subagent.started', params: {
      parentSessionId: String(parent.session.id), childSessionId: String(info.id), provider: info.provider,
    } }) + '\n');
  });
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type !== 'chunk') return;
    const kind = frame.chunk?.type;
    if (kind !== 'text-delta' && kind !== 'reasoning-delta') return;
    const text = frame.chunk.text;
    if (typeof text !== 'string' || !text || text.length > 16_384) return;
    const attemptId = String(frame.attemptId);
    const sessionId = String(agent.session.id);
    const parent = agent.session.header.parentSession;
    if (!sessionId.startsWith('costhub-session-') && !String(parent).startsWith('costhub-session-')) return;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', method: 'session.stream',
      params: { sessionId, attemptId, index: frame.index, kind, text },
    }) + '\n');
  });
}
