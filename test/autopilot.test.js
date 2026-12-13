'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Autopilot } = require('../lib/autopilot');
const { AGENTS } = require('../lib/agents');

const FAKE = path.join(__dirname, 'fake-claude.js');
const made = [];
test.after(() => {
  for (const r of made) r.dispose();
});

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-test-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'T');
  git('config', 'user.email', 't@t');
  fs.writeFileSync(path.join(dir, 'README.md'), 'hi\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  return { dir, git };
}

function autopilot(over = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-data-'));
  // every agent run is the fake CLI, with the real Claude adapter's arguments
  const fakeSpawn = (bin, args, opts) => spawn(process.execPath, [FAKE, ...args], opts);
  const settings = { askMin: 0, maxAttempts: 2, failStreak: 5, idleMin: 0.05, legTimeoutMin: 2, ...over };
  const r = new Autopilot({ dataDir, settings: () => settings, agents: { claude: AGENTS.claude }, spawn: fakeSpawn, listMcp: async () => ['vice-agent-tools', 'claude.ai Box', 'heavyworks'] });
  made.push(r);
  return r;
}

/** Wait until fn() is true (or fail after ms). */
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

test('planner, tasks, commits on the autopilot branch, notes handed on', async () => {
  const { dir, git } = repo();
  const r = autopilot();
  const plan = JSON.stringify([
    { id: 'a', title: 'Write a', body: 'WRITE a.txt alpha\nNOTE a is alpha', agent: 'auto', tier: 'standard', size: 4, after: [] },
    { id: 'b', title: 'Write b', body: 'WRITE b.txt beta', agent: 'auto', tier: 'light', after: ['a'] },
  ]);
  const chain = await r.start({ goal: `Make two files\nPLAN ${plan}`, cwd: dir, workIn: 'worktree' });
  await until(settled(r, chain.id), 30000, 'chain end');
  const c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done', c.pauseReason);
  // plan, a, b, then the review before the end (it found nothing)
  assert.deepStrictEqual(c.tasks.map((t) => t.status), ['done', 'done', 'done', 'done']);
  assert.ok(c.tasks[3].review && c.tasks[3].found === 0);
  assert.strictEqual(c.title, 'Fake job');
  assert.ok(c.notes.includes('a is alpha') && c.notes.includes('plan note'));
  assert.strictEqual(c.tasks[2].after[0], c.tasks[1].id);
  // the difficulty estimate the user sees; none given is 0
  assert.deepStrictEqual([c.tasks[1].size, c.tasks[2].size], [4, 0]);
  // the user's folder is untouched; the work is on the branch
  assert.strictEqual(git('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');
  assert.ok(!fs.existsSync(path.join(dir, 'a.txt')));
  assert.match(git('show', `${c.branch}:b.txt`), /beta/);
  // the second leg's brief carried the first leg's note and summary
  assert.match(r.brief(c.id, 3), /a is alpha/);
  assert.match(r.brief(c.id, 3), /Write a: did it/);
  // a session id for take over
  assert.match(c.legs[1].sessionId, /^[0-9a-f-]{36}$/);
  // apply merges it
  await r.apply(c.id);
  assert.ok(fs.existsSync(path.join(dir, 'b.txt')));
  assert.strictEqual(r.chains.get(c.id).status, 'applied');
  r.dispose();
});

test('a failing check puts the folder back and retries with the output; then the task passes', async () => {
  const { dir } = repo();
  const r = autopilot();
  const marker = path.join(os.tmpdir(), `autopilot-marker-${Date.now()}`);
  const check = `node -e "process.exit(require('fs').existsSync('bad.txt')?1:0)"`;
  const chain = await r.start({ goal: 'g', cwd: dir, check, workIn: 'worktree', tasks: [{ title: 'Fix', body: `ONCE ${marker} WRITE bad.txt oops\nWRITE good.txt fine` }] });
  await until(settled(r, chain.id), 30000);
  const c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done', c.pauseReason);
  assert.strictEqual(c.legs[0].outcome, 'check');
  assert.strictEqual(c.legs[1].outcome, 'done');
  assert.ok(!fs.existsSync(path.join(c.workDir, 'bad.txt')), 'the failed work was undone');
  assert.ok(fs.existsSync(path.join(c.workDir, 'good.txt')));
  assert.match(r.brief(c.id, 2), /did not work: The check/);
  assert.match(r.brief(c.id, 2), /work\.patch/);
  r.dispose();
});

test('a check that fails before any change pauses the chain without charging a task', async () => {
  const { dir } = repo();
  const r = autopilot();
  const chain = await r.start({ goal: 'g', cwd: dir, check: 'node -e "process.exit(1)"', workIn: 'worktree', tasks: [{ title: 'T', body: 'WRITE x.txt x' }] });
  await until(settled(r, chain.id), 20000);
  const c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'paused');
  assert.strictEqual(c.pauseKind, 'check-broken');
  assert.strictEqual(c.legs.length, 0);
  r.dispose();
});

