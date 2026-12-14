// Local-only regression probes for streamed prose, native scrollback, and popup redraws. No account or shared server is used; test homes and captures are retained.
// Usage: node tui/tests/native_scrollback_review.mjs /absolute/codex [steady|resize|reconcile|resize-reconcile|popup] [visible|append]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const binary = process.argv[2];
const scenario = process.argv[3] ?? 'steady';
const mode = process.argv[4] ?? 'visible';
assert(binary && path.isAbsolute(binary), 'provide an absolute CLI path');
assert(['steady', 'resize', 'reconcile', 'resize-reconcile', 'popup'].includes(scenario));
assert(['visible', 'append'].includes(mode));
const home = mkdtempSync(path.join(tmpdir(), 'codex-native-review-'));
const session = `codex-native-review-${process.pid}`;
const tmux = (...args) => execFileSync('tmux', args, { encoding: 'utf8' });
const prefix = 'streaming-prefix-sentinel: That error shows the connection closed, but it does not identify whether the phone locked or Wi-Fi dropped. The retry completed and passed the integrity check, so that archive is good. The heartbeat is intended to keep the wireless session alive';
const suffix = '; I will check the behavior and add reconnect/resume support so a dropped connection will not force a fresh download.';
const prose = prefix + suffix;
const usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0, input_tokens_details: null, output_tokens_details: null };
let release;
const gate = new Promise(resolve => { release = resolve; });
const requests = [];
const server = http.createServer((request, response) => {
  let body = '';
  request.on('data', chunk => { body += chunk; });
  request.on('end', async () => {
    if (!request.url.endsWith('/responses')) {
      response.writeHead(404);
      response.end();
      return;
    }
    const parsed = JSON.parse(body);
    const titleRequest = parsed.input?.some(item => item.role === 'user' && item.content?.some(part => part.type === 'input_text' && part.text.startsWith('Generate a concise, single-line task title')));
    if (titleRequest) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const events = [{ type: 'response.output_item.done', item: { type: 'message', id: 'title', role: 'assistant', content: [{ type: 'output_text', text: 'Review native scrollback' }] } }, { type: 'response.completed', response: { id: 'title-response', usage } }];
      response.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
      return;
    }
    requests.push(parsed);
    writeFileSync(path.join(home, 'requests.json'), JSON.stringify(requests, null, 2));
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.flushHeaders();
    const event = data => response.write(`data: ${JSON.stringify(data)}\n\n`);
    const id = `native-review-${requests.length}`;
    event({ type: 'response.created', response: { id } });
    if (requests.length === 1) {
      event({ type: 'response.output_item.added', item: { id: 'streamed-prose', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] } });
      event({ type: 'response.output_text.delta', delta: prefix + (scenario.includes('reconcile') ? '\n' : '') });
      await gate;
      if (!scenario.includes('reconcile')) event({ type: 'response.output_text.delta', delta: suffix });
      event({ type: 'response.output_item.done', output_index: 0, item: { id: 'streamed-prose', type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: prose }] } });
      event({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'local-command', name: 'exec_command', arguments: JSON.stringify({ cmd: 'printf local-tool-result', login: false, yield_time_ms: 1000, max_output_tokens: 100 }) } });
    } else {
      event({ type: 'response.output_item.done', item: { id: 'final', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'review-complete-sentinel' }] } });
    }
    event({ type: 'response.completed', response: { id, usage } });
    response.end();
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
writeFileSync(path.join(home, 'config.toml'), `
model = "gpt-5.4"
log_dir = ${JSON.stringify(home)}
model_provider = "local_review"
suppress_unstable_features_warning = true
[model_providers.local_review]
name = "Local native review"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
[tui]
terminal_resize_reflow_max_rows = 0
fullscreen_transcript = false
screen_reader_detection_done = true
status_line = ["model-name", "context-used"]
[analytics]
enabled = false
[projects.${JSON.stringify(home)}]
trust_level = "trusted"
`);
writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'local-dummy' }));
const capture = full => tmux('capture-pane', '-p', ...(full ? ['-S', '-10000'] : []), '-t', pane);
const selection = screen => screen.split('\n').find(line => /\u001b\[[\d;]*7[\d;]*m/.test(line) && line.includes('›'))?.replace(/\u001b\[[\d;]*m/g, '').trim();
const waitFor = async marker => {
  for (let i = 0; i < 100; i += 1) {
    const screen = capture(false);
    if (screen.includes(marker)) return screen;
    await delay(100);
  }
  throw new Error(`timeout waiting for ${marker}:\n${capture(false)}`);
};
console.log(`Retained test state: ${home}`);
let pane;
try {
  // Exercise actual terminal colors instead of inheriting the automation runner's NO_COLOR setting through the tmux server.
  pane = tmux('new-session', '-d', '-P', '-F', '#{pane_id}', '-x', '120', '-y', '40', '-s', session, '--', 'env', '-u', 'NO_COLOR', `CODEX_HOME=${home}`, `CODEX_SCROLLBACK_REFLOW=${mode}`, 'NO_PROXY=127.0.0.1,localhost', 'no_proxy=127.0.0.1,localhost', 'RUST_LOG=info,codex_api=trace', 'OPENAI_API_KEY=local-dummy', 'TERM_PROGRAM=Apple_Terminal', '/bin/sh', '-c', 'printf "shell-prefix-sentinel\\n"; i=0; while test "$i" -lt 30; do printf "prior-terminal-history %s\\n" "$i"; i=$((i+1)); done; exec "$@"', '--', binary, '--no-daemon', '--no-alt-screen', '-C', home, 'Run the local stream review.').trim();
  await waitFor('streaming-prefix-sentinel');
  await delay(500);
  writeFileSync(path.join(home, 'prefix-visible.txt'), capture(false));
  if (scenario.startsWith('resize')) {
    let step = 0;
    for (const [width, height] of [[80, 24], [100, 30], [120, 40], [80, 24]]) {
      tmux('resize-window', '-t', pane, '-x', String(width), '-y', String(height));
      await delay(350);
      const history = capture(true);
      writeFileSync(path.join(home, `resize-${++step}-${width}x${height}.txt`), history);
      assert.equal(history.match(/streaming-prefix-sentinel/g)?.length ?? 0, 1,
        `streamed prefix missing or duplicated during resize ${step} to ${width}x${height}`);
      assert(history.includes('shell-prefix-sentinel'), 'shell history was erased during resize');
    }
  }
  release();
  await waitFor('review-complete-sentinel');
  await delay(500);
  writeFileSync(path.join(home, 'final-visible.txt'), capture(false));
  const full = capture(true);
  writeFileSync(path.join(home, 'final-history.txt'), full);
  const copies = full.match(/streaming-prefix-sentinel/g)?.length ?? 0;
  const popupChecks = [];
  if (scenario === 'popup') {
    for (const command of ['/model', '/config', '/tui', '/theme']) {
      tmux('send-keys', '-t', pane, '-l', command);
      await delay(250);
      tmux('send-keys', '-t', pane, 'Enter');
      await delay(500);
      for (const [width, height] of [[80, 24], [120, 40]]) {
        tmux('resize-window', '-t', pane, '-x', String(width), '-y', String(height));
        await delay(350);
      }
      const before = tmux('capture-pane', '-e', '-p', '-t', pane);
      tmux('send-keys', '-t', pane, 'Down');
      await delay(200);
      const down = tmux('capture-pane', '-e', '-p', '-t', pane);
      tmux('send-keys', '-t', pane, 'Up');
      await delay(200);
      const up = tmux('capture-pane', '-e', '-p', '-t', pane);
      writeFileSync(path.join(home, `${command.slice(1)}-popup-before.txt`), before);
      writeFileSync(path.join(home, `${command.slice(1)}-popup-down.txt`), down);
      writeFileSync(path.join(home, `${command.slice(1)}-popup-up.txt`), up);
      const selected = [before, down, up].map(selection);
      popupChecks.push({ command, selected });
      assert(selected.every(Boolean), `${command}: could not locate the highlighted selection`);
      assert.notEqual(selected[0], selected[1], `${command}: Down did not move the highlighted row after resizing`);
      assert.equal(selected[0], selected[2], `${command}: Up did not restore the highlighted row after resizing`);
      tmux('send-keys', '-t', pane, 'Escape');
      await delay(200);
    }
  }
  writeFileSync(path.join(home, 'requests.json'), JSON.stringify(requests, null, 2));
  writeFileSync(path.join(home, 'results.json'), JSON.stringify({ scenario, mode, copies, requestCount: requests.length, popupChecks }, null, 2));
  console.log(JSON.stringify({ scenario, mode, copies, requestCount: requests.length, popupChecks }));
  assert.equal(copies, 1, 'a partial streamed prefix was duplicated in native history');
  assert(full.includes('shell-prefix-sentinel'), 'shell history was erased');
  assert.equal(requests.length, 2, 'unexpected model requests');
} finally {
  release();
  if (pane) writeFileSync(path.join(home, 'last-visible.txt'), capture(false));
  if (pane) tmux('kill-session', '-t', session);
  await new Promise(resolve => server.close(resolve));
}
