// One packaged daemon, one shared history, independent synthetic workspace grants.
// All traffic stays on the runner. Each turn is checked at the model endpoint.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const binary = process.argv[2];
const verifyFast = process.argv.includes('--business-fast');
assert(binary && isAbsolute(binary));
const home = mkdtempSync('/tmp/cw-');
const work = mkdtempSync('/tmp/cw-work-');
const dir = join(home, 'chat-workspaces');
const socketPath = join(home, 'app-server-control', 'app-server-control.sock');
// Two pairs share an organization ID but have different users. Another
// organization is accessible from the same user as the original login.
const extra = {
  studio: { account: 'business', user: 'studio-user' },
  office: { account: 'company', user: 'office-user' },
  east: { account: 'region', user: verifyFast ? 'east-user' : 'fixture-user' },
  west: { account: 'company', user: 'west-user' },
};
const names = Object.keys(extra);
const accounts = ['personal', 'business', ...names];
const accountId = name => extra[name]?.account ?? name;
const plan = a => a === 'personal' ? 'plus' : 'business';
const generation = Object.fromEntries(accounts.map(a => [a, 0]));
const refreshing = new Set();
let releaseRefresh;
const allRefreshing = new Promise(resolve => { releaseRefresh = resolve; });
const expiry = Math.floor(Date.now() / 1000) + 86400;
const token = (a, n, user = extra[a]?.user ?? 'fixture-user') => [
  { alg: 'none', typ: 'JWT' },
  { email: 'local@example.invalid', exp: expiry, jti: a + '-' + n, 'https://api.openai.com/auth': {
    chatgpt_user_id: user, chatgpt_account_id: accountId(a), chatgpt_plan_type: plan(a),
  } },
].map(v => Buffer.from(JSON.stringify(v)).toString('base64url')).join('.') + '.c2ln';
function login(path, a, n, user) {
  mkdirSync(path, { recursive: true });
  const jwt = token(a, n, user);
  writeFileSync(join(path, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt', last_refresh: new Date().toISOString(),
    tokens: { account_id: accountId(a), access_token: jwt, id_token: jwt,
      login_owner_id: a + '-login-' + n, refresh_token: a + '-' + n },
  }));
}
login(home, 'personal', 'owner');
const globalLogin = readFileSync(join(home, 'auth.json'), 'utf8');
for (const a of accounts) login(join(dir, a), a, 0);
const settings = join(home, 'chat-workspaces.json');
const setup = { enabled: true, default: 'personal', personal: 'personal', business: 'business' };
const saveSetup = enabled => writeFileSync(settings, JSON.stringify({ ...setup, enabled }));
saveSetup(true);

