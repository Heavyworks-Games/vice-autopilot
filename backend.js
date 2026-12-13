'use strict';
// Autopilot for Vice: a long job runs as a chain of fresh headless agents, one per task. The engine
// (lib/autopilot.js) does the work; this file connects it to Vice: agent tools, the tab, notifications
// and an activity card on the chat that started a chain.

const vice = require('vice');
const { app, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { Autopilot, mergeSettings, fmtMs } = require('./lib/autopilot');
const { AGENTS, resolveBin } = require('./lib/agents');
const G = require('./lib/git');

const send = (ch, payload) => {
  try {
    vice.ui.send(ch, payload);
  } catch {
    /* no tab open */
  }
};
const uiOpen = () => typeof vice.ui.isOpen !== 'function' || vice.ui.isOpen();
const avail = (id) => {
  try {
    return !!(vice.modules && vice.modules.isAvailable(id));
  } catch {
    return false;
  }
};

const settings = () => mergeSettings(vice.storage.get('settings', {}) || {});
const autopilot = new Autopilot({ dataDir: vice.dataDir, settings, log: (...a) => vice.log(...a) });
try {
  autopilot.load();
} catch (err) {
  vice.log('loading chains failed:', err.message);
}
const flush = () => autopilot.flush();
if (app && typeof app.on === 'function') app.on('before-quit', flush);
process.on('exit', flush);

// ------------------------------------------------------------------ live updates to the tab

const dirty = new Set();
let pushTimer = null;
autopilot.on('change', (id) => {
  dirty.add(id);
  updateCard(id);
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    const ids = [...dirty];
    dirty.clear();
    for (const cid of ids) {
      const chain = autopilot.chains.get(cid);
      send('chain', chain ? { id: cid, summary: autopilot.summary(chain), view: autopilot.view(cid) } : { id: cid, removed: true });
    }
  }, 400);
});

// log entries and raw lines only matter to an open tab; batched
const logBuf = [];
const rawBuf = [];
let logTimer = null;
function flushLogs() {
  logTimer = null;
  if (logBuf.length) send('log', logBuf.splice(0));
  if (rawBuf.length) send('raw', rawBuf.splice(0));
}
autopilot.on('log', (chain, n, entries) => {
  if (!uiOpen()) return;
  logBuf.push({ chain, n, entries });
  if (!logTimer) logTimer = setTimeout(flushLogs, 250);
});
autopilot.on('raw', (chain, n, line) => {
  if (!uiOpen()) return;
  rawBuf.push({ chain, n, line });
  if (rawBuf.length > 400) rawBuf.splice(0, rawBuf.length - 400);
  if (!logTimer) logTimer = setTimeout(flushLogs, 250);
});

// ------------------------------------------------------------------ notifications

autopilot.on('notify', (chain, title, body, kind) => {
  const s = settings();
  if (!s.notify) return;
  vice.notify(title, body.split('\n')[0].slice(0, 300), { webhook: !!s.phone && kind !== 'start' }).catch(() => {});
});
autopilot.on('ask', (chain, task) => {
  const s = settings();
  if (!s.notify) return;
  const wait = task.deadline ? ` If nobody answers in ${s.askMin} min: "${task.proposal.slice(0, 120)}".` : '';
  vice.notify(`Autopilot asks: ${chain.title}`, `${task.question.slice(0, 240)}${wait}`, { webhook: !!s.phone }).catch(() => {});
});

// ------------------------------------------------------------------ activity card on the starting chat

const activityOk = () => vice.activity && typeof vice.activity.show === 'function';
const STATUS_ITEM = { running: 'running', checking: 'running', done: 'done', failed: 'error', skipped: 'stopped', blocked: 'waiting', pending: 'waiting' };
const CARD_STATUS = { planning: 'running', running: 'running', resting: 'waiting', waiting: 'waiting', paused: 'waiting', stopped: 'stopped', done: 'done', applied: 'done' };
const cardTimers = new Map();
const shownCards = new Set();

function cardModel(chain) {
  const c = autopilot.counts(chain);
  return {
    id: `chain-${chain.id}`,
    sessionId: chain.starter.sessionId || undefined,
    title: 'Autopilot',
    subtitle: `${chain.title} · ${c.done}/${c.total} tasks · ${chain.status}`,
    iconModuleId: vice.moduleId,
    status: CARD_STATUS[chain.status] || 'running',
    checklist: true,
    items: chain.tasks
      .filter((t) => t.kind !== 'plan' || t.status !== 'done')
      .slice(0, 20)
      .map((t) => ({ id: t.id, label: t.title, detail: t.status === 'blocked' ? `asks: ${t.question.slice(0, 100)}` : t.status, status: STATUS_ITEM[t.status] || 'waiting' })),
    actions: [{ id: 'open', label: 'Open Autopilot' }],
    autoCollapseMs: chain.status === 'done' ? undefined : 20000,
  };
}

