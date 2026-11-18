// Standalone local-only TUI regression check. No live account or shared server.
// Usage: node tui/tests/resize_smoke.mjs /absolute/path/to/codex [append|visible] [--long-draft]
// Captures and the dummy Codex home are retained for inspection.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const binary = process.argv[2];
assert(binary && path.isAbsolute(binary), 'provide the absolute candidate CLI path');
const mode = process.argv[3] ?? 'append';
assert(['append', 'visible'].includes(mode), 'unsupported test mode');
const testHome = mkdtempSync(path.join(tmpdir(), 'codex-append-resize-'));
const session = `codex-append-resize-${process.pid}`;
const tmux = (...args) => execFileSync('tmux', args, { encoding: 'utf8' });
const prose = 'transcript-sentinel: ' +
  'This is a local mock response used to verify that terminal resizing preserves the conversation. '.repeat(9);
let calls = 0;
const server = http.createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    calls += 1;
    const id = `resize-${calls}`;
    const events = [
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.done', item: {
        id: `message-${calls}`, type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: prose }],
      } },
      { type: 'response.completed', response: { id, usage: {
        input_tokens: 0, output_tokens: 0, total_tokens: 0,
        input_tokens_details: null, output_tokens_details: null,
      } } },
    ];
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
writeFileSync(path.join(testHome, 'config.toml'), `
model = "gpt-5.4"
model_provider = "local_resize"
suppress_unstable_features_warning = true
[model_providers.local_resize]
name = "Local resize mock"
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
[projects.${JSON.stringify(testHome)}]
trust_level = "trusted"
`);
writeFileSync(path.join(testHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'local-dummy' }));
const capture = pane => tmux('capture-pane', '-p', '-t', pane);
const waitFor = async (pane, marker) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const screen = capture(pane);
    if (screen.includes(marker)) return screen;
    await delay(200);
  }
  throw new Error(`timeout waiting for ${marker}:\n${capture(pane)}`);
};
console.log(`Retained test state: ${testHome}`);
let pane;
try {
  pane = tmux('new-session', '-d', '-P', '-F', '#{pane_id}', '-x', '120', '-y', '40',
    '-s', session, '--', 'env', '-u', 'NO_COLOR', `CODEX_HOME=${testHome}`, `CODEX_SCROLLBACK_REFLOW=${mode}`,
    'OPENAI_API_KEY=local-dummy', 'TERM_PROGRAM=Apple_Terminal',
    '/bin/sh', '-c', 'printf "shell-prefix-sentinel\\n"; exec "$@"', '--', binary,
    '--no-daemon', '--no-alt-screen', '-C', testHome, 'Reply with the local test response.').trim();
  await waitFor(pane, 'transcript-sentinel');
  await delay(600);
  const draft = 'unsent-draft-sentinel' +
    (process.argv.includes('--long-draft') ? ' draft words'.repeat(12) : '');
  tmux('send-keys', '-t', pane, '-l', draft);
  await waitFor(pane, 'unsent-draft-sentinel');
  const initialCalls = calls;
  const results = [];
  const failures = [];
  const check = (condition, message, name) => {
    if (!condition) failures.push(`${name}: ${message}`);
  };
  for (const [width, height] of [[120, 40], [80, 24], [364, 95], [56, 16],
    [80, 24], [120, 40], [80, 24], [364, 95]]) {
    tmux('resize-window', '-t', pane, '-x', String(width), '-y', String(height));
    await delay(1100);
    const screen = await waitFor(pane, 'unsent-draft-sentinel');
    const full = tmux('capture-pane', '-p', '-S', '-10000', '-t', pane);
    const name = `${results.length}-${width}x${height}`;
    writeFileSync(path.join(testHome, `${name}-visible.txt`), screen);
    writeFileSync(path.join(testHome, `${name}-history.txt`), full);
    const rows = screen.split('\n');
    const draftRow = rows.findIndex(row => row.includes('unsent-draft-sentinel'));
    const lastHistoryRow = rows.reduce((last, row, index) =>
      index < draftRow && row.trim() ? index : last, -1);
    const footerCount = rows.filter(row => /\d+% used/.test(row)).length;
    const historyFooterCount = full.split('\n').filter(row => /\d+% used/.test(row)).length;
    const result = { width, height, draftRow, lastHistoryRow, footerCount,
      historyFooterCount,
      blankGap: lastHistoryRow < 0 ? null : draftRow - lastHistoryRow - 1 };
    results.push(result);
    console.log(result);
    check((screen.match(/unsent-draft-sentinel/g) ?? []).length === 1, 'duplicate live composer', name);
    check(footerCount === 1, 'duplicate or missing footer', name);
    check(historyFooterCount === 1, 'orphaned footer in scrollback', name);
    check(full.includes('shell-prefix-sentinel'), 'shell history erased', name);
    check(full.includes('transcript-sentinel'), 'transcript history erased', name);
    if (mode === 'append' && height >= 40) {
      check(result.blankGap !== null && result.blankGap < 8, 'blank page on expansion', name);
    }
    if (mode === 'append') {
      check((full.match(/transcript-sentinel/g) ?? []).length === 1, 'transcript replayed on resize', name);
    }
  }
  check(calls === initialCalls, 'resizing unexpectedly called the model', 'model calls');
  writeFileSync(path.join(testHome, 'results.json'), JSON.stringify({ mode, calls, results, failures }, null, 2));
  assert.deepEqual(failures, [], 'terminal resize regressions');
  console.log(`PASS: ${mode}; ${results.length} sizes; no extra model requests`);
} finally {
  // Stop only this script's isolated process; keep all generated evidence.
  if (pane) tmux('kill-session', '-t', session);
  await new Promise(resolve => server.close(resolve));
}
