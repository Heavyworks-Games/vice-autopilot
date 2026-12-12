'use strict';
// backend.js with a mocked `vice` / `electron`: the agent tools and the tab's API end to end,
// with the fake Claude CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { spawn, execFileSync } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-backend-'));
const repo = path.join(root, 'repo');
fs.mkdirSync(repo);
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'T');
git('config', 'user.email', 't@t');
fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
git('add', '-A');
git('commit', '-qm', 'init');

const storage = { skillRemoved: true, settings: { askMin: 0 } }; // never write the real ~/.claude in tests
const sent = [];
const cards = [];
const notes = [];
const terminals = [];
const vice = {
  moduleId: 'autopilot',
  moduleDir: path.join(__dirname, '..'),
  dataDir: path.join(root, 'data'),
  ui: { send: (ch, p) => sent.push([ch, p]), open: async () => {}, isOpen: () => true },
  storage: { get: (k, f) => (k in storage ? JSON.parse(JSON.stringify(storage[k])) : f), set: (k, v) => (storage[k] = JSON.parse(JSON.stringify(v))) },
  log: () => {},
  exports: { handle: () => {} },
  modules: { isAvailable: () => false, call: async () => {} },
  sessions: { get: async (id) => (id === 'tab-1' ? { id, cwd: repo, tool: 'claude' } : null) },
  activity: { show: async (c) => cards.push(['show', c]), update: async (id, c) => cards.push(['update', c]), close: async (id) => cards.push(['close', id]) },
  terminal: { run: async (o) => terminals.push(o), open: async (o) => terminals.push(o) },
  workspace: {},
  notify: async (title, body, o) => notes.push([title, body, o]),
  on: () => {},
};
fs.mkdirSync(vice.dataDir, { recursive: true });
const electron = { app: { on: () => {} }, ipcMain: { handle: () => {} }, dialog: {}, shell: {} };
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vice') return vice;
  if (request === 'electron') return electron;
  return origLoad.call(this, request, parent, isMain);
};
const { tools, TOOLS, autopilot, api } = require('../backend');
autopilot.spawn = (bin, args, opts) => spawn(process.execPath, [path.join(__dirname, 'fake-claude.js'), ...args], opts);
autopilot.listMcp = async () => []; // never the real `claude mcp list` in tests
test.after(() => autopilot.dispose());

async function until(fn, ms = 20000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('tool names and schemas', () => {
  assert.deepEqual(
    TOOLS.map((t) => t.name),
    ['start', 'status', 'control'],
  );
  for (const t of TOOLS) assert.equal(t.inputSchema.type, 'object');
});

test('autopilot_start from a chat: the folder comes from the session, a card on the chat, status and answer', async () => {
  const plan = JSON.stringify([{ id: 'q', title: 'Ask first', body: 'UNLESS-ANSWER BLOCK Tabs or spaces? | tabs\nWRITE style.txt done', agent: 'auto', tier: 'standard', after: [] }]);
  const msg = await tools.start({ goal: `Style it\nPLAN ${plan}` }, { sessionId: 'tab-1', agent: 'claude' });
  assert.match(msg, /Started Autopilot chain (\w+)/);
  const id = msg.match(/chain (\w+)/)[1];
  assert.equal(autopilot.get(id).cwd, repo);
  assert.ok(cards.some(([k, c]) => k === 'show' && c.sessionId === 'tab-1'));
  await until(() => autopilot.get(id).status === 'waiting');
  assert.ok(notes.some(([t, b]) => /asks/.test(t) && /Tabs or spaces/.test(b)));
  const st = await tools.status({ chain: id });
  assert.match(st, /asks: Tabs or spaces\? \(proposes: tabs\)/);
  assert.match(await tools.status({}), new RegExp(id));
  await tools.control({ chain: id, action: 'answer', text: 'spaces' });
  await until(() => autopilot.get(id).status === 'done');
  assert.ok(notes.some(([t]) => /Autopilot done/.test(t)));
  // the tab got live updates
  assert.ok(sent.some(([ch, p]) => ch === 'chain' && p.id === id));
  await until(() => sent.some(([ch]) => ch === 'log'), 3000);
  // take over opens the last leg's session in a terminal
  const tk = await api.takeover(id);
  assert.equal(terminals[0].args.slice(-2)[0], '--resume');
  assert.equal(terminals[0].args.slice(-1)[0], tk.sessionId);
  // an ended chain stays as it is: the chat only opens
  assert.equal(tk.ended, true);
  assert.equal(autopilot.get(id).status, 'done');
  // apply
  assert.match(await tools.control({ chain: id, action: 'apply' }), /Merged/);
  assert.equal(fs.readFileSync(path.join(repo, 'style.txt'), 'utf8').trim(), 'done');
});

test('the tab API lists chains and returns views, logs, briefs and diffs', async () => {
  const st = api.state();
  assert.ok(st.chains.length >= 1);
  const id = st.chains[0].id;
  const v = api.view(id);
  assert.ok(v.tasks.length >= 2);
  const leg = v.legs.find((l) => l.kind === 'task' && l.outcome === 'done');
  assert.ok(api.log(id, leg.n).some((e) => e.k === 'edit'));
  assert.match(api.brief(id, leg.n), /## Your task/);
  assert.ok(api.raw(id, leg.n).length > 0);
  const task = v.tasks.find((t) => t.commit);
  assert.match(await api.diff(id, task.id), /style\.txt/);
});