test('crashes retry, then the task fails and the chain reports it stuck', async () => {
  const { dir } = repo();
  const r = autopilot();
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ title: 'Crashy', body: 'WRITE half.txt h\nCRASH' }, { title: 'After', body: 'WRITE z.txt z', after: [] }] });
  // make "After" depend on "Crashy"
  const c0 = r.chains.get(chain.id);
  c0.tasks[1].after = [c0.tasks[0].id];
  await until(settled(r, chain.id), 30000);
  const c = r.chains.get(chain.id);
  assert.deepStrictEqual(c.legs.map((l) => l.outcome), ['error', 'error']);
  assert.strictEqual(c.tasks[0].status, 'failed');
  assert.strictEqual(c.status, 'paused');
  assert.strictEqual(c.pauseKind, 'stuck');
  assert.ok(!fs.existsSync(path.join(c.workDir, 'half.txt')), 'half-done work was put aside');
  assert.ok(fs.existsSync(path.join(r.legDir(c, 1), 'work.patch')));
  // skip it: the rest runs
  r.skip(c.id, c.tasks[0].id);
  await until(settled(r, chain.id), 20000);
  assert.strictEqual(r.chains.get(chain.id).status, 'done');
  r.dispose();
});

test('a question waits; the answer reaches the next attempt; a deadline takes the proposal', async () => {
  const { dir } = repo();
  const r = autopilot();
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ title: 'Ask', body: 'UNLESS-ANSWER BLOCK Keep old saves? | yes, keep them\nWRITE answered.txt ok' }] });
  await until(settled(r, chain.id), 20000);
  let c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'waiting');
  assert.strictEqual(c.tasks[0].question, 'Keep old saves?');
  assert.strictEqual(c.tasks[0].proposal, 'yes, keep them');
  r.answer(c.id, c.tasks[0].id, 'no, drop them');
  await until(settled(r, chain.id), 20000);
  c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done');
  assert.match(r.brief(c.id, 2), /The user answered your question "Keep old saves\?": no, drop them/);
  assert.strictEqual(c.decisions[0].by, 'user');

  // the same with a deadline
  const r2 = autopilot({ askMin: 0.001 });
  const { dir: dir2 } = repo();
  const ch2 = await r2.start({ goal: 'g', cwd: dir2, workIn: 'worktree', tasks: [{ title: 'Ask', body: 'UNLESS-ANSWER BLOCK Keep old saves? | yes, keep them\nWRITE answered.txt ok' }] });
  await until(() => r2.chains.get(ch2.id).status === 'waiting', 20000);
  await new Promise((res) => setTimeout(res, 120));
  r2.sweep();
  await until(settled(r2, ch2.id), 20000);
  const c2 = r2.chains.get(ch2.id);
  assert.strictEqual(c2.status, 'done');
  assert.strictEqual(c2.decisions[0].by, 'default');
  assert.strictEqual(c2.decisions[0].answer, 'yes, keep them');
  r.dispose();
  r2.dispose();
});

