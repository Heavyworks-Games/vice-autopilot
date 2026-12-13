'use strict';
// The Autopilot engine. A chain is one job in one folder: a planner leg splits the goal into tasks,
// then one fresh headless agent per task ("leg") works on the chain's own git branch. After each
// leg the engine commits, runs the chain's check and either keeps the work or puts the folder back
// and tries again. Nothing lives in an agent's context between legs: the state is this file's
// chain.json, the commits and short notes.
//
// Fail-safes: a leg that goes quiet (idleMin) or runs too long (legTimeoutMin) is stopped; a task
// has maxAttempts; failStreak failed legs in a row pause the chain; maxLegs / maxHours / maxTasks
// cap the chain; a usage limit rests the chain until it resets; a question waits askMin minutes,
// then the agent's own proposal is taken; a restart of Vice picks the chain up where it was.

const EventEmitter = require('events');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const G = require('./git');
const os = require('os');
const { AGENTS, resolveBin, parseMcpList } = require('./agents');
const { schemaFile } = require('./schemas');
const { planPrompt, reviewPrompt, taskPrompt, WRAP_MESSAGE, loopMessage, userMessage } = require('./prompt');

const TIERS = ['light', 'standard', 'heavy'];

const DEFAULTS = {
  agents: {
    // '' = the CLI's own default (the user's chosen model)
    claude: { enabled: true, bin: '', permission: 'sandbox', mcp: true, tiers: { light: { model: 'sonnet', effort: 'low' }, standard: { model: '', effort: '' }, heavy: { model: 'opus', effort: 'high' } } },
    codex: { enabled: false, bin: '', permission: 'sandbox', tiers: { light: { model: '', effort: 'low' }, standard: { model: '', effort: 'medium' }, heavy: { model: '', effort: 'high' } } },
    gemini: { enabled: false, bin: '', permission: 'sandbox', tiers: { light: { model: '', effort: '' }, standard: { model: '', effort: '' }, heavy: { model: '', effort: '' } } },
  },
  planner: 'claude',
  plannerTier: 'heavy',
  workIn: 'auto', // auto | worktree | folder
  maxLegs: 60,
  maxHours: 8,
  maxTasks: 60,
  maxAttempts: 2,
  failStreak: 3,
  legTimeoutMin: 60,
  idleMin: 15,
  checkTimeoutMin: 15,
  askMin: 10, // 0 = always wait for the user
  decide: false, // new chains: agents decide on their own instead of asking
  wrapPct: 60,
  review: true, // before a chain ends, an agent checks the branch against the goal and adds what is missing
  loopNudge: 3, // the same command failing the same way this many times: tell the agent to step back (twice as many: stop the leg); 0 = off
  mcpAllow: [], // MCP servers the agents may use; empty: every server the user has (minus the risky tools in agents.js)
  mcpBlock: [], // MCP servers the agents never get (by name, as claude mcp list shows it)
  mcpDeny: [], // more tools to refuse, as server__tool
  link: ['node_modules'],
  copy: ['.claude/settings.local.json'], // into a worktree (never committed): the project's own Claude settings
  notify: true,
  phone: true,
};

function mergeSettings(s = {}) {
  const out = { ...DEFAULTS, ...s, agents: {} };
  for (const id of Object.keys(DEFAULTS.agents)) {
    const mine = (s.agents || {})[id] || {};
    const tiers = {};
    for (const t of TIERS) tiers[t] = { ...DEFAULTS.agents[id].tiers[t], ...((mine.tiers || {})[t] || {}) };
    out.agents[id] = { ...DEFAULTS.agents[id], ...mine, tiers };
  }
  return out;
}

const DECIDE_YOURSELF = 'Decide it yourself: pick the most reasonable option that is easy to change later, go on with it, and note the decision.';
const LIMIT_RE = /usage limit|rate[ _-]?limit|quota|resource[ _-]?exhausted|too many requests|\b429\b|out of credits|insufficient credits|credit balance|limit (?:reached|exceeded)|hit your (?:usage )?limit/i;
const RUNNING = new Set(['planning', 'running']);
const OPEN_TASK = new Set(['pending', 'running', 'checking']);
const LOG_TAIL = 600;
const RAW_MAX = 30e6;
const DEFAULT_WINDOW = 200000;

// ---------------------------------------------------------------- telling a repeated task from a new one

const STOP_WORDS = new Set('the and for then with from into that this now its not all are was but out per via when after before about each than only also'.split(' '));
/** A title's meaningful words, lower case, simple plurals folded. */
function titleWords(title) {
  const words = String(title || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w))
    .map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
  return new Set(words);
}
/** How alike two titles are: shared words over all words (0..1); 0 below three shared words. */
function titleSimilarity(a, b) {
  const A = titleWords(a);
  const B = titleWords(b);
  if (A.size < 2 || B.size < 2) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n += 1;
  // two shared words say little ("Fix login bug" / "Fix signup bug")
  return n < 3 ? 0 : n / (A.size + B.size - n);
}
const TWIN_AT = 0.5;
/**
 * An open (or, with skipped, user-skipped) task that a new task's title repeats, or null. The rest of a
 * split task is only checked against open tasks: a skipped task may have been folded into the very task
 * that is splitting, and dropping its part would lose the work.
 */
function findTwin(chain, title, self = '', { skipped = true } = {}) {
  let best = null;
  let bestScore = TWIN_AT;
  for (const t of chain.tasks) {
    if (t.kind === 'plan' || t.review || t.id === self || !['pending', 'blocked', 'failed', 'running', 'checking', ...(skipped ? ['skipped'] : [])].includes(t.status)) continue;
    const score = titleSimilarity(title, t.title);
    if (score >= bestScore) {
      best = t;
      bestScore = score;
    }
  }
  return best;
}

const slug = (s, n = 28) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, n)
    .replace(/-+$/, '') || 'job';
const newId = () => `${Date.now().toString(36).slice(-5)}${Math.random().toString(36).slice(2, 4)}`;
const tail = (s, n) => (String(s || '').length > n ? `…${String(s).slice(-n)}` : String(s || ''));
const fmtMs = (ms) => {
  const s = Math.round((ms || 0) / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
};

/** `claude mcp list` in a folder: the server names a chat there has. */
function listMcpServers(bin, cwd) {
  const r = resolveBin(bin || 'claude');
  const env = { ...process.env };
  delete env.VICE_SESSION_ID;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.CLAUDECODE;
  return new Promise((resolve, reject) => {
    execFile(r.command, [...r.prefix, 'mcp', 'list'], { cwd, env, timeout: 90000, windowsHide: true, maxBuffer: 4e6 }, (err, stdout) => {
      const names = parseMcpList(stdout);
      if (err && !names.length) reject(err);
      else resolve(names);
    });
  });
}

/** The project's local MCP servers (claude mcp add -s local, kept in ~/.claude.json by folder) as an --mcp-config file. */
function projectMcpConfig(cwd, repo, dir) {
  try {
    const conf = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    const norm = (p) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const want = new Set([norm(cwd), norm(repo)]);
    const servers = {};
    for (const [p, v] of Object.entries(conf.projects || {})) if (want.has(norm(p))) Object.assign(servers, (v && v.mcpServers) || {});
    if (!Object.keys(servers).length) return '';
    const file = path.join(dir, 'mcp.json');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }, null, 2));
    return file;
  } catch {
    return '';
  }
}

function killTree(proc) {
  if (!proc || proc.exitCode != null) return;
  if (process.platform === 'win32') execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* gone */
    }
  }
}

/** A repo-relative path (link / copy); '' when it leaves the repo. */
function relPath(raw) {
  const p = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!p || p.startsWith('/') || /^[a-z]:/i.test(p) || p.split('/').some((x) => x === '..' || x === '' || x === '.git')) return '';
  return p;
}

