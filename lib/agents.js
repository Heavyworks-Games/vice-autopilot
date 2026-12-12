'use strict';
// The agents a leg can run on, started headless, and adapters that turn each CLI's JSON stream
// into the same small entries for the Live view:
//
//   { k: 'read' | 'edit' | 'run' | 'search' | 'tool', t: target, id?, add?, del?, d?: detail }
//   { k: 'end', ref: id, ok, out? }            a tool call (by id) finished
//   { k: 'say', t }                              the agent's own words
//   { k: 'todo', items: [{ t, done }] }          the agent's own checklist
//   { k: 'info' | 'error', t }
//
// Each parser also keeps the state the engine needs: the structured result, usage, the context
// size of the latest turn, the session id and a rate limit, when the CLI reports one.
// Codex and Gemini adapters started from Vice Crew's lib/agents.js.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { schemaText } = require('./schemas');

const clip = (s, n) => {
  s = String(s == null ? '' : s);
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const lines = (s) => (s ? String(s).split('\n').length : 0);

function tryJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** A path shown relative to the leg's folder when it is inside it. */
function rel(p, cwd) {
  const s = String(p || '');
  if (!cwd || !path.isAbsolute(s)) return s.replace(/\\/g, '/');
  const r = path.relative(cwd, s);
  if (r === '') return '.';
  return (!r.startsWith('..') && !path.isAbsolute(r) ? r : s).replace(/\\/g, '/');
}

/** A final answer that should be our result JSON (fenced or bare); null when it is not. */
function parseResult(value) {
  let obj = value;
  if (typeof value === 'string') {
    let s = value.trim();
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fence) s = fence[1].trim();
    obj = tryJson(s);
  }
  if (!obj || typeof obj !== 'object' || typeof obj.action !== 'string') return null;
  if (!['done', 'split', 'block', 'plan'].includes(obj.action)) return null;
  const arr = (a) => (Array.isArray(a) ? a : []);
  return {
    action: obj.action,
    summary: String(obj.summary || ''),
    notes: arr(obj.notes).map(String).filter(Boolean).slice(0, 8),
    question: String(obj.question || ''),
    proposal: String(obj.proposal || ''),
    next: arr(obj.next).filter((x) => x && x.title).map((x) => ({ title: String(x.title), body: String(x.body || '') })),
    title: String(obj.title || ''),
    check: String(obj.check || ''),
    tasks: arr(obj.tasks).filter((x) => x && x.title),
  };
}

// ------------------------------------------------------------------ finding the CLIs

const binCache = new Map();

/**
 * How to start a CLI without a shell: { command, prefix }. npm puts .cmd shims on PATH, which
 * Node cannot start without cmd.exe (and cmd.exe mangles JSON arguments), so a shim is read and
 * the program it starts (an .exe, or node + a script) is used instead.
 */
function resolveBin(name) {
  if (binCache.has(name)) return binCache.get(name);
  let out = { command: name, prefix: [] };
  if (process.platform === 'win32' && !path.isAbsolute(name)) {
    let found = [];
    try {
      found = execFileSync('where', [name], { windowsHide: true, encoding: 'utf8', timeout: 10000 }).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    } catch {
      /* not on PATH: spawning fails with ENOENT, which the engine reports */
    }
    const exe = found.find((f) => /\.exe$/i.test(f));
    const cmd = found.find((f) => /\.cmd$/i.test(f));
    if (exe) out = { command: exe, prefix: [] };
    else if (cmd) out = fromShim(cmd) || out;
  } else if (process.platform === 'win32' && /\.cmd$/i.test(name)) out = fromShim(name) || out;
  binCache.set(name, out);
  return out;
}

function fromShim(cmdFile) {
  try {
    const text = fs.readFileSync(cmdFile, 'utf8');
    const dir = path.dirname(cmdFile);
    const target = (m) => path.normalize(m.replace(/%dp0%\\?|%~dp0\\?/gi, `${dir}\\`));
    const js = text.match(/"(%~?dp0%?\\[^"]+\.(?:c?js|mjs))"/i);
    if (js) {
      // npm's classic shim: node (its own copy next to the shim, if there is one) + the script
      const own = path.join(dir, 'node.exe');
      return { command: fs.existsSync(own) ? own : 'node', prefix: [target(js[1])] };
    }
    const exe = text.match(/"(%~?dp0%?\\[^"]+\.exe)"/i);
    if (exe) return { command: target(exe[1]), prefix: [] };
  } catch {
    /* unreadable */
  }
  return null;
}

