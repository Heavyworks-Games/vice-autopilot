'use strict';
// A stand-in for `claude -p --input-format stream-json --output-format stream-json`, for tests.
// It reads user messages (JSON lines) on stdin, follows commands in its task and prints Claude's
// stream-json events; after its result it waits for stdin to close, like the real CLI.
//
// Commands (one per line, in "## Your task" of a task brief, or in the goal for the planner):
//   WRITE <file> <text>        write a file in the working folder
//   PLAN <json array>          (planner) answer with these tasks
//   BLOCK <question> | <proposal>
//   SPLIT <title> | <body>     finish part, hand on the rest
//   NEXT <title> | <body>      a follow-up task
//   NOTE <text>
//   CRASH                      exit 3 without a result
//   ONCE <marker> <command…>   run the command only while <marker> (an absolute path) is missing; create it
//   UNLESS-ANSWER <command…>   run the command only when the brief holds no answer from the user
//   HANG                       print nothing, never end
//   LIMIT                      report a usage limit and end without a result
//   BIGCTX                     report a nearly full context, wait for a message, then split
//   WAITMSG                    wait for one more user message and write it to msg.txt
//   REVIEW <round> <command…>  (in the goal) run the command only in that review round; a review
//                              without one answers with no new tasks

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const sid = args[args.indexOf('--session-id') + 1] || 'no-session';
const out = (o) => process.stdout.write(`${JSON.stringify({ session_id: sid, ...o })}\n`);
let n = 0;
const tool = (name, input) => {
  const id = `toolu_${++n}`;
  out({ type: 'assistant', parent_tool_use_id: null, message: { model: 'fake', content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 20 } } });
  out({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
};
const result = (r) => {
  tool('StructuredOutput', r);
  out({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: r, usage: { input_tokens: 100, output_tokens: 50 }, modelUsage: { fake: { contextWindow: 200000 } }, total_cost_usd: 0 });
};
const fail = (code) => process.exit(code);

let buf = '';
const messages = [];
let waiter = null;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    try {
      const m = JSON.parse(line);
      messages.push(m.message.content.map((c) => c.text).join(''));
      if (waiter) waiter();
    } catch {
      /* ignore */
    }
  }
});
process.stdin.on('end', () => process.exit(0));
let used = 1; // messages[0] is the brief
const nextMessage = () =>
  new Promise((resolve) => {
    const check = () => {
      if (messages.length <= used) return;
      waiter = null;
      resolve(messages[used++]);
    };
    waiter = check;
    check();
  });