test('split: the rest comes right after, and tasks that waited on it wait on the rest too', async () => {
  const { dir } = repo();
  const r = autopilot();
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ id: 'big', title: 'Big', body: 'WRITE part1.txt 1\nSPLIT Part two | WRITE part2.txt 2' }, { id: 'end', title: 'End', body: 'WRITE end.txt e', after: ['big'] }] });
  await until(settled(r, chain.id), 30000);
  const c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done');
  const work = c.tasks.filter((t) => !t.review);
  assert.deepStrictEqual(work.map((t) => t.title), ['Big', 'Part two', 'End']);
  assert.ok(work[2].after.includes(work[1].id));
  assert.ok(work[1].grew && work[1].addedBy === 'big' && !work[0].grew);
  assert.deepStrictEqual(c.legs.filter((l) => l.kind !== 'plan').map((l) => l.task), ['big', work[1].id, 'end']);
  r.dispose();
});

test('a quiet agent is stopped by the watchdog', async () => {
  const { dir } = repo();
  const r = autopilot({ idleMin: 0.02, maxAttempts: 1 }); // ~1.2 s of silence
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ title: 'Hang', body: 'HANG' }] });
  await until(settled(r, chain.id), 20000);
  const c = r.chains.get(chain.id);
  assert.strictEqual(c.legs[0].outcome, 'stalled');
  assert.strictEqual(c.tasks[0].status, 'failed');
  r.dispose();
});

test('a usage limit rests the chain without charging the task, then goes on', async () => {
  const { dir } = repo();
  const r = autopilot();
  const marker = path.join(os.tmpdir(), `autopilot-limit-${Date.now()}`);
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ title: 'T', body: `ONCE ${marker} LIMIT\nWRITE t.txt t` }] });
  await until(settled(r, chain.id), 20000);
  let c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'resting');
  assert.ok(c.restUntil > Date.now() + 30 * 60000);
  assert.strictEqual(c.tasks[0].attempts, 0);
  c.restUntil = Date.now() - 1;
  r.sweep();
  await until(settled(r, chain.id), 20000);
  c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done');
  r.dispose();
});

test('a full context gets a wrap-up message; messages reach the running agent', async () => {
  const { dir } = repo();
  const r = autopilot();
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ title: 'Big context', body: 'BIGCTX' }, { title: 'Talk', body: 'WAITMSG' }] });
  await until(() => r.legs.has(chain.id) && r.legs.get(chain.id).task.title === 'Talk', 20000, 'talk leg');
  await until(() => r.chains.get(chain.id).canMessage !== false && r.view(chain.id).canMessage, 5000, 'stdin open');
  const res = r.message(chain.id, 'use tabs');
  assert.strictEqual(res.delivered, true);
  await until(settled(r, chain.id), 20000);
  const c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done', JSON.stringify({ why: c.pauseReason, legs: c.legs.map((l) => [l.task, l.outcome, l.summary]) }));
  assert.match(fs.readFileSync(path.join(c.workDir, 'wrap.txt'), 'utf8'), /context is getting full/);
  assert.match(fs.readFileSync(path.join(c.workDir, 'msg.txt'), 'utf8'), /use tabs/);
  assert.ok(c.tasks.some((t) => t.title === 'The rest' && t.status === 'done'));
  r.dispose();
});

test('take over stops the leg and keeps its work; Continue commits it and runs the task again', async () => {
  const { dir } = repo();
  const r = autopilot({ idleMin: 5 });
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ title: 'Slow', body: 'WRITE started.txt s\nWAITMSG' }] });
  await until(() => r.legs.has(chain.id) && fs.existsSync(path.join(r.chains.get(chain.id).workDir, 'started.txt')), 20000);
  const tk = await r.takeover(chain.id);
  assert.match(tk.sessionId, /^[0-9a-f-]{36}$/);
  let c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'paused');
  assert.strictEqual(c.pauseKind, 'takeover');
  assert.ok(fs.existsSync(path.join(c.workDir, 'started.txt')), 'the leg work stays for the user');
  // the user edits by hand, then continues; the task's next attempt must not wait for a message
  fs.writeFileSync(path.join(c.workDir, 'byhand.txt'), 'h');
  c.tasks[0].body = 'WRITE finished.txt f';
  await r.resume(chain.id);
  await until(settled(r, chain.id), 20000);
  c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done');
  assert.match(r.brief(c.id, 2), /worked on this task by hand/);
  r.dispose();
});

