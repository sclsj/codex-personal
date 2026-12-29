// Exercise the distributed macOS package through the same RPCs used by desktop clients.
// Only generated credentials, ephemeral homes and loopback endpoints are used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const binary = process.argv[2];
const verifyFast = process.argv.includes('--business-fast');
assert(binary && isAbsolute(binary));
const home = mkdtempSync(join(tmpdir(), 'codex-workspaces-'));
const offFile = join(home, 'disable-business-fast');
const user = 'synthetic-user';
const plus = 'mock-personal';
const business = 'mock-business';
const plan = id => id === plus ? 'plus' : 'business';
const jwt = id => [
  { alg: 'none', typ: 'JWT' },
  { email: 'test@example.invalid', 'https://api.openai.com/auth': {
    chatgpt_user_id: user, chatgpt_account_id: id, chatgpt_plan_type: plan(id),
  } },
].map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.') + '.c2ln';
const authFile = join(home, 'auth.json');
const selected = () => JSON.parse(readFileSync(authFile)).tokens.account_id;
const history = new Map();
const exchanges = [];
let mode = 'normal';
let lateResponse;
let rollbackResponse;
let streamResponse;
let failure;
const json = (res, code, value) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
};
function limit(res, account) {
  res.setHeader('x-codex-active-limit', 'codex');
  json(res, 429, { error: {
    type: 'usage_limit_reached', plan_type: plan(account),
    resets_at: Math.floor(Date.now() / 1000) + (account === plus ? 18000 : 604800),
  } });
}
function finish(res, label) {
  const response = { id: 'response-' + label, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  const events = [
    { type: 'response.created', response: { id: response.id } },
    { type: 'response.output_item.done', item: {
      type: 'message', id: 'msg-' + label, role: 'assistant',
      content: [{ type: 'output_text', text: 'Finished ' + label }],
    } },
    { type: 'response.completed', response },
  ];
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''));
}
const backend = http.createServer(async (req, res) => {
  try {
    const path = req.url.split('?')[0];
    const account = req.headers['chatgpt-account-id'];
    if (path === '/backend-api/wham/accounts/check') {
      if (mode === 'invalid' && account === business) return json(res, 200, { accounts: [] });
      return json(res, 200, { accounts: [plus, business].map(id => ({
        id, structure: id === plus ? 'personal' : 'workspace', plan_type: plan(id),
        workspace_backend_origin: 'https://chatgpt.com', account_routing_override: 'NO_CONSTRAINT',
        can_access_with_session: mode !== 'sso' || id === account,
      })) });
    }
    if (path === '/backend-api/wham/settings/user' || path === '/backend-api/wham/config/bundle')
      return json(res, 200, {});
    if (path === '/backend-api/ps/plugins/installed') return json(res, 200, { plugins: [] });
    if (path === '/v1/models') return json(res, 200, { models: [] });
    if (path !== '/backend-api/accounts/switch-workspace-token' && path !== '/v1/responses')
      return json(res, 404, {});
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (path.endsWith('/switch-workspace-token')) {
      const target = body.workspace_id;
      assert([plus, business].includes(target));
      assert.equal(req.headers.authorization, 'Bearer ' + jwt(target === plus ? business : plus));
      exchanges.push(target);
      if (mode === 'denied') return json(res, 403, { error: 'not available' });
      return json(res, 200, { access_token: jwt(target) });
    }

    const label = [...JSON.stringify(body.input).matchAll(/SWITCH_PROBE_([A-Z]+)/g)].at(-1)?.[1];
    assert(label, 'unexpected inference request');
    assert([plus, business].includes(account));
    assert.equal(req.headers.authorization, 'Bearer ' + jwt(account));
    if (verifyFast) {
      const now = Date.now();
      const active = now >= Date.parse('2026-12-01T00:00:00+08:00') && now < Date.parse('2027-01-01T00:00:00+08:00');
      const fast = active && account === business && label !== 'OFF';
      console.log(label, plan(account), 'tier', body.service_tier ?? 'standard');
      assert.equal(body.service_tier ?? null, fast ? 'priority' : null, label + ' request tier');
      assert.equal(req.headers['x-codex-routing-hint'], 'model=mock-model' + (fast ? ';tier=priority' : ''), label + ' routing');
    }
    const attempts = history.get(label) ?? [];
    history.set(label, attempts);
    if (attempts.length) {
      assert.deepEqual(body.input, attempts[0].input, label + ' changed model input');
      assert.equal(req.headers['x-codex-turn-state'], undefined);
    }
    attempts.push({ input: body.input, account });
    console.log(label, 'attempt', attempts.length, 'on', plan(account));
    if (label === 'ROLLBACK' && attempts.length === 1) {
      rollbackResponse = res;
      return;
    }
    if (label === 'STREAM' && attempts.length === 1) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-codex-turn-state': 'old-workspace' });
      res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"old"}}\n\n');
      streamResponse = res;
      return;
    }
    if (label === 'LATE' && attempts.length === 1) {
      lateResponse = res;
      return;
    }
    if (['DONE', 'OFF', 'BACK'].includes(label)) return finish(res, label);
    if (attempts.length === 1 || (label === 'BOTH' && attempts.length === 2))
      return limit(res, account);
    return finish(res, label);
  } catch (error) {
    failure = error;
    json(res, 500, { error: 'mock assertion failed' });
  }
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + backend.address().port;
writeFileSync(authFile, JSON.stringify({
  auth_mode: 'chatgpt', last_refresh: new Date().toISOString(),
  tokens: { id_token: jwt(plus), access_token: jwt(plus), refresh_token: 'fixture', account_id: plus },
}));
const catalogPath = join(home, 'catalog.json');
if (verifyFast) {
  const catalog = JSON.parse(readFileSync(new URL('../../codex-rs/models-manager/models.json', import.meta.url)));
  const model = catalog.models.find(m => m.service_tiers?.some(tier => tier.id === 'priority'));
  assert(model);
  writeFileSync(catalogPath, JSON.stringify({ models: [{ ...model, slug: 'mock-model', prefer_websockets: false, use_responses_lite: false }] }));
}
writeFileSync(join(home, 'config.toml'), [
  ...(verifyFast ? ['model_catalog_json = ' + JSON.stringify(catalogPath), 'service_tier = "default"'] : []),
  'model = "mock-model"', 'model_provider = "fixture"', 'approval_policy = "never"',
  'sandbox_mode = "read-only"', 'cli_auth_credentials_store = "file"',
  'chatgpt_base_url = "' + base + '/backend-api"', 'suppress_unstable_features_warning = true',
  '[features]', 'seamless_workspace_switch = true', 'auto_resume_usage_limits = true',
  'enable_request_compression = false', 'shell_snapshot = false', 'apps = false', 'tool_suggest = false', 'recommended_plugins = false',
  '[analytics]', 'enabled = false', '[model_providers.fixture]', verifyFast ? 'name = "OpenAI"' : 'name = "Fixture"',
  'base_url = "' + base + '/v1"', 'wire_api = "responses"', 'requires_openai_auth = true',
  'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0',
].join('\n'));
const child = spawn(binary, ['app-server', '--listen', 'ws://127.0.0.1:0'], {
  cwd: home, stdio: ['ignore', 'ignore', 'pipe'],
  env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH, TMPDIR: tmpdir(),
    SHELL: '/bin/sh', RUST_LOG: 'warn', NO_COLOR: '1' },
});
let stderr = '';
child.stderr.on('data', data => { stderr = (stderr + data).slice(-12000); });
child.on('error', err => { failure = err; });
async function until(probe, message) {
  for (let i = 0; i < 1000; i++) {
    if (failure) throw failure;
    if (child.exitCode !== null) throw new Error('app-server exited ' + child.exitCode);
    const value = probe();
    if (value) return value;
    await sleep(20);
  }
  throw new Error('Timed out waiting for ' + message);
}
const sockets = [];
async function connect(name) {
  const url = await until(() => stderr.match(/ws:\/\/127\.0\.0\.1:[1-9]\d*/)?.[0], 'listener');
  const socket = new WebSocket(url);
  sockets.push(socket);
  const messages = [];
  socket.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (msg.method === 'error' || msg.method === 'turn/completed')
      console.log(name, msg.method, msg.params.turn?.status, msg.params.turn?.error ?? msg.params.error ?? '');
    messages.push(msg);
  };
  socket.onerror = () => { failure = new Error('Failed WebSocket connection for ' + name); };
  await until(() => socket.readyState === WebSocket.OPEN, 'connection');
  let id = 0;
  async function call(method, params) {
    const key = ++id;
    socket.send(JSON.stringify({ method, params, id: key }));
    const response = await until(() => messages.find(m => m.id === key && !m.method), method);
    if (response.error) throw new Error(method + ': ' + response.error.message);
    return response.result;
  }
  await call('initialize', { clientInfo: { name, version: '1.0.0' }, capabilities: { experimentalApi: true } });
  socket.send(JSON.stringify({ method: 'initialized' }));
  return { socket, call, messages };
}
function paused(client, task, count = 1) {
  return until(() => client.messages.filter(m => m.method === 'warning' &&
    m.params.threadId === task.threadId && m.params.message.includes('automatically resume this turn')).length >= count,
    task.label + ' quota pause ' + count);
}
async function start(client, label) {
  const { thread } = await client.call('thread/start', {
    cwd: home, environments: [{ environmentId: 'local', cwd: home }], model: 'mock-model',
  });
  return startTurn(client, thread.id, label);
}
async function startTurn(client, threadId, label) {
  const { turn } = await client.call('turn/start', {
    threadId, input: [{ type: 'text', text: 'SWITCH_PROBE_' + label }],
  });
  return { label, threadId, turnId: turn.id };
}
async function completed(client, task, status = 'completed') {
  const event = await until(() => client.messages.find(m => m.method === 'turn/completed' &&
    m.params.threadId === task.threadId && m.params.turn.id === task.turnId), task.label + ' completion');
  assert.equal(event.params.turn.id, task.turnId);
  assert.equal(event.params.turn.status, status, task.label + ': ' + JSON.stringify(event.params.turn.error));
}
try {
  const desktop = await connect('fixture-desktop');
  const terminal = await connect('codex-tui');
  const { activeSessionId: sessionId } = await desktop.call('accountSession/list', { refreshWorkspaceMetadata: true });
  assert(sessionId);
  const change = accountId => desktop.call('accountSession/switch', { sessionId, accountId, allowBrowserLogin: true });
  const done = await start(terminal, 'DONE');
  await completed(terminal, done);
  const stopped = await start(terminal, 'STOP');
  await paused(terminal, stopped);
  await terminal.call('turn/interrupt', { threadId: stopped.threadId, turnId: stopped.turnId });
  await completed(terminal, stopped, 'interrupted');
  const both = await start(desktop, 'BOTH');
  await paused(desktop, both);
  const other = await start(terminal, 'OTHER');
  await paused(terminal, other);

  await change(plus);
  mode = 'sso';
  await assert.rejects(change(business), /browser sign-in/i);
  assert.deepEqual(exchanges, []);
  mode = 'denied';
  await assert.rejects(change(business), /rejected/i);
  assert.equal(selected(), plus);
  assert.deepEqual(exchanges, [business]);
  assert.equal(history.get('BOTH').length, 1);
  assert.equal(history.get('OTHER').length, 1);
  console.log('PASS same workspace, SSO and denied exchange leave paused work alone');

  const rollback = await start(terminal, 'ROLLBACK');
  await until(() => rollbackResponse, 'request during rollback');
  mode = 'invalid';
  await assert.rejects(change(business), /Workspace validation failed/);
  assert.equal(selected(), plus);
  await completed(terminal, rollback);
  assert.equal(history.get('BOTH').length, 1);
  assert.equal(history.get('OTHER').length, 1);
  console.log('PASS validation rollback retries only the interrupted request on Plus');

  mode = 'normal';
  const late = await start(terminal, 'LATE');
  await until(() => lateResponse, 'pending HTTP response');
  const stream = await start(terminal, 'STREAM');
  await until(() => streamResponse, 'open SSE stream');
  await change(business);
  assert.equal(selected(), business);
  if (!lateResponse.destroyed) limit(lateResponse, plus);
  await completed(terminal, late);
  await completed(terminal, stream);
  console.log('PASS both pending and streaming requests survive the switch');

  await completed(terminal, other);
  await paused(desktop, both, 2);
  console.log('PASS concurrent waits and second exhausted workspace');

  if (verifyFast) {
    writeFileSync(offFile, '');
    await completed(terminal, await startTurn(terminal, other.threadId, 'OFF'));
    rmSync(offFile);
    await completed(terminal, await startTurn(terminal, other.threadId, 'BACK'));
    assert.deepEqual(history.get('OFF').map(r => r.account), [business]);
    assert.deepEqual(history.get('BACK').map(r => r.account), [business]);
    console.log('PASS live Fast opt-out and restoration in the same chat');
  }

  const reconnected = await connect('fixture-reconnect');
  await reconnected.call('thread/resume', { threadId: both.threadId, excludeTurns: true });
  await paused(reconnected, both);
  await change(plus);
  await completed(desktop, both);
  await completed(reconnected, both);
  assert.equal(selected(), plus);
  assert.deepEqual(exchanges, [business, business, plus, business, plus]);
  for (const [label, expected] of Object.entries({
    ROLLBACK: [plus, plus], STREAM: [plus, business],
    DONE: [plus], STOP: [plus], OTHER: [plus, business], LATE: [plus, business], BOTH: [plus, business, plus],
  })) assert.deepEqual(history.get(label).map(r => r.account), expected, label);
  for (const client of [terminal, desktop, reconnected]) {
    assert(!client.messages.some(m => m.method === 'thread/closed'), 'a live thread was unloaded');
  }
  if (failure) throw failure;
  console.log('PASS reattached client, round trip, preserved turn IDs and identical inputs, no restarted work');
} catch (error) {
  console.error(stderr.slice(-3000));
  throw error;
} finally {
  for (const socket of sockets) socket.close();
  // The server may still flush SQLite files while it drains its clients.
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(deadline);
  }
  backend.closeAllConnections();
  backend.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