function showCard(chain) {
  if (!activityOk() || !chain.starter.sessionId) return;
  shownCards.add(chain.id);
  vice.activity.show(cardModel(chain)).catch(() => shownCards.delete(chain.id));
}

function updateCard(id) {
  if (!activityOk() || !shownCards.has(id) || cardTimers.has(id)) return;
  cardTimers.set(
    id,
    setTimeout(() => {
      cardTimers.delete(id);
      const chain = autopilot.chains.get(id);
      if (!chain) {
        shownCards.delete(id);
        vice.activity.close(`chain-${id}`).catch(() => {});
        return;
      }
      vice.activity.update(`chain-${id}`, cardModel(chain)).catch(() => {});
    }, 1000),
  );
}

let pendingSelect = null;
if (typeof vice.on === 'function') {
  vice.on('activity-action', async ({ cardId, actionId }) => {
    const id = String(cardId || '').replace(/^chain-/, '');
    if (actionId === 'vice:dismiss') {
      shownCards.delete(id);
      return;
    }
    if (actionId === 'open') await openTab(id);
  });
}

async function openTab(chainId) {
  pendingSelect = chainId ? { chain: chainId, t: Date.now() } : null;
  await vice.ui.open().catch(() => {});
  if (chainId) send('select', { chain: chainId });
}

// ------------------------------------------------------------------ agent tools

const TASK_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Short id, unique in the list (used in after).' },
    title: { type: 'string' },
    body: { type: 'string', description: 'A complete brief: the agent that does it sees nothing else (goal, files, steps, what done means).' },
    agent: { type: 'string', enum: ['auto', 'claude', 'codex', 'gemini'] },
    tier: { type: 'string', enum: ['light', 'standard', 'heavy'] },
    size: { type: 'integer', minimum: 1, maximum: 5, description: 'Estimated difficulty, 1 (trivial) to 5 (hard), shown to the user.' },
    after: { type: 'array', items: { type: 'string' } },
  },
  required: ['title', 'body'],
};

const TOOLS = [
  {
    name: 'start',
    description:
      "Hand a long job to Autopilot: it runs as a chain of fresh headless agents in the background, one per task, each starting with a clean context. After each task Autopilot runs the check and commits on its own branch (the user's branch is untouched until they apply it). Use it when the user asks for autopilot or an autonomous run, or for long multi-step work that would fill this chat. Without tasks, a planner agent splits the goal first; pass tasks when you already know the steps well. The user watches and steers the chain in the Autopilot tab; this chat can end.",
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'The whole job, with everything a stranger needs: what to build or fix, constraints, what done means, decisions already made with the user.' },
        cwd: { type: 'string', description: 'Absolute project folder (default: your working folder). Must be a git repository with a commit.' },
        check: { type: 'string', description: 'Command that must pass after every task (build / typecheck / tests), e.g. "npm run typecheck". Optional: the planner may propose one.' },
        rules: { type: 'string', description: "The project's house rules every agent must follow." },
        tasks: { type: 'array', items: TASK_SCHEMA, description: 'Optional: the plan, in order. Leave out to let the planner make it.' },
        workIn: { type: 'string', enum: ['auto', 'worktree', 'folder'], description: 'auto (default): a separate worktree, except Unity projects and big repos, which work on a new branch in the folder itself.' },
        decide: { type: 'boolean', description: 'true when the user wants it fully autonomous or will be away: agents decide on their own instead of asking (each decision is listed for the user). Default: the Autopilot setting (asking).' },
        keepGoing: { type: 'boolean', description: 'true when the user wants it to run until they stop it: when the tasks run out, a review agent finds the next improvements toward the goal. Default false: it ends once a review finds the goal met.' },
      },
      required: ['goal'],
    },
    timeoutMs: 180000,
  },
  {
    name: 'status',
    description: 'The state of an Autopilot chain (or, without chain, a list of chains): tasks, what runs now, questions waiting.',
    inputSchema: { type: 'object', properties: { chain: { type: 'string' } } },
  },
  {
    name: 'control',
    description:
      "Steer a chain: 'answer' its waiting question (text = the answer), 'message' the running agent (text), 'pause', 'continue', 'stop', 'skip' or 'retry' a task (task = id), 'add' a task (text = title, body in body; task = an id to run it right after, or 'first'), 'move' a task that has not run (task = id, text = the id to run it right after, or 'first'), 'rules' (text = the house rules every agent follows; a leading '+' appends), 'grow' (text = 'off': agents' follow-ups wait as proposals instead of becoming tasks; 'on' again), 'keep-going' or 'decide' (text = 'on' or 'off'; decide: agents decide on their own instead of asking), 'apply' (merge its branch into the branch it started from; only when the user asked), 'open' (show it in the Autopilot tab).",
    inputSchema: {
      type: 'object',
      properties: {
        chain: { type: 'string' },
        action: { type: 'string', enum: ['answer', 'message', 'pause', 'continue', 'stop', 'skip', 'retry', 'add', 'move', 'rules', 'grow', 'keep-going', 'decide', 'apply', 'open'] },
        task: { type: 'string' },
        text: { type: 'string' },
        body: { type: 'string' },
      },
      required: ['chain', 'action'],
    },
    timeoutMs: 120000,
  },
];