class Autopilot extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dataDir
   * @param {() => object} [o.settings]
   * @param {object} [o.agents]       adapters (tests pass fakes)
   * @param {Function} [o.spawn]      child_process.spawn (tests)
   * @param {Function} [o.log]
   */
  constructor({ dataDir, settings = () => ({}), agents = AGENTS, spawn: spawnImpl = spawn, listMcp = null, log = () => {} }) {
    super();
    this.listMcp = listMcp || ((bin, cwd) => listMcpServers(bin, cwd));
    this.mcpCache = new Map(); // folder -> { at, names }
    this.dataDir = dataDir;
    this.settingsFn = settings;
    this.agents = agents;
    this.spawn = spawnImpl;
    this.log = log;
    this.chains = new Map();
    this.legs = new Map(); // chain id -> { proc, leg, task, parser, adapter, ... } of its running leg
    this.logs = new Map(); // `${chain}/${n}` -> entries
    this.saveTimers = new Map();
    this.busy = new Set(); // chains between legs (commit, check)
    this.starting = new Set(); // chains whose next step is being started: never two at once
    this.windows = {}; // model -> context window, learnt from results
    fs.mkdirSync(path.join(dataDir, 'chains'), { recursive: true });
    this.sweepTimer = setInterval(() => this.sweep(), 30000);
    if (this.sweepTimer.unref) this.sweepTimer.unref();
  }

  settings() {
    return mergeSettings(this.settingsFn() || {});
  }

  dispose() {
    clearInterval(this.sweepTimer);
    this.flush();
    for (const t of this.saveTimers.values()) clearTimeout(t);
    this.saveTimers.clear();
    for (const r of this.legs.values()) killTree(r.proc);
  }

  // ---------------------------------------------------------------- persistence

  dir(id) {
    return path.join(this.dataDir, 'chains', id);
  }

  legDir(chain, n) {
    return path.join(this.dir(chain.id), 'legs', String(n));
  }

  load() {
    const root = path.join(this.dataDir, 'chains');
    for (const id of fs.readdirSync(root)) {
      let chain;
      try {
        chain = JSON.parse(fs.readFileSync(path.join(root, id, 'chain.json'), 'utf8'));
      } catch (err) {
        this.log(`skipping chain ${id}: ${err.message}`);
        continue;
      }
      this.chains.set(chain.id, chain);
      // A leg cut off by a Vice restart: put the folder back and run its task again (no attempt
      // is charged: the agent did nothing wrong).
      const cut = chain.legs.filter((l) => l.outcome === 'running');
      for (const leg of cut) {
        leg.outcome = 'interrupted';
        leg.summary = 'Vice stopped while this leg ran.';
        leg.endedAt = leg.endedAt || chain.updatedAt || Date.now();
        const task = this.task(chain, leg.task);
        if (task && OPEN_TASK.has(task.status)) task.status = 'pending';
      }
      for (const t of chain.tasks) if (t.status === 'running' || t.status === 'checking') t.status = 'pending';
      // Only the chain's last leg may be put back: an older "running" leg was left behind by an error,
      // and resetting to its start would throw away every commit made by the legs after it.
      const lastLeg = chain.legs[chain.legs.length - 1];
      if (cut.length && cut[cut.length - 1] === lastLeg) {
        const leg = lastLeg;
        this.restore(chain, leg)
          .catch((err) => this.log(`chain ${chain.id}: restoring after a restart failed: ${err.message}`))
          .finally(() => {
            this.changed(chain);
            this.tick();
          });
      }
    }
    this.tick();
  }

  save(chain, now = false) {
    const write = () => {
      this.saveTimers.delete(chain.id);
      try {
        fs.mkdirSync(this.dir(chain.id), { recursive: true });
        const file = path.join(this.dir(chain.id), 'chain.json');
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(chain, null, 1));
        fs.renameSync(`${file}.tmp`, file);
      } catch (err) {
        this.log(`saving chain ${chain.id} failed: ${err.message}`);
      }
    };
    clearTimeout(this.saveTimers.get(chain.id));
    if (now) write();
    else this.saveTimers.set(chain.id, setTimeout(write, 300));
  }

  flush() {
    for (const chain of this.chains.values()) if (this.saveTimers.has(chain.id)) this.save(chain, true);
  }

  changed(chain) {
    chain.updatedAt = Date.now();
    this.save(chain);
    this.emit('change', chain.id);
  }

  /** A chain-level notice: kept on the chain (the UI shows the latest) and sent to the backend. */
  notice(chain, kind, text, { notify = false, title = '' } = {}) {
    chain.notices = chain.notices || [];
    chain.notices.push({ t: Date.now(), kind, text });
    if (chain.notices.length > 100) chain.notices.splice(0, chain.notices.length - 100);
    if (notify) this.emit('notify', chain, title || chain.title, text, kind);
  }

  // ---------------------------------------------------------------- lookups

  get(id) {
    const chain = this.chains.get(id) || [...this.chains.values()].find((c) => c.id.startsWith(String(id || '')) && id);
    if (!chain) throw new Error(`No autopilot chain "${id}".`);
    return chain;
  }

  task(chain, id) {
    return chain.tasks.find((t) => t.id === id) || null;
  }

  leg(chain, n) {
    return chain.legs.find((l) => l.n === Number(n)) || null;
  }

  activeMs(chain) {
    const now = Date.now();
    return chain.legs.reduce((sum, l) => sum + (l.outcome === 'running' ? now - l.startedAt : l.ms || 0), 0);
  }

  // ---------------------------------------------------------------- starting a chain

  /**
   * Start a chain. spec: { goal, cwd, check?, rules?, title?, tasks?: [{ title, body, agent?, tier?, after? }],
   * workIn?: 'auto' | 'worktree' | 'folder', link?: [], copy?: [], starter?: { sessionId, agent } }.
   * Without tasks a planner leg makes them.
   */
  async start(spec = {}) {
    const s = this.settings();
    const goal = String(spec.goal || '').trim();
    if (!goal) throw new Error('Give the goal: what the chain must get done.');
    const cwd = path.resolve(String(spec.cwd || ''));
    if (!spec.cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`Folder not found: ${spec.cwd || '(none)'}`);
    const repo = await G.topLevel(cwd);
    if (!repo) throw new Error(`${cwd} is not in a git repository. Autopilot commits after every task and puts the folder back when a task fails, so it needs git: run "git init" and commit once, then start again.`);
    const repoDir = path.resolve(repo);
    const sub = path.relative(repoDir, cwd);
    const hasHead = (await G.git(repoDir, ['rev-parse', '--verify', 'HEAD'], { allowFail: true })).code === 0;
    if (!hasHead) throw new Error('The repository has no commit yet. Commit once, then start again.');
    const baseBranch = await G.currentBranch(repoDir);
    const baseCommit = await G.head(repoDir);

    let workIn = spec.workIn || s.workIn;
    if (workIn !== 'worktree' && workIn !== 'folder') workIn = await this.pickWorkIn(repoDir, cwd);
    const id = newId();
    const title = String(spec.title || goal.split('\n')[0]).slice(0, 80);
    const branch = `autopilot/${slug(title)}-${id}`;
    if (workIn === 'folder') {
      for (const c of this.chains.values()) {
        if (c.workIn === 'folder' && c.repo === repoDir && !['applied', 'removed'].includes(c.status)) throw new Error(`Chain "${c.title}" already works in this folder. Finish or remove it first, or use workIn: "worktree".`);
      }
      const dirty = await G.dirtyTracked(repoDir);
      if (dirty.length) throw new Error(`The folder has uncommitted changes (${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? ', …' : ''}). Autopilot works on its own branch in this folder: commit or stash them first.`);
      await G.git(repoDir, ['checkout', '-q', '-b', branch]);
    }
    const chain = {
      id,
      title,
      goal,
      cwd,
      repo: repoDir,
      sub,
      baseBranch,
      baseCommit,
      branch,
      workIn,
      workDir: workIn === 'folder' ? cwd : '',
      check: String(spec.check || '').trim(),
      rules: String(spec.rules || '').trim(),
      link: (spec.link || s.link || []).map(relPath).filter(Boolean),
      copy: (spec.copy || s.copy || []).map(relPath).filter(Boolean),
      starter: spec.starter || {},
      status: 'running',
      pauseReason: '',
      keepGoing: !!spec.keepGoing,
      decide: spec.decide == null ? !!s.decide : !!spec.decide,
      reviews: 0,
      emptyReviews: 0,
      workSinceReview: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      limits: { maxLegs: s.maxLegs, maxHours: s.maxHours, maxTasks: s.maxTasks },
      baseline: null,
      notes: [],
      decisions: [],
      notices: [],
      tasks: [],
      legs: [],
      failStreak: 0,
    };
    if (workIn === 'worktree') {
      const wt = path.join(this.dir(id), 'wt');
      fs.mkdirSync(this.dir(id), { recursive: true });
      await G.addWorktree(repoDir, wt, branch, baseCommit);
      this.linkFolders(chain, wt);
      await this.copyInto(chain, wt);
      chain.workDir = sub ? path.join(wt, sub) : wt;
    }
    const given = Array.isArray(spec.tasks) ? spec.tasks.filter((t) => t && t.title) : [];
    if (given.length) {
      this.addTasks(chain, given, 'user');
    } else {
      chain.tasks.push({ id: 'plan', kind: 'plan', title: 'Plan the work', body: '', agent: s.planner, tier: s.plannerTier, after: [], status: 'pending', attempts: 0, hints: [], origin: 'autopilot' });
    }
    this.chains.set(id, chain);
    this.notice(chain, 'start', `Started on ${branch} (${workIn === 'worktree' ? 'in its own worktree' : 'in your folder'}).`);
    this.save(chain, true);
    this.emit('change', id);
    if (chain.check && given.length) this.baseline(chain).finally(() => this.tick());
    else this.tick();
    return chain;
  }

  /** Big repos and Unity projects work in the folder itself (a worktree would lack its caches). */
  async pickWorkIn(repo, cwd) {
    const unity = (d) => fs.existsSync(path.join(d, 'Assets')) && fs.existsSync(path.join(d, 'ProjectSettings'));
    if (unity(cwd) || unity(repo)) return 'folder';
    const { files, bytes } = await G.treeSize(repo);
    return files > 20000 || bytes > 300e6 ? 'folder' : 'worktree';
  }

  linkFolders(chain, dir) {
    for (const name of chain.link || []) {
      const src = path.join(chain.repo, name);
      const dst = path.join(dir, name);
      try {
        if (!fs.existsSync(src) || fs.existsSync(dst) || !fs.statSync(src).isDirectory()) continue;
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.symlinkSync(src, dst, 'junction');
      } catch (err) {
        this.log(`link ${name} failed: ${err.message}`);
      }
    }
  }

  unlinkFolders(chain, dir) {
    for (const name of chain.link || []) {
      try {
        const dst = path.join(dir, name);
        if (fs.lstatSync(dst).isSymbolicLink()) fs.unlinkSync(dst);
      } catch {
        /* not there */
      }
    }
  }

  async copyInto(chain, dir) {
    for (const rel of chain.copy || []) {
      const src = path.join(chain.repo, rel);
      const dst = path.join(dir, rel);
      try {
        if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
        await fs.promises.mkdir(path.dirname(dst), { recursive: true });
        await fs.promises.cp(src, dst, { recursive: true, errorOnExist: false, force: false });
      } catch (err) {
        this.log(`copy ${rel} failed: ${err.message}`);
      }
    }
  }

  excludes(chain) {
    return [...(chain.link || []), ...(chain.copy || [])];
  }

  /** Add tasks (from the plan, a split, follow-ups or the user), up to the chain's maxTasks. */
  addTasks(chain, list, origin, { after = [], by = '', grew = false, dedupe = false } = {}) {
    const s = this.settings();
    const cap = (chain.limits && chain.limits.maxTasks) || s.maxTasks;
    // skipped tasks do not count: folding many into one must not use up the limit
    const real = () => chain.tasks.filter((t) => t.kind !== 'plan' && t.status !== 'skipped').length;
    const taken = new Set(chain.tasks.map((t) => t.id));
    const idMap = new Map();
    const added = [];
    added.dropped = [];
    for (const raw of list) {
      // An agent's new task that an open (or user-skipped) task already covers is not added again: its
      // brief goes to that task as a hint, and tasks that waited on it wait on that one.
      const twin = dedupe ? findTwin(chain, raw.title, by, { skipped: origin !== 'split' }) : null;
      if (twin) {
        if (raw.id) idMap.set(String(raw.id), twin.id);
        if (twin.status !== 'skipped' && raw.body && raw.body !== raw.title) twin.hints.push(`Another agent${by ? ` (task ${by})` : ''} proposed this again as "${String(raw.title).slice(0, 120)}": ${String(raw.body).slice(0, 800)}`);
        added.dropped.push({ title: String(raw.title).slice(0, 160), twin: twin.id });
        this.notice(chain, 'dedupe', `Not added: "${String(raw.title).slice(0, 80)}" — ${twin.status === 'skipped' ? 'you skipped' : 'already covered by'} ${twin.id} "${twin.title.slice(0, 80)}".`);
        continue;
      }
      // Over the limit nothing is lost: an agent's task waits as a proposal for the user instead.
      if (real() >= cap && origin !== 'user') {
        chain.proposals = chain.proposals || [];
        chain.proposals.push({ title: String(raw.title).slice(0, 160), body: String(raw.body || ''), by: by || origin, at: Date.now(), why: 'limit' });
        added.held = (added.held || 0) + 1;
        this.notice(chain, 'cap', `Task limit (${cap}) reached: "${String(raw.title).slice(0, 80)}" waits as a proposal (autopilot_status lists it).`, { notify: true, title: `Autopilot: task limit reached in ${chain.title}` });
        continue;
      }
      let id = String(raw.id || '').replace(/[^\w.-]/g, '').slice(0, 20);
      if (!id || taken.has(id)) {
        let n = real() + 1;
        while (taken.has(`t${n}`)) n += 1;
        id = `t${n}`;
      }
      if (raw.id) idMap.set(String(raw.id), id);
      taken.add(id);
      const agent = ['claude', 'codex', 'gemini'].includes(raw.agent) ? raw.agent : 'auto';
      const t = {
        id,
        kind: 'task',
        title: String(raw.title).slice(0, 160),
        body: String(raw.body || ''),
        agent,
        tier: TIERS.includes(raw.tier) ? raw.tier : 'standard',
        after: [...after],
        // the estimate (1-5) the user sees; 0 when none was given
        size: Math.min(5, Math.max(0, Math.round(Number(raw.size) || 0))),
        rawAfter: Array.isArray(raw.after) ? raw.after.map(String) : [],
        status: 'pending',
        attempts: 0,
        hints: [],
        origin,
        addedAt: Date.now(),
      };
      // not in the first plan: the work grew while it ran
      if (grew) t.grew = true;
      if (by) t.addedBy = by;
      chain.tasks.push(t);
      added.push(t);
    }
    for (const t of added) {
      for (const a of t.rawAfter) {
        const mapped = idMap.get(a) || (taken.has(a) ? a : null);
        if (mapped && mapped !== t.id && !t.after.includes(mapped)) t.after.push(mapped);
      }
      delete t.rawAfter;
    }
    return added;
  }

  // ---------------------------------------------------------------- scheduling

  /** Which agent runs a task: its own when enabled, else Claude, else any enabled one. */
  agentFor(task) {
    const s = this.settings();
    const on = Object.keys(this.agents).filter((id) => s.agents[id] && s.agents[id].enabled);
    if (task.agent && task.agent !== 'auto' && on.includes(task.agent)) return task.agent;
    if (on.includes('claude')) return 'claude';
    return on[0] || null;
  }

  depsReady(chain, task) {
    return (task.after || []).every((d) => {
      const dep = this.task(chain, d);
      return !dep || dep.status === 'done' || dep.status === 'skipped';
    });
  }

  nextTask(chain) {
    return chain.tasks.find((t) => t.status === 'pending' && this.depsReady(chain, t)) || null;
  }

  tick() {
    for (const chain of this.chains.values()) {
      if (!RUNNING.has(chain.status) || this.legs.has(chain.id) || this.busy.has(chain.id) || this.starting.has(chain.id)) continue;
      this.starting.add(chain.id);
      this.advance(chain)
        .catch((err) => {
          this.log(`chain ${chain.id}: ${err.stack || err.message}`);
          this.pause(chain, `Autopilot hit an error: ${err.message}`, { notify: true });
        })
        .finally(() => this.starting.delete(chain.id));
    }
  }

  async advance(chain) {
    const s = this.settings();
    const task = this.nextTask(chain);
    if (!task) return this.settle(chain);
    // the chain's own limits
    const lim = chain.limits || {};
    if (chain.legs.length >= (lim.maxLegs || s.maxLegs)) return this.pause(chain, `Reached the limit of ${lim.maxLegs || s.maxLegs} legs. Continue allows more.`, { notify: true, kind: 'limits' });
    if (this.activeMs(chain) >= (lim.maxHours || s.maxHours) * 3600000) return this.pause(chain, `Reached the limit of ${lim.maxHours || s.maxHours} hours of work. Continue allows more.`, { notify: true, kind: 'limits' });
    if (!fs.existsSync(chain.workDir)) return this.pause(chain, `The working folder is gone: ${chain.workDir}`, { notify: true });
    const agent = this.agentFor(task);
    if (!agent) return this.pause(chain, 'No agent is turned on in Autopilot settings.', { notify: true });
    return this.runLeg(chain, task, agent);
  }

  /** Nothing can run: the chain is done, waits for an answer, or is stuck. */
  settle(chain) {
    const open = chain.tasks.filter((t) => !['done', 'skipped'].includes(t.status));
    if (!open.length && RUNNING.has(chain.status) && this.reviewDue(chain)) {
      const s = this.settings();
      const cap = (chain.limits && chain.limits.maxTasks) || s.maxTasks;
      if (chain.tasks.filter((t) => t.kind !== 'plan' && t.status !== 'skipped').length >= cap) return this.pause(chain, `Reached the limit of ${cap} tasks. Continue allows more.`, { notify: true, kind: 'limits' });
      this.addReview(chain);
      this.changed(chain);
      setTimeout(() => this.tick(), 0);
      return;
    }
    if (!open.length) {
      if (chain.status !== 'done') {
        chain.status = 'done';
        chain.endedAt = Date.now();
        const c = this.counts(chain);
        this.notice(chain, 'done', `All ${c.done} task(s) done${c.grew ? ` (${c.grew} of them found on the way)` : ''} in ${chain.legs.length} legs (${fmtMs(this.activeMs(chain))}). The work is on ${chain.branch}.`, { notify: true, title: `Autopilot done: ${chain.title}` });
        this.changed(chain);
      }
      return;
    }
    if (open.some((t) => t.status === 'blocked')) {
      if (chain.status !== 'waiting') {
        chain.status = 'waiting';
        this.changed(chain);
      }
      return;
    }
    const failed = open.filter((t) => t.status === 'failed');
    const why = failed.length ? `Stuck: ${failed.map((t) => `"${t.title}"`).join(', ')} failed, and what is left depends on ${failed.length > 1 ? 'them' : 'it'}. Retry or skip ${failed.length > 1 ? 'them' : 'it'}.` : 'Stuck: the remaining tasks wait on each other.';
    return this.pause(chain, why, { notify: true, kind: 'stuck' });
  }

  /** Before the chain ends: a review of the branch against the goal, once per round of new work; always when it keeps going. */
  reviewDue(chain) {
    if (chain.keepGoing) return true;
    if (!this.settings().review) return false;
    return !!chain.workSinceReview;
  }

  addReview(chain) {
    const s = this.settings();
    chain.reviews = (chain.reviews || 0) + 1;
    const hints = chain.emptyReviews ? ['The last review found nothing more. Look deeper this time: read the code the goal touches end to end, try the edge cases, look at tests, errors, robustness and polish.'] : [];
    chain.tasks.push({ id: `review${chain.reviews}`, kind: 'plan', review: true, round: chain.reviews, title: chain.keepGoing ? 'Review: find what is next' : 'Review against the goal', body: '', agent: s.planner, tier: s.plannerTier, after: [], status: 'pending', attempts: 0, hints, origin: 'autopilot', addedAt: Date.now() });
    chain.workSinceReview = false;
  }

  pause(chain, reason, { notify = false, kind = 'pause' } = {}) {
    chain.status = 'paused';
    chain.pauseReason = reason;
    chain.pauseKind = kind;
    this.notice(chain, kind, reason, { notify, title: `Autopilot paused: ${chain.title}` });
    this.changed(chain);
  }

  // ---------------------------------------------------------------- one leg

  async runLeg(chain, task, agentId) {
    const s = this.settings();
    const adapter = this.agents[agentId];
    const base = s.agents[agentId] || {};
    const tier = (base.tiers || {})[task.tier] || {};
    const cfg = { ...base, model: tier.model || '', effort: tier.effort || '', mcpAllow: s.mcpAllow, mcpDeny: s.mcpDeny };
    const n = chain.legs.length + 1;
    const dir = this.legDir(chain, n);
    fs.mkdirSync(dir, { recursive: true });

    const before = await G.head(chain.workDir);
    const untracked = [...(await G.untracked(chain.workDir))];
    fs.writeFileSync(path.join(dir, 'untracked.json'), JSON.stringify(untracked));
    const sessionId = adapter.resumable ? crypto.randomUUID() : '';
    const leg = {
      n,
      task: task.id,
      kind: task.kind,
      agent: agentId,
      model: [cfg.model || 'default model', cfg.effort].filter(Boolean).join(' · '),
      sessionId,
      startedAt: Date.now(),
      endedAt: null,
      ms: 0,
      outcome: 'running',
      summary: '',
      before,
      usage: { input: 0, output: 0 },
      ctxPct: 0,
      tools: 0,
    };
    chain.legs.push(leg);
    task.status = 'running';
    task.legs = [...(task.legs || []), n];
    if (chain.status === 'running' && task.kind === 'plan') chain.status = 'planning';

    const prompt = task.review ? reviewPrompt(chain, task, { agents: Object.keys(this.agents).filter((id) => s.agents[id] && s.agents[id].enabled), workDir: chain.workDir }) : task.kind === 'plan' ? planPrompt(chain, task, { agents: Object.keys(this.agents).filter((id) => s.agents[id] && s.agents[id].enabled), workDir: chain.workDir }) : taskPrompt(chain, task, { leg: n, workDir: chain.workDir, check: chain.check });
    fs.writeFileSync(path.join(dir, 'brief.md'), prompt);
    this.changed(chain);

    const kind = task.kind === 'plan' ? 'plan' : 'task';
    if (agentId === 'claude' && base.mcp !== false) {
      const block = new Set((s.mcpBlock || []).map((x) => String(x).toLowerCase()));
      cfg.mcpServers = (await this.mcpServers(base.bin, chain.cwd)).filter((n) => !block.has(n.toLowerCase()));
      // a worktree is another folder to Claude: give it the project's own (local) servers too
      if (chain.workIn === 'worktree') cfg.mcpConfig = projectMcpConfig(chain.cwd, chain.repo, dir);
    }
    const spec = adapter.command({ bin: base.bin, cwd: chain.workDir, prompt, cfg, kind, sessionId, title: `Autopilot · ${chain.title} · ${task.title}`, box: dir, timeoutMs: s.legTimeoutMin * 60000, schemaPath: schemaFile(kind, path.join(this.dataDir, 'schemas')) });
    const parser = adapter.parser({ cwd: chain.workDir });
    this.addLog(chain, leg, [{ k: 'info', t: `Leg ${n} · ${adapter.name} · ${leg.model} · ${task.review ? 'reviewing the branch against the goal' : task.kind === 'plan' ? 'planning' : task.title}` }]);

    const env = { ...process.env };
    delete env.VICE_SESSION_ID; // its tools must not act on the user's chat
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.CLAUDECODE;
    Object.assign(env, spec.env || {});
    let proc;
    try {
      proc = this.spawn(spec.bin, spec.args, { cwd: spec.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      return this.legEnded(chain, task, leg, { spawnError: err, parser, adapter, code: null, stderr: '' });
    }
    const run = { proc, leg, task, adapter, parser, last: Date.now(), wrapped: false, stopping: '', stdinOpen: true, cmds: new Map(), repeats: new Map() };
    this.legs.set(chain.id, run);
    const raw = fs.createWriteStream(path.join(dir, 'raw.jsonl'), { flags: 'a' });
    let rawBytes = 0;
    let stderr = '';
    let buf = '';
    let spawnError = null;
    const closeStdin = () => {
      if (!run.stdinOpen) return;
      run.stdinOpen = false;
      try {
        proc.stdin.end();
      } catch {
        /* gone */
      }
    };
    run.closeStdin = closeStdin;
    const onLine = (line) => {
      if (rawBytes < RAW_MAX) {
        rawBytes += line.length + 1;
        raw.write(`${line}\n`);
      }
      this.emit('raw', chain.id, n, line.length > 4000 ? `${line.slice(0, 4000)}…` : line);
      let entries = [];
      try {
        entries = parser.line(line);
      } catch (err) {
        this.log(`parser: ${err.message}`);
      }
      this.addLog(chain, leg, entries);
      for (const e of entries) {
        if (['read', 'edit', 'run', 'search', 'tool'].includes(e.k)) leg.tools += 1;
        if (e.k === 'run' && e.id) run.cmds.set(e.id, e.t);
        else if (e.k === 'end' && e.ok === false && run.cmds.has(e.ref)) this.watchLoop(chain, run, run.cmds.get(e.ref), e.out);
      }
      const st = parser.st;
      if (st.sessionId && !leg.sessionId) leg.sessionId = st.sessionId;
      if (st.ctx) {
        const win = st.window || this.windows[st.model] || DEFAULT_WINDOW;
        leg.ctxPct = Math.max(leg.ctxPct, Math.min(100, Math.round((st.ctx / win) * 100)));
        if (!run.wrapped && leg.ctxPct >= s.wrapPct && adapter.streamInput && run.stdinOpen) {
          run.wrapped = true;
          this.write(run, adapter.message(WRAP_MESSAGE));
          this.addLog(chain, leg, [{ k: 'info', t: `Context at ${leg.ctxPct}%: asked the agent to wrap up and hand the rest on.` }]);
        }
      }
      // the CLI waits for more input after its result: end it
      if (st.done && adapter.streamInput) closeStdin();
    };
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => {
      run.last = Date.now();
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        if (line) onLine(line);
      }
      this.emitSoon(chain);
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => {
      run.last = Date.now();
      stderr = tail(stderr + d, 6000);
    });
    proc.on('error', (err) => {
      spawnError = err;
    });
    proc.stdin.on('error', () => {
      run.stdinOpen = false;
    });
    if (adapter.streamInput) this.write(run, adapter.message(prompt));
    else {
      if (spec.stdin != null) proc.stdin.end(spec.stdin);
      else proc.stdin.end();
      run.stdinOpen = false;
    }
    // watchdog: quiet for idleMin, or longer than legTimeoutMin
    const watch = setInterval(() => {
      const now = Date.now();
      if (now - leg.startedAt > s.legTimeoutMin * 60000) {
        run.stopping = run.stopping || 'timeout';
        killTree(proc);
      } else if (now - run.last > s.idleMin * 60000) {
        run.stopping = run.stopping || 'stalled';
        killTree(proc);
      }
    }, Math.min(30000, s.idleMin * 60000));
    if (watch.unref) watch.unref();

    const code = await new Promise((resolve) => {
      let done = false;
      const fin = (c) => {
        if (!done) (done = true), resolve(c);
      };
      proc.on('close', fin);
      proc.on('error', () => setTimeout(() => fin(null), 50));
    });
    clearInterval(watch);
    if (buf.trim()) onLine(buf.trim());
    raw.end();
    this.legs.delete(chain.id);
    return this.legEnded(chain, task, leg, { spawnError, parser, adapter, code, stderr, stopping: run.stopping, loopCmd: run.loopCmd });
  }

  /** The same command failing the same way again and again: first a nudge, then the leg stops. */
  watchLoop(chain, run, cmd, out) {
    const s = this.settings();
    if (!(s.loopNudge > 0) || run.stopping) return;
    const norm = (x) => String(x || '').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
    const key = `${norm(cmd)}\n${norm(out).slice(-400)}`;
    const n = (run.repeats.get(key) || 0) + 1;
    run.repeats.set(key, n);
    if (n === s.loopNudge && run.adapter.streamInput && run.stdinOpen) {
      this.write(run, run.adapter.message(loopMessage(cmd, n)));
      this.addLog(chain, run.leg, [{ k: 'info', t: `\`${String(cmd).slice(0, 120)}\` failed the same way ${n} times: told the agent to step back and try another way.` }]);
    } else if (n >= s.loopNudge * 2) {
      run.stopping = 'looping';
      run.loopCmd = cmd;
      killTree(run.proc);
    }
  }

  /** The MCP servers a chat in this folder has (cached for a while: listing them starts each one). */
  async mcpServers(bin, cwd) {
    const key = path.resolve(cwd).toLowerCase();
    const hit = this.mcpCache.get(key);
    if (hit && Date.now() - hit.at < 30 * 60000) return hit.names;
    let names = [];
    try {
      names = await this.listMcp(bin, cwd);
    } catch (err) {
      this.log(`mcp list failed: ${err.message}`);
      if (hit) return hit.names;
    }
    this.mcpCache.set(key, { at: Date.now(), names });
    return names;
  }

  write(run, text) {
    if (!run.stdinOpen) return false;
    try {
      run.proc.stdin.write(text);
      return true;
    } catch {
      return false;
    }
  }

  emitSoon(chain) {
    if (this.saveTimers.has(`e:${chain.id}`)) return;
    this.saveTimers.set(
      `e:${chain.id}`,
      setTimeout(() => {
        this.saveTimers.delete(`e:${chain.id}`);
        this.emit('change', chain.id);
      }, 500),
    );
  }

  /** Put the folder back to where the leg started; its work is kept as a patch file (or null). */
  async restore(chain, leg, { keepPatch = true } = {}) {
    if (!leg.before || !fs.existsSync(chain.workDir)) return null;
    let patchFile = null;
    if (keepPatch) {
      const patch = await G.patchSince(chain.workDir, leg.before).catch(() => '');
      if (patch.trim()) {
        patchFile = path.join(this.legDir(chain, leg.n), 'work.patch');
        fs.writeFileSync(patchFile, patch);
      }
    }
    let keep = new Set();
    try {
      keep = new Set(JSON.parse(fs.readFileSync(path.join(this.legDir(chain, leg.n), 'untracked.json'), 'utf8')));
    } catch {
      /* none saved: keep every untracked file (never delete what we do not know) */
      keep = await G.untracked(chain.workDir);
    }
    for (const name of chain.link || []) keep.add(name);
    await G.resetTo(chain.workDir, leg.before, keep);
    return patchFile;
  }

  async legEnded(chain, task, leg, { spawnError, parser, adapter, code, stderr, stopping, loopCmd }) {
    const s = this.settings();
    const st = parser.end();
    leg.endedAt = Date.now();
    leg.ms = leg.endedAt - leg.startedAt;
    leg.usage = { input: st.usage.input || 0, output: st.usage.output || 0, cached: st.usage.cached || 0 };
    if (st.costUsd) leg.costUsd = st.costUsd;
    if (st.window && st.model) this.windows[st.model] = st.window;
    if (st.sessionId) leg.sessionId = st.sessionId;
    if (st.denials) leg.denials = st.denials;
    this.busy.add(chain.id);
    try {
      return await this.judge(chain, task, leg, { spawnError, st, adapter, code, stderr, stopping, loopCmd, s });
    } catch (err) {
      // Never leave a zombie: a leg that threw while being judged (a failed git reset, a locked file)
      // used to stay "running" and its task "checking" forever, so nothing could skip or retry it.
      this.log(`chain ${chain.id}: judging leg ${leg.n} failed: ${err.stack || err.message}`);
      if (leg.outcome === 'running' || !leg.outcome) {
        leg.outcome = 'error';
        leg.summary = `Autopilot hit an error after this leg: ${err.message}`;
      }
      if (task.status === 'running' || task.status === 'checking') task.status = 'pending';
      task.hints.push(`Attempt after leg ${leg.n} ended in an Autopilot error: ${String(err.message).slice(0, 400)}`);
      if (task.hints.length > 6) task.hints.splice(0, task.hints.length - 6);
      this.pause(chain, `Autopilot hit an error after leg ${leg.n} ("${task.title}"): ${String(err.message).slice(0, 400)}. The task is back to pending; check the working folder, then Continue.`, { notify: true });
    } finally {
      this.busy.delete(chain.id);
      if (chain.status === 'planning') chain.status = 'running';
      this.changed(chain);
      if (chain.pauseAfterLeg && RUNNING.has(chain.status)) {
        chain.pauseAfterLeg = false;
        this.pause(chain, 'Paused by you.');
      }
      setTimeout(() => this.tick(), 0);
    }
  }

  async judge(chain, task, leg, { spawnError, st, adapter, code, stderr, stopping, loopCmd, s }) {
    const end = (outcome, summary) => {
      leg.outcome = outcome;
      leg.summary = summary;
      const kind = outcome === 'block' ? 'ask' : ['done', 'split', 'plan', 'takeover', 'stopped'].includes(outcome) ? 'info' : 'error';
      this.addLog(chain, leg, [{ k: kind, t: outcome === 'block' ? String(summary).slice(0, 400) : `${outcome}: ${String(summary).split('\n')[0].slice(0, 300)}` }]);
    };
    // stopped by the user
    if (stopping === 'takeover') {
      end('takeover', 'You took over this leg in a chat.');
      task.status = 'pending';
      return;
    }
    if (stopping === 'stop') {
      const patch = await this.restore(chain, leg);
      end('stopped', 'Stopped by you.');
      task.status = 'pending';
      if (patch) task.hints.push(`An earlier attempt was stopped part way; its unfinished work is in ${patch} (apply it with "git apply" if it helps).`);
      return;
    }
    if (spawnError) {
      await this.restore(chain, leg, { keepPatch: false });
      const missing = spawnError.code === 'ENOENT';
      end('error', `${adapter.name} could not start: ${spawnError.message}`);
      task.status = 'pending';
      return this.pause(chain, missing ? `${adapter.name}'s CLI was not found. Install it or set its path in Autopilot settings, then Continue.` : `${adapter.name} could not start: ${spawnError.message}`, { notify: true });
    }
    // usage limit: not the task's fault; rest until it resets
    const errText = [st.error, stderr].filter(Boolean).join('\n');
    if (st.limited || (!st.result && LIMIT_RE.test(errText))) {
      const patch = await this.restore(chain, leg);
      end('quota', `${adapter.name} hit its usage limit.`);
      task.status = 'pending';
      if (patch) task.hints.push(`An earlier attempt hit a usage limit part way; its unfinished work is in ${patch} (apply it with "git apply" if it helps).`);
      const until = (st.limited && st.limited.resetsAt) || Date.now() + 30 * 60000;
      chain.status = 'resting';
      chain.restUntil = Math.max(until, Date.now() + 60000);
      this.notice(chain, 'quota', `${adapter.name} hit its usage limit. The chain waits until ${new Date(chain.restUntil).toLocaleString()} and then goes on by itself.`, { notify: true, title: `Autopilot waiting: ${chain.title}` });
      return;
    }
    const result = st.result;
    if (!result && stopping === 'looping') {
      return this.failAttempt(chain, task, leg, 'looping', `The agent kept running \`${String(loopCmd).slice(0, 200)}\` and it failed the same way ${s.loopNudge * 2} times, even after being told to step back. Find the cause another way (read the error and the code it points at) instead of running it again.`);
    }
    if (!result) {
      const why = stopping === 'timeout' ? `ran longer than ${s.legTimeoutMin} min` : stopping === 'stalled' ? `went quiet for ${s.idleMin} min` : st.error || tail(String(stderr || '').trim(), 600) || `ended without a result (exit code ${code})`;
      return this.failAttempt(chain, task, leg, stopping === 'timeout' ? 'timeout' : stopping === 'stalled' ? 'stalled' : 'error', `The agent ${why}.`);
    }
    leg.result = { action: result.action, summary: result.summary };

    if (result.action === 'block') {
      const patch = await this.restore(chain, leg);
      end('block', result.question || result.summary);
      task.status = 'blocked';
      task.question = result.question || result.summary || '(no question given)';
      task.proposal = result.proposal || '';
      task.askedAt = Date.now();
      task.deadline = task.proposal && s.askMin > 0 ? Date.now() + s.askMin * 60000 : 0;
      if (patch) task.hints.push(`Before asking, an earlier attempt changed some files; that work is in ${patch} (apply it with "git apply" if it still fits).`);
      chain.failStreak = 0;
      // full autonomy: it goes on with its own proposal at once
      if (chain.decide) return this.answerTask(chain, task, task.proposal || DECIDE_YOURSELF, 'agent');
      this.emit('ask', chain, task);
      return;
    }

    if (task.review) {
      await this.restore(chain, leg, { keepPatch: false });
      const list = Array.isArray(result.tasks) ? result.tasks : [];
      const added = list.length ? this.addTasks(chain, list, 'review', { by: task.id, grew: true, dedupe: true }) : [];
      this.addNotes(chain, result.notes);
      task.status = 'done';
      task.found = added.length;
      task.summary = result.summary || (added.length ? `${added.length} more task(s)` : 'Nothing left to do.');
      chain.failStreak = 0;
      if (added.length) {
        chain.emptyReviews = 0;
        this.addLog(chain, leg, [{ k: 'grew', t: `+${added.length} new task${added.length === 1 ? '' : 's'}: ${added.map((t) => t.title).join(' · ')}` }]);
        end('plan', task.summary);
        return;
      }
      chain.emptyReviews = (chain.emptyReviews || 0) + 1;
      end('plan', `Nothing left: ${task.summary}`);
      if (chain.keepGoing && chain.emptyReviews >= 2) this.pause(chain, 'Two reviews in a row found nothing more worth doing. Add a task or change the house rules, then Continue to look again.', { notify: true, kind: 'idle' });
      return;
    }

    if (task.kind === 'plan') {
      await this.restore(chain, leg, { keepPatch: false });
      if (result.action !== 'plan' || !result.tasks.length) return this.failAttempt(chain, task, leg, 'error', 'The planner gave no tasks.');
      const added = this.addTasks(chain, result.tasks, 'plan');
      if (!added.length) return this.failAttempt(chain, task, leg, 'error', 'None of the planned tasks could be added.');
      task.found = added.length;
      if (result.title && chain.title === chain.goal.split('\n')[0].slice(0, 80)) chain.title = result.title.slice(0, 80);
      if (!chain.check && result.check) chain.check = result.check.slice(0, 300);
      this.addNotes(chain, result.notes);
      task.status = 'done';
      task.summary = result.summary || `${added.length} task(s)`;
      end('plan', `${added.length} task(s): ${task.summary}`);
      chain.failStreak = 0;
      if (chain.check) {
        const ok = await this.baseline(chain);
        if (!ok) return;
      }
      return;
    }

    // done or split: commit, check, keep or undo
    let commit = null;
    try {
      commit = await G.commitAll(chain.workDir, `autopilot: ${task.title}`, this.excludes(chain));
    } catch (err) {
      const patchFile = await this.restore(chain, leg).catch(() => null);
      return this.failAttempt(chain, task, leg, 'error', `Autopilot could not commit the work: ${err.message}`, { patchFile });
    }
    if (chain.check && commit) {
      task.status = 'checking';
      this.changed(chain);
      const r = await this.runCheck(chain);
      task.check = { ok: r.ok, output: tail(r.output, 4000), ms: r.ms };
      this.addLog(chain, leg, [{ k: 'run', t: chain.check, id: `check-${leg.n}`, d: 'check' }, { k: 'end', ref: `check-${leg.n}`, ok: r.ok, out: tail(r.output, 2000) }]);
      if (!r.ok) {
        // keep the failed work as a patch for the next attempt, then undo the commit
        const patch = (await G.diff(chain.workDir, leg.before, commit).catch(() => '')) || '';
        let patchFile = null;
        if (patch.trim()) {
          patchFile = path.join(this.legDir(chain, leg.n), 'work.patch');
          fs.writeFileSync(patchFile, patch);
        }
        // A file the check's tools still hold (a build server, an IDE) makes the reset fail with
        // "unable to unlink": wait for the lock to go, and never throw from here.
        let resetErr = null;
        for (let i = 0; i < 6; i++) {
          try {
            await G.git(chain.workDir, [...G.WT_ARGS, 'reset', '-q', '--hard', leg.before], { env: G.WT_ENV });
            resetErr = null;
            break;
          } catch (err) {
            resetErr = err;
            await new Promise((r) => setTimeout(r, 5000));
          }
        }
        if (resetErr) {
          await this.failAttempt(chain, task, leg, 'check', `The check \`${chain.check}\` failed, and undoing the commit failed too (${resetErr.message.slice(0, 300)}). Its output ends with:\n${tail(r.output, 1200)}`, { patchFile });
          this.pause(chain, `The check failed after "${task.title}" and Autopilot could not undo its commit: ${resetErr.message.slice(0, 300)}. A tool probably holds a file in the working folder. Run \`git reset --hard ${leg.before}\` there once it is free, then Continue.`, { notify: true });
          return;
        }
        return this.failAttempt(chain, task, leg, 'check', `The check \`${chain.check}\` failed after this task. Its output ends with:\n${tail(r.output, 1500)}`, { patchFile });
      }
    }
    if (commit) {
      task.commit = commit;
      task.base = leg.before;
      task.changed = await G.changedFiles(chain.workDir, leg.before, commit).catch(() => []);
      task.diffstat = await G.diffStat(chain.workDir, leg.before, commit).catch(() => '');
    } else {
      task.diffstat = 'no file changes';
    }
    leg.commit = commit;
    task.status = 'done';
    task.summary = result.summary;
    task.question = '';
    chain.failStreak = 0;
    chain.workSinceReview = true;
    this.addNotes(chain, result.notes);
    // Growth held back by the user: follow-ups (not the rest of a split task) wait as proposals.
    if (result.next.length && result.action !== 'split' && chain.grow === false) {
      chain.proposals = chain.proposals || [];
      for (const n of result.next) chain.proposals.push({ title: String(n.title).slice(0, 160), body: String(n.body || ''), by: task.id, at: Date.now() });
      this.addLog(chain, leg, [{ k: 'grew', t: `${result.next.length} proposal${result.next.length === 1 ? '' : 's'} held for you (new tasks are off): ${result.next.map((n) => n.title).join(' · ')}` }]);
    } else if (result.next.length) {
      const deps = chain.tasks.filter((t) => t.after.includes(task.id));
      const added = this.addTasks(chain, result.next, result.action === 'split' ? 'split' : 'followup', { after: [task.id], by: task.id, grew: true, dedupe: true });
      if (added.length) this.addLog(chain, leg, [{ k: 'grew', t: `+${added.length} new task${added.length === 1 ? '' : 's'} (${result.action === 'split' ? 'the rest of this one' : 'found while working'}): ${added.map((t) => t.title).join(' · ')}` }]);
      if (added.dropped.length) this.addLog(chain, leg, [{ k: 'grew', t: `Not added again: ${added.dropped.map((d) => `${d.title} (= ${d.twin})`).join(' · ')}` }]);
      // tasks that waited on this one now wait on its remaining parts too (or on the open task that covers a part)
      if (result.action === 'split') {
        const covering = added.dropped.map((d) => this.task(chain, d.twin)).filter((t) => t && t.status !== 'skipped');
        for (const d of deps) for (const a of [...added, ...covering]) if (a.id !== d.id && !d.after.includes(a.id)) d.after.push(a.id);
      }
      // a split's parts come right after it, before the rest of the plan
      if (added.length && result.action === 'split') {
        const idx = chain.tasks.indexOf(task);
        chain.tasks = chain.tasks.filter((t) => !added.includes(t));
        chain.tasks.splice(idx + 1, 0, ...added);
      }
    }
    end(result.action === 'split' ? 'split' : 'done', result.summary || 'done');
  }

  /** An attempt that did not work: the task runs again with a note, or fails after maxAttempts. */
  async failAttempt(chain, task, leg, outcome, why, { patchFile } = {}) {
    const s = this.settings();
    if (task.kind === 'plan') await this.restore(chain, leg, { keepPatch: false }).catch(() => null);
    else if (outcome !== 'check' && !patchFile) patchFile = await this.restore(chain, leg).catch(() => null);
    leg.outcome = outcome;
    leg.summary = why;
    this.addLog(chain, leg, [{ k: 'error', t: `${outcome}: ${why.split('\n')[0].slice(0, 300)}` }]);
    task.attempts = (task.attempts || 0) + 1;
    task.error = why;
    chain.failStreak = (chain.failStreak || 0) + 1;
    const hint = [`Attempt ${task.attempts} did not work: ${why}`];
    if (patchFile) hint.push(`Its work is in ${patchFile}; apply it with "git apply" only if it helps.`);
    task.hints.push(hint.join(' '));
    if (task.hints.length > 6) task.hints.splice(0, task.hints.length - 6);
    if (task.attempts >= s.maxAttempts) {
      task.status = 'failed';
      this.notice(chain, 'failed', `"${task.title}" failed ${task.attempts} times. Last: ${why.split('\n')[0].slice(0, 200)}`, { notify: true, title: `Autopilot: a task failed` });
    } else task.status = 'pending';
    if (chain.failStreak >= s.failStreak && RUNNING.has(chain.status)) {
      chain.failStreak = 0;
      this.pause(chain, `${s.failStreak} legs in a row did not work. Look at the last one, then Continue.`, { notify: true, kind: 'failstreak' });
    }
  }

  addNotes(chain, notes) {
    for (const n of notes || []) {
      const t = String(n).trim().slice(0, 400);
      if (t && !chain.notes.includes(t)) chain.notes.push(t);
    }
    if (chain.notes.length > 30) chain.notes.splice(0, chain.notes.length - 30);
  }

  /** The check on the untouched branch: if it fails there, no task can pass it. */
  async baseline(chain) {
    if (!chain.check || (chain.baseline && chain.baseline.ok)) return true;
    this.busy.add(chain.id);
    try {
      const r = await this.runCheck(chain);
      chain.baseline = { ok: r.ok, ms: r.ms, output: r.ok ? '' : tail(r.output, 3000) };
      if (!r.ok) {
        this.pause(chain, `The check \`${chain.check}\` fails before any change, so no task could pass it. Fix the project or change the check, then Continue. Its output ends with:\n${tail(r.output, 1200)}`, { notify: true, kind: 'check-broken' });
        return false;
      }
      return true;
    } finally {
      this.busy.delete(chain.id);
      this.changed(chain);
    }
  }

  runCheck(chain) {
    const s = this.settings();
    return new Promise((resolve) => {
      const t0 = Date.now();
      let output = '';
      let p;
      try {
        p = spawn(chain.check, { cwd: chain.workDir, shell: true, windowsHide: true, env: { ...process.env, CI: '1', FORCE_COLOR: '0' } });
      } catch (err) {
        resolve({ ok: false, output: err.message, ms: 0 });
        return;
      }
      const add = (d) => (output = tail(output + d, 20000));
      p.stdout.on('data', add);
      p.stderr.on('data', add);
      const timer = setTimeout(() => {
        output += `\n(check timed out after ${s.checkTimeoutMin} min)`;
        killTree(p);
      }, s.checkTimeoutMin * 60000);
      p.on('error', (err) => {
        output += `\n${err.message}`;
      });
      p.on('close', (code) => {
        clearTimeout(timer);
        resolve({ ok: code === 0, output, ms: Date.now() - t0 });
      });
    });
  }

  // ---------------------------------------------------------------- the log

  addLog(chain, leg, entries) {
    if (!entries || !entries.length) return;
    const key = `${chain.id}/${leg.n}`;
    const list = this.logs.get(key) || this.readLog(chain.id, leg.n);
    const t = Date.now();
    // a running number per leg: the tab drops entries it already has (a fetch and a push can overlap)
    const stamped = entries.map((e) => ({ at: t, i: (leg.logN = (leg.logN || 0) + 1), ...e }));
    list.push(...stamped);
    if (list.length > LOG_TAIL) list.splice(0, list.length - LOG_TAIL);
    this.logs.set(key, list);
    const last = [...entries].reverse().find((e) => e.k !== 'end');
    if (last) leg.last = (last.k === 'say' ? last.t : `${last.k} ${last.t || ''}`).slice(0, 160);
    try {
      fs.mkdirSync(this.legDir(chain, leg.n), { recursive: true });
      fs.appendFileSync(path.join(this.legDir(chain, leg.n), 'log.jsonl'), `${stamped.map((e) => JSON.stringify(e)).join('\n')}\n`);
    } catch {
      /* gone */
    }
    this.emit('log', chain.id, leg.n, stamped);
  }

  readLog(chainId, n) {
    const key = `${chainId}/${n}`;
    if (this.logs.has(key)) return this.logs.get(key);
    const chain = this.chains.get(chainId);
    if (!chain) return [];
    try {
      const lines = fs.readFileSync(path.join(this.legDir(chain, n), 'log.jsonl'), 'utf8').split('\n').filter(Boolean);
      const list = lines.slice(-LOG_TAIL).map((l) => JSON.parse(l));
      this.logs.set(key, list);
      // keep only a few legs' logs in memory
      if (this.logs.size > 40) this.logs.delete(this.logs.keys().next().value);
      return list;
    } catch {
      return [];
    }
  }

  /** The last lines of a leg's raw output (what the CLI printed). */
  readRaw(chainId, n, maxBytes = 200000) {
    const chain = this.get(chainId);
    const file = path.join(this.legDir(chain, n), 'raw.jsonl');
    try {
      const size = fs.statSync(file).size;
      const fd = fs.openSync(file, 'r');
      const len = Math.min(size, maxBytes);
      const b = Buffer.alloc(len);
      fs.readSync(fd, b, 0, len, size - len);
      fs.closeSync(fd);
      const text = b.toString('utf8');
      const lines = text.split('\n').filter(Boolean);
      if (size > len) lines.shift();
      return lines.map((l) => (l.length > 4000 ? `${l.slice(0, 4000)}…` : l));
    } catch {
      return [];
    }
  }

  brief(chainId, n) {
    const chain = this.get(chainId);
    try {
      return fs.readFileSync(path.join(this.legDir(chain, n), 'brief.md'), 'utf8');
    } catch {
      return '';
    }
  }

  async diff(chainId, taskId) {
    const chain = this.get(chainId);
    const task = this.task(chain, taskId);
    if (!task) return '';
    // committed work: the repo has it (a worktree shares its objects, and may be gone after apply)
    if (task.commit && task.base) return G.diff(chain.repo, task.base, task.commit);
    const run = this.legs.get(chain.id);
    if (run && run.task.id === task.id && fs.existsSync(chain.workDir)) return (await G.git(chain.workDir, ['diff', '--no-color', run.leg.before], { allowFail: true })).stdout;
    return '';
  }

  // ---------------------------------------------------------------- the user's controls

  /** Timers: answers that waited long enough take the agent's proposal; a rest that is over ends. */
  sweep() {
    const s = this.settings();
    const now = Date.now();
    for (const chain of this.chains.values()) {
      if (chain.status === 'resting' && now >= (chain.restUntil || 0)) {
        chain.status = 'running';
        chain.restUntil = 0;
        this.notice(chain, 'resume', 'The usage limit has reset: going on.');
        this.changed(chain);
      }
      for (const t of chain.tasks) {
        if (t.status === 'blocked' && t.deadline && s.askMin > 0 && now >= t.deadline && t.proposal) {
          this.answerTask(chain, t, t.proposal, 'default');
        }
      }
    }
    this.tick();
  }

  answerTask(chain, task, answer, by = 'user') {
    const text = String(answer || '').trim();
    if (!text) throw new Error('Give the answer.');
    chain.decisions.push({ task: task.id, question: task.question, answer: text, by, at: Date.now() });
    task.hints.push(
      by === 'agent'
        ? `You asked "${task.question}". The user lets agents decide on their own, so go on with this and note it as a decision: ${text}`
        : by === 'default'
          ? `Your question "${task.question}" got no answer in time, so go on with your own proposal: ${text}`
          : `The user answered your question "${task.question}": ${text}`,
    );
    task.answer = text;
    task.question = '';
    task.proposal = '';
    task.deadline = 0;
    task.status = 'pending';
    if (chain.status === 'waiting') chain.status = 'running';
    this.notice(chain, 'answer', by === 'agent' ? `"${task.title}" decided on its own: ${text.slice(0, 160)}` : by === 'default' ? `No answer in time for "${task.title}": it goes on with its proposal (${text.slice(0, 120)}).` : `Answered "${task.title}".`);
    this.changed(chain);
    this.tick();
  }

  answer(chainId, taskId, answer, by = 'user') {
    const chain = this.get(chainId);
    const task = taskId ? this.task(chain, taskId) : chain.tasks.find((t) => t.status === 'blocked');
    if (!task || task.status !== 'blocked') throw new Error('That task is not waiting for an answer.');
    this.answerTask(chain, task, answer, by);
    return `Answered; "${task.title}" runs again with it.`;
  }

  /** Let it decide now: take the agent's proposal without waiting. */
  acceptProposal(chainId, taskId) {
    const chain = this.get(chainId);
    const task = this.task(chain, taskId);
    if (!task || task.status !== 'blocked') throw new Error('That task is not waiting for an answer.');
    if (!task.proposal) throw new Error('The agent proposed no answer; answer it yourself.');
    this.answerTask(chain, task, task.proposal, 'default');
    return true;
  }

  /** A message to the running agent (Claude reads it at its next step); else a note for the next leg. */
  message(chainId, text) {
    const chain = this.get(chainId);
    const msg = String(text || '').trim();
    if (!msg) throw new Error('Write a message.');
    const run = this.legs.get(chain.id);
    if (run && run.adapter.streamInput && run.stdinOpen && !run.parser.st.done) {
      this.write(run, run.adapter.message(userMessage(msg)));
      this.addLog(chain, run.leg, [{ k: 'user', t: msg }]);
      return { delivered: true, text: 'Sent to the running agent.' };
    }
    const task = (run && run.task) || this.nextTask(chain) || chain.tasks.find((t) => ['pending', 'blocked', 'failed'].includes(t.status));
    if (!task) throw new Error('Nothing is left to run that could read it.');
    task.hints.push(`The user says: ${msg}`);
    this.changed(chain);
    return { delivered: false, text: `The agent of "${task.title}" gets it in its brief.` };
  }

  /** Pause: now = stop the running leg (its task runs again later); else after the running leg. */
  pauseChain(chainId, { now = false } = {}) {
    const chain = this.get(chainId);
    const run = this.legs.get(chain.id);
    if (run && now) {
      run.stopping = 'stop';
      killTree(run.proc);
      chain.pauseAfterLeg = true;
      return 'Stopping the running leg; the chain pauses.';
    }
    if (run || this.busy.has(chain.id)) {
      chain.pauseAfterLeg = true;
      this.changed(chain);
      return 'The chain pauses when the running leg ends.';
    }
    if (['done', 'applied'].includes(chain.status)) return 'The chain has ended.';
    this.pause(chain, 'Paused by you.');
    return 'Paused.';
  }

  /** Continue a paused, stopped, waiting-on-a-limit or taken-over chain. */
  async resume(chainId) {
    const chain = this.get(chainId);
    if (chain.takeover) await this.endTakeover(chain);
    if (chain.pauseKind === 'limits') {
      const s = this.settings();
      chain.limits = { ...chain.limits, maxTasks: Math.max(chain.tasks.filter((t) => t.kind !== 'plan').length + Math.ceil(s.maxTasks / 2), chain.limits.maxTasks || 0), maxLegs: Math.max(chain.legs.length + Math.ceil(s.maxLegs / 2), chain.limits.maxLegs || 0), maxHours: Math.max(Math.ceil(this.activeMs(chain) / 3600000) + Math.ceil(s.maxHours / 2), chain.limits.maxHours || 0) };
    }
    if (chain.pauseKind === 'check-broken') chain.baseline = null;
    if (chain.pauseKind === 'idle') chain.emptyReviews = 0;
    if (chain.status === 'resting') chain.restUntil = 0;
    if (['done', 'applied'].includes(chain.status) && !this.nextTask(chain)) return 'The chain has ended.';
    chain.status = 'running';
    chain.pauseReason = '';
    chain.pauseKind = '';
    chain.pauseAfterLeg = false;
    chain.failStreak = 0;
    this.notice(chain, 'resume', 'Continued.');
    this.changed(chain);
    // the check must pass on the branch as it is before tasks can (not while a plan is still to come)
    const planOpen = chain.tasks.some((t) => t.kind === 'plan' && t.status !== 'done');
    if (chain.check && !(chain.baseline && chain.baseline.ok) && !planOpen) {
      if (!(await this.baseline(chain))) return 'The check still fails on the branch as it is.';
    }
    this.tick();
    return 'Going on.';
  }

  /** Decide on its own: agents stop asking; a question waiting now goes on with its proposal. */
  setDecide(chainId, on) {
    const chain = this.get(chainId);
    if (['applied', 'removed'].includes(chain.status)) throw new Error('This chain has ended.');
    chain.decide = !!on;
    this.notice(chain, 'decide', on ? 'Agents decide on their own.' : 'Agents ask you when only you can decide.');
    if (on) for (const t of chain.tasks) if (t.status === 'blocked') this.answerTask(chain, t, t.proposal || DECIDE_YOURSELF, 'agent');
    this.changed(chain);
    return on ? 'Agents now decide on their own; their decisions are listed in the chain.' : 'Agents ask you again when only you can decide.';
  }

  /** Keep going: when the tasks run out, a review finds the next ones, until the user stops it or a limit is reached. */
  setKeepGoing(chainId, on) {
    const chain = this.get(chainId);
    if (['applied', 'removed'].includes(chain.status)) throw new Error('This chain has ended.');
    chain.keepGoing = !!on;
    this.notice(chain, 'keep', on ? 'Keeps going until you stop it.' : 'Ends when its tasks are done.');
    if (on && chain.status === 'done') {
      chain.status = 'running';
      chain.endedAt = null;
      chain.emptyReviews = 0;
      this.tick();
    }
    this.changed(chain);
    return on ? 'It keeps going: when the tasks run out, a review finds the next ones.' : 'It ends when its tasks are done.';
  }

  /** Stop: the running leg ends now, its work is put aside; Continue picks up again. */
  async stop(chainId) {
    const chain = this.get(chainId);
    const run = this.legs.get(chain.id);
    chain.status = 'stopped';
    chain.pauseReason = 'Stopped by you.';
    chain.pauseKind = 'stop';
    if (run) {
      run.stopping = 'stop';
      killTree(run.proc);
    }
    this.notice(chain, 'stop', 'Stopped by you.');
    this.changed(chain);
    return 'Stopped. Continue picks it up again.';
  }

  /**
   * Take over a leg in a chat: the chain pauses (a running leg is stopped, its work stays in the
   * folder), and the leg's session can be opened with `claude --resume <id>` in the work folder.
   * Continue commits what the user did and runs the task again to finish what is left.
   */
  async takeover(chainId, n) {
    const chain = this.get(chainId);
    const run = this.legs.get(chain.id);
    const leg = n ? this.leg(chain, n) : run ? run.leg : chain.legs[chain.legs.length - 1];
    if (!leg) throw new Error('No leg to take over yet.');
    if (!leg.sessionId || !this.agents[leg.agent] || !this.agents[leg.agent].resumable) throw new Error(`${(this.agents[leg.agent] || {}).name || leg.agent} legs cannot be opened as a chat; use "Terminal here".`);
    if (['done', 'applied'].includes(chain.status) && !run) {
      this.notice(chain, 'takeover', `Leg ${leg.n} opened in a chat.`);
      this.changed(chain);
      return { cwd: fs.existsSync(chain.workDir) ? chain.workDir : chain.cwd, sessionId: leg.sessionId, leg: leg.n, ended: true };
    }
    // paused first, so nothing starts the next leg while the running one ends
    chain.status = 'paused';
    chain.pauseKind = 'takeover';
    chain.pauseAfterLeg = false;
    if (run) {
      if (run.leg.n === leg.n) run.stopping = 'takeover';
      else run.stopping = 'stop';
      killTree(run.proc);
      await new Promise((resolve) => {
        const check = () => (this.legs.has(chain.id) || this.busy.has(chain.id) || this.starting.has(chain.id) ? setTimeout(check, 100) : resolve());
        check();
      });
    }
    chain.takeover = { leg: leg.n, task: leg.task, sessionId: leg.sessionId, at: Date.now(), head: await G.head(chain.workDir) };
    chain.status = 'paused';
    chain.pauseKind = 'takeover';
    chain.pauseReason = `You took over leg ${leg.n} in a chat. Continue when you are done: Autopilot commits what you changed and goes on.`;
    this.notice(chain, 'takeover', `Leg ${leg.n} opened in a chat.`);
    this.changed(chain);
    return { cwd: chain.workDir, sessionId: leg.sessionId, leg: leg.n };
  }

  async endTakeover(chain) {
    const tk = chain.takeover;
    chain.takeover = null;
    const task = this.task(chain, tk.task);
    const commit = await G.commitAll(chain.workDir, `autopilot: by hand — ${task ? task.title : 'takeover'}`, this.excludes(chain)).catch(() => null);
    if (task && task.status !== 'done') {
      task.status = 'pending';
      task.hints.push(`The user worked on this task by hand in a chat${commit ? ' (committed)' : ''}. Check what is left: it may be done already; if so, verify it builds and end with "done".`);
    } else if (task && commit) {
      task.hints.push('The user changed things by hand after this task.');
    }
    this.notice(chain, 'takeover-end', commit ? 'Committed what you changed by hand.' : 'Nothing was changed by hand.');
  }

  skip(chainId, taskId) {
    const chain = this.get(chainId);
    const task = this.task(chain, taskId);
    if (!task) throw new Error('No such task.');
    if (task.status === 'running' || task.status === 'checking') throw new Error('That task is running; stop or pause first.');
    if (task.status === 'done') throw new Error('That task is done.');
    task.status = 'skipped';
    if (chain.status === 'paused' && chain.pauseKind === 'stuck') {
      chain.status = 'running';
      chain.pauseReason = '';
      chain.pauseKind = '';
    }
    if (chain.status === 'waiting') chain.status = 'running';
    this.changed(chain);
    this.tick();
    return true;
  }

  retry(chainId, taskId, note = '') {
    const chain = this.get(chainId);
    const task = this.task(chain, taskId);
    if (!task) throw new Error('No such task.');
    if (!['failed', 'blocked', 'skipped'].includes(task.status)) throw new Error('Only a failed, waiting or skipped task can be run again.');
    task.status = 'pending';
    task.attempts = 0;
    task.question = '';
    if (note) task.hints.push(`The user says: ${note}`);
    if (['paused', 'waiting'].includes(chain.status) && chain.pauseKind !== 'takeover') {
      chain.status = 'running';
      chain.pauseReason = '';
      chain.pauseKind = '';
    }
    this.changed(chain);
    this.tick();
    return true;
  }

  addUserTask(chainId, { title, body, after = '' }) {
    const chain = this.get(chainId);
    if (!title) throw new Error('Give the task a title.');
    if (after) this.placeAfter(chain, null, after); // check the place before adding
    const [t] = this.addTasks(chain, [{ title, body }], 'user', { grew: true });
    if (!t) throw new Error('The chain has reached its task limit.');
    if (after) this.placeAfter(chain, t, after);
    if (chain.status === 'done') {
      chain.status = 'running';
      chain.endedAt = null;
    }
    this.changed(chain);
    this.tick();
    return t.id;
  }

  /**
   * Put a task right after another one in the run order ('first': before every task still to run).
   * Order only: it adds no dependency. With task null, only checks that the place exists.
   */
  placeAfter(chain, task, after) {
    const where = String(after || '').trim();
    const anchor = where === 'first' ? null : this.task(chain, where);
    if (where !== 'first' && !anchor) throw new Error(`No task ${where} to put it after.`);
    if (task && anchor === task) throw new Error('A task cannot go after itself.');
    if (!task) return;
    chain.tasks = chain.tasks.filter((t) => t !== task);
    let at;
    if (anchor) at = chain.tasks.indexOf(anchor) + 1;
    else {
      // 'first': before every task still to run (a running one finishes first anyway)
      const open = chain.tasks.findIndex((t) => ['pending', 'blocked', 'failed'].includes(t.status));
      at = open >= 0 ? open : chain.tasks.length;
    }
    chain.tasks.splice(at, 0, task);
  }

  /** Move a task that has not run yet to right after another (or 'first'). */
  moveTask(chainId, taskId, after) {
    const chain = this.get(chainId);
    const task = this.task(chain, taskId);
    if (!task) throw new Error('No such task.');
    if (!['pending', 'blocked', 'failed', 'skipped'].includes(task.status)) throw new Error('Only a task that has not run yet can be moved.');
    this.placeAfter(chain, task, after);
    this.changed(chain);
    this.tick();
    return `${task.id} now runs ${after === 'first' ? 'next' : `right after ${after}`} (its dependencies still apply).`;
  }

  /** The house rules every agent gets: replaced, or appended to with a leading "+". */
  setRules(chainId, text) {
    const chain = this.get(chainId);
    if (['applied', 'removed'].includes(chain.status)) throw new Error('This chain has ended.');
    const raw = String(text || '').trim();
    chain.rules = raw.startsWith('+') ? [chain.rules, raw.slice(1).trim()].filter(Boolean).join('\n') : raw;
    this.notice(chain, 'rules', chain.rules ? 'House rules changed; the next leg follows them.' : 'House rules cleared.');
    this.changed(chain);
    return chain.rules ? `House rules now:\n${chain.rules}` : 'House rules cleared.';
  }

  /** Whether agents' follow-ups become tasks (on) or wait as proposals for the user (off). */
  setGrow(chainId, on) {
    const chain = this.get(chainId);
    if (['applied', 'removed'].includes(chain.status)) throw new Error('This chain has ended.');
    chain.grow = !!on;
    this.notice(chain, 'grow', on ? 'Agents add the follow-ups they find as tasks.' : 'Agents\' follow-ups wait as proposals; only you add tasks.');
    this.changed(chain);
    return on ? 'Agents add follow-ups as tasks again (repeats of open tasks are still left out).' : 'Agents\' follow-ups now wait as proposals (autopilot_status lists them); splits of a task still run.';
  }

  /** Merge the chain's branch into the branch it started from, in the user's folder. */
  async apply(chainId) {
    const chain = this.get(chainId);
    if (this.legs.has(chain.id) || this.busy.has(chain.id) || this.starting.has(chain.id)) throw new Error('A leg is running; pause the chain first.');
    const repo = chain.repo;
    if (chain.workIn === 'folder') {
      const dirty = await G.dirtyTracked(repo);
      if (dirty.length) throw new Error(`The folder has uncommitted changes (${dirty.slice(0, 5).join(', ')}): commit or discard them first.`);
      await G.git(repo, ['checkout', '-q', chain.baseBranch]);
    } else {
      const cur = await G.currentBranch(repo);
      if (cur !== chain.baseBranch) throw new Error(`Your folder is on ${cur}, not ${chain.baseBranch}. Switch back to ${chain.baseBranch} first.`);
      const dirty = await G.dirtyTracked(repo);
      if (dirty.length) throw new Error(`Your folder has uncommitted changes (${dirty.slice(0, 5).join(', ')}): commit or stash them first.`);
    }
    const m = await G.merge(repo, chain.branch, `Autopilot: ${chain.title}`);
    if (!m.ok) {
      if (chain.workIn === 'folder') await G.git(repo, ['checkout', '-q', chain.branch], { allowFail: true });
      throw new Error(`Merging ${chain.branch} into ${chain.baseBranch} conflicts in: ${m.conflicts.join(', ') || 'some files'}. Merge it by hand.`);
    }
    await this.dropWorktree(chain);
    chain.status = 'applied';
    chain.appliedAt = Date.now();
    this.notice(chain, 'applied', `Merged into ${chain.baseBranch}.`);
    this.changed(chain);
    return `Merged ${chain.branch} into ${chain.baseBranch}.`;
  }

  async dropWorktree(chain) {
    if (chain.workIn !== 'worktree') return;
    const wt = path.join(this.dir(chain.id), 'wt');
    if (!fs.existsSync(wt)) return;
    this.unlinkFolders(chain, wt);
    await G.removeWorktree(chain.repo, wt);
  }

  /** Forget a chain: its worktree goes; its branch only when asked (it may hold work not applied). */
  async remove(chainId, { deleteBranch = false } = {}) {
    const chain = this.get(chainId);
    const run = this.legs.get(chain.id);
    if (run) {
      run.stopping = 'stop';
      killTree(run.proc);
      await new Promise((r) => setTimeout(r, 300));
    }
    chain.status = 'removed';
    await this.dropWorktree(chain).catch(() => {});
    if (chain.workIn === 'folder' && (await G.currentBranch(chain.repo).catch(() => '')) === chain.branch) {
      await G.git(chain.repo, ['checkout', '-q', chain.baseBranch], { allowFail: true });
    }
    if (deleteBranch) await G.deleteBranch(chain.repo, chain.branch);
    this.chains.delete(chain.id);
    clearTimeout(this.saveTimers.get(chain.id));
    fs.rmSync(this.dir(chain.id), { recursive: true, force: true });
    this.emit('change', chain.id);
    return true;
  }

  // ---------------------------------------------------------------- views

  counts(chain) {
    const real = chain.tasks.filter((t) => t.kind !== 'plan');
    const grew = real.filter((t) => t.grew).length;
    return { done: real.filter((t) => t.status === 'done').length, total: real.length, planned: real.length - grew, grew, failed: real.filter((t) => t.status === 'failed').length, blocked: chain.tasks.filter((t) => t.status === 'blocked').length };
  }

  summary(chain) {
    const c = this.counts(chain);
    const run = this.legs.get(chain.id);
    return { id: chain.id, title: chain.title, status: chain.status, cwd: chain.cwd, ...c, legs: chain.legs.length, running: run ? run.task.title : '', updatedAt: chain.updatedAt, createdAt: chain.createdAt };
  }

  /** Everything the tab shows for one chain. */
  view(chainId) {
    const chain = this.get(chainId);
    const run = this.legs.get(chain.id);
    return {
      ...chain,
      counts: this.counts(chain),
      activeMs: this.activeMs(chain),
      runningLeg: run ? run.leg.n : null,
      canMessage: !!(run && run.adapter.streamInput && run.stdinOpen),
      busy: this.busy.has(chain.id) || this.starting.has(chain.id),
    };
  }

  /** A short plain-text status for agents (autopilot_status). */
  statusText(chain) {
    const c = this.counts(chain);
    const run = this.legs.get(chain.id);
    const lines = [`Autopilot chain ${chain.id} "${chain.title}": ${chain.status}${chain.pauseReason && ['paused', 'stopped'].includes(chain.status) ? ` — ${chain.pauseReason.split('\n')[0].replace(/\.$/, '')}` : ''}. ${c.done}/${c.total} tasks done, ${chain.legs.length} legs, ${fmtMs(this.activeMs(chain))} of work. Branch ${chain.branch} (from ${chain.baseBranch}), working in ${chain.workDir}.`];
    const modes = [c.grew ? `${c.planned} tasks planned, ${c.grew} added on the way` : '', chain.keepGoing ? 'keeps going until stopped' : '', chain.decide ? 'agents decide on their own' : '', chain.grow === false ? "agents' follow-ups wait as proposals" : ''].filter(Boolean);
    if (modes.length) lines.push(`${modes.join('; ')}.`);
    if (chain.rules) lines.push(`House rules: ${chain.rules.replace(/\s*\n\s*/g, ' / ').slice(0, 600)}`);
    if (chain.status === 'resting') lines.push(`Waiting for a usage limit to reset at ${new Date(chain.restUntil).toLocaleString()}.`);
    for (const t of chain.tasks) {
      const mark = { done: '✓', running: '▶', checking: '▶', blocked: '?', failed: '✗', skipped: '–', pending: '·' }[t.status] || '·';
      let line = `${mark} ${t.id} ${t.title} [${t.status}]${t.grew ? ' (new)' : ''}`;
      if (t.status === 'done' && t.summary) line += ` — ${t.summary.slice(0, 160)}`;
      if (t.status === 'blocked') line += ` — asks: ${t.question}${t.proposal ? ` (proposes: ${t.proposal})` : ''}`;
      if (t.status === 'failed') line += ` — ${String(t.error || '').split('\n')[0].slice(0, 160)}`;
      lines.push(line);
    }
    const props = chain.proposals || [];
    if (props.length) lines.push(`Proposals held for the user (${props.length}; "add" makes one a task): ${props.slice(-20).map((p) => `${p.title} (from ${p.by})`).join(' | ')}`);
    const own = (chain.decisions || []).filter((d) => d.by === 'agent');
    if (own.length) lines.push(`Decided by agents on their own: ${own.map((d) => `${d.question} → ${d.answer}`.slice(0, 200)).join(' | ')}`);
    if (run) lines.push(`Now: leg ${run.leg.n} (${this.agents[run.leg.agent].name}) on "${run.task.title}" for ${fmtMs(Date.now() - run.leg.startedAt)}${run.leg.last ? `, last: ${run.leg.last}` : ''}.`);
    if (chain.status === 'done') lines.push(`Done. The work is on ${chain.branch}; autopilot_control action "apply" merges it into ${chain.baseBranch}.`);
    return lines.join('\n');
  }
}

module.exports = { Autopilot, mergeSettings, DEFAULTS, fmtMs, LIMIT_RE };
