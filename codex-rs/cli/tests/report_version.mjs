// Run against the packaged CLI with a synthetic login and a pinned upstream catalog.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const [binary, installed, catalog] = process.argv.slice(2);
const astra = JSON.parse(readFileSync(catalog, 'utf8')).models.find(m => m.slug === 'gpt-6.3-astra');
assert(astra, 'pinned upstream catalog is missing Astra 6.3');
const home = mkdtempSync(join(tmpdir(), 'codex-version-'));
const env = { ...process.env, CODEX_HOME: home, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
for (const key of ['CODEX_API_KEY', 'OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL']) delete env[key];
const execute = promisify(execFile);
const run = async (...args) => {
  const result = execute(binary, args, {
    cwd: home, env, timeout: 45000, maxBuffer: 16 * 1024 * 1024,
  });
  // Non-interactive exec reads piped input in addition to the prompt argument.
  result.child.stdin.end();
  const { stdout } = await result;
  return stdout.trim();
};

const discovery = [];
const inference = [];
const server = createServer((req, res) => {
  req.resume();
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.endsWith('/models')) {
    const version = url.searchParams.get('client_version');
    discovery.push({ version, header: req.headers.version });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ models: version === installed ? [] : [astra] }));
  }
  if (url.pathname.endsWith('/responses')) {
    inference.push({ transport: 'http', version: req.headers.version, agent: req.headers['user-agent'] });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
    const events = [
      { type: 'response.created', response: { id: 'response-fixture' } },
      { type: 'response.output_item.done', item: { id: 'message-fixture', type: 'message',
        role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'VERSION_OK' }] } },
      { type: 'response.completed', response: { id: 'response-fixture', usage } },
    ];
    return res.end(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  }
  if (url.pathname.endsWith('/config/bundle')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end('{}');
  }
  res.writeHead(404).end();
});
server.on('upgrade', (req, socket) => {
  if (req.url.includes('/responses')) inference.push({ transport: 'ws', version: req.headers.version });
  // Force the supported HTTP fallback, checking both transports with a single request.
  socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const configure = version => writeFileSync(join(home, 'config.toml'), [
  'cli_auth_credentials_store = "file"',
  'chatgpt_base_url = "' + base + '/backend-api"',
  // The loopback server implements the provider API, without ChatGPT workspace routing.
  'openai_base_url = "' + base + '/v1"',
  ...(version ? ['openai_client_version = "' + version + '"'] : []),
  '[analytics]', 'enabled = false',
].join('\n'));
const checkCatalog = async (version, ...args) => {
  const before = discovery.length;
  const models = JSON.parse(await run('debug', 'models', ...args)).models;
  assert(discovery.length > before, 'version change must trigger fresh model discovery');
  assert.deepEqual(discovery.at(-1), { version, header: version });
  assert.equal(models.some(m => m.slug === astra.slug), version !== installed);
  const cache = JSON.parse(readFileSync(join(home, 'models_cache.json'), 'utf8'));
  assert.equal(cache.client_version, version);
};
try {
  writeFileSync(join(home, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { id_token: 'eyJhbGciOiJub25lIn0.e30.c2ln', access_token: 'synthetic-access',
      refresh_token: 'synthetic-refresh', account_id: 'synthetic-account' },
    last_refresh: new Date().toISOString(),
  }));
  configure();
  assert.equal(await run('--report-version', '0.177.4', '--version'), 'codex-cli ' + installed);
  for (const bad of ['0.177', 'v0.177.4', '0.177.4&x=1', '0.-1.0', '0.177.4.1', '0.177.04']) {
    await assert.rejects(run('--report-version', bad, 'debug', 'models', '--bundled'), /expected a release version/);
  }
  await assert.rejects(run('--report-version', '0.177.4', '--remote', 'ws://127.0.0.1:1'),
    /--report-version cannot change a remote server/);
  await checkCatalog(installed);
  configure('0.177.0');
  await checkCatalog('0.177.0');
  await checkCatalog('0.177.4', '--report-version', '0.177.4');
  assert.match(await run('--report-version', '0.177.4', 'exec', '--skip-git-repo-check',
    '--ephemeral', '-m', astra.slug, '-c', 'model_reasoning_effort="max"', 'version test'), /VERSION_OK/);
  assert(inference.some(r => r.transport === 'ws'), 'missing WebSocket handshake');
  assert(inference.some(r => r.transport === 'http'), 'missing Responses request');
  for (const request of inference) {
    assert.equal(request.version, '0.177.4');
    if (request.transport === 'http') assert(request.agent.includes('/' + installed), request.agent);
  }
  // The CLI override must not persist or silently change the installed version.
  await checkCatalog('0.177.0');
  configure();
  await checkCatalog(installed);
  console.log('PASS reported version, discovery, cache and Astra inference', { discovery, inference });
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  rmSync(home, { recursive: true, force: true });
}
