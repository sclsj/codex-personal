// Stage 1 feasibility probe, always synthetic. No inherited home, keychain or live issuer.
// The same user holds two independent grants. Each child is an unmodified packaged server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const binary = process.argv[2];
assert(binary && isAbsolute(binary));
const root = mkdtempSync(join(tmpdir(), 'codex-concurrent-'));
const accounts = ['personal', 'business'];
const plan = account => account === 'personal' ? 'plus' : 'business';
const expiry = Math.floor(Date.now() / 1000) + 172800;
const jwt = (account, generation) => [
  { alg: 'none', typ: 'JWT' },
  { email: 'fixture@example.invalid', jti: account + '-' + generation,
    exp: expiry,
    'https://api.openai.com/auth': {
      chatgpt_user_id: 'same-user', chatgpt_account_id: account, chatgpt_plan_type: plan(account),
    } },
].map(v => Buffer.from(JSON.stringify(v)).toString('base64url')).join('.') + '.c2ln';
const generation = { personal: 0, business: 0 };
const histories = new Map();
const held = new Map();
const refreshing = new Map();
const children = [];
let failure;
let mismatch;
// Test-only identity check. The real client must make this check before
// committing or dispatching a new grant, even if OAuth omitted the ID token.
function matchesPin(tokens, account) {
  if (tokens?.account_id !== account || tokens.login_owner_id !== 'login-' + account) return false;
  for (const jwt of [tokens.access_token, tokens.id_token]) {
    try {
      const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'))['https://api.openai.com/auth'];
      if (claims.chatgpt_account_id !== account || claims.chatgpt_user_id !== 'same-user') return false;
    } catch {
      return false;
    }
  }
  return true;
}
const json = (res, code, value) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
};
const event = (res, value) => res.write('event: ' + value.type + '\ndata: ' + JSON.stringify(value) + '\n\n');
function complete(res, label) {
  event(res, { type: 'response.output_item.done', item: {
    type: 'message', id: 'msg-' + label, role: 'assistant',
    content: [{ type: 'output_text', text: 'Finished ' + label }],
  } });
  event(res, { type: 'response.completed', response: {
    id: 'response-' + label, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  } });
  res.end();
}

function rotate(account, res) {
  const next = ++generation[account];
  const fault = account === 'personal' && mismatch;
  const access = jwt(fault ? 'business' : account, next);
  json(res, 200, { access_token: access, ...(fault === 'access-only' ? {} : { id_token: access }),
    refresh_token: account + '-' + next });
}

