'use strict';
// Steering a long chain: repeats of open tasks are left out, growth can wait as proposals, the house
// rules change while it runs, and tasks can be put where they should run.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Autopilot } = require('../lib/autopilot');
const { AGENTS } = require('../lib/agents');
const { taskPrompt } = require('../lib/prompt');

const FAKE = path.join(__dirname, 'fake-claude.js');
const made = [];
test.after(() => {
  for (const r of made) r.dispose();
});

function autopilot(over = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-data-'));
  const fakeSpawn = (bin, args, opts) => spawn(process.execPath, [FAKE, ...args], opts);
  const settings = { askMin: 0, maxAttempts: 2, failStreak: 5, idleMin: 0.05, legTimeoutMin: 2, ...over };
  const r = new Autopilot({ dataDir, settings: () => settings, agents: { claude: AGENTS.claude }, spawn: fakeSpawn, listMcp: async () => [] });
  made.push(r);
  return r;
}

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-test-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'T');
  git('config', 'user.email', 't@t');
  fs.writeFileSync(path.join(dir, 'README.md'), 'hi\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  return { dir };
}

async function until(fn, ms = 20000, what = 'condition') {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const settled = (r, id) => () => {
  const c = r.chains.get(id);
  return c && !r.legs.has(id) && !r.busy.has(id) && !r.starting.has(id) && !['running', 'planning'].includes(c.status);
};

/** A paused chain held in memory only (nothing runs), with tasks in the given states. */
function idleChain(r, tasks) {
  const chain = { id: `c${Math.random().toString(36).slice(2, 7)}`, title: 'idle', goal: 'g', status: 'paused', pauseKind: 'pause', rules: '', notes: [], decisions: [], notices: [], tasks: [], legs: [], limits: { maxTasks: 200 } };
  r.chains.set(chain.id, chain);
  r.addTasks(chain, tasks.map(([id, title]) => ({ id, title, body: title })), 'user');
  tasks.forEach(([, , status], i) => {
    if (status) chain.tasks[i].status = status;
  });
  return chain;
}

test('agents do not add a task again that an open or skipped task already covers', () => {
  const r = autopilot();
  const c = idleChain(r, [
    ['t95', 'T11c: async compute for deferred work, edge set T11 column, close T11', 'running'],
    ['t61', 'Remove the hash path of the surface cache'],
    ['t20', 'T6: fix G2, the probe chart firing on single outliers', 'skipped'],
    ['t1', 'Write the README'],
  ]);
  const added = r.addTasks(
    c,
    [
      { id: 'n1', title: 'T11c: async compute for the deferrable layers, then the T11 edge column and close T11', body: 'more detail' },
      { id: 'n2', title: 'Remove the hash surface-cache path now that bricks are default', body: 'hash detail' },
      { id: 'n3', title: 'Fix G2: the probe chart fires on single outliers', body: 'x' },
      { id: 'n4', title: 'Measure fog.composite with local lights', body: 'y', after: ['n2'] },
    ],
    'followup',
    { by: 't1', grew: true, dedupe: true },
  );
  assert.deepStrictEqual(added.map((t) => t.title), ['Measure fog.composite with local lights']);
  assert.deepStrictEqual(added.dropped.map((d) => d.twin), ['t95', 't61', 't20']);
  // the dropped brief reaches the task that covers it; a skipped twin gets nothing
  assert.match(c.tasks.find((t) => t.id === 't61').hints.join('\n'), /hash detail/);
  assert.strictEqual(c.tasks.find((t) => t.id === 't20').hints.length, 0);
  // a dependency on a dropped task points at its twin
  assert.deepStrictEqual(added[0].after, ['t61']);
  assert.ok(c.notices.some((n) => /already covered by t61/.test(n.text)));
  // without dedupe (the user's own tasks) nothing is left out
  assert.strictEqual(r.addTasks(c, [{ title: 'Remove the hash path of the surface cache' }], 'user').length, 1);
});

test('the rest of a split task is never dropped for a skipped task it repeats (that work may be folded in)', () => {
  const r = autopilot();
  const c = idleChain(r, [
    ['t61', 'Remove the hash path of the surface cache', 'skipped'],
    ['big', 'Surface cache: bricks quality, hash removal, memory', 'running'],
    ['t58', 'Compact the brick surface-cache table toward the 10–25 MB target'],
  ]);
  const added = r.addTasks(
    c,
    [{ title: 'Remove the hash path of the surface cache now' }, { title: 'Compact the brick surface-cache table to the MB target' }],
    'split',
    { by: 'big', dedupe: true },
  );
  assert.deepStrictEqual(added.map((t) => t.title), ['Remove the hash path of the surface cache now']);
  assert.deepStrictEqual(added.dropped.map((d) => d.twin), ['t58']);
  // a follow-up or a review still leaves out what the user skipped
  assert.strictEqual(r.addTasks(c, [{ title: 'Remove the hash path of the surface cache again' }], 'followup', { by: 'big', dedupe: true }).length, 0);
});

test('the task limit never drops work: skipped tasks do not count, an agent\'s task over it waits as a proposal', () => {
  const r = autopilot();
  const c = idleChain(r, [
    ['a', 'Alpha one', 'skipped'],
    ['b', 'Beta two'],
  ]);
  c.limits.maxTasks = 2;
  // one skipped and one open: one more fits
  assert.strictEqual(r.addTasks(c, [{ title: 'Gamma three' }], 'split', { by: 'b' }).length, 1);
  const over = r.addTasks(c, [{ title: 'Delta four', body: 'the rest' }], 'split', { by: 'b' });
  assert.strictEqual(over.length, 0);
  assert.deepStrictEqual(c.proposals.map((p) => [p.title, p.body, p.why]), [['Delta four', 'the rest', 'limit']]);
  assert.ok(c.notices.some((n) => n.kind === 'cap' && /waits as a proposal/.test(n.text)));
});

test('different tasks with a few shared words are both kept', () => {
  const r = autopilot();
  const c = idleChain(r, [
    ['a', 'T7a: measure registered emissives and capture both debug layers'],
    ['b', 'Find why bricks worsen H2 tunnel-entry +30 error'],
    ['c', 'Fix the login bug'],
  ]);
  const added = r.addTasks(
    c,
    [
      { title: 'T7a: land the clean emissive version, measure, update brief §14 T7 and Debug overlay T7 rows' },
      { title: 'Stop brick allocation in modes where no cell is lit' },
      { title: 'Fix' },
      { title: 'Fix the signup bug' },
    ],
    'followup',
    { dedupe: true },
  );
  assert.strictEqual(added.length, 4);
});

test('a task can be added or moved to run right after another, or first', () => {
  const r = autopilot();
  const c = idleChain(r, [
    ['d', 'Done one', 'done'],
    ['run', 'Running one', 'running'],
    ['p1', 'Pending one'],
    ['p2', 'Pending two'],
    ['p3', 'Pending three'],
  ]);
  const id = r.addUserTask(c.id, { title: 'Urgent', body: 'b', after: 'p1' });
  assert.deepStrictEqual(c.tasks.map((t) => t.id), ['d', 'run', 'p1', id, 'p2', 'p3']);
  r.moveTask(c.id, 'p3', 'first');
  assert.deepStrictEqual(c.tasks.map((t) => t.id), ['d', 'run', 'p3', 'p1', id, 'p2']);
  assert.strictEqual(r.nextTask(c).id, 'p3');
  r.moveTask(c.id, 'p3', 'p2');
  assert.deepStrictEqual(c.tasks.map((t) => t.id), ['d', 'run', 'p1', id, 'p2', 'p3']);
  assert.throws(() => r.moveTask(c.id, 'run', 'first'), /not run yet/);
  assert.throws(() => r.moveTask(c.id, 'p1', 'nope'), /No task nope/);
  assert.throws(() => r.addUserTask(c.id, { title: 'x', after: 'nope' }), /No task nope/);
  // a bad place adds nothing
  assert.strictEqual(c.tasks.length, 6);
});

test('house rules change while it runs and reach the next brief; the brief lists what is still to do', () => {
  const r = autopilot();
  const c = idleChain(r, [
    ['a', 'First', 'running'],
    ['b', 'Second'],
    ['s', 'Skipped one', 'skipped'],
  ]);
  r.setRules(c.id, 'Run only the edge scenes the phase touches.');
  r.setRules(c.id, '+ Plan and implement in the same leg.');
  assert.strictEqual(c.rules, 'Run only the edge scenes the phase touches.\nPlan and implement in the same leg.');
  const brief = taskPrompt(c, c.tasks[0], { leg: 2, workDir: '/w' });
  assert.match(brief, /House rules from the user\nRun only the edge scenes/);
  assert.match(brief, /## Still to do \(1 task[^)]*\)\n- b Second/);
  assert.doesNotMatch(brief, /Skipped one/);
  assert.match(r.statusText(c), /House rules: Run only .* \/ Plan and implement/);
  r.setRules(c.id, '');
  assert.strictEqual(c.rules, '');
});

test('growth off: follow-ups wait as proposals, splits still run; on again, repeats are still left out', async () => {
  const { dir } = repo();
  const r = autopilot();
  const chain = await r.start({
    goal: 'g',
    cwd: dir,
    workIn: 'worktree',
    tasks: [
      { id: 'a', title: 'Write the a file', body: 'WRITE a.txt a\nNEXT Polish the docs | WRITE docs.txt d' },
      { id: 'b', title: 'Write the b file', body: 'WRITE b.txt b\nSPLIT Write the c file | WRITE c.txt c' },
      { id: 'd', title: 'Write the d file', body: 'WRITE d.txt d\nNEXT Write the b file again | WRITE b2.txt b' },
    ],
  });
  r.setGrow(chain.id, false);
  await until(() => r.task(r.chains.get(chain.id), 'b').status === 'done', 30000, 'b done');
  r.setGrow(chain.id, true);
  await until(settled(r, chain.id), 30000, 'chain end');
  const c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done', c.pauseReason);
  const titles = c.tasks.filter((t) => !t.review).map((t) => t.title);
  assert.ok(!titles.includes('Polish the docs'), titles.join(' | '));
  assert.ok(titles.includes('Write the c file'));
  // growth on again: d's follow-up repeats no open task (b is done), so it ran
  assert.ok(titles.includes('Write the b file again'));
  assert.deepStrictEqual(c.proposals.map((p) => [p.title, p.by]), [['Polish the docs', 'a']]);
  assert.match(r.statusText(c), /Proposals held for the user \(1;/);
  assert.ok(fs.existsSync(path.join(c.workDir, 'c.txt')));
  r.dispose();
});