// ------------------------------------------------------------------ Claude Code (subscription)

// Tools a headless leg must not use: they wait for a person, leave the folder, or outlive the leg.
const CLAUDE_DENY = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'ExitWorktree', 'CronCreate', 'CronDelete', 'ScheduleWakeup', 'RemoteTrigger', 'PushNotification'];
// Tools a sandboxed leg may use without asking (anything else is refused, never waited on).
// Never, even from an allowed server: they wait for a person, publish, or write into the user's chat.
const MCP_DENY = ['vice-agent-tools__vice_ask_user', 'vice-agent-tools__vice_ask_user_result', 'vice-agent-tools__steampipe-uploader_upload', 'vice-agent-tools__build-pipeline_run', 'vice-agent-tools__tasks_plan', 'vice-agent-tools__tasks_update', 'vice-agent-tools__tasks_add'];
// What a normal chat has, minus asking: files, shell (also in the background), subagents, web, skills,
// MCP resources. MCP servers are added by name (`claude mcp list`): a rule cannot match them all.
const CLAUDE_ALLOW = ['Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'NotebookRead', 'Glob', 'Grep', 'LS', 'Bash', 'BashOutput', 'KillShell', 'KillBash', 'PowerShell', 'Monitor', 'TodoWrite', 'Task', 'Agent', 'TaskOutput', 'TaskStop', 'WebSearch', 'WebFetch', 'ToolSearch', 'Skill', 'SlashCommand', 'ListMcpResourcesTool', 'ReadMcpResourceTool', 'LSP'];

/** "claude.ai Box" -> "claude_ai_Box": the server part of its tools' names (mcp__<server>__<tool>). */
const mcpToolPrefix = (name) => String(name).replace(/[^A-Za-z0-9_-]/g, '_');

/** Server names from `claude mcp list` output ("<name>: <command or url> - <status>"). */
function parseMcpList(text) {
  const names = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^(\S[^:]*?):\s+\S/.exec(line);
    if (m && !/^checking mcp/i.test(line) && !/^no mcp servers/i.test(line)) names.push(m[1].trim());
  }
  return [...new Set(names)];
}

function claudeEntry(name, input = {}, cwd) {
  const f = input.file_path || input.notebook_path || input.path || '';
  switch (name) {
    case 'Read':
      return { k: 'read', t: rel(f, cwd) };
    case 'Edit':
      return { k: 'edit', t: rel(f, cwd), add: lines(input.new_string), del: lines(input.old_string) };
    case 'MultiEdit': {
      const edits = Array.isArray(input.edits) ? input.edits : [];
      return { k: 'edit', t: rel(f, cwd), add: edits.reduce((n, e) => n + lines(e.new_string), 0), del: edits.reduce((n, e) => n + lines(e.old_string), 0) };
    }
    case 'Write':
      return { k: 'edit', t: rel(f, cwd), add: lines(input.content), del: 0, d: 'new or rewritten' };
    case 'NotebookEdit':
      return { k: 'edit', t: rel(f, cwd) };
    case 'Bash':
    case 'PowerShell':
      return { k: 'run', t: clip(oneLine(input.command), 400), d: input.description ? clip(oneLine(input.description), 120) : undefined };
    case 'Grep':
      return { k: 'search', t: `"${clip(input.pattern, 120)}"${input.path && rel(input.path, cwd) !== '.' ? ` in ${rel(input.path, cwd)}` : ''}${input.glob ? ` (${input.glob})` : ''}` };
    case 'Glob':
      return { k: 'search', t: `${clip(input.pattern, 160)}${input.path && rel(input.path, cwd) !== '.' ? ` in ${rel(input.path, cwd)}` : ''}` };
    case 'WebSearch':
      return { k: 'tool', t: `web search "${clip(input.query, 160)}"` };
    case 'WebFetch':
      return { k: 'tool', t: `fetch ${clip(input.url, 200)}` };
    case 'Task':
    case 'Agent':
      return { k: 'tool', t: `subagent: ${clip(oneLine(input.description || input.prompt), 160)}` };
    default: {
      const m = /^mcp__(.+?)__(.+)$/.exec(name);
      if (m) {
        const what = input.title || input.query || input.text || input.name || input.path || '';
        return { k: 'tool', t: `${m[2]} · ${m[1] === 'vice-agent-tools' ? 'Vice' : m[1]}${what ? ` ${clip(oneLine(String(what)), 160)}` : ''}` };
      }
      const v = input.command || f || input.pattern || input.query || input.url || input.description || '';
      return { k: 'tool', t: `${name}${v ? ` ${clip(oneLine(v), 200)}` : ''}` };
    }
  }
}