const backend = http.createServer(async (req, res) => {
  try {
    const path = req.url.split('?')[0];
    if (path === '/backend-api/wham/accounts/check') {
      return json(res, 200, { accounts: accounts.map(id => ({
        id, structure: id === 'personal' ? 'personal' : 'workspace', plan_type: plan(id),
        workspace_backend_origin: 'https://chatgpt.com', account_routing_override: 'NO_CONSTRAINT',
        can_access_with_session: true,
      })) });
    }
    if (path === '/backend-api/wham/settings/user' || path === '/backend-api/wham/config/bundle')
      return json(res, 200, {});
    if (path === '/backend-api/ps/plugins/installed') return json(res, 200, { plugins: [] });
    if (path === '/v1/models') return json(res, 200, { models: [] });
    assert(!path.endsWith('/switch-workspace-token'), 'unexpected workspace change');
    if (!['/oauth/token', '/v1/responses'].includes(path)) return json(res, 404, {});
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    if (path === '/oauth/token') {
      assert.equal(body.grant_type, 'refresh_token');
      const account = accounts.find(id => body.refresh_token === id + '-' + generation[id]);
      assert(account, 'attempted to reuse a rotated grant');
      if (generation[account] === 0) {
        // Hold the first exchange until both are in flight. A serialized pair will time out.
        assert(!refreshing.has(account));
        refreshing.set(account, res);
        if (refreshing.size === 2) {
          for (const [id, response] of refreshing) rotate(id, response);
          refreshing.clear();
        }
        return;
      }
      return rotate(account, res);
    }

    const label = JSON.stringify(body.input).match(/PROBE_([A-Z]+)/)?.[1];
    assert(label);
    const account = label.startsWith('B') ? 'business' : 'personal';
    assert.equal(req.headers['chatgpt-account-id'], account);
    assert.equal(req.headers.authorization, 'Bearer ' + jwt(account, generation[account]));
    const requests = histories.get(label) ?? [];
    if (requests.length) assert.deepEqual(body.input, requests[0].input);
    requests.push({ input: body.input, generation: generation[account] });
    histories.set(label, requests);
    console.log(label, 'request', requests.length, account, 'generation', generation[account]);
    if (label === 'PWAIT' && requests.length === 1) {
      res.setHeader('x-codex-active-limit', 'codex');
      return json(res, 429, { error: { type: 'usage_limit_reached', plan_type: 'plus',
        resets_at: Math.floor(Date.now() / 1000) + 18000 } });
    }
    // Unauthorized recovery reloads the store before it tries the issuer.
    if (label === 'BEXPIRED' && generation[account] === 1)
      return json(res, 401, { error: { code: 'token_expired', message: 'Expired test credential' } });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    event(res, { type: 'response.created', response: { id: 'response-' + label } });
    if (label.endsWith('LIVE')) {
      assert(!held.has(label), 'interrupted stream was replayed');
      held.set(label, res);
      return;
    }
    complete(res, label);
  } catch (error) {
    failure = error;
    if (!res.headersSent) json(res, 500, { error: 'fixture failed' });
    else res.end();
  }
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + backend.address().port;
async function until(probe, description) {
  for (let i = 0; i < 1200; i++) {
    if (failure) throw failure;
    const result = probe();
    if (result) return result;
    await sleep(20);
  }
  throw new Error('Timeout waiting for ' + description);
}
async function open(account) {
  const home = mkdtempSync(join(root, account));
  const file = join(home, 'auth.json');
  const initial = jwt(account, 0);
  writeFileSync(file, JSON.stringify({
    auth_mode: 'chatgpt', last_refresh: new Date().toISOString(),
    tokens: { account_id: account, login_owner_id: 'login-' + account,
      id_token: initial, access_token: initial, refresh_token: account + '-0' },
  }));
  writeFileSync(join(home, 'config.toml'), [
    'model = "mock-model"', 'model_provider = "fixture"', 'approval_policy = "never"',
    'sandbox_mode = "read-only"', 'cli_auth_credentials_store = "file"',
    'forced_chatgpt_workspace_id = "' + account + '"',
    'chatgpt_base_url = "' + base + '/backend-api"', 'suppress_unstable_features_warning = true',
    '[features]', 'seamless_workspace_switch = true', 'auto_resume_usage_limits = true',
    'shell_snapshot = false', 'apps = false', 'tool_suggest = false', 'recommended_plugins = false',
    '[analytics]', 'enabled = false', '[model_providers.fixture]', 'name = "Fixture"',
    'base_url = "' + base + '/v1"', 'wire_api = "responses"', 'requires_openai_auth = true',
    'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0',
  ].join('\n'));
  const child = spawn(binary, ['app-server'], {
    cwd: home, stdio: ['pipe', 'pipe', 'pipe'],
    env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH, TMPDIR: tmpdir(),
      CODEX_REFRESH_TOKEN_URL_OVERRIDE: base + '/oauth/token',
      SHELL: '/bin/sh', RUST_LOG: 'warn', NO_COLOR: '1' },
  });
  children.push(child);
  let stderr = '';
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-2000); });
  child.on('error', err => { failure = err; });
  child.on('exit', () => { failure ??= new Error(account + ' exited early ' + stderr); });
  const messages = [];
  createInterface({ input: child.stdout }).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.method === 'turn/completed') console.log(account, msg.params.turn.status, msg.params.turn.error ?? '');
    messages.push(msg);
  });
  let id = 0;
  const send = msg => child.stdin.write(JSON.stringify(msg) + '\n');
  async function call(method, params) {
    const key = ++id;
    send({ method, params, id: key });
    const reply = await until(() => messages.find(m => m.id === key && !m.method), account + ' ' + method);
    if (reply.error) throw new Error(method + ': ' + reply.error.message);
    return reply.result;
  }
  await call('initialize', { clientInfo: { name: 'fixture-' + account, version: '1.0.0' },
    capabilities: { experimentalApi: true } });
  send({ method: 'initialized' });
  async function start(label) {
    const { thread } = await call('thread/start', {
      cwd: home, environments: [{ environmentId: 'local', cwd: home }], model: 'mock-model',
    });
    const { turn } = await call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'PROBE_' + label }] });
    return { threadId: thread.id, turnId: turn.id };
  }
  const terminal = task => messages.find(m => m.method === 'turn/completed' &&
    m.params.threadId === task.threadId && m.params.turn.id === task.turnId);
  async function completed(task) {
    const msg = await until(() => terminal(task), account + ' completion');
    assert.equal(msg.params.turn.status, 'completed');
  }
  const saved = () => JSON.parse(readFileSync(file)).tokens;
  function verify() {
    const tokens = saved();
    assert(matchesPin(tokens, account), 'identity check rejected a valid rotation');
    assert.equal(tokens.account_id, account);
    assert.equal(tokens.access_token, jwt(account, generation[account]));
    assert.equal(tokens.refresh_token, account + '-' + generation[account]);
  }
  return { call, start, completed, terminal, messages, saved, verify };
}

