// Local-only native scrollback regression for an overflowing table followed by disposable prose; all fixtures are synthetic.
// Usage: node tui/tests/native_table_stream_review.mjs /absolute/codex [visible|append] [batch|lines|words|after-table] [width] [height]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const binary = process.argv[2];
const mode = process.argv[3] ?? 'visible';
const scenario = process.argv[4] ?? 'batch';
const width = process.argv[5] ?? '80';
const height = process.argv[6] ?? '24';
assert(binary && path.isAbsolute(binary));
assert(['visible', 'append'].includes(mode));
assert(['batch', 'lines', 'words', 'after-table'].includes(scenario));
const home = mkdtempSync(path.join(tmpdir(), 'codex-table-stream-'));
const session = `codex-table-stream-${process.pid}`;
const tmux = (...args) => execFileSync('tmux', args, { encoding: 'utf8' });
const source = "**Use these case-specific scales**, calculated from the example completed-case comparisons. Let **R = the original example score out of 100**, and cap every result at 100.\n\n| Case | Recommended scaled score | Resulting mean / SD | Comparison mean / SD |\n|---|---|---:|---:|\n| **1** | `MIN(100, 62.5 + 0.41 × R)` | 97.91 / 2.91 | 97.88 / 2.93 |\n| **2** | `MIN(100, R + 5.7)` | 97.83 / 2.88 | 97.86 / 2.85 |\n| **3** | `MIN(100, 84 + 0.18 × R)` | 98.25 / 1.77 | 98.23 / 1.80 |\n| **7** | `MIN(100, 30.3 + 0.80 × R)` | 96.90 / 4.14 | 96.93 / 4.14 |\n| **8** | `MIN(100, R + 5.5)` | 98.50 / 1.95 | 98.49 / 3.51 |\n\nThese closely match **both average and spread for Cases 1, 2, 3, and 7**, while preserving ordering below the ceiling. Medians and full-credit rates will still differ.\n\n**Case 8 is the exception:** this matches the peers’ mean and median, but their distribution has a longer lower tail. An order-preserving scale that keeps equal scores equal cannot reproduce both their mean and SD with your current scores.\n\n**For Case 1, replace the existing scaling.** Apply the formula to original scores once. If starting from already-scaled recorded scores, the equivalent is `MIN(100, 21.5 + 0.82 × current recorded score)`.\n\nFor remaining cases, wait for complete grading before calculating coefficients; the current comparison does not support a numerical scale yet.\n\n[Underlying statistics](</tmp/Native scrollback review/Rendering Investigation 2026-11-18/Scaling Statistics and Terminal Audit.html>). No records or active review work were changed.";
const marker = 'These closely match';
const compact = value => value.replace(/\s+/gu, '');
const countWrapped = (output, sentinel) => compact(output).split(compact(sentinel)).length - 1;
const proseParagraphs = source.split('\n\n').filter(paragraph => !paragraph.startsWith('|') && !paragraph.startsWith('[')).map(paragraph => paragraph.replace(/\*\*|`/g, ''));
const preservationSentinels = {
  introduction: proseParagraphs[0],
  table_header: 'Comparison mean / SD',
  table_row_1: '97.91 / 2.91',
  table_row_2: '97.83 / 2.88',
  table_row_3: '98.25 / 1.77',
  table_row_7: '96.90 / 4.14',
  table_row_8: '98.49 / 3.51',
  ...Object.fromEntries(proseParagraphs.slice(1).map((paragraph, index) => [`following_paragraph_${index + 1}`, paragraph])),
  ending: 'No records or active review work were changed.',
};
const split = source.indexOf(' still differ.');
const prefix = source.slice(0, split);
const suffix = source.slice(split);
const usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0, input_tokens_details: null, output_tokens_details: null };
let release;
const gate = new Promise(resolve => { release = resolve; });
const requests = [];
const server = http.createServer((request, response) => {
  let body = '';
  request.on('data', chunk => { body += chunk; });
  request.on('end', async () => {
    if (!request.url.endsWith('/responses')) { response.writeHead(404); response.end(); return; }
    const parsed = JSON.parse(body);
    const titleRequest = parsed.input?.some(item => item.role === 'user' && item.content?.some(part => part.type === 'input_text' && part.text.startsWith('Generate a concise, single-line task title')));
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.flushHeaders();
    const event = data => response.write(`data: ${JSON.stringify(data)}\n\n`);
    if (titleRequest) {
      event({ type: 'response.output_item.done', item: { type: 'message', id: 'title', role: 'assistant', content: [{ type: 'output_text', text: 'Table stream local probe' }] } });
      event({ type: 'response.completed', response: { id: 'title-response', usage } });
      response.end(); return;
    }
    requests.push(parsed);
    writeFileSync(path.join(home, 'requests.json'), JSON.stringify(requests, null, 2));
    const id = `table-stream-${requests.length}`;
    event({ type: 'response.created', response: { id } });
    if (requests.length === 1) {
      event({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'local-command', name: 'exec_command', arguments: JSON.stringify({ cmd: 'printf local-tool-result', login: false, yield_time_ms: 1000, max_output_tokens: 100 }) } });
    } else {
      event({ type: 'response.output_item.added', item: { id: 'table-prose', type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '' }] } });
      const send = delta => event({ type: 'response.output_text.delta', delta });
      if (scenario === 'lines') {
        for (const line of prefix.match(/.*\n|.+$/g)) { send(line); await delay(75); }
      } else if (scenario === 'words') {
        for (const words of prefix.match(/.{1,10}/gs)) { send(words); await delay(20); }
      } else if (scenario === 'after-table') {
        const boundary = prefix.indexOf(marker);
        send(prefix.slice(0, boundary));
        await delay(2500);
        send(prefix.slice(boundary));
      } else send(prefix);
      await gate;
      send(suffix);
      await delay(1000);
      writeFileSync(path.join(home, 'before-completion-history.txt'), capture(true));
      await delay(1500);
      writeFileSync(path.join(home, 'before-completion-output-size.txt'), String(readFileSync(path.join(home, 'terminal-output.bin')).length));
      event({ type: 'response.output_item.done', output_index: 0, item: { id: 'table-prose', type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: source }] } });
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
name = "Local table review"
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
let pane;
const capture = full => tmux('capture-pane', '-p', ...(full ? ['-S', '-10000'] : []), '-t', pane);
const waitFor = async marker => {
  for (let i = 0; i < 200; i += 1) { const screen = capture(true); if (screen.includes(marker)) return screen; await delay(100); }
  throw new Error(`timeout waiting for ${marker}:\n${capture(true)}`);
};
console.log(`Retained test state: ${home}`);
try {
  pane = tmux('new-session', '-d', '-P', '-F', '#{pane_id}', '-x', width, '-y', height, '-s', session, '--', 'env', '-u', 'NO_COLOR', `CODEX_HOME=${home}`, `CODEX_SCROLLBACK_REFLOW=${mode}`, 'NO_PROXY=127.0.0.1,localhost', 'no_proxy=127.0.0.1,localhost', 'RUST_LOG=info,codex_tui=trace,codex_api=trace', 'OPENAI_API_KEY=local-dummy', 'TERM_PROGRAM=Apple_Terminal', '/bin/sh', '-c', 'printf "shell-prefix-sentinel\\n"; i=0; while test "$i" -lt 30; do printf "prior-terminal-history %s\\n" "$i"; i=$((i+1)); done; exec "$@"', '--', binary, '--no-daemon', '--no-alt-screen', '-C', home, 'Run the local table stream review.').trim();
  tmux('pipe-pane', '-O', '-t', pane, `cat > ${path.join(home, 'terminal-output.bin')}`);
  await waitFor(marker);
  await delay(3000);
  writeFileSync(path.join(home, 'prefix-history.txt'), capture(true));
  writeFileSync(path.join(home, 'prefix-visible.txt'), capture(false));
  release();
  await waitFor('work were changed.');
  await delay(4000);
  const full = capture(true);
  writeFileSync(path.join(home, 'final-visible.txt'), capture(false));
  writeFileSync(path.join(home, 'final-history.txt'), full);
  const copies = countWrapped(full, marker);
  const preservationCounts = Object.fromEntries(Object.entries(preservationSentinels).map(([name, sentinel]) => [name, countWrapped(full, sentinel)]));
  const result = { binary, scenario, mode, width, height, copies, preservationCounts, requestCount: requests.length };
  writeFileSync(path.join(home, 'results.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  assert.equal(copies, 1, 'a partial paragraph after the table was duplicated in native history');
  for (const [name, count] of Object.entries(preservationCounts)) assert.equal(count, 1, `${name} was omitted, truncated, or repeated in native history`);
  assert(full.includes('shell-prefix-sentinel'), 'shell history was erased');
  assert.equal(requests.length, 2, 'unexpected model requests');
} finally {
  release();
  if (pane) writeFileSync(path.join(home, 'last-visible.txt'), capture(false));
  if (pane) tmux('kill-session', '-t', session);
  await new Promise(resolve => server.close(resolve));
}
