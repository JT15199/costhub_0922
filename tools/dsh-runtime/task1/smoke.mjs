import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mode = process.argv[2] ?? 'fake';
assert.ok(mode === 'fake' || mode === 'ollama', 'usage: node smoke.mjs fake|ollama');
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const taskRoot = path.resolve(scriptDir, '../../..');
const profileName = 'costhub-task1';
const dshBin = process.env.DSH_BIN ?? path.join(os.homedir(), '.dsh', 'profiles', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
const expectedPlugins = [
  'sdk-app-startup', 'sdk-jsonrpc-server', 'timer', 'llm', 'session', 'session-title',
  'session-projection', 'system-prompt', 'tools', 'agent', 'llm-retry', 'invariants', 'session-invariant',
  'agent-invariant', 'scope-invariant', 'agent-loop-invariant', 'agent-loop', 'sessions', 'llm-pi-ai',
].sort();

function childEnv(dshHome, tempRoot) {
  const env = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE']) if (process.env[key]) env[key] = process.env[key];
  env.TEMP = tempRoot;
  env.TMP = tempRoot;
  env.DSH_HOME = dshHome;
  env.DSH_SYSTEM_PROMPT = 'You are a local chat assistant. No tools are available. Reply briefly.';
  env.COSTHUB_DSH_LOCAL_API_KEY = 'loopback-placeholder';
  return env;
}

function runDump(dshBin, profile, env, cwd, bootstrap = false) {
  const args = [dshBin, '--profile', profile];
  if (bootstrap) args.push('--from-default-profile', 'sdk-minimal');
  args.push('--dump-config');
  const result = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 20000, windowsHide: true });
  if (result.error || result.status !== 0) throw new Error('DSH profile config dump failed');
  return result.stdout;
}

function rowsFromDump(dump) {
  const rows = [];
  const lines = dump.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].match(/^- id: (.+)$/);
    if (!head) continue;
    let block = '';
    for (let j = i + 1; j < lines.length && !/^- id: /.test(lines[j]); j++) block += `${lines[j]}\n`;
    const name = block.match(/^  name: (.+)$/m)?.[1]?.replace(/^'|'$/g, '') ?? '';
    const disabled = /^  disabled: true\s*$/m.test(block);
    rows.push({ id: head[1].trim(), name, disabled });
  }
  return rows;
}

function startRuntime(dshBin, profile, env, cwd) {
  const child = spawn(process.execPath, [dshBin, '--profile', profile], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const pending = new Map();
  const notifications = [];
  let nextId = 1;
  let buffer = '';
  let protocolError = false;
  let stderrBytes = 0;
  let stderrText = '';
  let exitInfo;
  let resolveExit;
  const exited = new Promise(resolve => { resolveExit = resolve; });

  const failPending = error => {
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); }
    pending.clear();
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf('\n');
      if (end < 0) break;
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch {
        protocolError = true;
        failPending(new Error('DSH stdout contained a non-JSON-RPC frame'));
        continue;
      }
      if (Object.hasOwn(message, 'id') && pending.has(message.id)) {
        const item = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(item.timer);
        item.resolve(message);
      } else if (typeof message.method === 'string') notifications.push(message);
    }
  });
  child.stderr.on('data', chunk => { stderrBytes += Buffer.byteLength(chunk); stderrText = (stderrText + chunk.toString('utf8')).slice(-8000); });
  child.on('error', () => { exitInfo = { code: null, signal: null }; failPending(new Error('DSH child failed to start')); resolveExit(exitInfo); });
  child.on('close', (code, signal) => {
    exitInfo = { code, signal };
    failPending(new Error(`DSH process disconnected before response (exit ${code ?? signal ?? 'unknown'})`));
    resolveExit(exitInfo);
  });

  function request(method, params, timeoutMs = 30000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`DSH ${method} timed out`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      const message = { jsonrpc: '2.0', id, method };
      if (params !== undefined) message.params = params;
      child.stdin.write(`${JSON.stringify(message)}\n`, error => {
        if (error && pending.has(id)) {
          const item = pending.get(id);
          pending.delete(id);
          clearTimeout(item.timer);
          reject(new Error(`DSH ${method} could not be sent`));
        }
      });
    });
  }

  async function waitFor(predicate, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (protocolError) throw new Error('DSH stdout violated JSON-RPC framing');
      if (predicate()) return;
      if (exitInfo) throw new Error(`DSH disconnected before completion (exit ${exitInfo.code ?? exitInfo.signal ?? 'unknown'})`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('DSH completion event timed out');
  }

  async function waitExit(timeoutMs) {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('DSH shutdown timed out')), timeoutMs); });
    try { return await Promise.race([exited, timeout]); } finally { clearTimeout(timer); }
  }

  return { child, notifications, request, waitFor, waitExit, get protocolError() { return protocolError; }, get stderrBytes() { return stderrBytes; }, get stderrTail() { return stderrText; }, get exitInfo() { return exitInfo; } };
}