const claude = {
  id: 'claude',
  name: 'Claude',
  bin: 'claude',
  color: '#d97757',
  // stdin stays open (stream-json input): the engine can add a message while the leg runs, and
  // closes stdin after the result so the CLI exits.
  streamInput: true,
  // the session is kept, so "Take over" can open it in a chat (claude --resume <id>)
  resumable: true,
  command({ bin, cwd, cfg = {}, kind, sessionId, title }) {
    const r = resolveBin(bin || 'claude');
    const args = [...r.prefix, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
    if (sessionId) args.push('--session-id', sessionId);
    if (title) args.push('-n', clip(title, 80));
    args.push('--json-schema', schemaText(kind === 'plan' ? 'plan' : 'task'));
    const mcp = cfg.mcp !== false;
    // the servers the user chose, else every server they have
    const servers = cfg.mcpAllow && cfg.mcpAllow.length ? cfg.mcpAllow : cfg.mcpServers || [];
    const mcpAllow = mcp ? servers.filter(Boolean).map((s) => `mcp__${mcpToolPrefix(s)}`) : [];
    const mcpDeny = mcp ? [...MCP_DENY, ...(cfg.mcpDeny || [])].map((s) => `mcp__${String(s).replace(/^mcp__/, '')}`) : [];
    if (cfg.permission === 'full') args.push('--dangerously-skip-permissions');
    else args.push('--permission-mode', 'dontAsk', '--allowedTools', [...CLAUDE_ALLOW, ...mcpAllow].join(','));
    args.push('--disallowedTools', [...CLAUDE_DENY, ...mcpDeny].join(','));
    if (!mcp) args.push('--strict-mcp-config');
    else if (cfg.mcpConfig) args.push('--mcp-config', cfg.mcpConfig);
    if (cfg.model) args.push('--model', cfg.model);
    if (cfg.effort) args.push('--effort', cfg.effort);
    return { bin: r.command, args, cwd };
  },
  /** One user message on the stream-json input. */
  message(text) {
    return `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`;
  },
  parser({ cwd } = {}) {
    const st = { result: null, finalText: '', usage: { input: 0, cached: 0, output: 0 }, costUsd: 0, error: '', ctx: 0, window: 0, sessionId: '', model: '', limited: null, denials: 0, done: false };
    const started = new Map(); // tool_use id -> kind
    return {
      st,
      line(raw) {
        const ev = tryJson(raw);
        if (!ev) return raw.trim() ? [{ k: 'info', t: clip(raw, 400) }] : [];
        switch (ev.type) {
          case 'system':
            if (ev.subtype === 'init') {
              st.sessionId = ev.session_id || st.sessionId;
              st.model = ev.model || st.model;
              return [{ k: 'info', t: `Claude Code · ${ev.model || 'default model'}` }];
            }
            if (ev.subtype === 'api_retry' || ev.subtype === 'retry') return [{ k: 'info', t: `retrying the API${ev.error ? `: ${clip(oneLine(ev.error), 200)}` : ''}` }];
            if (ev.subtype === 'compact_boundary') return [{ k: 'info', t: 'context compacted' }];
            return [];
          case 'assistant': {
            if (ev.parent_tool_use_id) return []; // a subagent's inner steps
            const m = ev.message || {};
            const u = m.usage;
            if (u) st.ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
            const out = [];
            for (const b of m.content || []) {
              if (b.type === 'text' && b.text && b.text.trim()) out.push({ k: 'say', t: clip(b.text.trim(), 3000) });
              else if (b.type === 'tool_use') {
                if (b.name === 'StructuredOutput') {
                  const r = parseResult(b.input);
                  if (r) st.result = r;
                } else if (b.name === 'TodoWrite') {
                  const items = Array.isArray(b.input && b.input.todos) ? b.input.todos : [];
                  out.push({ k: 'todo', items: items.slice(0, 30).map((x) => ({ t: clip(x.content || x.activeForm || '', 200), done: x.status === 'completed', now: x.status === 'in_progress' })) });
                } else {
                  const e = claudeEntry(b.name, b.input || {}, cwd);
                  e.id = b.id;
                  started.set(b.id, e.k);
                  out.push(e);
                }
              }
            }
            return out;
          }
          case 'user': {
            if (ev.parent_tool_use_id) return [];
            const content = ev.message && ev.message.content;
            const out = [];
            for (const b of Array.isArray(content) ? content : []) {
              if (b.type !== 'tool_result' || !started.has(b.tool_use_id)) continue;
              const kind = started.get(b.tool_use_id);
              started.delete(b.tool_use_id);
              const text = Array.isArray(b.content) ? b.content.map((c) => c.text || '').join('\n') : String(b.content || '');
              if (b.is_error && /permission|not allowed|denied/i.test(text)) st.denials += 1;
              out.push({ k: 'end', ref: b.tool_use_id, ok: !b.is_error, out: kind === 'run' || b.is_error ? clip(text, 2000) : undefined });
            }
            return out;
          }
          case 'rate_limit_event': {
            const info = ev.rate_limit_info || {};
            if (info.status && info.status !== 'allowed' && info.status !== 'allowed_warning') {
              st.limited = { resetsAt: info.resetsAt ? info.resetsAt * 1000 : 0, type: info.rateLimitType || '' };
              return [{ k: 'error', t: `usage limit reached${info.resetsAt ? `, resets ${new Date(info.resetsAt * 1000).toLocaleString()}` : ''}` }];
            }
            return [];
          }
          case 'result': {
            st.done = true;
            const u = ev.usage || {};
            const cacheRead = u.cache_read_input_tokens || 0;
            st.usage.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + cacheRead;
            st.usage.cached += cacheRead;
            st.usage.output += u.output_tokens || 0;
            st.costUsd += ev.total_cost_usd || 0;
            for (const mu of Object.values(ev.modelUsage || {})) if (mu && mu.contextWindow) st.window = Math.max(st.window, mu.contextWindow);
            st.sessionId = ev.session_id || st.sessionId;
            st.finalText = typeof ev.result === 'string' ? ev.result : '';
            if (ev.structured_output && typeof ev.structured_output === 'object') st.result = parseResult(ev.structured_output) || st.result;
            if (!st.result && st.finalText) st.result = parseResult(st.finalText);
            if (Array.isArray(ev.permission_denials)) st.denials = Math.max(st.denials, ev.permission_denials.length);
            if (ev.is_error) st.error = st.finalText || (ev.errors || []).join('; ') || ev.subtype || 'error';
            else if (ev.subtype && ev.subtype !== 'success') st.error = ev.subtype;
            return st.error ? [{ k: 'error', t: clip(st.error, 400) }] : [];
          }
          default:
            return [];
        }
      },
      end() {
        return st;
      },
    };
  },
};

// ------------------------------------------------------------------ Codex

/** Names of the MCP servers in ~/.codex/config.toml, so a leg can switch them off. */
function codexMcpServers(home = os.homedir()) {
  try {
    const toml = fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'), 'utf8');
    const names = new Set();
    for (const m of toml.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*[\].]/gm)) names.add(m[1] || m[2] || m[3]);
    return [...names];
  } catch {
    return [];
  }
}

