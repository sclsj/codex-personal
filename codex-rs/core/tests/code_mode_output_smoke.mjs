// Exercise the packaged host and inspect only what the next model request actually sees.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const binary = process.argv[2];
const run = promisify(execFile);
const cases = [
  { name: 'unset', budget: 10000 },
  { name: 'inherited', limit: 24000, budget: 24000 },
  { name: 'inherited on client', limit: 24000, budget: 24000, client: true },
  { name: 'Code Mode override', limit: 24000, override: 7000, budget: 7000 },
  { name: 'explicit exec and wait', limit: 24000, override: 7000, budget: 7000, exec: 5, wait: 6 },
  { name: 'explicit larger budget', limit: 24000, override: 7000, budget: 7000, exec: 24000, wait: 24000 },
  { name: 'wait resets after explicit exec', limit: 24000, budget: 24000, exec: 5 },
];

function checkOutput(request, id, budget) {
  const result = request.input.find(entry => entry.call_id === id && entry.type.endsWith('_output'));
  assert(result, 'missing ' + id + ' result');
  const output = typeof result.output === 'string' ? result.output : result.output.map(x => x.text).join('');
  const expected = budget < 11000 ? '…' + (11000 - budget) + ' tokens truncated…' : 'x'.repeat(44000);
  assert(output.includes(expected), id + ' did not use ' + budget + ' tokens, received ' + output.replace(/[xy]{10,}/g, '…').slice(0, 500));
  if (budget >= 24000) {
    assert(output.includes('y'.repeat(40000)), 'second text item was clipped from ' + id);
    assert(!output.includes('truncated'), 'unexpected truncation in ' + id);
  }
  return output;
}

async function check({name, limit, override, budget, client, exec, wait}) {
  const home = mkdtempSync(join(tmpdir(), 'codex-output-'));
  let calls = 0;
  let failure;
  const nextItem = request => {
    if (++calls === 1) {
      for (const toolName of ['exec', 'wait']) {
        const tool = request.tools.find(t => t.name === toolName);
        assert(tool?.description.includes('Defaults to ' + budget + ' tokens.'), toolName + ' advertises the wrong budget');
      }
      const emit = n => 'text("x".repeat(44000));' + (n >= 24000 ? 'text("y".repeat(40000));' : '');
      const pragma = exec === undefined ? '' : '// @exec: ' + JSON.stringify({max_output_tokens: exec}) + '\n';
      return {type: 'custom_tool_call', name: 'exec', call_id: 'initial',
        input: pragma + emit(exec ?? budget) + 'yield_control();' + emit(wait ?? budget)};
    }
    if (calls === 2) {
      const output = checkOutput(request, 'initial', exec ?? budget);
      const cell = output.match(/Script running with cell ID ([^\n]+)/);
      assert(cell, 'exec did not yield a running cell');
      return {type: 'function_call', name: 'wait', call_id: 'resumed',
        arguments: JSON.stringify({cell_id: cell[1], max_tokens: wait})};
    }
    assert.equal(calls, 3);
    assert(checkOutput(request, 'resumed', wait ?? budget).includes('Script completed'));
    return {type: 'message', id: 'done', role: 'assistant',
      content: [{type: 'output_text', text: 'OUTPUT_OK'}]};
  };
  const server = createServer(async (req, res) => {
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) body += chunk;
      const item = nextItem(JSON.parse(body));
      const id = 'mock-output-' + calls;
      const events = [
        {type: 'response.created', response: {id}},
        {type: 'response.output_item.done', item},
        {type: 'response.completed', response: {id, usage: {input_tokens: 1, output_tokens: 1, total_tokens: 2}}},
      ];
      res.writeHead(200, {'Content-Type': 'text/event-stream'});
      res.end(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
    } catch (error) {
      failure ??= error;
      res.writeHead(400).end('Mock output check failed');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    writeFileSync(join(home, 'config.toml'), [
      'model = "gpt-5.5"', 'model_provider = "output_test"', 'suppress_unstable_features_warning = true',
      (limit === undefined ? '# tool_output_token_limit = 24000' : 'tool_output_token_limit = ' + limit),
      '[model_providers.output_test]', 'name = "Output test"',
      'base_url = "http://127.0.0.1:' + server.address().port + '/v1"', 'wire_api = "responses"',
      'requires_openai_auth = false', 'supports_websockets = false',
      '[features]', 'code_mode_host = true', 'code_mode_buffered_exec = false',
      'code_mode_host_output_truncation = ' + !client, 'code_mode_host_grpc = ' + !client,
      '[features.code_mode]', 'enabled = true',
      ...(override === undefined ? [] : ['default_max_output_tokens = ' + override]),
      '[analytics]', 'enabled = false',
    ].join('\n'));
    const result = run(binary, ['--no-daemon', 'exec', '--skip-git-repo-check', '--ephemeral', 'Test output'], {
      cwd: home, timeout: 45000, maxBuffer: 1024 * 1024,
      env: {...process.env, CODEX_HOME: home, OPENAI_API_KEY: 'local-dummy', NO_PROXY: '127.0.0.1'},
    });
    result.child.stdin.end();
    const {stdout} = await result.catch(error => { throw failure ?? error; });
    if (failure) throw failure;
    assert.match(stdout, /OUTPUT_OK/);
    assert.equal(calls, 3);
    console.log('PASS Code Mode output', name);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(home, {recursive: true, force: true});
  }
}

for (const scenario of cases) await check(scenario);
