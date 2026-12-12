'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AGENTS, parseResult, fromShim, claudeEntry } = require('../lib/agents');
const { TASK_RESULT, PLAN_RESULT } = require('../lib/schemas');

const j = (o) => JSON.stringify(o);

test('claude parser: tools with results, todo list, structured result, usage and context', () => {
  const p = AGENTS.claude.parser({ cwd: 'C:\\proj' });
  const lines = [
    j({ type: 'system', subtype: 'init', session_id: 's1', model: 'claude-x' }),
    j({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'C:\\proj\\src\\a.ts' } }], usage: { input_tokens: 5, cache_read_input_tokens: 40000, cache_creation_input_tokens: 0, output_tokens: 100 } } }),
    j({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file text' }] } }),
    j({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: 'C:\\proj\\src\\a.ts', old_string: 'a\nb', new_string: 'a\nb\nc' } }, { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'npm test', description: 'tests' } }] } }),
    j({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 't3', content: 'FAIL x', is_error: true }] } }),
    j({ type: 'assistant', parent_tool_use_id: 'sub', message: { content: [{ type: 'tool_use', id: 'x', name: 'Read', input: {} }] } }),
    j({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't4', name: 'TodoWrite', input: { todos: [{ content: 'one', status: 'completed' }, { content: 'two', status: 'in_progress' }] } }] } }),
    j({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't5', name: 'StructuredOutput', input: { action: 'done', summary: 'ok', notes: ['n1'], question: '', proposal: '', next: [] } }] } }),
    j({ type: 'result', subtype: 'success', is_error: false, result: '', session_id: 's1', usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 7 }, modelUsage: { 'claude-x': { contextWindow: 1000000 } }, total_cost_usd: 0.5 }),
    'not json at all',
  ];
  const out = lines.flatMap((l) => p.line(l));
  const st = p.end();
  assert.deepStrictEqual(out[0], { k: 'info', t: 'Claude Code · claude-x' });
  assert.deepStrictEqual(out[1], { k: 'say', t: 'Looking.' });
  assert.deepStrictEqual(out[2], { k: 'read', t: 'src/a.ts', id: 't1' });
  assert.deepStrictEqual(out[3], { k: 'end', ref: 't1', ok: true, out: undefined });
  assert.deepStrictEqual(out[4], { k: 'edit', t: 'src/a.ts', add: 3, del: 2, id: 't2' });
  assert.strictEqual(out[5].k, 'run');
  assert.strictEqual(out[5].t, 'npm test');
  assert.deepStrictEqual(out[6], { k: 'end', ref: 't3', ok: false, out: 'FAIL x' });
  assert.strictEqual(out[7].k, 'todo');
  assert.deepStrictEqual(out[7].items[1], { t: 'two', done: false, now: true });
  assert.strictEqual(out.length, 9); // + the last non-JSON line as info; the subagent step is hidden
  assert.strictEqual(st.result.action, 'done');
  assert.deepStrictEqual(st.result.notes, ['n1']);
  assert.strictEqual(st.sessionId, 's1');
  assert.strictEqual(st.window, 1000000);
  assert.strictEqual(st.ctx, 40105);
  assert.strictEqual(st.usage.output, 7);
});

test('claude parser: a rejected rate limit is reported with its reset time', () => {
  const p = AGENTS.claude.parser();
  p.line(j({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1 } }));
  assert.strictEqual(p.st.limited, null);
  const out = p.line(j({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 2000000000, rateLimitType: 'five_hour' } }));
  assert.strictEqual(out[0].k, 'error');
  assert.deepStrictEqual(p.st.limited, { resetsAt: 2000000000000, type: 'five_hour' });
});

