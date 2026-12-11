'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Relay } = require('../lib/relay');
const { AGENTS } = require('../lib/agents');

const FAKE = path.join(__dirname, 'fake-claude.js');
const made = [];
test.after(() => {
  for (const r of made) r.dispose();
});

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'T');
  git('config', 'user.email', 't@t');
  fs.writeFileSync(path.join(dir, 'README.md'), 'hi\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  return { dir, git };
}

function relay(over = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-data-'));
  // every agent run is the fake CLI, with the real Claude adapter's arguments
  const fakeSpawn = (bin, args, opts) => spawn(process.execPath, [FAKE, ...args], opts);
  const settings = { askMin: 0, maxAttempts: 2, failStreak: 5, idleMin: 0.05, legTimeoutMin: 2, ...over };
  const r = new Relay({ dataDir, settings: () => settings, agents: { claude: AGENTS.claude }, spawn: fakeSpawn });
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

test('planner, tasks, commits on the relay branch, notes handed on', async () => {
  const { dir, git } = repo();
  const r = relay();
  const plan = JSON.stringify([
    { id: 'a', title: 'Write a', body: 'WRITE a.txt alpha\nNOTE a is alpha', agent: 'auto', tier: 'standard', after: [] },
    { id: 'b', title: 'Write b', body: 'WRITE b.txt beta', agent: 'auto', tier: 'light', after: ['a'] },
  ]);
  const chain = await r.start({ goal: `Make two files\nPLAN ${plan}`, cwd: dir, workIn: 'worktree' });
  await until(settled(r, chain.id), 30000, 'chain end');
  const c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done', c.pauseReason);
  assert.deepStrictEqual(c.tasks.map((t) => t.status), ['done', 'done', 'done']);
  assert.strictEqual(c.title, 'Fake job');
  assert.ok(c.notes.includes('a is alpha') && c.notes.includes('plan note'));
  assert.strictEqual(c.tasks[2].after[0], c.tasks[1].id);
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
  const r = relay();
  const marker = path.join(os.tmpdir(), `relay-marker-${Date.now()}`);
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
  const r = relay();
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
  const r = relay();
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
  const r = relay();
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
  const r2 = relay({ askMin: 0.001 });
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
  const r = relay();
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ id: 'big', title: 'Big', body: 'WRITE part1.txt 1\nSPLIT Part two | WRITE part2.txt 2' }, { id: 'end', title: 'End', body: 'WRITE end.txt e', after: ['big'] }] });
  await until(settled(r, chain.id), 30000);
  const c = r.chains.get(chain.id);
  assert.strictEqual(c.status, 'done');
  assert.deepStrictEqual(c.tasks.map((t) => t.title), ['Big', 'Part two', 'End']);
  assert.ok(c.tasks[2].after.includes(c.tasks[1].id));
  assert.deepStrictEqual(c.legs.map((l) => l.task), ['big', c.tasks[1].id, 'end']);
  r.dispose();
});

test('a quiet agent is stopped by the watchdog', async () => {
  const { dir } = repo();
  const r = relay({ idleMin: 0.02, maxAttempts: 1 }); // ~1.2 s of silence
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ title: 'Hang', body: 'HANG' }] });
  await until(settled(r, chain.id), 20000);
  const c = r.chains.get(chain.id);
  assert.strictEqual(c.legs[0].outcome, 'stalled');
  assert.strictEqual(c.tasks[0].status, 'failed');
  r.dispose();
});

test('a usage limit rests the chain without charging the task, then goes on', async () => {
  const { dir } = repo();
  const r = relay();
  const marker = path.join(os.tmpdir(), `relay-limit-${Date.now()}`);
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
  const r = relay();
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
  const r = relay({ idleMin: 5 });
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
  const r = relay();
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
  const r = relay({ idleMin: 5 });
  const chain = await r.start({ goal: 'g', cwd: dir, workIn: 'worktree', tasks: [{ title: 'T', body: 'WRITE cut.txt c\nWAITMSG' }] });
  await until(() => r.legs.has(chain.id) && fs.existsSync(path.join(r.chains.get(chain.id).workDir, 'cut.txt')), 20000);
  // simulate Vice dying: the process goes, chain.json says "running"
  r.flush();
  const run = r.legs.get(chain.id);
  run.proc.removeAllListeners('close');
  run.proc.kill();
  r.save(r.chains.get(chain.id), true);
  r.dispose();
  const r2 = new Relay({ dataDir: r.dataDir, settings: () => ({ idleMin: 5 }), agents: { claude: AGENTS.claude }, spawn: (b, a, o) => spawn(process.execPath, [FAKE, ...a], o) });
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
