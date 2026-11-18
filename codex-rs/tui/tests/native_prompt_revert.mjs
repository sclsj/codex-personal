// Local-only regression: reverting a later prompt must preserve the first response in native history once, retain one revert marker, and restore the editable prompt. No account or shared server is used; test homes and captures are retained.
// Usage: node tui/tests/native_prompt_revert.mjs /absolute/codex [visible|append]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const binary = process.argv[2];
const mode = process.argv[3] ?? 'visible';
assert(binary && path.isAbsolute(binary), 'provide an absolute CLI path');
assert(['visible', 'append'].includes(mode));
const home = mkdtempSync(path.join(tmpdir(), 'codex-prompt-revert-'));
const session = `codex-prompt-revert-${process.pid}`;
const tmux = (...args) => execFileSync('tmux', args, { encoding: 'utf8' });
const prefix = 'streaming-prefix-sentinel: Split the bundled rubric reasons into specific choices. Existing weights and scores are unchanged; all 324 question records are verified.\n\n[Open the comment review](</tmp/Specific rubric and comment review/Lab 5 comment review.html>)\n\nIt opens with **10 feedback cases to review**, showing student answers and editable suggestions. **Eight removed redundant comments** remain available for reference.\n\n';
const suffix = 'Grades remain unpublished; the technical group remains deferred. review-complete-sentinel';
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
      event({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'local-command', name: 'exec_command', arguments: JSON.stringify({ cmd: `printf '%s\\n' '{"local_context_links_checked":149,"current_status_copies_match":true,"pending_feedback_cases":10,"removed_unique_comments":8,"all_scores_unchanged":true,"published":false}'`, login: false, yield_time_ms: 1000, max_output_tokens: 100 }) } });
    } else if (requests.length === 2) {
      event({ type: 'response.output_item.added', item: { id: 'streamed-prose', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] } });
      event({ type: 'response.output_text.delta', delta: prefix });
      await gate;
      event({ type: 'response.output_text.delta', delta: suffix });
      event({ type: 'response.output_item.done', output_index: 0, item: { id: 'streamed-prose', type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: prose }] } });
    } else if (requests.length === 3) {
      event({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'later-command', name: 'exec_command', arguments: JSON.stringify({ cmd: `i=0; while test "$i" -lt 20; do printf 'later-tool-output-sentinel %s\\n' "$i"; i=$((i+1)); done`, login: false, yield_time_ms: 1000, max_output_tokens: 1000 }) } });
    } else {
      event({ type: 'response.output_item.done', item: { id: 'later-final', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'later-turn-complete-sentinel' }] } });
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
  pane = tmux('new-session', '-d', '-P', '-F', '#{pane_id}', '-x', '80', '-y', '24', '-s', session, '--', 'env', '-u', 'NO_COLOR', `CODEX_HOME=${home}`, `CODEX_SCROLLBACK_REFLOW=${mode}`, 'NO_PROXY=127.0.0.1,localhost', 'no_proxy=127.0.0.1,localhost', 'RUST_LOG=info,codex_api=trace', 'OPENAI_API_KEY=local-dummy', 'TERM_PROGRAM=Apple_Terminal', '/bin/sh', '-c', 'printf "shell-prefix-sentinel\\n"; i=0; while test "$i" -lt 30; do printf "prior-terminal-history %s\\n" "$i"; i=$((i+1)); done; exec "$@"', '--', binary, '--no-daemon', '--no-alt-screen', '-C', home, 'Run the local stream review.').trim();
  await waitFor('streaming-prefix-sentinel');
  await delay(500);
  writeFileSync(path.join(home, 'prefix-visible.txt'), capture(false));
  release();
  await waitFor('Grades remain unpublished');
  await delay(500);
  writeFileSync(path.join(home, 'before-later-turn.txt'), capture(true));
  tmux('send-keys', '-t', pane, '-l', 'Make a later local tool call.');
  await delay(250);
  tmux('send-keys', '-t', pane, 'Enter');
  await waitFor('later-turn-complete-sentinel');
  await delay(400);
  const beforeRevert = capture(true);
  writeFileSync(path.join(home, 'before-revert.txt'), beforeRevert);
  assert.equal(beforeRevert.match(/streaming-prefix-sentinel/g)?.length ?? 0, 1, 'the completed first response must appear once before revert');
  tmux('send-keys', '-t', pane, 'Escape');
  await delay(150);
  tmux('send-keys', '-t', pane, 'Escape');
  await delay(400);
  writeFileSync(path.join(home, 'revert-preview.txt'), capture(false));
  tmux('send-keys', '-t', pane, 'Enter');
  await waitFor('Conversation reverted to this point');
  await delay(400);
  writeFileSync(path.join(home, 'final-visible.txt'), capture(false));
  const full = capture(true);
  writeFileSync(path.join(home, 'final-history.txt'), full);
  const copies = full.match(/streaming-prefix-sentinel/g)?.length ?? 0;
  assert.equal(full.match(/Conversation reverted to this point/g)?.length ?? 0, 1, 'revert marker must be emitted exactly once');
  assert(capture(false).includes('› Make a later local tool call.'), 'the selected prompt must remain editable in the composer');
  writeFileSync(path.join(home, 'requests.json'), JSON.stringify(requests, null, 2));
  writeFileSync(path.join(home, 'results.json'), JSON.stringify({ mode, copies, requestCount: requests.length }, null, 2));
  console.log(JSON.stringify({ mode, copies, requestCount: requests.length }));
  assert.equal(copies, 1, 'reverting a later prompt duplicated an already-emitted response in native history');
  assert(full.includes('shell-prefix-sentinel'), 'shell history was erased');
  assert.equal(requests.length, 4, 'unexpected model requests');
} finally {
  release();
  if (pane) writeFileSync(path.join(home, 'last-visible.txt'), capture(false));
  if (pane) tmux('kill-session', '-t', session);
  await new Promise(resolve => server.close(resolve));
}