const codex = {
  id: 'codex',
  name: 'Codex',
  bin: 'codex',
  color: '#10a37f',
  command({ bin, cwd, prompt, cfg = {}, schemaPath }) {
    const r = resolveBin(bin || 'codex');
    const args = [...r.prefix, 'exec', '--json', '--skip-git-repo-check', '--ephemeral', '--color', 'never'];
    if (cfg.permission === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
    else args.push('-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true');
    args.push('-c', 'notify=[]');
    for (const name of codexMcpServers()) args.push('-c', `mcp_servers.${/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)}.enabled=false`);
    if (cfg.model) args.push('-m', cfg.model);
    if (cfg.effort) args.push('-c', `model_reasoning_effort="${cfg.effort}"`);
    args.push('--output-schema', schemaPath, '-C', cwd, '-');
    return { bin: r.command, args, cwd, stdin: prompt };
  },
  parser({ cwd } = {}) {
    const st = { result: null, finalText: '', usage: { input: 0, cached: 0, output: 0 }, costUsd: 0, error: '', ctx: 0, window: 0, sessionId: '', model: '', limited: null, denials: 0, done: false };
    return {
      st,
      line(raw) {
        const ev = tryJson(raw);
        if (!ev) return raw.trim() ? [{ k: 'info', t: clip(raw, 400) }] : [];
        const it = ev.item || {};
        switch (ev.type) {
          case 'item.started':
            if (it.type === 'command_execution') return [{ k: 'run', id: it.id, t: clip(oneLine(it.command).replace(/^"?[^"]*powershell\.exe"?\s+-Command\s+/i, ''), 400) }];
            return [];
          case 'item.completed':
            if (it.type === 'agent_message') {
              st.finalText = it.text || '';
              const r = parseResult(st.finalText);
              if (r) {
                st.result = r;
                return [];
              }
              return [{ k: 'say', t: clip(st.finalText, 3000) }];
            }
            if (it.type === 'command_execution') return [{ k: 'end', ref: it.id, ok: !it.exit_code, out: clip(it.aggregated_output || '', 2000) }];
            if (it.type === 'file_change') return (it.changes || []).map((c) => ({ k: 'edit', t: rel(c.path, cwd), d: c.kind && c.kind !== 'update' ? c.kind : undefined }));
            if (it.type === 'todo_list') return [{ k: 'todo', items: (it.items || []).map((x) => ({ t: clip(x.text, 200), done: !!x.completed })) }];
            if (it.type === 'web_search') return [{ k: 'tool', t: `web search "${clip(it.query || '', 160)}"` }];
            if (it.type === 'mcp_tool_call') return [{ k: 'tool', t: `${it.server || 'mcp'}.${it.tool || ''}` }];
            if (it.type === 'error') return [{ k: 'error', t: clip(it.message || 'error', 400) }];
            return [];
          case 'turn.completed': {
            st.done = true;
            const u = ev.usage || {};
            st.usage.input += u.input_tokens || 0;
            st.usage.cached += u.cached_input_tokens || 0;
            st.usage.output += u.output_tokens || 0;
            st.ctx = u.input_tokens || st.ctx;
            return [];
          }
          case 'turn.failed':
            st.error = (ev.error && ev.error.message) || 'turn failed';
            return [{ k: 'error', t: clip(st.error, 400) }];
          case 'error':
            st.error = ev.message || 'error';
            return [{ k: 'error', t: clip(st.error, 400) }];
          default:
            return [];
        }
      },
      end() {
        if (!st.result && st.finalText) st.result = parseResult(st.finalText);
        return st;
      },
    };
  },
};

// ------------------------------------------------------------------ Gemini (Antigravity CLI)

// Windows limits a command line to 32767 characters; longer prompts go through a file.
const MAX_ARG_PROMPT = 20000;

function agyEntry(name = '', p = {}, cwd) {
  const arg = p.CommandLine || p.Command || p.AbsolutePath || p.TargetFile || p.Path || p.SearchPath || p.Query || p.Url || '';
  const n = String(name).toLowerCase();
  if (/command|shell|terminal/.test(n)) return { k: 'run', t: clip(oneLine(arg), 400) };
  if (/view|read/.test(n)) return { k: 'read', t: rel(arg, cwd) };
  if (/write|replace|edit|create_file/.test(n)) return { k: 'edit', t: rel(arg, cwd) };
  if (/grep|search|find|list/.test(n)) return { k: 'search', t: `${p.Query || p.Pattern ? `"${clip(p.Query || p.Pattern, 120)}" in ` : ''}${rel(p.SearchPath || p.Path || p.DirectoryPath || arg, cwd)}` };
  return { k: 'tool', t: `${name}${arg ? ` ${clip(oneLine(arg), 200)}` : ''}` };
}

const gemini = {
  id: 'gemini',
  name: 'Gemini',
  bin: 'agy',
  color: '#4c8df6',
  command({ bin, cwd, prompt, cfg = {}, box, timeoutMs, schemaPath }) {
    const r = resolveBin(bin || 'agy');
    const args = [...r.prefix, '--output-format', 'stream-json', '--json-schema', schemaPath, '--disable-slash-commands'];
    if (cfg.permission === 'full') args.push('--dangerously-skip-permissions');
    else args.push('--sandbox', '--settings', JSON.stringify({ permissions: { allow: ['command(*)'] } }));
    if (cfg.model) args.push('--model', cfg.model);
    if (cfg.effort) args.push('--effort', cfg.effort);
    if (timeoutMs) args.push('--print-timeout', `${Math.ceil(timeoutMs / 1000)}s`);
    let text = prompt;
    if (prompt.length > MAX_ARG_PROMPT && box) {
      const file = path.join(box, 'brief.md');
      fs.writeFileSync(file, prompt);
      text = `Your task is in the file ${file}. Read it completely, then do it exactly as it says.`;
    }
    args.push(`--print=${text}`);
    return { bin: r.command, args, cwd };
  },
  parser({ cwd } = {}) {
    const st = { result: null, finalText: '', usage: { input: 0, cached: 0, output: 0 }, costUsd: 0, error: '', ctx: 0, window: 0, sessionId: '', model: '', limited: null, denials: 0, done: false, buf: '' };
    const flush = () => {
      const t = st.buf.trim();
      st.buf = '';
      if (!t) return [];
      const r = parseResult(t);
      if (r) {
        st.result = r;
        return [];
      }
      return [{ k: 'say', t: clip(t, 3000) }];
    };
    return {
      st,
      line(raw) {
        const ev = tryJson(raw);
        if (!ev) return raw.trim() ? [{ k: 'info', t: clip(raw, 400) }] : [];
        if (ev.event === 'step_update') {
          const s = ev.step_update || {};
          if (s.step_type === 'agent_response') {
            if (s.text_delta) st.buf += s.text_delta;
            return s.state === 'DONE' ? flush() : [];
          }
          if (s.step_type === 'tool') {
            if (s.state !== 'ACTIVE') return [];
            return [agyEntry(s.tool_name, (s.tool_info && s.tool_info.parameters) || {}, cwd)];
          }
          if (s.error || s.state === 'ERROR') return [{ k: 'error', t: clip(oneLine(s.error || `${s.step_type} failed`), 400) }];
          return [];
        }
        if (ev.event === 'result') {
          st.done = true;
          const r = ev.result || {};
          const u = r.usage || {};
          st.usage.input += u.input_tokens || 0;
          st.usage.cached += u.cache_read_tokens || 0;
          st.usage.output += (u.output_tokens || 0) + (u.thinking_tokens || 0);
          st.finalText = r.response || '';
          if (r.structured_output) st.result = parseResult(r.structured_output);
          if (r.status && r.status !== 'SUCCESS') st.error = r.error || `status ${r.status}`;
          return [...flush(), ...(st.error ? [{ k: 'error', t: clip(st.error, 400) }] : [])];
        }
        if (ev.event === 'error') {
          st.error = ev.message || (ev.error && ev.error.message) || 'error';
          return [{ k: 'error', t: clip(st.error, 400) }];
        }
        return [];
      },
      end() {
        if (!st.result && st.finalText) st.result = parseResult(st.finalText);
        return st;
      },
    };
  },
};

const AGENTS = { claude, codex, gemini };

module.exports = { AGENTS, parseResult, resolveBin, fromShim, claudeEntry, codexMcpServers, CLAUDE_ALLOW, CLAUDE_DENY, MCP_DENY, mcpToolPrefix, parseMcpList, MAX_ARG_PROMPT };