test('folder mode refuses a dirty folder and works on its own branch in place', async () => {
  const { dir, git } = repo();
  const r = autopilot();
  fs.writeFileSync(path.join(dir, 'README.md'), 'changed\n');
  await assert.rejects(r.start({ goal: 'g', cwd: dir, workIn: 'folder', tasks: [{ title: 'T', body: 'WRITE f.txt f' }] }), /uncommitted changes/);
  git('checkout', '--', 'README.md');
  fs.writeFileSync(path.join(dir, 'mine.txt'), 'untracked file of the user\n');
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'folder', tasks: [{ title: 'T', body: 'WRITE f.txt f\nCRASH' }] });
  await until(settled(r, chain.id), 20000);
  assert.ok(fs.existsSync(path.join(dir, 'mine.txt')), "the user's untracked file survives a reset");
  assert.ok(!fs.existsSync(path.join(dir, 'f.txt')));
  assert.strictEqual(git('rev-parse', '--abbrev-ref', 'HEAD').trim(), r.chains.get(chain.id).branch);
  await r.remove(chain.id, { deleteBranch: true });
  assert.strictEqual(git('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');
  r.dispose();
});

test('a restart picks a cut-off leg up again', async () => {
  const { dir } = repo();
  const r = autopilot({ idleMin: 5 });
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ title: 'T', body: 'WRITE cut.txt c\nWAITMSG' }] });
  await until(() => r.legs.has(chain.id) && fs.existsSync(path.join(r.chains.get(chain.id).workDir, 'cut.txt')), 20000);
  // simulate Vice dying: the process goes, chain.json says "running"
  r.flush();
  const run = r.legs.get(chain.id);
  run.proc.removeAllListeners('close');
  run.proc.kill();
  r.save(r.chains.get(chain.id), true);
  r.dispose();
  const r2 = new Autopilot({ dataDir: r.dataDir, settings: () => ({ idleMin: 5 }), agents: { claude: AGENTS.claude }, listMcp: async () => [], spawn: (b, a, o) => spawn(process.execPath, [FAKE, ...a], o) });
  made.push(r2);
  const c0 = JSON.parse(fs.readFileSync(path.join(r.dir(chain.id), 'chain.json'), 'utf8'));
  assert.strictEqual(c0.legs[0].outcome, 'running');
  // the next attempt must finish on its own
  c0.tasks[0].body = 'WRITE fine.txt f';
  fs.writeFileSync(path.join(r.dir(chain.id), 'chain.json'), JSON.stringify(c0));
  r2.load();
  await until(settled(r2, chain.id), 20000);
  const c = r2.chains.get(chain.id);
  assert.strictEqual(c.legs[0].outcome, 'interrupted');
  assert.strictEqual(c.status, 'done');
  assert.strictEqual(c.tasks[0].attempts, 0);
  assert.ok(!fs.existsSync(path.join(c.workDir, 'cut.txt')), 'the cut-off work was put back');
  r2.dispose();
});

test('an error while judging a leg leaves no zombie: the task goes back to pending and the chain pauses', async () => {
  const { dir } = repo();
  const r = autopilot();
  const judge = r.judge.bind(r);
  let thrown = 0;
  r.judge = async (...a) => {
    if (!thrown++) throw new Error('git reset failed: unable to unlink');
    return judge(...a);
  };
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ title: 'T', body: 'WRITE z.txt z' }] });
  await until(settled(r, chain.id), 20000, 'pause');
  let c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'paused');
  assert.match(c.pauseReason, /unable to unlink/);
  assert.strictEqual(c.tasks[0].status, 'pending');
  assert.strictEqual(c.legs[0].outcome, 'error');
  await r.resume(chain.id);
  await until(settled(r, chain.id), 20000, 'chain end');
  c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done', c.pauseReason);
  assert.strictEqual(c.tasks[0].status, 'done');
  r.dispose();
});