function assistantText(events) {
  return events.filter(event => event.type === 'assistant/message')
    .flatMap(event => event.data?.message?.content ?? [])
    .filter(block => block?.type === 'text')
    .map(block => block.text)
    .join('');
}

async function startFakeProvider() {
  let requestInfo;
  const server = createServer(async (req, res) => {
    let bodyText = '';
    for await (const chunk of req) bodyText += chunk;
    let body;
    try { body = JSON.parse(bodyText); } catch { res.writeHead(400).end(); return; }
    requestInfo = {
      host: req.headers.host,
      path: req.url,
      model: body.model,
      toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
    };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const frame = (delta, finishReason = null) => `data: ${JSON.stringify({ id: 'chatcmpl-task1', object: 'chat.completion.chunk', created: 1, model: 'qwen3:4b', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
    res.write(frame({ role: 'assistant' }));
    res.write(frame({ content: 'FAKE_OK' }));
    res.write(frame({}, 'stop'));
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  return { server, url: `http://127.0.0.1:${address.port}/v1`, get requestInfo() { return requestInfo; } };
}

async function assertOllamaModel() {
  const response = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok, 'Ollama local tags endpoint is unavailable');
  const tags = await response.json();
  assert.ok(tags.models?.some(model => model.name === 'qwen3:4b' || model.name.startsWith('qwen3:4b-')), 'Ollama does not contain qwen3:4b');
}

const fakeProvider = mode === 'fake' ? await startFakeProvider() : undefined;
let tempRoot;
let runtime;
let errorRuntime;
try {
  if (mode === 'ollama') await assertOllamaModel();
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'costhub-dsh-task1-'));
  const dshHome = path.join(tempRoot, 'dsh-home');
  const workspace = path.join(tempRoot, 'workspace');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const env = childEnv(dshHome, tempRoot);
  const versionRun = spawnSync(process.execPath, [dshBin, '--version'], { cwd: workspace, env, encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(versionRun.status, 0, 'installed DSH version command failed');
  assert.equal(versionRun.stdout.trim(), '0.1.5-rc.2', 'unexpected DSH version');
  runDump(dshBin, profileName, env, workspace, true);
  const profileDir = path.join(dshHome, 'profiles', profileName);
  let patch = await readFile(path.join(scriptDir, 'cordis.patch.yml'), 'utf8');
  if (fakeProvider) {
    const defaultUrl = 'http://127.0.0.1:11434/v1';
    assert.ok(patch.includes(defaultUrl), 'profile is missing the local-only provider endpoint');
    patch = patch.replace(defaultUrl, fakeProvider.url);
  }
  await writeFile(path.join(profileDir, 'cordis.patch.yml'), patch, 'utf8');
  const dump = runDump(dshBin, profileName, env, workspace);
  const rows = rowsFromDump(dump);
  const activePlugins = rows.filter(row => !row.disabled);
  assert.deepEqual(activePlugins.map(row => row.id).sort(), expectedPlugins, 'unexpected active plugin set');
  assert.ok(rows.some(row => row.id === 'persistent-pwsh' && row.disabled), 'PowerShell tool is not disabled');
  assert.ok(rows.some(row => row.id === 'persistent-bash' && row.disabled), 'Bash tool is not disabled');
  assert.ok(!activePlugins.some(row => /dsh-(tool-(bash|pwsh|fs|web)|web-fetch|session-query-sqlite)/.test(row.name)), 'a forbidden tool/plugin is active');

  runtime = startRuntime(dshBin, profileName, env, workspace);
  const serverStartedAt = Date.now();
  const initialized = await runtime.request('initialize', { cwd: workspace, provider: 'costhub-local', model: 'qwen3:4b', maxTokens: mode === 'fake' ? 64 : 32 });
  assert.ok(initialized.result?.serverInfo?.name === 'deepseek-harness-sdk-runtime', 'SDK initialize returned no runtime identity');
  const sessionId = `task1-${Date.now()}`;
  const promptStartedAt = Date.now();
  const prompt = mode === 'fake' ? 'Reply with exactly the token FAKE_OK.' : 'Reply with exactly the single word OK.';
  const accepted = await runtime.request('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: prompt }] }, 10000);
  assert.ok(typeof accepted.result?.messageId === 'string', 'SDK prompt returned no enqueue receipt');
  await runtime.waitFor(() => {
    const sessionEvents = runtime.notifications.filter(note => note.method === 'session.event' && note.params?.sessionId === sessionId).map(note => note.params.event);
    const statuses = runtime.notifications.filter(note => note.method === 'session.status' && note.params?.sessionId === sessionId).map(note => note.params.status);
    return sessionEvents.some(event => event.type === 'assistant/message') && statuses.includes('running') && statuses.at(-1) === 'idle';
  }, mode === 'fake' ? 30000 : 180000);
  const sessionEvents = runtime.notifications.filter(note => note.method === 'session.event' && note.params?.sessionId === sessionId).map(note => note.params.event);
  const statuses = runtime.notifications.filter(note => note.method === 'session.status' && note.params?.sessionId === sessionId).map(note => note.params.status);
  const reply = assistantText(sessionEvents).trim();
  assert.ok(sessionEvents.some(event => event.type === 'user/message'), 'SDK did not emit the accepted user message');
  assert.ok(sessionEvents.some(event => event.type === 'turn/end'), 'SDK did not emit the turn completion event');
  assert.ok(reply.length > 0, 'SDK completed without visible assistant text');
  if (fakeProvider) {
    assert.equal(reply, 'FAKE_OK', 'fake provider response was not preserved');
    assert.equal(fakeProvider.requestInfo?.host, new URL(fakeProvider.url).host, 'model request did not reach the expected loopback host');
    assert.equal(fakeProvider.requestInfo?.path, '/v1/chat/completions', 'unexpected local model path');
    assert.equal(fakeProvider.requestInfo?.model, 'qwen3:4b', 'unexpected model route');
    assert.equal(fakeProvider.requestInfo?.toolCount, 0, 'runtime exposed tools to the model');
  }
  const shutdown = await runtime.request('shutdown', undefined, 10000);
  assert.ok(shutdown.result && !shutdown.error, 'SDK shutdown failed');
  const exit = await runtime.waitExit(10000);
  assert.equal(exit.code, 0, 'DSH did not exit cleanly after shutdown');
  assert.equal(runtime.protocolError, false, 'SDK emitted non-JSON stdout');

  let failure = null;
  let disconnectExitCode = null;
  if (mode === 'fake') {
    errorRuntime = startRuntime(dshBin, profileName, env, workspace);
    const invalid = await errorRuntime.request('initialize', { cwd: workspace, provider: 'costhub-unconfigured', model: 'qwen3:4b' }, 10000);
    assert.ok(invalid.error && Number.isInteger(invalid.error.code) && typeof invalid.error.message === 'string', 'invalid provider did not return a structured SDK error');
    failure = { code: invalid.error.code, messagePresent: Boolean(invalid.error.message) };
    errorRuntime.child.stdin.end();
    const errorExit = await errorRuntime.waitExit(10000);
    disconnectExitCode = errorExit.code;
    assert.equal(disconnectExitCode, 0, 'DSH did not exit cleanly on SDK stdin disconnect');
  }
  console.log(JSON.stringify({
    mode,
    dshVersion: versionRun.stdout.trim(),
    profile: profileName,
    activePlugins: activePlugins.map(row => row.id),
    shellFileWebSqlTools: 'none (disabled shell rows; no file/web/sql rows; model request carried zero tools in fake mode)',
    initialize: 'passed',
    promptReceipt: 'passed',
    eventTypes: [...new Set(sessionEvents.map(event => event.type))],
    statusTransitions: statuses,
    completion: 'assistant/message + turn/end + idle',
    reply: mode === 'fake' ? reply : reply.slice(0, 120),
    modelEndpoint: mode === 'fake' ? new URL(fakeProvider.url).origin : 'http://127.0.0.1:11434',
    modelPath: fakeProvider?.requestInfo?.path ?? 'configured /v1/chat/completions; Ollama request path not intercepted',
    model: 'qwen3:4b',
    modelRequestToolCount: fakeProvider?.requestInfo?.toolCount ?? 'not observable from Ollama client endpoint',
    elapsedMs: Date.now() - promptStartedAt,
    runtimeExitCode: exit.code,
    stderrBytes: runtime.stderrBytes,
    invalidRouteError: failure,
    stdinDisconnectExitCode: disconnectExitCode,
  }, null, 2));
} catch (error) {
  const raw = String(error?.message ?? error);
  const stderr = errorRuntime?.stderrTail || runtime?.stderrTail || '';
  const safeStderr = stderr.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').replace(/(api[_-]?key|token|secret|authorization)(\s*[:=]\s*)\S+/gi, '$1$2[redacted]');
  console.error(JSON.stringify({ error: raw, dshStderr: safeStderr.slice(-4000) }, null, 2));
  process.exitCode = 1;
} finally {
  if (runtime && !runtime.exitInfo) runtime.child.kill();
  if (errorRuntime && !errorRuntime.exitInfo) errorRuntime.child.kill();
  if (fakeProvider) await new Promise(resolve => fakeProvider.server.close(resolve));
  if (tempRoot) {
    const tempBase = await realpath(os.tmpdir());
    const cleanupTarget = await realpath(tempRoot);
    const cleanupRelative = path.relative(tempBase, cleanupTarget);
    assert.ok(cleanupRelative && cleanupRelative !== '..' && !cleanupRelative.startsWith('..' + path.sep) && !path.isAbsolute(cleanupRelative) && path.basename(cleanupTarget).startsWith('costhub-dsh-task1-'), 'refusing to remove a path outside the isolated temporary test directory');
    await rm(cleanupTarget, { recursive: true, force: true });
  }
}