const history = new Map();
const usageReads = [];
let delayUsage = 0;
let slowProfile;
let holdUsage;
const usage = {
  personal: [1, 94], business: [49, 9], studio: [0, 2, 'wrong-user'],
  office: [3, 100], east: [18, 21], west: [0, 1, 'blocked'],
};
let fail, held, rejectBusiness, badRefresh = false;
const send = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};
function event(res, value) {
  res.write('event: ' + value.type + '\ndata: ' + JSON.stringify(value) + '\n\n');
}
function finish(res, id) {
  event(res, { type: 'response.output_item.done', item: {
    type: 'message', id: 'msg-' + id, role: 'assistant',
    content: [{ type: 'output_text', text: 'Done ' + id }],
  } });
  event(res, { type: 'response.completed', response: {
    id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  } });
  res.end();
}
// Opaque PATs have no JWT claims or refresh grant. Only whoami can identify them.
const pats = new Map();
const pat = (name, version = 1) => 'at-fixture-' + name + '-' + version;
function savePat(folder, name, version = 1) {
  mkdirSync(folder, { recursive: true });
  pats.set(pat(name, version), name);
  writeFileSync(join(folder, 'auth.json'), JSON.stringify({ personal_access_token: pat(name, version) }));
}
let patFault, membershipReads = 0, identityReads = 0;
const relayRequests = [];
const backend = createServer(async (req, res) => {
  try {
    const path = req.url.split('?')[0];
    const bearer = req.headers.authorization?.replace(/^Bearer /, '');
    const patName = pats.get(bearer);
    const a = patName ?? accounts.find(name => bearer === token(name, generation[name]))
      ?? (bearer === token('personal', 'owner') ? 'personal' : undefined);
    if (path.endsWith('/remote/control/server/enroll')) {
      relayRequests.push([a, req.headers['chatgpt-account-id']]);
      return send(res, 403, { error: 'fixture ends at enrollment' });
    }
    if (path.endsWith('/v1/user-auth-credential/whoami')) {
      assert.equal(req.method, 'GET');
      identityReads++;
      if (!patName || (a === 'studio' && patFault === 'revoked')) return send(res, 401, {});
      const fault = a === 'studio' ? patFault : undefined;
      return send(res, 200, {
        chatgpt_account_id: fault === 'account' ? 'other' : accountId(a),
        chatgpt_user_id: fault === 'user' ? 'other' : extra[a]?.user ?? 'fixture-user',
        chatgpt_plan_type: fault === 'plan' ? 'plus' : a === 'personal' ? 'plus' : 'team',
        chatgpt_account_is_fedramp: fault === 'restricted',
      });
    }
    if (path.endsWith('/wham/usage') || path.endsWith('/api/codex/usage')) {
      if (!a) return send(res, 401, {});
      assert.equal(req.method, 'GET');
      assert.equal(req.headers['chatgpt-account-id'], accountId(a));
      assert.equal(req.headers['x-openai-codex-luna-reserve'], undefined);
      usageReads.push(a);
      if (delayUsage && (!slowProfile || a === slowProfile)) await sleep(delayUsage);
      if (holdUsage) await holdUsage;
      const [primary, secondary, fault] = usage[a];
      if (fault === 'unavailable') return send(res, 503, {});
      const window = (used_percent, limit_window_seconds) => ({
        used_percent, limit_window_seconds, reset_after_seconds: 3600, reset_at: expiry,
      });
      return send(res, 200, {
        user_id: fault === 'wrong-user' ? 'different' : extra[a]?.user ?? 'fixture-user',
        account_id: fault === 'wrong-account' ? 'other' : accountId(a),
        plan_type: plan(a),
        rate_limit: {
          allowed: fault !== 'blocked', limit_reached: fault === 'reached',
          primary_window: window(primary, 18000), secondary_window: window(secondary, 604800),
        },
      });
    }
    if (path.endsWith('/wham/accounts/check')) {
      membershipReads++;
      const memberships = extra[a] ? [accountId(a)] : ['personal', 'business'];
      return send(res, 200, { accounts: memberships.filter(id => rejectBusiness !== 'missing' || id !== 'business').map(id => ({
        id, structure: id === 'personal' ? 'personal' : 'workspace', plan_type: id === 'business' && rejectBusiness === 'plan' ? 'plus' : plan(id),
        workspace_backend_origin: 'https://chatgpt.com', account_routing_override: 'NO_CONSTRAINT',
        can_access_with_session: id !== 'business' || rejectBusiness !== 'denied',
      })) });
    }
    if (path.endsWith('/wham/settings/user') || path.endsWith('/wham/config/bundle')) return send(res, 200, {});
    if (path.endsWith('/ps/plugins/installed')) return send(res, 200, { plugins: [] });
    if (path.endsWith('/models')) return send(res, 200, { models: [] });
    assert(!path.endsWith('switch-workspace-token'), 'global exchange called');
    if (path !== '/oauth/token' && path !== '/v1/responses') return send(res, 404, {});
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (path === '/oauth/token') {
      const target = accounts.find(id => body.refresh_token === id + '-' + generation[id]);
      assert(target, 'rotated or global grant reused');
      if (badRefresh) {
        assert.equal(target, badRefresh);
        return send(res, 200, { access_token: token('business', 'incorrect'), refresh_token: 'bad-refresh' });
      }
      if (extra[target] && generation[target] === 0) {
        // A single shared Business lock would deadlock here. Hold each first
        // rotation until all four independent profiles have reached the issuer.
        assert(!refreshing.has(target), 'concurrent refresh reused the same grant');
        refreshing.add(target);
        if (refreshing.size === names.length) releaseRefresh();
        await allRefreshing;
      }
      const next = ++generation[target];
      return send(res, 200, { access_token: token(target, next), refresh_token: target + '-' + next });
    }
    const label = [...JSON.stringify(body.input).matchAll(/PIN_TEST_([A-Z]+)/g)].at(-1)?.[1];
    assert(label, 'unexpected inference');
    assert(accounts.includes(a), 'unexpected inference credential');
    assert.equal(req.headers['chatgpt-account-id'], accountId(a), 'workspace header and login diverged');
    if (verifyFast) {
      const now = Date.now();
      const active = now >= Date.parse('2026-12-01T00:00:00+08:00') && now < Date.parse('2027-01-01T00:00:00+08:00');
      const fast = active && a !== 'personal' && label !== 'OFF';
      assert.equal(body.service_tier ?? null, fast ? 'priority' : null, label + ' request tier');
      assert.equal(req.headers['x-codex-routing-hint'], 'model=mock-model' + (fast ? ';tier=priority' : ''), label + ' routing');
    }
    const attempts = history.get(label) ?? [];
    if (attempts.length && label !== 'SHELL') assert.deepEqual(body.input, attempts[0].input, 'original model context changed');
    attempts.push({ account: a, input: body.input });
    history.set(label, attempts);
    console.log(label, attempts.length, a);
    const expected = patName ? pat(a, label === 'PATREPLACE' && attempts.length === 2 ? 2 : 1)
      : label === 'PATMOVE' && a === 'personal' ? token('personal', 'owner') : token(a, generation[a]);
    assert.equal(req.headers.authorization, 'Bearer ' + expected, 'unexpected credential');
    if (label === 'PATREPLACE' && attempts.length === 1) {
      return send(res, 401, { error: { code: 'invalid_token', message: 'revoked fixture' } });
    }
    if (['WAIT', 'MOVE', 'STOP', 'ACCOUNTMOVE', 'PATMOVE', 'PATBACK', 'PAIRWAIT', 'NATIVEAUTO', 'PLUSFALLBACK'].includes(label) && attempts.length === 1) {
      res.setHeader('x-codex-active-limit', 'codex');
      return send(res, 429, { error: { type: 'usage_limit_reached', plan_type: plan(a),
        resets_at: Math.floor(Date.now() / 1000) + 18000 } });
    }
    if ((label.startsWith('REFRESH') && generation[a] === 0)
        || (label === 'ROTATE' && generation.business === 0)
        || (label === 'WRONGUSER' && a === 'studio')
        || (label === 'MISMATCH' && a === 'personal'))
      return send(res, 401, { error: { code: 'token_expired', message: 'expired fixture' } });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    event(res, { type: 'response.created', response: { id: label } });
    if (label === 'SHELL' && attempts.length === 1) {
      event(res, { type: 'response.output_item.done', item: {
        type: 'function_call', call_id: 'shell-call', name: 'exec_command',
        arguments: JSON.stringify({ workdir: work, shell: '/bin/sh', login: false, yield_time_ms: 60000,
          cmd: 'echo $$ > started; i=0; while [ ! -e release ]; do i=$((i+1)); [ $i -lt 450 ] || exit 1; sleep 0.1; done; echo survived-$$' }),
      } });
      event(res, { type: 'response.completed', response: { id: 'shell-before-switch' } });
      res.end();
      return;
    }
    if (label === 'LIVE') {
      assert(!held, 'restarted an in-flight request');
      held = res;
      return;
    }
    finish(res, label);
  } catch (error) {
    fail = error;
    if (!res.headersSent) send(res, 500, {});
    else res.end();
  }
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + backend.address().port;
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
  // Hosted Linux runners block sandbox namespaces. The only tool invocation
  // is the fixed shell loop from the fixture above, in a disposable directory.
  process.platform === 'linux' ? 'sandbox_mode = "danger-full-access"' : 'sandbox_mode = "workspace-write"',
  'cli_auth_credentials_store = "file"',
  'chatgpt_base_url = "' + base + '/backend-api"', 'suppress_unstable_features_warning = true',
  '[features]', 'seamless_workspace_switch = true', 'auto_resume_usage_limits = true',
  'enable_request_compression = false', 'shell_snapshot = false', 'apps = false', 'tool_suggest = false', 'recommended_plugins = false',
  '[analytics]', 'enabled = false', '[model_providers.fixture]', verifyFast ? 'name = "OpenAI"' : 'name = "Fixture"',
  'base_url = "' + base + '/v1"', 'wire_api = "responses"', 'requires_openai_auth = true',
  'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0',
].join('\n'));
const env = { HOME: home, CODEX_HOME: home, PATH: process.env.PATH, TMPDIR: '/tmp',
  CODEX_AUTHAPI_BASE_URL: base, SHELL: '/bin/sh', RUST_LOG: 'warn', NO_COLOR: '1', CODEX_REFRESH_TOKEN_URL_OVERRIDE: base + '/oauth/token' };