async function sessionCwd(meta = {}) {
  if (meta.cwd) return meta.cwd;
  if (!meta.sessionId || !vice.sessions || typeof vice.sessions.get !== 'function') return '';
  try {
    const s = await vice.sessions.get(meta.sessionId);
    return (s && s.cwd) || '';
  } catch {
    return '';
  }
}

const tools = {
  async start(args, meta) {
    const cwd = args.cwd || (await sessionCwd(meta));
    if (!cwd) throw new Error('Give cwd: the absolute project folder.');
    const chain = await autopilot.start({ ...args, cwd, starter: { sessionId: meta.sessionId || '', agent: meta.agent || '' } });
    showCard(chain);
    const lines = [
      `Started Autopilot chain ${chain.id} "${chain.title}" on branch ${chain.branch} (${chain.workIn === 'worktree' ? 'in its own worktree; your folder stays as it is' : 'in your folder itself'}).`,
      chain.tasks[0] && chain.tasks[0].kind === 'plan' ? 'A planner agent splits the goal into tasks first.' : `${chain.tasks.length} task(s) queued.`,
      chain.check ? `Check after every task: ${chain.check}` : 'No check command given: the planner may propose one.',
      chain.keepGoing ? 'It keeps going until the user stops it: when the tasks run out, a review finds the next ones.' : 'Agents add tasks as they find more work; a review at the end checks the branch against the goal before it ends.',
      'The user follows it in the Autopilot tab (an activity card on this chat links to it). You do not need to wait: autopilot_status shows progress any time.',
    ];
    return lines.join('\n');
  },
  async status(args) {
    if (!args.chain) {
      const list = [...autopilot.chains.values()].sort((a, b) => b.createdAt - a.createdAt);
      if (!list.length) return 'No Autopilot chains.';
      return list.map((c) => { const n = autopilot.counts(c); return `${c.id} "${c.title}": ${c.status}, ${n.done}/${n.total} tasks, ${c.cwd}`; }).join('\n');
    }
    return autopilot.statusText(autopilot.get(args.chain));
  },
  async control(args) {
    const id = args.chain;
    switch (args.action) {
      case 'answer':
        return autopilot.answer(id, args.task, args.text);
      case 'message':
        return autopilot.message(id, args.text).text;
      case 'pause':
        return autopilot.pauseChain(id);
      case 'continue':
        return autopilot.resume(id);
      case 'stop':
        return autopilot.stop(id);
      case 'skip':
        autopilot.skip(id, args.task);
        return 'Skipped.';
      case 'retry':
        autopilot.retry(id, args.task, args.text || '');
        return 'It runs again.';
      case 'add': {
        const tid = autopilot.addUserTask(id, { title: args.text, body: args.body || args.text, after: args.task || '' });
        return `Added task ${tid}${args.task ? ` (runs ${args.task === 'first' ? 'next' : `right after ${args.task}`})` : ' (at the end of the list)'}.`;
      }
      case 'move':
        if (!args.task || !args.text) throw new Error("Give task (the id to move) and text (the id to run it after, or 'first').");
        return autopilot.moveTask(id, args.task, args.text);
      case 'rules':
        return autopilot.setRules(id, args.text || '');
      case 'grow':
        return autopilot.setGrow(id, !/^(off|false|no|0)$/i.test(String(args.text || 'on').trim()));
      case 'keep-going':
        return autopilot.setKeepGoing(id, !/^(off|false|no|0)$/i.test(String(args.text || 'on').trim()));
      case 'decide':
        return autopilot.setDecide(id, !/^(off|false|no|0)$/i.test(String(args.text || 'on').trim()));
      case 'apply':
        return autopilot.apply(id);
      case 'open':
        await openTab(autopilot.get(id).id);
        return 'Opened in the Autopilot tab.';
      default:
        throw new Error(`Unknown action ${args.action}`);
    }
  },
};