test('claude command: headless, stream-json both ways, session id, schema, no waiting tools', () => {
  const c = AGENTS.claude.command({ bin: process.execPath, cwd: 'C:\\p', cfg: { model: 'opus', effort: 'high', mcp: false }, kind: 'task', sessionId: 'abc', title: 'T' });
  const a = c.args;
  assert.ok(a.includes('-p'));
  assert.strictEqual(a[a.indexOf('--input-format') + 1], 'stream-json');
  assert.strictEqual(a[a.indexOf('--output-format') + 1], 'stream-json');
  assert.strictEqual(a[a.indexOf('--session-id') + 1], 'abc');
  assert.strictEqual(a[a.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.match(a[a.indexOf('--disallowedTools') + 1], /AskUserQuestion/);
  assert.deepStrictEqual(JSON.parse(a[a.indexOf('--json-schema') + 1]), TASK_RESULT);
  assert.ok(a.includes('--strict-mcp-config'));
  assert.strictEqual(a[a.indexOf('--model') + 1], 'opus');
  const full = AGENTS.claude.command({ bin: process.execPath, cwd: 'C:\\p', cfg: { permission: 'full' }, kind: 'plan' });
  assert.ok(full.args.includes('--dangerously-skip-permissions'));
  assert.deepStrictEqual(JSON.parse(full.args[full.args.indexOf('--json-schema') + 1]), PLAN_RESULT);
  assert.strictEqual(JSON.parse(AGENTS.claude.message('hi')).message.content[0].text, 'hi');
});

test('schemas are strict (Codex accepts nothing else)', () => {
  const walk = (s) => {
    if (s.type === 'object') {
      assert.strictEqual(s.additionalProperties, false);
      assert.deepStrictEqual([...s.required].sort(), Object.keys(s.properties).sort());
      for (const v of Object.values(s.properties)) walk(v);
    }
    if (s.type === 'array') walk(s.items);
  };
  walk(TASK_RESULT);
  walk(PLAN_RESULT);
});

test('codex and gemini parsers give the same entries', () => {
  const c = AGENTS.codex.parser({ cwd: 'C:\\p' });
  const out = [
    j({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'npm test' } }),
    j({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', exit_code: 1, aggregated_output: 'boom' } }),
    j({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'C:\\p\\x.js', kind: 'add' }] } }),
    j({ type: 'item.completed', item: { type: 'agent_message', text: j({ action: 'split', summary: 's', notes: [], question: '', proposal: '', next: [{ title: 'rest', body: 'b' }] }) } }),
  ].flatMap((l) => c.line(l));
  assert.deepStrictEqual(out, [
    { k: 'run', id: 'i1', t: 'npm test' },
    { k: 'end', ref: 'i1', ok: false, out: 'boom' },
    { k: 'edit', t: 'x.js', d: 'add' },
  ]);
  assert.strictEqual(c.end().result.next[0].title, 'rest');

  const g = AGENTS.gemini.parser({ cwd: 'C:\\p' });
  const gout = [
    j({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'view_file', tool_info: { parameters: { AbsolutePath: 'C:\\p\\y.md' } } } }),
    j({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'dir' } } } }),
    j({ event: 'result', result: { status: 'SUCCESS', structured_output: { action: 'done', summary: 'g', notes: [], question: '', proposal: '', next: [] } } }),
  ].flatMap((l) => g.line(l));
  assert.deepStrictEqual(gout, [
    { k: 'read', t: 'y.md' },
    { k: 'run', t: 'dir' },
  ]);
  assert.strictEqual(g.end().result.summary, 'g');
});

test('parseResult takes fenced JSON and rejects anything else', () => {
  assert.strictEqual(parseResult('```json\n{"action":"done","summary":"x"}\n```').summary, 'x');
  assert.strictEqual(parseResult('{"action":"maybe"}'), null);
  assert.strictEqual(parseResult('hello'), null);
});

test('an npm .cmd shim is resolved to the program it starts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-shim-'));
  const exeShim = path.join(dir, 'claude.cmd');
  fs.writeFileSync(exeShim, '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n');
  assert.deepStrictEqual(fromShim(exeShim), { command: path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), prefix: [] });
  const jsShim = path.join(dir, 'tool.cmd');
  fs.writeFileSync(jsShim, '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\node_modules\\tool\\cli.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\node_modules\\tool\\cli.js" %*\r\n)\r\n');
  assert.deepStrictEqual(fromShim(jsShim), { command: 'node', prefix: [path.join(dir, 'node_modules', 'tool', 'cli.js')] });
});

test('claudeEntry: MCP tools read short; others fall back to a generic tool line', () => {
  assert.deepStrictEqual(claudeEntry('mcp__UnityMCP__build', { query: 'x' }), { k: 'tool', t: 'build · UnityMCP x' });
  assert.deepStrictEqual(claudeEntry('mcp__vice-agent-tools__crew_open', { title: 'Port saves' }), { k: 'tool', t: 'crew_open · Vice Port saves' });
  assert.deepStrictEqual(claudeEntry('SomeTool', { command: 'go' }), { k: 'tool', t: 'SomeTool go' });
});

test('claude: Vice and Unity MCP tools are allowed, the risky ones refused', () => {
  const { args } = AGENTS.claude.command({ bin: process.execPath, cwd: '.', cfg: { mcpServers: ['vice-agent-tools', 'UnityMCP'], mcpDeny: ['UnityMCP__delete'] }, kind: 'task' });
  const allow = args[args.indexOf('--allowedTools') + 1].split(',');
  const deny = args[args.indexOf('--disallowedTools') + 1].split(',');
  assert.ok(allow.includes('mcp__vice-agent-tools') && allow.includes('mcp__UnityMCP'));
  assert.ok(deny.includes('mcp__vice-agent-tools__vice_ask_user') && deny.includes('mcp__vice-agent-tools__steampipe-uploader_upload') && deny.includes('mcp__UnityMCP__delete'));
  const off = AGENTS.claude.command({ bin: process.execPath, cwd: '.', cfg: { mcp: false }, kind: 'task' }).args;
  assert.ok(off.includes('--strict-mcp-config') && !off[off.indexOf('--allowedTools') + 1].includes('mcp__'));
});