let child, ws, diagnostics = '', sequence = 0;
const messages = [];
const relay = net.createServer(client => {
  const upstream = net.connect(socketPath);
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.pipe(upstream).pipe(client);
});
await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve));
async function until(fn, label) {
  for (let n = 0; n < 1000; n++) {
    if (fail) throw fail;
    if (child?.exitCode != null) throw new Error('daemon exited');
    const value = fn();
    if (value) return value;
    await sleep(20);
  }
  throw new Error('Timed out waiting for ' + label);
}
async function call(method, params) {
  const id = ++sequence;
  ws.send(JSON.stringify({ method, id, params }));
  const reply = await until(() => messages.find(m => m.id === id && !m.method), method);
  if (reply.error) throw new Error(method + ' ' + reply.error.message);
  return reply.result;
}
async function boot() {
  child = spawn(binary, ['app-server', '--listen', 'unix://'], { cwd: work, env, stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', data => { diagnostics = (diagnostics + data).slice(-3500); });
  await until(() => existsSync(socketPath), 'control socket');
  ws = new WebSocket('ws://127.0.0.1:' + relay.address().port + '/rpc');
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.method === 'turn/completed') console.log(m.params.turn.status, m.params.turn.error ?? '');
    messages.push(m);
  };
  ws.onerror = () => { fail = new Error('RPC connection failed'); };
  await until(() => ws.readyState === WebSocket.OPEN, 'control connection');
  await call('initialize', { clientInfo: { name: 'fixture-desktop', version: '1.0' }, capabilities: { experimentalApi: true } });
  ws.send(JSON.stringify({ method: 'initialized' }));
}
async function stop() {
  ws?.close();
  if (child && child.exitCode === null && !child.signalCode) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    const daemon = child;
    daemon.kill('SIGTERM');
    const deadline = setTimeout(() => daemon.kill('SIGKILL'), 3000);
    await exited;
    clearTimeout(deadline);
  }
  rmSync(socketPath, { force: true });
}
async function create(workspace) {
  const result = await call('thread/start', { cwd: work, model: 'mock-model',
    environments: [{ environmentId: 'local', cwd: work }], config: workspace ? { chat_workspace: workspace } : {} });
  return result.thread.id;
}
const select = (threadId, workspace) => call('thread/workspace', { threadId, workspace });
const appServer = async (...args) => (await promisify(execFile)(binary, ['app-server', ...args],
  { cwd: work, env, timeout: 20000 })).stdout.trim();
const cli = (...args) => appServer('workspace', ...args);
async function turn(threadId, label) {
  const { turn } = await call('turn/start', { threadId, input: [{ type: 'text', text: 'PIN_TEST_' + label }] });
  return { threadId, turnId: turn.id };
}
const paused = (t, text = 'automatically resume this turn') => until(() => messages.some(m =>
  m.method === 'warning' && m.params.threadId === t.threadId && m.params.message.includes(text)), text);
