// Local-only CLI regression check; no live account or shared daemon.
// Usage: node core/tests/long_exec_wait_smoke.mjs /absolute/package/bin/codex [--code-mode] [--quick]
// Retains the isolated Codex home and request/result evidence for inspection.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

const binary = process.argv[2];
assert(binary && path.isAbsolute(binary), 'provide an absolute packaged CLI path');
const codeMode = process.argv.includes('--code-mode');
const quick = process.argv.includes('--quick');
const home = mkdtempSync(path.join(tmpdir(), 'codex-long-exec-wait-'));
const args = {
  cmd: quick ? 'printf long-wait-complete' : 'sleep 31; printf long-wait-complete',
  login: false,
  yield_time_ms: 1_800_000,
  max_output_tokens: 100,
};
const requests = [];
let failure;
const server = http.createServer((request, response) => {
  let body = '';
  request.on('data', chunk => { body += chunk; });
  request.on('end', () => {
    try {
      const parsed = JSON.parse(body);
      requests.push(parsed);
      const id = `long-exec-${requests.length}`;
      let item;
      if (requests.length === 1) {
        const commandTool = parsed.tools.find(tool => tool.name === 'exec_command');
        const waitDescription = commandTool?.parameters?.properties?.yield_time_ms?.description;
        assert(waitDescription?.includes('1800000'), 'new wait ceiling is missing from exposed tool definitions');
        assert(waitDescription.includes('Defaults to 10000 ms'), 'ordinary command default changed');
        item = codeMode ? {
          type: 'custom_tool_call', call_id: 'long-command', name: 'exec',
          input: '// @exec: {"yield_time_ms": 1800000}\n' +
            `text(await tools.exec_command(${JSON.stringify(args)}));`,
        } : {
          type: 'function_call', call_id: 'long-command', name: 'exec_command',
          arguments: JSON.stringify(args),
        };
      } else {
        const result = parsed.input.find(entry =>
          entry.call_id === 'long-command' && entry.type.endsWith('_output'));
        assert(result, 'missing command result');
        const output = JSON.stringify(result.output);
        assert(output.includes('long-wait-complete'), 'command yielded before completion');
        assert(!output.includes('Process running with session ID'), 'initial wait was clamped');
        assert(!output.includes('Script running with cell ID'), 'outer wrapper yielded early');
        assert(!/"session_id"\s*:\s*\d/.test(output), 'unexpected live command session');
        assert.equal(requests.length, 2, 'unexpected polling/model round trip');
        item = {
          type: 'message', id: 'done', role: 'assistant',
          content: [{ type: 'output_text', text: 'Local long-wait test passed.' }],
        };
      }
      const events = [
        { type: 'response.created', response: { id } },
        { type: 'response.output_item.done', item },
        { type: 'response.completed', response: { id, usage: {
          input_tokens: 0, output_tokens: 0, total_tokens: 0,
          input_tokens_details: null, output_tokens_details: null,
        } } },
      ];
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
    } catch (error) {
      failure = error;
      response.writeHead(400);
      response.end('Local test assertion failed.');
    }
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
writeFileSync(path.join(home, 'config.toml'), `
model = "gpt-5.4"
model_provider = "local_wait_test"
suppress_unstable_features_warning = true
[model_providers.local_wait_test]
name = "Local wait test"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
[features]
code_mode = ${codeMode}
code_mode_host = true
code_mode_buffered_exec = false
[analytics]
enabled = false
`);
writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'local-dummy' }));
console.log(`Retained test state: ${home}`);
const started = Date.now();
const child = spawn(binary, [
  '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never',
  'exec', '--skip-git-repo-check', '--json', '-C', home,
  'Run the local mock command.',
], {
  env: { ...process.env, CODEX_HOME: home, OPENAI_API_KEY: 'local-dummy' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stdout = '';
let stderr = '';
child.stdout.on('data', chunk => { stdout += chunk; });
child.stderr.on('data', chunk => { stderr += chunk; });
const timeout = setTimeout(() => child.kill('SIGINT'), 90_000);
try {
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  writeFileSync(path.join(home, 'requests.json'), JSON.stringify(requests, null, 2));
  writeFileSync(path.join(home, 'stdout.jsonl'), stdout);
  writeFileSync(path.join(home, 'stderr.txt'), stderr);
  if (failure) throw failure;
  assert.equal(exitCode, 0, stderr);
  assert.equal(requests.length, 2, `expected exactly two local requests: ${stderr}`);
  if (!quick) assert(Date.now() - started >= 31_000, 'long command did not actually run');
  console.log(`PASS: ${codeMode ? 'code-mode wrapper' : 'direct exec'}; ${quick ? 'early completion' : '>30 second command'}; two local requests; ${((Date.now() - started) / 1000).toFixed(1)}s`);
} finally {
  clearTimeout(timeout);
  await new Promise(resolve => server.close(resolve));
}