test('a restart never rolls back an old leg left "running": the commits after it stay', async () => {
  const { dir } = repo();
  const r = autopilot();
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ id: 'a', title: 'A', body: 'WRITE a.txt a' }, { id: 'b', title: 'B', body: 'WRITE b.txt b', after: ['a'] }] });
  await until(settled(r, chain.id), 30000, 'chain end');
  r.flush();
  r.dispose();
  const file = path.join(r.dir(chain.id), 'chain.json');
  const c0 = JSON.parse(fs.readFileSync(file, 'utf8'));
  // the first leg was left "running" by an error; a later leg committed on top of it
  c0.legs[0].outcome = 'running';
  c0.tasks[0].status = 'checking';
  fs.writeFileSync(file, JSON.stringify(c0));
  const r2 = new Autopilot({ dataDir: r.dataDir, settings: () => ({ idleMin: 5 }), agents: { claude: AGENTS.claude }, listMcp: async () => [], spawn: (b, a, o) => spawn(process.execPath, [FAKE, ...a], o) });
  made.push(r2);
  r2.load();
  await new Promise((res) => setTimeout(res, 500));
  const c = r2.chains.get(chain.id);
  assert.strictEqual(c.legs[0].outcome, 'interrupted');
  assert.ok(fs.existsSync(path.join(c.workDir, 'b.txt')), 'the later leg\'s work is still there');
  r2.dispose();
});

test('the work grows: follow-ups and a review add tasks, marked as new; a review that finds nothing ends it', async () => {
  const { dir } = repo();
  const r = autopilot();
  const missing = JSON.stringify([{ id: 'x', title: 'Missing piece', body: 'WRITE miss.txt m', agent: 'auto', tier: 'standard', after: [] }]);
  const chain = await r.start({ goal: `g\nREVIEW 1 PLAN ${missing}`, cwd: dir, workIn: 'worktree', tasks: [{ id: 'a', title: 'A', body: 'WRITE a.txt a\nNEXT Found | WRITE found.txt f' }] });
  await until(settled(r, chain.id), 30000, 'chain end');
  const c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done', c.pauseReason);
  assert.deepStrictEqual(c.tasks.map((t) => t.title), ['A', 'Found', 'Review against the goal', 'Missing piece', 'Review against the goal']);
  const [a, found, rev1, miss, rev2] = c.tasks;
  assert.ok(!a.grew && found.grew && found.addedBy === 'a' && found.origin === 'followup');
  assert.ok(miss.grew && miss.addedBy === rev1.id && miss.origin === 'review');
  assert.strictEqual(rev1.found, 1);
  assert.strictEqual(rev2.found, 0);
  assert.deepStrictEqual({ planned: r.counts(c).planned, grew: r.counts(c).grew }, { planned: 1, grew: 2 });
  assert.ok(fs.existsSync(path.join(c.workDir, 'miss.txt')));
  assert.ok(r.readLog(chain.id, 1).some((e) => e.k === 'grew' && /Found/.test(e.t)));
  assert.match(r.brief(chain.id, 3), /^You are the reviewer/);
  r.dispose();
});

test('keep going: reviews go on until two find nothing, then it pauses; turned off, it ends', async () => {
  const { dir } = repo();
  const r = autopilot();
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', keepGoing: true, tasks: [{ title: 'A', body: 'WRITE a.txt a' }] });
  await until(settled(r, chain.id), 30000, 'first pause');
  let c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'paused');
  assert.strictEqual(c.pauseKind, 'idle');
  assert.strictEqual(c.tasks.filter((t) => t.review).length, 2);
  assert.match(r.brief(chain.id, 2), /keep going until they stop it/);
  assert.match(r.brief(chain.id, 3), /The last review found nothing more/);
  await r.resume(chain.id);
  await until(settled(r, chain.id), 30000, 'second pause');
  assert.strictEqual(c.tasks.filter((t) => t.review).length, 4);
  r.setKeepGoing(chain.id, false);
  await r.resume(chain.id);
  await until(settled(r, chain.id), 30000, 'end');
  c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done');
  assert.strictEqual(c.tasks.filter((t) => t.review).length, 4);
  r.dispose();
});

