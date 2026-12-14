// Exercise real key handling, thread attachment and terminal history with a loopback provider.
// Usage: node tui/tests/personal_turns.mjs /absolute/path/to/codex [visible|append]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const binary = process.argv[2];
const mode = process.argv[3] ?? 'visible';
assert(path.isAbsolute(binary) && ['visible', 'append'].includes(mode));
const home = mkdtempSync(path.join(tmpdir(), 'codex-turns-'));
const socket = 'codex-turns-' + process.pid;
const tmux = (...args) => execFileSync('tmux', ['-L', socket, '-f', '/dev/null', ...args], { encoding: 'utf8' });
const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
const requests = [];
let release;
const gate = new Promise(resolve => { release = resolve; });
const server = http.createServer(async (req, res) => {
  if (!req.url.endsWith('/responses')) { res.writeHead(404).end(); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  const { input } = JSON.parse(body);
  const title = input.some(item => item.role === 'user' &&
    item.content?.some(part => part.text?.startsWith('Generate a concise, single-line task title')));
  if (!title) requests.push(JSON.stringify(input));
  const number = requests.length;
  if (!title && number === 1) {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({error: {type: 'usage_limit_reached', plan_type: 'plus',
      resets_at: Math.floor(Date.now() / 1000) + 3600}}));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const emit = event => res.write('data: ' + JSON.stringify(event) + '\n\n');
  const id = title ? 'title' : 'test-' + number;
  emit({type: 'response.created', response: {id}});
  if (!title && number === 2) await gate;
  const text = title ? 'Personal turn test' : 'response-marker-' + number;
  emit({type: 'response.output_item.done', item: {id, type: 'message', role: 'assistant',
    phase: 'final_answer', content: [{type: 'output_text', text}]}});
  emit({type: 'response.completed', response: {id, usage}});
  res.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
writeFileSync(path.join(home, 'config.toml'), `
model = "gpt-5.4"
model_provider = "local_test"
suppress_unstable_features_warning = true
[model_providers.local_test]
name = "Loopback"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
[tui]
fullscreen_transcript = false
screen_reader_detection_done = true
[features]
auto_resume_usage_limits = true
instant_interrupt = true
[analytics]
enabled = false
[projects.${JSON.stringify(home)}]
trust_level = "trusted"
`);
writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'local-dummy' }));
execFileSync('git', ['init', '-q', home]);
let pane;
const screen = () => tmux('capture-pane', '-p', '-t', pane);
const wait = async (label, predicate) => {
  for (let i = 0; i < 200; ++i) {
    if (predicate(screen())) return;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + label + '\n' + screen());
};
const see = str => wait(str, s => s.includes(str));
const key = async key => { tmux('send-keys', '-t', pane, key); await delay(180); };
const submit = async (text, submitKey = 'Enter') => {
  tmux('send-keys', '-t', pane, '-l', text);
  await delay(300);
  await key(submitKey);
};
const returnToSource = async () => {
  await see('Fork created');
  const sourceId = screen().match(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/)?.[0];
  assert(sourceId, 'missing fork source ID in ' + screen());
  await submit('/resume ' + sourceId);
  await see('source-prompt-marker');
};
try {
  pane = tmux('new-session', '-d', '-P', '-F', '#{pane_id}', '-x', '112', '-y', '36',
    '-s', socket, '--', 'env', 'CODEX_HOME=' + home, 'CODEX_SCROLLBACK_REFLOW=' + mode,
    'OPENAI_API_KEY=local-dummy', 'TERM_PROGRAM=Apple_Terminal', binary, '--no-daemon',
    '--no-alt-screen', '-C', home, 'source-prompt-marker').trim();
  await see('Paused');
  await submit('/fork');
  await returnToSource();
  await see('Paused');
  assert.equal(requests.length, 1);
  await submit('steer-marker');
  await wait('resumed request', s => requests.length === 2 && s.includes('Working') && !s.includes('Paused'));
  assert(requests[1].includes('steer-marker'));
  await submit('follow-up-marker', 'Tab');
  await see('Queued follow-up');
  await submit('/fork');
  await returnToSource();
  await see('follow-up-marker');
  release();
  await see('response-marker-3');
  assert.equal(requests.length, 3);
  assert(requests[2].includes('follow-up-marker'));
  await submit('/fork');
  await see('Where should the forked conversation run?');
  await key('Escape');
  // A startup tip can mention /fork even after Escape has cleared the input.
  await wait('cleared composer', s => {
    const composer = s.split('\n').findLast(line => line.trimStart().startsWith('›'));
    return composer?.trim() === '› Ask Codex to do anything' &&
      !s.includes('Where should the forked conversation run?');
  });
  await submit('/side side-prompt-marker');
  await see('response-marker-4');
  await key('Right');
  await see('Subagents');
  await key('Up');
  await key('Enter');
  await see('response-marker-3');
  assert(!screen().includes('side-prompt-marker'));
  await key('Right');
  await see('Subagents');
  await key('Down');
  await key('Enter');
  await see('side-prompt-marker');
  await see('response-marker-4');
  console.log('PASS personal turn regressions in ' + mode + ' mode');
} finally {
  release();
  if (pane) tmux('kill-server');
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  rmSync(home, {recursive: true, force: true});
}
