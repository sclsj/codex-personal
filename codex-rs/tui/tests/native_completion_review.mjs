// Local-only checks that missing final deltas and corrected authoritative text reach native history in full.
// Usage: node tui/tests/native_completion_review.mjs /absolute/codex [visible|append] [missing|changed|long|changed-long] [width] [height]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const binary = process.argv[2];
const mode = process.argv[3] ?? 'visible';
const scenario = process.argv[4] ?? 'missing';
const width = process.argv[5] ?? '80';
const height = process.argv[6] ?? '24';
assert(binary && path.isAbsolute(binary));
assert(['visible', 'append'].includes(mode));
assert(['missing', 'changed', 'long', 'changed-long'].includes(scenario));
const changed = scenario.startsWith('changed');
const long = scenario.endsWith('long');
const home = mkdtempSync(path.join(tmpdir(), 'codex-native-completion-'));
const session = `codex-native-completion-${process.pid}`;
const tmux = (...args) => execFileSync('tmux', ['-L', session, '-f', '/dev/null', ...args], { encoding: 'utf8' });
const marker = 'streaming-prefix-sentinel';
const prefix = `streaming-prefix-sentinel: ${changed ? 'Obsolete preliminary result.' : 'Kept introductory result.'}\n`;
const source = `streaming-prefix-sentinel: ${changed ? 'Corrected authoritative result.' : 'Kept introductory result.'}\n\nAdditional paragraph one. missing-paragraph-one-sentinel\n\nAdditional paragraph two. missing-paragraph-two-sentinel\n\nAdditional paragraph three. missing-paragraph-three-sentinel\n\nAuthoritative ending. work were changed.`;
const suffix = '';
const longParagraphs = long ? Array.from({ length: 21 }, (_, offset) => `Additional authoritative paragraph ${offset + 4}. missing-paragraph-${offset + 4}-sentinel`).join('\n\n') : '';
const completedSource = longParagraphs ? source.replace('Authoritative ending.', `${longParagraphs}\n\nAuthoritative ending.`) : source;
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
      event({ type: 'response.output_item.done', item: { type: 'message', id: 'title', role: 'assistant', content: [{ type: 'output_text', text: 'Authoritative completion local probe' }] } });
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
      send(prefix);
      await gate;
      send(suffix);
      await delay(1000);
      writeFileSync(path.join(home, 'before-completion-history.txt'), capture(true));
      await delay(1500);
      writeFileSync(path.join(home, 'before-completion-output-size.txt'), String(readFileSync(path.join(home, 'terminal-output.bin')).length));
      event({ type: 'response.output_item.done', output_index: 0, item: { id: 'table-prose', type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: completedSource }] } });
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
name = "Local completion review"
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
  pane = tmux('new-session', '-d', '-P', '-F', '#{pane_id}', '-x', width, '-y', height, '-s', session, '--', 'env', '-u', 'NO_COLOR', `CODEX_HOME=${home}`, `CODEX_SCROLLBACK_REFLOW=${mode}`, 'NO_PROXY=127.0.0.1,localhost', 'no_proxy=127.0.0.1,localhost', 'RUST_LOG=info,codex_tui=trace,codex_api=trace', 'OPENAI_API_KEY=local-dummy', 'TERM_PROGRAM=Apple_Terminal', '/bin/sh', '-c', 'printf "shell-prefix-sentinel\\n"; i=0; while test "$i" -lt 30; do printf "prior-terminal-history %s\\n" "$i"; i=$((i+1)); done; exec "$@"', '--', binary, '--no-daemon', '--no-alt-screen', '-C', home, 'Run the local authoritative completion review.').trim();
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
  const copies = full.match(/streaming-prefix-sentinel/g)?.length ?? 0;
  const result = { binary, scenario, mode, width, height, copies, requestCount: requests.length };
  writeFileSync(path.join(home, 'results.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  assert.equal(copies, 1, 'the authoritative introductory paragraph was duplicated or omitted');
  for (const suffixMarker of ['missing-paragraph-one-sentinel', 'missing-paragraph-two-sentinel', 'missing-paragraph-three-sentinel', 'Authoritative ending.']) assert.equal(full.split(suffixMarker).length - 1, 1, `${suffixMarker} was omitted or duplicated`);
  if (changed) { assert(full.includes('Corrected authoritative result.')); assert(!full.includes('Obsolete preliminary result.')); }
  if (long) for (let index = 4; index <= 24; index += 1) assert.equal(full.split(`missing-paragraph-${index}-sentinel`).length - 1, 1, `authoritative paragraph ${index} was omitted or duplicated`);
  assert(full.includes('shell-prefix-sentinel'), 'shell history was erased');
  assert.equal(requests.length, 2, 'unexpected model requests');
} finally {
  release();
  if (pane) writeFileSync(path.join(home, 'last-visible.txt'), capture(false));
  if (pane) tmux('kill-session', '-t', session);
  await new Promise(resolve => server.close(resolve));
}