test('decide on its own: a question goes on with the proposal at once; switching it on answers a waiting one', async () => {
  const { dir } = repo();
  const r = autopilot();
  const asked = [];
  r.on('ask', (ch, t) => asked.push(t.question));
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', decide: true, tasks: [{ title: 'Ask', body: 'UNLESS-ANSWER BLOCK Tabs or spaces? | Spaces\nWRITE style.txt s' }] });
  await until(settled(r, chain.id), 30000, 'end');
  const c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done', c.pauseReason);
  assert.deepStrictEqual(asked, []);
  assert.deepStrictEqual(c.decisions.map((d) => [d.question, d.answer, d.by]), [['Tabs or spaces?', 'Spaces', 'agent']]);
  assert.match(r.brief(chain.id, 1), /never end with "block"/);

  const { dir: dir2 } = repo();
  const chain2 = await r.start({ goal: 'g', cwd: dir2, workIn: 'worktree', tasks: [{ title: 'Ask', body: 'UNLESS-ANSWER BLOCK Q? | P\nWRITE q.txt q' }] });
  await until(() => r.chains.get(chain2.id).status === 'waiting', 30000, 'waiting');
  assert.strictEqual(asked.length, 1);
  r.setDecide(chain2.id, true);
  await until(settled(r, chain2.id), 30000, 'end 2');
  const c2 = r.chains.get(chain2.id);
  assert.strictEqual(c2.status, 'done', c2.pauseReason);
  assert.strictEqual(c2.decisions[0].by, 'agent');
  r.dispose();
});

test('the same failure again and again: a nudge first, then the leg is stopped', async () => {
  const { dir } = repo();
  const r = autopilot({ loopNudge: 2, maxAttempts: 1, review: false });
  const fails = 'RUN fail npm test || Error: boom at line 12\nRUN fail npm test || Error: boom at line 13\n';
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ title: 'Nudged', body: `${fails}WAITMSG\nWRITE ok.txt ok` }] });
  await until(settled(r, chain.id), 30000, 'nudged task');
  const c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done', c.pauseReason);
  assert.match(fs.readFileSync(path.join(c.workDir, 'msg.txt'), 'utf8'), /failed the same way 2 times/);

  const { dir: dir2 } = repo();
  const chain2 = await r.start({ goal: 'g', cwd: dir2, workIn: 'worktree', tasks: [{ title: 'Loops', body: `${fails}${fails}HANG` }] });
  await until(settled(r, chain2.id), 30000, 'stopped leg');
  const c2 = r.chains.get(chain2.id);
  assert.strictEqual(c2.legs[0].outcome, 'looping');
  assert.strictEqual(c2.tasks[0].status, 'failed');
  assert.match(c2.tasks[0].error, /failed the same way 4 times/);
  r.dispose();
});

test('agents get every MCP server a chat in the folder has, minus blocked ones; the list is cached', async () => {
  const { dir } = repo();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-data-'));
  const seen = [];
  let lists = 0;
  const r = new Autopilot({
    dataDir,
    settings: () => ({ askMin: 0, review: false, mcpBlock: ['heavyworks'] }),
    agents: { claude: AGENTS.claude },
    listMcp: async () => ((lists += 1), ['vice-agent-tools', 'claude.ai Box', 'heavyworks']),
    spawn: (bin, args, opts) => (seen.push(args), spawn(process.execPath, [FAKE, ...args], opts)),
  });
  made.push(r);
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ title: 'A', body: 'WRITE a.txt a' }, { title: 'B', body: 'WRITE b.txt b' }] });
  await until(settled(r, chain.id), 30000, 'end');
  assert.strictEqual(r.chains.get(chain.id).status, 'done');
  assert.strictEqual(seen.length, 2);
  assert.strictEqual(lists, 1, 'listed once, then cached');
  const allow = seen[0][seen[0].indexOf('--allowedTools') + 1].split(',');
  assert.ok(allow.includes('mcp__vice-agent-tools') && allow.includes('mcp__claude_ai_Box') && allow.includes('Skill'));
  assert.ok(!allow.includes('mcp__heavyworks'));
  r.dispose();
});