try {
  const [p, b] = await Promise.all(accounts.map(open));
  const waiting = await p.start('PWAIT');
  await until(() => p.messages.some(m => m.method === 'warning' && m.params.threadId === waiting.threadId &&
    m.params.message.includes('automatically resume this turn')), 'personal quota pause');
  const [pLive, bLive] = await Promise.all([p.start('PLIVE'), b.start('BLIVE')]);
  await until(() => held.size === 2, 'overlapping active streams');
  const refresh = c => c.call('account/read', { refreshToken: true });
  await Promise.all([refresh(p), refresh(b)]);
  assert.deepEqual(generation, { personal: 1, business: 1 });
  p.verify();
  b.verify();
  for (const [label, response] of held) {
    assert(!response.destroyed, 'stream disconnected during refresh');
    complete(response, label);
  }
  await Promise.all([p.completed(pLive), b.completed(bLive)]);
  console.log('PASS simultaneous independent rotation preserved both original streams');

  await b.completed(await b.start('BEXPIRED'));
  assert.deepEqual(generation, { personal: 1, business: 2 });
  assert.deepEqual(histories.get('BEXPIRED').map(x => x.generation), [1, 1, 2]);
  assert.equal(histories.get('PWAIT').length, 1);
  assert(!p.terminal(waiting));
  console.log('PASS Business recovered from a 401 while Personal remained quota-paused');

  await p.call('turn/retryUsageLimit', waiting);
  await p.completed(waiting);
  assert.deepEqual(histories.get('PWAIT').map(x => x.generation), [0, 1]);
  await Promise.all([refresh(p), refresh(b)]);
  assert.deepEqual(generation, { personal: 2, business: 3 });
  p.verify();
  b.verify();
  await Promise.all([p.start('PFINAL').then(p.completed), b.start('BFINAL').then(b.completed)]);
  assert(![...p.messages, ...b.messages].some(m => m.method === 'thread/closed'));
  console.log('PASS original quota-paused turn retained its input and both stores used their next grants');

  // Characterize a workspace mismatch without using the returned credentials for inference.
  // This fault injection is not a claim about what the real issuer returns.
  const businessLive = await b.start('BFAULTLIVE');
  await until(() => held.has('BFAULTLIVE'), 'Business stream during Personal mismatch');
  for (const fault of ['access-only', 'access-and-id']) {
    mismatch = fault;
    const next = generation.personal + 1;
    const reply = await refresh(p).catch(() => null);
    assert.equal(generation.personal, next);
    const saved = p.saved();
    const persisted = saved.access_token === jwt('business', next);
    console.log('DIAGNOSTIC', fault, 'reported plan:', reply?.account?.planType ?? 'unavailable',
      'mismatched grant persisted:', persisted, 'stored account still Personal:', saved.account_id === 'personal');
    if (persisted) assert(!matchesPin(saved, 'personal'), 'probe accepted the wrong workspace');
    else break; // A future client may reject the mismatch before saving it.
  }
  b.verify();
  const live = held.get('BFAULTLIVE');
  assert(!live.destroyed);
  complete(live, 'BFAULTLIVE');
  await b.completed(businessLive);
  await refresh(b);
  b.verify();
  await b.completed(await b.start('BHEALTHY'));
  console.log('PASS Business stream, refresh and new turn survived the fault in the separate Personal store');
  if (failure) throw failure;
} finally {
  // Both independent servers must finish writing their temporary stores.
  await Promise.all(children.map(async child => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(deadline);
  }));
  backend.closeAllConnections();
  backend.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