async function done(t, status = 'completed') {
  const m = await until(() => messages.find(m => m.method === 'turn/completed' &&
    m.params.threadId === t.threadId && m.params.turn.id === t.turnId), 'original turn completion');
  assert.equal(m.params.turn.status, status);
}
const route = label => history.get(label).map(r => r.account);
try {
  await boot();
  const p = await create();
  const b = await create('business');
  const move = await create('personal');
  const wait = await turn(p, 'WAIT');
  await paused(wait);
  const moving = await turn(move, 'MOVE');
  await paused(moving);
  const live = await turn(b, 'LIVE');
  await until(() => held, 'live Business stream');
  assert.deepEqual(await select(p), { workspace: 'personal', changed: false });
  assert.equal(await cli(b), 'business');
  assert.deepEqual((await appServer('workspaces')).split('\n'), ['personal', 'business']);
  await assert.rejects(create('studio'), /profile|workspace/i);
  const pair = JSON.parse(await appServer('workspaces', '--setup'));
  assert.deepEqual(pair, { ...setup, enabled: false, owner: 'fixture-user' });
  const preview = JSON.parse(await appServer('workspaces', '--setup', ...names));
  assert.deepEqual(preview, { ...setup, enabled: false, owner: 'fixture-user',
    additional_business: names.map(name => ({ name, ...extra[name] })) });
  assert.deepEqual(JSON.parse(readFileSync(settings)), setup, 'preview modified the active setup');
  Object.assign(setup, preview, { enabled: true });
  saveSetup(true);
  assert.deepEqual((await appServer('workspaces')).split('\n'), accounts);
  const chats = {};
  for (const name of names) chats[name] = await create(name);
  await Promise.all(names.map(async name => {
    const label = 'REFRESH' + name.toUpperCase();
    await done(await turn(chats[name], label));
    assert(route(label).every(value => value === name));
    assert.equal(generation[name], 1);
    const data = JSON.parse(readFileSync(join(dir, name, 'auth.json')));
    assert.equal(data.tokens.refresh_token, name + '-1');
  }));
  assert.equal(generation.personal, 0);
  assert.equal(generation.business, 0);
  assert.deepEqual(route('WAIT'), ['personal']);
  assert.deepEqual(route('MOVE'), ['personal']);
  assert(!held.destroyed);
  console.log('PASS four additional Business logins refreshed concurrently beside two waits and a live stream');

  const moved = await turn(chats.office, 'ACCOUNTMOVE');
  await paused(moved);
  await assert.rejects(select(chats.office, '../west'), /profile|workspace/i);
  assert.equal(await cli(chats.office, 'west'), 'west');
  await done(moved);
  assert.deepEqual(route('ACCOUNTMOVE'), ['office', 'west']);
  assert.equal((await select(chats.west)).workspace, 'west');
  assert.deepEqual(route('WAIT'), ['personal']);
  assert.deepEqual(route('MOVE'), ['personal']);
  console.log('PASS a quota-paused chat moved between two logins in the same workspace with unchanged input');

  const studioLogin = join(dir, 'studio', 'auth.json');
  const originalStudio = readFileSync(studioLogin, 'utf8');
  badRefresh = 'studio';
  const mismatch = await turn(chats.studio, 'WRONGUSER');
  await paused(mismatch, 'Chat paused');
  badRefresh = false;
  assert.equal(readFileSync(studioLogin, 'utf8'), originalStudio);
  await done(await turn(chats.east, 'UNAFFECTED'));
  await select(chats.studio, 'business');
  await done(mismatch);
  assert.equal(route('WRONGUSER').at(-1), 'business');
  assert(!held.destroyed);
  console.log('PASS same workspace with the wrong user rejected before persistence and explicit recovery');
  for (rejectBusiness of ['missing', 'denied', 'plan']) {
    await assert.rejects(select(move, 'business'), /workspace/i);
    assert.equal((await select(move)).workspace, 'personal');
  }
  rejectBusiness = undefined;
  login(join(dir, 'business'), 'business', 0, 'wrong-user');
  await assert.rejects(select(move, 'business'), /workspace/i);
  login(join(dir, 'business'), 'business', 0);
  assert.equal((await select(move)).workspace, 'personal');
  assert.deepEqual(route('MOVE'), ['personal']);
  assert.equal(await cli(move, 'business'), 'business');
  await done(moving);
  assert.deepEqual(route('MOVE'), ['personal', 'business']);
  assert.deepEqual(route('WAIT'), ['personal']);
  assert(!held.destroyed);
  finish(held, 'LIVE');
  await done(live);
  assert.deepEqual(route('LIVE'), ['business']);
  console.log('PASS two independent waits, failed moves, CLI selection and an uninterrupted stream');

  if (verifyFast) {
    writeFileSync(join(home, 'disable-business-fast'), '');
    await done(await turn(b, 'OFF'));
    rmSync(join(home, 'disable-business-fast'));
    await done(await turn(b, 'ON'));
    await select(b, 'personal');
    await done(await turn(b, 'STANDARD'));
    await select(b, 'business');
    assert.deepEqual(route('STANDARD'), ['personal']);
    console.log('PASS per-attempt Fast routing, live opt-out and return to Personal');
  }

  const shell = await turn(await create(), 'SHELL');
  const pid = await until(() => existsSync(join(work, 'started')) &&
    readFileSync(join(work, 'started'), 'utf8').trim(), 'running shell');
  await select(shell.threadId, 'business');
  writeFileSync(join(work, 'release'), '');
  await done(shell);
  assert.deepEqual(route('SHELL'), ['personal', 'business']);
  assert(JSON.stringify(history.get('SHELL')[1].input).includes('survived-' + pid));
  console.log('PASS original shell PID and output survived a move in its own chat');

  const stopped = await turn(await create(), 'STOP');
  await paused(stopped);
  await call('turn/interrupt', stopped);
  await done(stopped, 'interrupted');
  await select(stopped.threadId, 'business');
  await done(await turn(b, 'ROTATE'));
  assert.equal(generation.business, 1);
  assert.deepEqual(route('STOP'), ['personal']);
  assert.deepEqual(route('WAIT'), ['personal']);
  await call('turn/retryUsageLimit', wait);
  await done(wait);
  assert.deepEqual(route('WAIT'), ['personal', 'personal']);
  console.log('PASS workspace-only refresh, manual Stop, and original Personal wait');

  const before = readFileSync(join(dir, 'personal/auth.json'), 'utf8');
  badRefresh = 'personal';
  const bad = await turn(await create(), 'MISMATCH');
  await paused(bad, 'Chat paused');
  assert.equal(readFileSync(join(dir, 'personal/auth.json'), 'utf8'), before);
  await done(await turn(b, 'HEALTHY'));
  await select(bad.threadId, 'business');
  await done(bad);
  assert.equal(route('MISMATCH').at(-1), 'business');
  assert.equal(generation.personal, 0);
  assert.equal(readFileSync(join(home, 'auth.json'), 'utf8'), globalLogin);
  console.log('PASS wrong-workspace rotation rejected before persistence, unaffected Business, explicit recovery');

  badRefresh = false;
  assert.equal(usageReads.length, 0, 'selection is off by default');
  assert.equal(await appServer('workspaces','--prepare'), 'false');
  assert.equal(usageReads.length, 0, 'disabled preparation must not query other profiles');
  const automatic = JSON.parse(await appServer('workspaces', '--auto-select', '--setup', ...names));
  assert.deepEqual(automatic.auto_select, accounts);
  setup.auto_select = accounts;
  saveSetup(true);
  const chosen = await create();
  assert.equal(await cli(chosen), 'east');
  assert.deepEqual([...usageReads].sort(), [...accounts].sort());
  await done(await turn(chosen, 'AUTOMATIC'));
  assert.deepEqual(route('AUTOMATIC'), ['east']);
  const explicit = await create('personal');
  assert.equal(await cli(explicit), 'personal');
  assert.equal(usageReads.length, accounts.length);
  console.log('PASS lower peak usage wins, rejected and exhausted profiles skipped, explicit choice bypasses usage');

  usage.personal = [1, 1];
  usage.office = [4, 30];
  usage.business = [3, 30];
  usage.east = [30, 3];
  usage.west = [0, 0, 'wrong-account'];
  setup.auto_select = ['office', 'east', 'business', 'west'];
  saveSetup(true);
  usageReads.length = 0;
  const tied = await create();
  assert.equal(await cli(tied), 'east');
  assert.deepEqual([...usageReads].sort(), [...setup.auto_select].sort());
  assert.equal(await cli(chosen), 'east');
  usage.east = [0, 0, 'unavailable'];
  usage.business = [0, 0, 'reached'];
  usage.office = [100, 0];
  await assert.rejects(create(), /verified available quota/i);
  assert.equal((await select(tied)).workspace, 'east');
  console.log('PASS allowlist, second window, deterministic order and no fallback when all candidates fail');
  usageReads.length = 0;

  const fork = await call('thread/fork', { threadId: move, cwd: work, excludeTurns: true });
  assert.equal((await select(fork.thread.id)).workspace, 'business');
  await select(fork.thread.id, 'personal');
  assert.equal((await select(move)).workspace, 'business');
  await stop();
  await boot();
  await call('thread/resume', { threadId: move, excludeTurns: true });
  assert.equal((await select(move)).workspace, 'business');
  await done(await turn(move, 'RESTORED'));
  assert.deepEqual(route('RESTORED'), ['business']);
  await call('thread/resume', { threadId: chats.office, excludeTurns: true });
  assert.equal(await cli(chats.office), 'west');
  await done(await turn(chats.office, 'MULTIRESTORED'));
  assert.deepEqual(route('MULTIRESTORED'), ['west']);
  await call('thread/resume', { threadId: chosen, excludeTurns: true });
  assert.equal(await cli(chosen), 'east');
  assert.equal(usageReads.length, 0, 'resumes and forks must never shop for a new identity');
  console.log('PASS fork, manual and automatic assignments survive changed limits and daemon restart');
  await stop();
  saveSetup(false);
  await boot();
  await assert.rejects(call('thread/resume', { threadId: move, excludeTurns: true }), /disabled|workspace/i);
  await assert.rejects(create('business'), /disabled|workspace/i);
  assert.equal(readFileSync(join(home, 'auth.json'), 'utf8'), globalLogin);
  console.log('PASS disabled feature rejects explicit or previously pinned routing');
  // Exercise the same private-home workflow offered to the user. Preseed
  // synthetic grants so no live browser or account is involved.
  await stop();
  const trialHome = join(home, '.codex-chat-trial');
  mkdirSync(trialHome, { mode: 0o700 });
  writeFileSync(join(trialHome, '.personal-chat-trial'), '');
  writeFileSync(join(trialHome, 'config.toml'), readFileSync(join(home, 'config.toml')));
  login(trialHome, 'personal', 'trialowner');
  for (const a of accounts) login(join(trialHome, 'chat-workspaces', a), a, generation[a]);
  const beforeTrial = history.size;
  const helper = fileURLToPath(new URL('../../scripts/personal-chat-trial.py', import.meta.url));
  const result = await promisify(execFile)('python3', [helper, binary, ...names],
    { cwd: work, env, timeout: 75000 });
  assert.match(result.stdout, /Lowest-usage eligible profile for a new chat is personal/);
  assert.equal(history.size, beforeTrial);
  assert.equal(readFileSync(join(home, 'auth.json'), 'utf8'), globalLogin);
  console.log('PASS isolated local trial using only ephemeral chats and no model prompt');

  // The existing OAuth owner is the first profile. No copy of its grant
  // exists under chat-workspaces, even during quota and authentication waits.
  savePat(join(dir, 'studio'), 'studio');
  savePat(join(dir, 'office'), 'office');
  const mixed = JSON.parse(await appServer('workspaces', '--auto-select', '--setup', 'studio', 'office'));
  assert.deepEqual(mixed.auto_select, ['personal', 'business', 'studio', 'office']);
  assert(!JSON.stringify(mixed).includes('at-fixture'));
  const previewOwner = (...aliases) => appServer('workspaces', '--current-owner', '--auto-select', '--setup', ...aliases);
  const current = JSON.parse(await previewOwner('studio', 'office'));
  assert.deepEqual(current.auto_select, ['personal', 'studio', 'office']);
  assert.equal(current.owner_profile, 'personal');
  assert.equal(current.enabled, false);
  assert.equal(current.business, undefined);
  assert(!JSON.stringify(current).includes('at-fixture'));
  writeFileSync(settings, JSON.stringify({ ...current, enabled: true }));
  usage.personal = [40, 55];
  usage.studio = [1, 2];
  usage.office = [60, 10];
  await boot();
  const patChat = await create();
  assert.equal(await cli(patChat), 'studio');
  const toPat = await create('personal');
  const pending = await turn(toPat, 'PATMOVE');
  await paused(pending);
  const pinned = join(dir, 'threads', toPat + '.json');
  const unchanged = readFileSync(pinned, 'utf8');
  for (patFault of ['user', 'account', 'plan', 'restricted', 'revoked']) {
    await assert.rejects(select(toPat, 'studio'), /workspace|credential|token/i);
    assert.equal(readFileSync(pinned, 'utf8'), unchanged);
    assert.equal((await select(toPat)).workspace, 'personal');
    assert.deepEqual(route('PATMOVE'), ['personal']);
  }
  assert.equal(await cli(await create()), 'personal', 'revoked token should be ineligible');
  patFault = undefined;
  rejectBusiness = 'denied';
  await assert.rejects(select(toPat, 'studio'), /workspace/i);
  rejectBusiness = undefined;
  await select(toPat, 'studio');
  await done(pending);
  assert.deepEqual(route('PATMOVE'), ['personal', 'studio']);
  assert(!readFileSync(pinned, 'utf8').includes('at-fixture'));
  const replace = await turn(patChat, 'PATREPLACE');
  await paused(replace, 'Chat paused');
  assert.equal((await select(patChat, 'studio')).changed, false);
  await done(await turn(await create('office'), 'PATHEALTHY'));
  assert.deepEqual(route('PATREPLACE'), ['studio']);
  savePat(join(dir, 'studio'), 'studio', 2);
  assert.equal((await select(patChat, 'studio')).changed, true);
  await done(replace);
  assert.deepEqual(route('PATREPLACE'), ['studio', 'studio']);
  assert.equal(readFileSync(join(home, 'auth.json'), 'utf8'), globalLogin);
  await stop();
  console.log('PASS verified token selection, denied destinations, original quota turn and same-profile token replacement');

  // Existing managed Business login and a different token user in that very
  // same workspace. Exercise the actual stdin login instead of seeding a file.
  login(home, 'business', generation.business);
  const managedOwner = readFileSync(join(home, 'auth.json'), 'utf8');
  const studioHome = join(dir, 'studio');
  rmSync(join(studioHome, 'auth.json'));
  await new Promise((resolve, reject) => {
    const loginProcess = spawn(binary, ['-c', 'cli_auth_credentials_store="file"', 'login', '--with-access-token'],
      { cwd: work, env: { ...env, CODEX_HOME: studioHome }, stdio: ['pipe', 'ignore', 'inherit'] });
    loginProcess.once('error', reject);
    loginProcess.once('close', code => code === 0 ? resolve() : reject(new Error('PAT login failed')));
    loginProcess.stdin.end(pat('studio') + '\n');
  });
  const sameOrg = JSON.parse(await previewOwner('studio'));
  assert.deepEqual(sameOrg.auto_select, ['business', 'studio']);
  assert.equal(sameOrg.additional_business[0].account, sameOrg.business);
  assert.notEqual(sameOrg.additional_business[0].user, sameOrg.owner);
  assert(!JSON.stringify(sameOrg).includes('at-fixture'));
  writeFileSync(settings, JSON.stringify({ ...sameOrg, enabled: true }));
  usage.business = [5, 10];
  await boot();
  const ownerChat = await create('business');
  const colleague = await create();
  assert.equal(await cli(colleague), 'studio');
  await done(await turn(ownerChat, 'MANAGEDOWNER'));
  await done(await turn(colleague, 'TOKENUSER'));
  assert.deepEqual(route('MANAGEDOWNER'), ['business']);
  assert.deepEqual(route('TOKENUSER'), ['studio']);
  assert.equal((await select(ownerChat, 'studio')).changed, true);
  assert.equal((await select(colleague, 'business')).changed, true);
  await done(await turn(ownerChat, 'MOVEDTOTOKEN'));
  await done(await turn(colleague, 'MOVEDTOOWNER'));
  assert.deepEqual(route('MOVEDTOTOKEN'), ['studio']);
  assert.deepEqual(route('MOVEDTOOWNER'), ['business']);
  await stop();
  assert.equal(readFileSync(join(home, 'auth.json'), 'utf8'), managedOwner);
  console.log('PASS existing Business OAuth owner plus same-organization PAT login via stdin, both switch directions');

  // Exercise the opt-in native settings separately so the uncached validation tests above remain strict.
  const nativeSettings = join(dir, 'Native settings.json');
  const warmSettings = { auto_failover: true, verification_cache_seconds: 120, usage_cache_seconds: 12 };
  writeFileSync(nativeSettings, JSON.stringify(warmSettings));
  await boot();
  const pins = () => readdirSync(join(dir,'threads')).sort();
  const beforeWarm = pins();
  usageReads.length = 0;
  assert.equal(await appServer('workspaces','--prepare'), 'true');
  assert.deepEqual(pins(), beforeWarm);
  assert.deepEqual(usageReads.slice().sort(), ['business','studio']);
  const warmIdentity = identityReads, warmMembership = membershipReads;
  const nativeAuto = await create();
  assert.equal(usageReads.length, 2, 'prepared Auto should not reread quota');
  assert.equal(identityReads, warmIdentity);
  assert.equal(membershipReads, warmMembership);
  console.log('PASS prepare has no pin and skips duplicate membership, token and quota checks');
  assert.equal((await select(nativeAuto)).workspace, 'studio');
  const nativeMode = join(dir, 'Auto assignments', nativeAuto + '.json');
  const identities = [{name:'business', account:sameOrg.business, user:sameOrg.owner}, ...sameOrg.additional_business.map(({name,account,user})=>({name,account,user}))];
  const fingerprint = createHash('sha256').update(JSON.stringify([sameOrg.owner,sameOrg.owner_profile,identities,sameOrg.auto_select])).digest('hex');
  assert.deepEqual(JSON.parse(readFileSync(nativeMode)),{thread:nativeAuto,binding:fingerprint,current:'studio'});
  const checkCount = membershipReads, patCount = identityReads;
  const manual = await create('studio');
  await select(manual,'business');
  await select(manual,'studio');
  assert.equal(identityReads,patCount,'same PAT metadata should be warm');
  assert.equal(membershipReads,checkCount,'same credentials and config should reuse verified routing');
  const pausedAuto = await turn(nativeAuto,'NATIVEAUTO');
  await paused(pausedAuto);
  usage.studio = [100,2,'blocked'];
  await done(pausedAuto);
  assert(usageReads.filter(a => a === 'business').length >= 2, 'failover must check the destination live');
  assert.deepEqual(route('NATIVEAUTO'),['studio','business']);
  assert.equal((await select(manual)).workspace,'studio','a manually pinned sibling must stay put');
  assert.equal(JSON.parse(readFileSync(nativeMode)).current,'business');
  await select(nativeAuto,'business');
  assert(!existsSync(nativeMode),'explicitly selecting the active profile pins the chat');
  savePat(studioHome,'studio',3);
  patFault='user';
  await assert.rejects(create('studio'),/workspace|credential|token/i);
  assert(identityReads>patCount,'changed credential must be verified again');
  patFault=undefined;
  savePat(studioHome,'studio');
  usage.studio=[1,2];
  await stop();

  // Race the draft request with a real send. The winner is never cached.
  writeFileSync(nativeSettings, JSON.stringify({...warmSettings, auto_failover:false, usage_cache_seconds:2}));
  await boot();
  usageReads.length=0;
  delayUsage=300;
  const warming = call('account/chatProfiles/prepare', {});
  await until(() => usageReads.length === 2, 'draft usage checks');
  const overlapping = await create();
  assert((await warming).prepared);
  assert.equal((await select(overlapping)).workspace,'studio');
  assert.deepEqual(usageReads.slice().sort(), ['business','studio']);
  delayUsage=0;
  writeFileSync(settings, JSON.stringify({...sameOrg, enabled:true, auto_select:['business']}));
  assert.equal((await select(await create())).workspace,'business','allowlist changes apply while cached');
  writeFileSync(settings, JSON.stringify({...sameOrg, enabled:true}));
  await sleep(2100);
  usage.studio=[0,0,'wrong-user'];
  usageReads.length=0;
  assert.equal((await select(await create())).workspace,'business');
  assert.deepEqual(usageReads.slice().sort(), ['business','studio']);
  usage.studio=[1,2];
  assert.equal((await select(await create())).workspace,'studio');
  assert.equal(usageReads.length,3,'failed identity must be retried');
  savePat(studioHome,'studio',4);
  usage.studio=[99,99];
  assert.equal((await select(await create())).workspace,'business','changed bearer must miss cached quota');
  assert.equal(usageReads.length,4);
  savePat(studioHome,'studio',5);
  usage.studio=[100,2,'blocked'];
  assert.equal((await select(await create())).workspace,'business');
  assert.equal((await select(await create())).workspace,'business');
  assert.equal(usageReads.filter(a => a==='studio').length,4,'verified denial should be reused');
  savePat(studioHome,'studio',6);
  usage.studio=[1,2,'unavailable'];
  assert.equal((await select(await create())).workspace,'business');
  usage.studio=[1,2];
  assert.equal((await select(await create())).workspace,'studio','failed quota lookup must not be cached');
  console.log('PASS verified exhaustion is cached, transient backend failure is retried');
  savePat(studioHome,'studio');
  usage.studio=[1,2];
  await stop();
  console.log('PASS simultaneous send, live allowlist, expiry, invalid usage and credential replacement');
  // Refresh a long-lived snapshot before expiry, then use it without another read.
  writeFileSync(nativeSettings, JSON.stringify({...warmSettings, auto_failover:false, usage_cache_seconds:60}));
  await boot();
  usage.business=[20,2];
  usage.studio=[1,2];
  usageReads.length=0;
  assert.equal(await appServer('workspaces','--prepare'),'true');
  assert.equal((await select(await create())).workspace,'studio');
  assert.equal(usageReads.length,2);
  let releaseUsage;
  holdUsage = new Promise(resolve => { releaseUsage = resolve; });
  const refresh = call('account/chatProfiles/prepare', {});
  try {
    await until(() => usageReads.length === 4, 'periodic refresh started');
    const duringRefresh = await create();
    assert.equal((await select(duringRefresh)).workspace,'studio','a valid reading stays available during refresh');
    usage.studio=[100,2,'blocked'];
  } finally {
    holdUsage = undefined;
    releaseUsage();
  }
  assert((await refresh).prepared);
  assert.equal((await select(await create())).workspace,'business');
  assert.equal(usageReads.length,4);
  usage.studio=[1,2];
  await stop();
  console.log('PASS periodic preparation observes a new denial and reuses the refreshed quota on send');
  // A stalled profile must not hold up a verified foreground choice or replace the winner when it eventually responds.
  await boot();
  usageReads.length = 0;
  slowProfile = 'studio';
  delayUsage = 5000;
  try {
    const before = Date.now();
    const quick = await create();
    assert(Date.now() - before < 4000, 'start waited for the slow profile');
    assert.deepEqual(usageReads.slice().sort(), ['business', 'studio']);
    assert.equal((await select(quick)).workspace, 'business');
    await sleep(5100);
    assert.equal((await select(quick)).workspace, 'business');
  } finally {
    slowProfile = undefined;
    delayUsage = 0;
    await stop();
  }
  console.log('PASS foreground Auto skips a stalled candidate and preserves its verified winner');
  // A separate Plus session can authenticate remote control without changing the model owner.
  writeFileSync(nativeSettings, JSON.stringify({remote_control_plus:'personal'}));
  login(join(dir,'personal'),'personal',generation.personal);
  await boot();
  const relayOwner = await create('business');
  assert.equal(await cli(relayOwner),'business');
  await call('remoteControl/enable',{}).catch(()=>{});
  await until(()=>relayRequests.length>0,'Plus relay authorization');
  assert.deepEqual(relayRequests.at(-1),['personal','personal']);
  assert.equal(await cli(relayOwner),'business');
  assert.equal(readFileSync(join(home,'auth.json'),'utf8'),managedOwner);
  await stop();
  const validCount=relayRequests.length;
  login(join(dir,'personal'),'personal',generation.personal,'another-user');
  await boot();
  await assert.rejects(call('remoteControl/enable',{}));
  assert.equal(relayRequests.length,validCount,'wrong owner must never reach enrollment');
  await stop();
  login(join(dir,'personal'),'personal',generation.personal);
  console.log('PASS isolated Plus relay request, rejected mismatched user and unchanged Business login');
  rmSync(nativeSettings);
  console.log('PASS scoped warm checks, bearer replacement, native same-turn failover, manual pin and unchanged sibling');

  // Keep existing Business pins and only move the paused turn onto Plus.
  const fallback = JSON.parse(await previewOwner('personal', 'studio'));
  assert.deepEqual(fallback, { ...sameOrg, personal: 'personal' });
  writeFileSync(settings, JSON.stringify({ ...fallback, enabled: true }));
  await boot();
  await call('thread/resume', { threadId: colleague, excludeTurns: true });
  const exhausted = await turn(colleague, 'PLUSFALLBACK');
  await paused(exhausted);
  login(join(dir, 'personal'), 'personal', generation.personal, 'another-user');
  await assert.rejects(previewOwner('personal', 'studio'));
  await assert.rejects(select(colleague, 'personal'));
  assert.equal(await cli(colleague), 'business');
  login(join(dir, 'personal'), 'personal', generation.personal);
  assert.equal(await cli(colleague, 'personal'), 'personal');
  await done(exhausted);
  assert.deepEqual(route('PLUSFALLBACK'), ['business', 'personal']);
  await stop();
  await boot();
  await call('thread/resume', { threadId: colleague, excludeTurns: true });
  assert.equal(await cli(colleague), 'personal');
  assert.equal(await cli(colleague, 'business'), 'business');
  await done(await turn(colleague, 'BACKTOOWNER'));
  assert.deepEqual(route('BACKTOOWNER'), ['business']);
  await stop();
  assert.equal(readFileSync(join(home, 'auth.json'), 'utf8'), managedOwner);
  console.log('PASS Business owner to manual Plus on the original quota turn, restart, and return to owner');

  // One user's Plus login and Business token, alongside a different
  // token holder in the same organization. No exchange on the global login.
  login(home, 'personal', generation.personal);
  const plusGrant = readFileSync(join(home, 'auth.json'), 'utf8');
  savePat(join(dir, 'main-business'), 'business');
  const ownerPair = JSON.parse(await previewOwner('main-business', 'studio'));
  assert.equal(ownerPair.owner_profile, 'personal');
  assert.equal(ownerPair.additional_business[0].user, ownerPair.owner);
  assert.notEqual(ownerPair.additional_business[0].user, ownerPair.additional_business[1].user);
  assert.equal(ownerPair.additional_business[0].account, ownerPair.additional_business[1].account);
  writeFileSync(settings, JSON.stringify({ ...ownerPair, enabled: true }));
  await boot();
  const plusChat = await create('personal');
  const sameUserBusiness = await create('main-business');
  const otherUserBusiness = await create('studio');
  const plusWait = await turn(plusChat, 'PAIRWAIT');
  await paused(plusWait);
  await done(await turn(sameUserBusiness, 'PAIRBUSINESS'));
  await done(await turn(otherUserBusiness, 'PAIRCOLLEAGUE'));
  assert.deepEqual(route('PAIRWAIT'), ['personal']);
  assert.deepEqual(route('PAIRBUSINESS'), ['business']);
  assert.deepEqual(route('PAIRCOLLEAGUE'), ['studio']);
  assert.equal((await select(plusChat, 'main-business')).changed, true);
  await done(plusWait);
  assert.deepEqual(route('PAIRWAIT'), ['personal', 'business']);
  await select(plusChat, 'personal');
  await done(await turn(plusChat, 'PAIRRETURN'));
  assert.deepEqual(route('PAIRRETURN'), ['personal']);
  assert.equal(await cli(sameUserBusiness), 'main-business');
  assert.equal(await cli(otherUserBusiness), 'studio');
  assert.equal(readFileSync(join(home, 'auth.json'), 'utf8'), plusGrant);
  await stop();
  console.log('PASS Plus owner and same-user Business token, isolated same-org peer and original quota turn');

  // Only PAT files, including two memberships in the same organization.
  savePat(home, 'business');
  const single = JSON.parse(await previewOwner());
  assert.deepEqual(single.auto_select, ['business']);
  const only = JSON.parse(await previewOwner('studio', 'office'));
  assert.deepEqual(only.auto_select, ['business', 'studio', 'office']);
  assert.equal(only.owner_profile, 'business');
  assert.equal(only.personal, undefined);
  assert.equal(only.additional_business[0].account, only.business);
  assert.notEqual(only.additional_business[0].user, only.owner);
  writeFileSync(settings, JSON.stringify({ ...only, enabled: true }));
  usage.business = [5, 10];
  await boot();
  assert.deepEqual((await appServer('workspaces')).split('\n'), only.auto_select);
  const primary = await create('business');
  const pendingBack = await turn(primary, 'PATBACK');
  await paused(pendingBack);
  const second = await create();
  assert.equal(await cli(second), 'studio');
  await done(await turn(second, 'PATSECOND'));
  await select(primary, 'studio');
  await done(pendingBack);
  assert.deepEqual(route('PATBACK'), ['business', 'studio']);
  await stop();
  await boot();
  await call('thread/resume', { threadId: primary, excludeTurns: true });
  assert.equal(await cli(primary), 'studio');
  await done(await turn(primary, 'PATRESTORE'));
  assert.deepEqual(route('PATRESTORE'), ['studio']);
  await stop();
  console.log('PASS PAT-only daemon, same organization with two users and saved chat identity after restart');
  if (fail) throw fail;
} catch (error) {
  console.error(error, diagnostics);
  if (history.get('SHELL')?.length > 1) {
    console.error(history.get('SHELL')[1].input.filter(i => i.call_id === 'shell-call'));
  }
  throw error;
} finally {
  await stop();
  relay.close();
  backend.closeAllConnections();
  backend.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
}