(async () => {
  while (!messages.length) await new Promise((r) => setTimeout(r, 20));
  const brief = messages[0];
  const planner = brief.startsWith('You are the planner');
  const reviewer = brief.startsWith('You are the reviewer');
  const round = (brief.match(/Review round (\d+)/) || [])[1];
  let section = planner || reviewer ? brief.split('## The goal')[1].split('\n## ')[0] : (brief.split('## Your task:')[1] || '').split('\n## How to work')[0];
  if (reviewer) {
    section = section.split('\n').map((l) => l.trim()).filter((l) => l.startsWith(`REVIEW ${round} `)).map((l) => l.slice(`REVIEW ${round} `.length)).join('\n');
    if (!section) section = 'PLAN []';
  } else section = section.split('\n').filter((l) => !l.trim().startsWith('REVIEW ')).join('\n');
  const answered = /The user answered|got no answer in time|lets agents decide on their own, so go on/.test(brief);
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'fake' });
  const r = { action: 'done', summary: 'did it', notes: [], question: '', proposal: '', next: [] };
  for (let line of section.split('\n')) {
    line = line.trim();
    const once = line.match(/^ONCE (\S+) (.*)$/);
    if (once) {
      if (fs.existsSync(once[1])) continue;
      fs.writeFileSync(once[1], 'x');
      line = once[2];
    }
    const unless = line.match(/^UNLESS-ANSWER (.*)$/);
    if (unless) {
      if (answered) continue;
      line = unless[1];
    }
    const [cmd, ...rest] = line.split(' ');
    const arg = rest.join(' ');
    if (cmd === 'WRITE') {
      const sp = arg.indexOf(' ');
      const file = arg.slice(0, sp);
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
      fs.writeFileSync(file, `${arg.slice(sp + 1)}\n`);
      tool('Write', { file_path: path.resolve(file), content: arg.slice(sp + 1) });
    } else if (cmd === 'PLAN') {
      return result({ action: 'plan', summary: 'planned', title: 'Fake job', check: '', notes: ['plan note'], question: '', proposal: '', tasks: JSON.parse(arg) });
    } else if (cmd === 'BLOCK') {
      const [q, p] = arg.split('|').map((s) => s.trim());
      return result({ ...r, action: 'block', question: q, proposal: p || '' });
    } else if (cmd === 'SPLIT') {
      const [t, b] = arg.split('|').map((s) => s.trim());
      r.action = 'split';
      r.next.push({ title: t, body: b || '' });
    } else if (cmd === 'NEXT') {
      const [t, b] = arg.split('|').map((s) => s.trim());
      r.next.push({ title: t, body: b || '' });
    } else if (cmd === 'PLANFULL') {
      return result({ action: 'plan', summary: '', title: '', check: '', notes: [], question: '', proposal: '', ...JSON.parse(arg) });
    } else if (cmd === 'READ') {
      tool('Read', { file_path: path.resolve(arg) });
    } else if (cmd === 'GREP') {
      tool('Grep', { pattern: arg, path: path.resolve('.') });
    } else if (cmd === 'RUN') {
      // RUN ok|fail <command> || <output>
      const [head, output = ''] = arg.split('||').map((s) => s.trim());
      const ok = head.startsWith('ok ');
      const id = `toolu_${++n}`;
      out({ type: 'assistant', parent_tool_use_id: null, message: { model: 'fake', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: head.slice(head.indexOf(' ') + 1) } }], usage: { input_tokens: 10, cache_read_input_tokens: 30000 + n * 4000, output_tokens: 20 } } });
      await new Promise((res) => setTimeout(res, 600));
      out({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content: output.replace(/\\n/g, '\n'), is_error: !ok }] } });
    } else if (cmd === 'EDIT') {
      // EDIT <file> <line to append>
      const sp = arg.indexOf(' ');
      const file = arg.slice(0, sp);
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
      fs.appendFileSync(file, `${arg.slice(sp + 1)}\n`);
      tool('Edit', { file_path: path.resolve(file), old_string: 'x\ny', new_string: `x\ny\n${arg.slice(sp + 1)}` });
    } else if (cmd === 'SAY') {
      out({ type: 'assistant', parent_tool_use_id: null, message: { model: 'fake', content: [{ type: 'text', text: arg }] } });
    } else if (cmd === 'SLEEP') {
      await new Promise((res) => setTimeout(res, Number(arg) || 0));
    } else if (cmd === 'SUMMARY') {
      r.summary = arg;
    } else if (cmd === 'NOTE') r.notes.push(arg);
    else if (cmd === 'CRASH') return fail(3);
    else if (cmd === 'HANG') return setInterval(() => {}, 1000);
    else if (cmd === 'LIMIT') {
      out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600, rateLimitType: 'five_hour' } });
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: "You've hit your usage limit" });
      return;
    } else if (cmd === 'BIGCTX') {
      out({ type: 'assistant', parent_tool_use_id: null, message: { model: 'fake', content: [{ type: 'text', text: 'working hard' }], usage: { input_tokens: 10, cache_read_input_tokens: 150000, output_tokens: 10 } } });
      const msg = await nextMessage();
      fs.writeFileSync('wrap.txt', msg);
      r.action = 'split';
      r.next.push({ title: 'The rest', body: 'WRITE rest.txt rest' });
    } else if (cmd === 'WAITMSG') {
      const msg = await nextMessage();
      fs.writeFileSync('msg.txt', msg);
    }
  }
  result(r);
})();