for (const t of TOOLS) {
  vice.exports.handle(`tool:${t.name}`, async (_ctx, args = {}, meta = {}) => tools[t.name](args || {}, meta || {}));
}

async function registerTools() {
  try {
    if (!avail('agent-tools')) return;
    await vice.modules.call('agent-tools', 'registerTools', [TOOLS]);
  } catch (err) {
    vice.log('agent-tools registration skipped:', err && (err.code || err.message));
  }
}
registerTools();
if (typeof vice.on === 'function') {
  vice.on('modules-change', () => {
    registerTools();
    send('features', features());
  });
}
const features = () => ({ agentTools: avail('agent-tools') });

// ------------------------------------------------------------------ the /autopilot skill for Claude Code

const SKILL_SRC = path.join(vice.moduleDir || __dirname, 'skill', 'SKILL.md');
const MARK = '<!-- installed by Vice Autopilot -->';
async function claudeHomes() {
  const dirs = [path.join(os.homedir(), '.claude')];
  try {
    if (vice.agents && typeof vice.agents.claudeConfigDirs === 'function') for (const d of await vice.agents.claudeConfigDirs()) if (d) dirs.push(d);
  } catch {
    /* no permission or old Vice */
  }
  return [...new Set(dirs.map((d) => path.normalize(d)))];
}
const skillFile = (home) => path.join(home, 'skills', 'autopilot', 'SKILL.md');
async function skillState() {
  const homes = await claudeHomes();
  return { installed: homes.some((h) => fs.existsSync(skillFile(h))) };
}
async function installSkill() {
  const text = `${fs.readFileSync(SKILL_SRC, 'utf8').trimEnd()}\n\n${MARK}\n`;
  for (const h of await claudeHomes()) {
    if (!fs.existsSync(h)) continue;
    const f = skillFile(h);
    if (fs.existsSync(f) && !fs.readFileSync(f, 'utf8').includes(MARK)) continue; // the user's own file
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  return skillState();
}
async function removeSkill() {
  for (const h of await claudeHomes()) {
    const f = skillFile(h);
    try {
      if (fs.readFileSync(f, 'utf8').includes(MARK)) fs.rmSync(path.dirname(f), { recursive: true, force: true });
    } catch {
      /* not there */
    }
  }
  return skillState();
}
skillState()
  .then((s) => (s.installed || !vice.storage.get('skillRemoved', false)) && installSkill())
  .catch(() => {});

if (typeof vice.on === 'function') {
  vice.on('uninstall', async () => {
    autopilot.dispose();
    await removeSkill();
  });
}

// ------------------------------------------------------------------ New menu -> Autopilot for a folder

let pendingLaunch = null;
if (typeof vice.on === 'function') {
  vice.on('launch', ({ cwd } = {}) => {
    pendingLaunch = { cwd: cwd || '', t: Date.now() };
    send('launch', pendingLaunch);
  });
}

// ------------------------------------------------------------------ the tab's API

function probe(bin) {
  return new Promise((resolve) => {
    const r = resolveBin(bin);
    execFile(r.command, [...r.prefix, '--version'], { windowsHide: true, timeout: 15000 }, (err, out) =>
      resolve(err ? { ok: false, error: err.code === 'ENOENT' ? 'not found' : err.message.split('\n')[0] } : { ok: true, version: String(out).trim().split('\n')[0] }),
    );
  });
}

const api = {
  state() {
    const chains = [...autopilot.chains.values()].sort((a, b) => b.createdAt - a.createdAt).map((c) => autopilot.summary(c));
    const launch = pendingLaunch && Date.now() - pendingLaunch.t < 60000 ? pendingLaunch : null;
    pendingLaunch = null;
    const select = pendingSelect && Date.now() - pendingSelect.t < 60000 ? pendingSelect.chain : null;
    pendingSelect = null;
    return { chains, launch, select, settings: settings(), features: features(), agents: Object.values(AGENTS).map((a) => ({ id: a.id, name: a.name, color: a.color, resumable: !!a.resumable })) };
  },
  view: (id) => autopilot.view(id),
  log: (id, n) => autopilot.readLog(autopilot.get(id).id, n),
  raw: (id, n) => autopilot.readRaw(id, n),
  brief: (id, n) => autopilot.brief(id, n),
  diff: (id, task) => autopilot.diff(id, task),
  async start(spec) {
    const chain = await autopilot.start(spec || {});
    return chain.id;
  },
  answer: (id, task, text) => autopilot.answer(id, task, text),
  accept: (id, task) => autopilot.acceptProposal(id, task),
  message: (id, text) => autopilot.message(id, text),
  pause: (id, now) => autopilot.pauseChain(id, { now: !!now }),
  resume: (id) => autopilot.resume(id),
  stop: (id) => autopilot.stop(id),
  skip: (id, task) => autopilot.skip(id, task),
  retry: (id, task, note) => autopilot.retry(id, task, note || ''),
  addTask: (id, title, body, after) => autopilot.addUserTask(id, { title, body, after: after || '' }),
  moveTask: (id, task, after) => autopilot.moveTask(id, task, after),
  rules: (id, text) => autopilot.setRules(id, text),
  grow: (id, on) => autopilot.setGrow(id, !!on),
  keepGoing: (id, on) => autopilot.setKeepGoing(id, !!on),
  decide: (id, on) => autopilot.setDecide(id, !!on),
  apply: (id) => autopilot.apply(id),
  remove: (id, deleteBranch) => autopilot.remove(id, { deleteBranch: !!deleteBranch }),
  /** Take over: the chain pauses and the leg's session opens as a Claude chat in a new tab. */
  async takeover(id, n) {
    const tk = await autopilot.takeover(id, n);
    const s = settings();
    // the CLI's real program (not npm's .cmd shim), so the tab starts it directly
    const r = resolveBin(s.agents.claude.bin || 'claude');
    await vice.terminal.run({ command: r.command, args: [...r.prefix, '--resume', tk.sessionId], cwd: tk.cwd, title: `Autopilot · leg ${tk.leg}` });
    return tk;
  },
  async openTerminal(id) {
    const c = autopilot.get(id);
    await vice.terminal.open({ tool: 'shell', cwd: fs.existsSync(c.workDir) ? c.workDir : c.cwd });
    return true;
  },
  async openDiff(id) {
    const c = autopilot.get(id);
    await vice.workspace.openDiff(fs.existsSync(c.workDir) ? c.workDir : c.cwd);
    return true;
  },
  async openFolder(p) {
    if (p && fs.existsSync(p)) await shell.openPath(p);
    return true;
  },
  async pickFolder() {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  },
  async folderInfo(dir) {
    if (!dir || !fs.existsSync(dir)) return { ok: false, error: 'Folder not found.' };
    const repo = await G.topLevel(dir);
    if (!repo) return { ok: false, error: 'Not a git repository.' };
    return { ok: true, repo, branch: await G.currentBranch(repo).catch(() => '') };
  },
  saveSettings(patch) {
    const cur = vice.storage.get('settings', {}) || {};
    const next = { ...cur, ...patch, agents: { ...(cur.agents || {}) } };
    for (const [id, p] of Object.entries((patch && patch.agents) || {})) next.agents[id] = { ...((cur.agents || {})[id] || {}), ...p };
    vice.storage.set('settings', next);
    autopilot.tick();
    return settings();
  },
  async detect() {
    const s = settings();
    const out = {};
    for (const a of Object.values(AGENTS)) out[a.id] = await probe(s.agents[a.id].bin || a.bin);
    return out;
  },
  skill: () => skillState(),
  installSkill() {
    vice.storage.set('skillRemoved', false);
    return installSkill();
  },
  removeSkill() {
    vice.storage.set('skillRemoved', true);
    return removeSkill();
  },
  fmtMs: (ms) => fmtMs(ms),
};

if (ipcMain && typeof ipcMain.handle === 'function') {
  ipcMain.handle('api', async (_e, method, ...args) => {
    if (!Object.prototype.hasOwnProperty.call(api, method)) throw new Error(`Unknown method ${method}`);
    return api[method](...args);
  });
}

module.exports = { api, tools, TOOLS, autopilot };
