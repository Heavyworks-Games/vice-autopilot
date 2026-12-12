'use strict';
// Autopilot tab: one chain at a time. Header (goal, state, a progress strip weighted by each task's
// estimated difficulty, controls), an attention strip only when the user is needed, the chain of
// tasks on the left drawn as a graph (work that grew out of a task branches off it, like a git
// history) and the selected leg on the right (Live / Brief / Changes / Check / Notes / Raw).
// Everything that comes from agents goes through textContent (md.js builds nodes, never HTML).

const $ = (id) => document.getElementById(id);
const api = (method, ...args) => window.vice.invoke('api', method, ...args);
// Opened from Vice's phone app: things that only open on the PC (folders, terminals, git review,
// file pickers) are left out.
const REMOTE = !!(window.vice && window.vice.remote);
// Phone-sized: the task list and the selected task are two screens instead of two columns.
const narrowQuery = window.matchMedia('(max-width: 640px)');
const showDetail = (on) => {
  document.getElementById('app').classList.toggle('show-det', !!on);
  if (!on) requestAnimationFrame(drawWires);
};

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
const put = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
const md = (text, cls) => window.MD.render(text, { cls });
const mdLine = (text, tag, cls) => window.MD.renderInline(text, tag, cls);
const plain = (text) => window.MD.plain(text);

const fmtMs = (ms) => {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
};
/** Short form for lists: 41m, 1h 05m, 12s. */
const fmtShort = (ms) => {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
};
const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n || 0));
const ago = (t) => {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(t).toLocaleDateString();
};
const until = (t) => {
  const s = Math.max(0, Math.round((t - Date.now()) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
};
/** '2 files changed, 3 insertions(+), 1 deletion(-)' -> { files: 2, add: 3, del: 1 } */
function parseStat(s) {
  if (!s || !/changed/.test(s)) return null;
  const n = (re) => Number((s.match(re) || [])[1] || 0);
  return { files: n(/(\d+) files? changed/), add: n(/(\d+) insertions?/), del: n(/(\d+) deletions?/) };
}
function shortStat(s) {
  const p = parseStat(s);
  return p ? `${p.files} file${p.files === 1 ? '' : 's'} · +${p.add} −${p.del}` : s || '';
}
const isReview = (t) => t.kind === 'plan' && !!t.review;
const taskName = (t) => (t.kind === 'plan' && !t.review ? 'Plan the work' : t.title);
const taskNo = (id) => S.view.tasks.filter((x) => x.kind !== 'plan').findIndex((x) => x.id === id) + 1;
const findTask = (id) => S.view.tasks.find((x) => x.id === id);
/** Where a task that was not in the first plan came from: split | found | review | user | grew. */
function originOf(t) {
  if (!t.grew) return '';
  if (t.origin === 'user') return 'user';
  const by = t.addedBy && findTask(t.addedBy);
  if (t.origin === 'review' || (by && by.review)) return 'review';
  if (by) return t.origin === 'split' ? 'split' : 'found';
  return 'grew';
}
function grewFrom(t) {
  const o = originOf(t);
  const by = t.addedBy && findTask(t.addedBy);
  return { user: 'added by you', review: 'found in a review', split: by ? `split off #${taskNo(by.id)}` : '', found: by ? `found by #${taskNo(by.id)}` : '', grew: 'added on the way' }[o] || '';
}
/** A small tag saying where a new task came from; clicking it jumps to the task it came from. */
function originTag(t, long) {
  const o = originOf(t);
  if (!o) return null;
  const by = t.addedBy && findTask(t.addedBy);
  const text = long && by && (o === 'split' || o === 'found') ? `${o === 'split' ? 'Split off' : 'Found by'} #${taskNo(by.id)} · ${by.title}` : grewFrom(t);
  return h(
    by ? 'button' : 'span',
    { class: `tag o-${o}`, title: `Not in the first plan: ${grewFrom(t)}${by ? '. Click: show it.' : ''}`, onclick: by ? (e) => (e.stopPropagation(), pickTask(by.id)) : null },
    h('i', { class: 'fork' }),
    text,
  );
}
const base = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || p;
const dirOf = (p) => String(p || '').split(/[\\/]/).slice(0, -1).join('/');

const SIZE_WORD = ['', 'trivial', 'small', 'medium', 'hard', 'very hard'];
/** The estimated difficulty as five rising bars; nothing when the task has no estimate. */
function sizePips(n, withLabel) {
  n = Number(n) || 0;
  if (!n) return null;
  const el = h('span', { class: `pips s${n}`, title: `Estimated difficulty: ${n}/5, ${SIZE_WORD[n]}. An estimate by the agent that planned it.` });
  for (let i = 1; i <= 5; i += 1) el.append(h('i', { class: i <= n ? 'on' : '' }));
  if (withLabel) el.append(h('b', {}, SIZE_WORD[n]));
  return el;
}

const STATE = {
  planning: ['Planning', 'var(--accent)'],
  running: ['Running', 'var(--accent)'],
  waiting: ['Waiting for you', 'var(--warn)'],
  resting: ['Waiting for a limit', 'var(--info)'],
  paused: ['Paused', 'var(--warn)'],
  stopped: ['Stopped', 'var(--muted)'],
  done: ['Done', 'var(--ok)'],
  applied: ['Applied', 'var(--ok)'],
};
const LIVE = new Set(['running', 'planning']);

const S = {
  chains: [],
  sel: null,
  view: null,
  task: null, // selected task id
  leg: null, // selected leg number (null: the task's latest)
  pinned: false, // the user picked a task: do not follow the running one
  tab: 'live',
  agents: {},
  settings: null,
  logs: new Map(), // `${chain}/${n}` -> entries
  raw: new Map(), // `${chain}/${n}` -> lines
  rows: new Map(), // tool id -> row element of the shown feed
  answering: null,
  features: {},
  scrolledFor: null, // the chain whose list was scrolled to the running task
};

// ------------------------------------------------------------------ other tabs

// Every click on the Autopilot icon opens a new tab (like a new chat). Tabs find each other on a
// BroadcastChannel, only when asked (no polling): a tab opened next to others starts empty, and a
// "show this chain" from the backend moves only the oldest tab, the one Vice brings to the front.
const tabs = (() => {
  const born = Date.now() + Math.random() / 1000;
  const asks = new Set();
  let ch = null;
  try {
    ch = new BroadcastChannel('autopilot-tabs');
    ch.onmessage = ({ data }) => {
      if (data && data.t === 'who') ch.postMessage({ t: 'here', q: data.q, born });
      else if (data && data.t === 'here') for (const a of asks) if (a.q === data.q) a.born.push(data.born);
    };
  } catch {
    /* no BroadcastChannel (phone shim): behave as the only tab */
  }
  /** Birth times of the other open tabs. */
  const others = async () => {
    if (!ch) return [];
    const a = { q: Math.random(), born: [] };
    asks.add(a);
    ch.postMessage({ t: 'who', q: a.q });
    await new Promise((r) => setTimeout(r, 150));
    asks.delete(a);
    return a.born;
  };
  return { born, others, oldest: async () => !(await others()).some((b) => b < born) };
})();

// ------------------------------------------------------------------ data

async function init() {
  const st = await api('state');
  S.chains = st.chains;
  S.settings = st.settings;
  S.features = st.features || {};
  for (const a of st.agents) S.agents[a.id] = a;
  // A new tab next to open ones starts empty, like a new chat; the first one follows the work.
  const fresh = !st.select && (await tabs.others()).length > 0;
  const pick = st.select || (fresh ? null : (S.chains.find((c) => ['running', 'planning', 'waiting'].includes(c.status)) || S.chains[0] || {}).id);
  if (pick) await selectChain(pick);
  else render();
  if (st.launch) newAutopilot(st.launch.cwd);
}

async function selectChain(id) {
  showDetail(false);
  S.sel = id;
  S.task = null;
  S.leg = null;
  S.pinned = false;
  S.answering = null;
  try {
    S.view = id ? await api('view', id) : null;
    S.viewAt = Date.now();
  } catch {
    S.view = null;
  }
  followRunning();
  render();
}

/** The task the detail shows when the user has not picked one: the running one, a waiting one, else the last that ran. */
function followRunning() {
  const v = S.view;
  if (!v || S.pinned) return;
  const running = v.runningLeg ? v.legs.find((l) => l.n === v.runningLeg) : null;
  const t = (running && v.tasks.find((x) => x.id === running.task)) || v.tasks.find((x) => x.status === 'blocked') || v.tasks.find((x) => x.status === 'failed') || (v.legs.length ? v.tasks.find((x) => x.id === v.legs[v.legs.length - 1].task) : null) || v.tasks[0];
  const changed = !t || t.id !== S.task;
  S.task = t ? t.id : null;
  if (changed) S.leg = null;
}

function pickTask(id) {
  S.task = id;
  S.leg = null;
  S.pinned = true;
  renderList();
  renderDetail(true);
  if (narrowQuery.matches) showDetail(true);
}

const curTask = () => (S.view && S.task ? S.view.tasks.find((t) => t.id === S.task) : null);
function curLeg() {
  const t = curTask();
  if (!t || !t.legs || !t.legs.length) return null;
  const n = S.leg && t.legs.includes(S.leg) ? S.leg : t.legs[t.legs.length - 1];
  return S.view.legs.find((l) => l.n === n) || null;
}
const isRunningLeg = (leg) => !!(leg && S.view && S.view.runningLeg === leg.n);

// ------------------------------------------------------------------ render

function render() {
  const has = !!S.view;
  $('empty').hidden = has;
  $('hd').hidden = !has;
  $('main').hidden = !has;
  if (!has) {
    put($('attn'));
    return renderEmpty();
  }
  renderHeader();
  renderAttn();
  renderList();
  renderDetail(true);
}

function renderEmpty() {
  put(
    $('empty'),
    h(
      'div',
      { class: 'box' },
      h('img', { src: '../icon.svg', alt: '' }),
      h('h2', {}, 'Autopilot'),
      h('p', {}, 'Hand a long job to a chain of fresh agents instead of one ever-growing chat. A planner splits it into tasks; each task gets a clean agent, a check and a commit, until it is done.'),
      h('p', {}, 'Start one from any Claude chat: ', h('code', {}, '/autopilot'), ' or "put this on autopilot until it is done".'),
      h(
        'div',
        { class: 'btns' },
        h('button', { class: 'btn primary', onclick: () => newAutopilot('') }, 'Start autopilot…'),
        S.chains.length ? h('button', { class: 'btn', onclick: (e) => chainMenu(e.currentTarget) }, 'Earlier chains') : null,
        h('button', { class: 'btn', onclick: openSettings }, 'Settings'),
      ),
      S.features.agentTools === false ? h('p', { class: 'hint', style: 'margin-top:14px' }, 'Install Agent Tools so Claude can start chains from a chat.') : null,
    ),
  );
}

/** How much of the estimated work is done: tasks weighted by their difficulty (2 when unknown). */
function workDone(v) {
  const real = v.tasks.filter((t) => t.kind !== 'plan' && t.status !== 'skipped');
  const w = (t) => Number(t.size) || 2;
  const all = real.reduce((s, t) => s + w(t), 0);
  return all ? Math.round((100 * real.filter((t) => t.status === 'done').reduce((s, t) => s + w(t), 0)) / all) : 0;
}

function renderHeader() {
  const v = S.view;
  const c = v.counts;
  let [label, color] = STATE[v.status] || [v.status, 'var(--muted)'];
  if (v.status === 'planning' && v.tasks.some((t) => t.review && t.status === 'running')) label = 'Reviewing';
  // the strip: one segment per task, as wide as its estimated difficulty
  const strip = h('div', { class: 'strip' });
  const real = v.tasks.filter((t) => t.kind !== 'plan');
  for (const t of real) {
    const cls = { done: 'd', running: 'r', checking: 'r', blocked: 'b', failed: 'f', skipped: 's' }[t.status] || '';
    strip.append(h('button', { class: `seg ${cls}${t.id === S.task ? ' sel' : ''}`, style: `flex-grow:${Number(t.size) || 2}`, title: `#${taskNo(t.id)} ${t.title}${t.size ? ` · difficulty ${t.size}/5` : ''}`, onclick: () => pickTask(t.id) }));
  }
  if (!real.length) strip.append(h('i', { class: `seg ${v.status === 'planning' ? 'r' : ''}`, style: 'flex-grow:1' }));
  const actions = h('div', { class: 'actions' });
  const act = (text, fn, cls = 'btn') => h('button', { class: cls, onclick: () => run(fn) }, text);
  if (LIVE.has(v.status)) {
    actions.append(v.pauseAfterLeg ? h('button', { class: 'btn', disabled: true, title: 'Pauses when the running task ends' }, 'Pausing…') : act('Pause', () => api('pause', v.id)), act('Stop', () => api('stop', v.id), 'btn danger wide-only'));
  } else if (['paused', 'stopped', 'resting', 'waiting'].includes(v.status)) {
    // waiting: the answer in the strip is what moves it on
    if (v.status !== 'waiting') actions.append(act('Continue', () => api('resume', v.id), 'btn primary'));
    if (v.status !== 'stopped') actions.append(act('Stop', () => api('stop', v.id), 'btn danger wide-only'));
  } else if (v.status === 'done') {
    if (!REMOTE) actions.append(act('Git review', () => api('openDiff', v.id), 'btn wide-only'));
    actions.append(act(`Apply to ${v.baseBranch}`, () => applyChain(), 'btn primary'));
  }
  actions.append(h('button', { class: 'btn icon', title: 'More', onclick: (e) => moreMenu(e.currentTarget) }, '⋯'));
  const pct = workDone(v);
  put(
    $('hd'),
    h(
      'div',
      { class: 'hd-top' },
      h('button', { class: 'picker', title: `${v.title}\nClick: other chains`, onclick: (e) => chainMenu(e.currentTarget) }, h('img', { src: '../icon.svg', alt: '' }), h('h1', {}, v.title), h('span', { class: 'caret' })),
      h('span', { class: `state ${v.status}${LIVE.has(v.status) ? ' live' : ''}`, style: `--c:${color}` }, h('i'), label),
      actions,
    ),
    h(
      'div',
      { class: 'hd-meta' },
      REMOTE ? h('span', { class: 'chip', title: v.cwd }, h('i', { class: 'ic-folder' }), base(v.cwd)) : h('button', { class: 'chip', title: `${v.cwd}\nClick: open the folder`, onclick: () => api('openFolder', v.cwd) }, h('i', { class: 'ic-folder' }), base(v.cwd)),
      h('span', { class: 'chip mono', title: `${v.branch}\n${v.workIn === 'worktree' ? `Works in its own worktree: ${v.workDir}` : 'Works in your folder itself'}` }, h('i', { class: 'fork' }), v.branch.replace(/^autopilot\//, '')),
      v.keepGoing ? h('span', { class: 'chip mode', title: 'Keeps going until you stop it: when the tasks run out, a review finds the next ones. ⋯ menu to turn off.' }, '↻ keeps going') : null,
      v.decide ? h('span', { class: 'chip mode', title: 'Agents decide on their own instead of asking you; their decisions are in Notes. ⋯ menu to turn off.' }, '⚑ decides itself') : null,
      h('span', { class: 'when' }, `started ${ago(v.createdAt)} · ${v.legs.length} leg${v.legs.length === 1 ? '' : 's'} · `, h('span', { 'data-active': '1' }, fmtMs(v.activeMs)), ' of work'),
    ),
    h(
      'div',
      { class: 'hd-prog' },
      strip,
      h(
        'div',
        { class: 'nums' },
        h('span', {}, h('b', {}, String(c.done)), ` / ${c.total || '…'} tasks`),
        c.grew ? h('span', { class: 'grew-n', title: `${c.planned} planned at the start, ${c.grew} added while it ran` }, h('i', { class: 'fork' }), `${c.grew} new`) : null,
        real.some((t) => t.size) ? h('span', { title: 'Done work, weighted by each task’s estimated difficulty' }, h('b', {}, `${pct}%`), ' of the work') : null,
        h('span', { class: 'lim', title: 'The chain pauses at these limits; Continue allows more' }, `limit ${v.limits.maxLegs} legs · ${v.limits.maxHours}h`),
      ),
    ),
  );
}

function renderAttn() {
  const v = S.view;
  const el = $('attn');
  const blocked = v.tasks.find((t) => t.status === 'blocked');
  const strip = (cls, icon, title, sub, ...buttons) => h('div', { class: `attn ${cls}` }, h('div', { class: 'ic' }, icon), h('div', { class: 'tx' }, h('b', {}, title), sub ? h('div', { class: 'sub' }, sub) : null), h('div', { class: 'btns' }, ...buttons));
  if (blocked) {
    const tx = h('div', { class: 'tx' }, h('div', { class: 'who' }, `#${taskNo(blocked.id)} ${blocked.title} asks`), mdLine(blocked.question, 'div', 'q'));
    if (blocked.proposal) tx.append(h('div', { class: 'sub', 'data-deadline': blocked.deadline || '' }, deadlineText(blocked)));
    if (S.answering === blocked.id) {
      const ta = h('textarea', { rows: 2, placeholder: 'Your answer…' });
      const send = () => run(async () => (await api('answer', v.id, blocked.id, ta.value), (S.answering = null)));
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send();
      });
      tx.append(h('div', { class: 'answer' }, ta, h('div', { class: 'btns' }, h('button', { class: 'btn quiet', onclick: () => ((S.answering = null), renderAttn()) }, 'Cancel'), h('button', { class: 'btn primary', onclick: send }, 'Send'))));
      put(el, h('div', { class: 'attn ask' }, h('div', { class: 'ic' }, '?'), tx));
      setTimeout(() => ta.focus(), 0);
      return;
    }
    put(
      el,
      h(
        'div',
        { class: 'attn ask' },
        h('div', { class: 'ic' }, '?'),
        tx,
        h(
          'div',
          { class: 'btns' },
          blocked.proposal ? h('button', { class: 'btn quiet', title: `Go on with: ${blocked.proposal}`, onclick: () => run(() => api('accept', v.id, blocked.id)) }, 'Let it decide') : null,
          h('button', { class: 'btn primary', onclick: () => ((S.answering = blocked.id), renderAttn()) }, 'Answer'),
        ),
      ),
    );
    return;
  }
  if (v.status === 'paused' && v.pauseKind === 'takeover') {
    return put(el, strip('info', '✎', 'You are working in a chat.', 'Continue when you are done: Autopilot commits what you changed and runs the task again to finish what is left.', h('button', { class: 'btn primary', onclick: () => run(() => api('resume', v.id)) }, 'Continue')));
  }
  if (v.status === 'paused' && v.pauseReason && v.pauseReason !== 'Paused by you.') {
    const [first, ...rest] = v.pauseReason.split('\n');
    return put(el, strip(['check-broken', 'stuck', 'failstreak'].includes(v.pauseKind) ? 'bad' : '', '!', first, rest.join('\n'), h('button', { class: 'btn primary', onclick: () => run(() => api('resume', v.id)) }, 'Continue')));
  }
  if (v.status === 'resting') {
    return put(el, strip('info', '⏸', 'Waiting for the usage limit to reset.', h('span', { 'data-rest': v.restUntil }, restText(v.restUntil)), h('button', { class: 'btn', onclick: () => run(() => api('resume', v.id)) }, 'Try now')));
  }
  if (v.status === 'done') {
    const own = (v.decisions || []).filter((d) => d.by !== 'user').length;
    const extra = [v.counts.grew ? `${v.counts.planned} planned, ${v.counts.grew} found on the way.` : '', own ? `Agents decided ${own} thing${own === 1 ? '' : 's'} on their own (see Notes).` : ''].filter(Boolean).join(' ');
    return put(el, strip('ok', '✓', `All ${v.counts.done} tasks done in ${v.legs.length} legs.`, `${extra ? `${extra} ` : ''}The work is on ${v.branch}. Review it, then apply it to ${v.baseBranch}.`, h('button', { class: 'btn', title: 'A review looks for the next improvements; it runs until you stop it', onclick: () => run(() => api('keepGoing', v.id, true)) }, 'Keep going')));
  }
  if (v.status === 'applied') return put(el, strip('ok', '✓', `Merged into ${v.baseBranch}.`, ''));
  put(el);
}

const unDot = (s) => String(s || '').replace(/[.。]\s*$/, '');
const deadlineText = (t) => (t.deadline ? `No answer in ${until(t.deadline)} → it goes on with "${unDot(t.proposal)}" and notes that as a decision.` : `It proposes: "${unDot(t.proposal)}". The chain waits for you${S.view && S.view.tasks.some((x) => x.status === 'pending') ? '; other tasks go on meanwhile' : ''}.`);
const restText = (t) => `Goes on by itself in ${until(t)} (${new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}).`;

function taskTime(t) {
  const legs = S.view.legs.filter((l) => l.task === t.id);
  if (!legs.length) return '';
  const run = legs.find((l) => l.outcome === 'running');
  if (run) return h('span', { 'data-since': run.startedAt, 'data-short': '1' }, fmtShort(Date.now() - run.startedAt));
  return fmtShort(legs.reduce((s, l) => s + (l.ms || 0), 0));
}

// ------------------------------------------------------------------ the task graph

const LANE0 = 19; // x of the main line
const LANE_W = 15; // between lanes
const MAX_LANE = 4;
const laneX = (k) => LANE0 + k * LANE_W;

/**
 * Lanes, like a git history: the planned tasks are the main line; tasks that grew out of another
 * one (split off it, found by it, found in a review) are a family on a side lane that branches
 * off their parent and joins the main line again at the first task that waits on them.
 * Returns { lane: Map(id -> lane), fams: [{ parent, kids, merge, lane, o }], lanes }.
 */
function layout(tasks) {
  const row = new Map(tasks.map((t, i) => [t.id, i]));
  const lane = new Map();
  const fams = [];
  const byKey = new Map();
  for (const t of tasks) {
    const o = originOf(t);
    if (!o || !t.addedBy || !row.has(t.addedBy) || row.get(t.addedBy) > row.get(t.id)) continue;
    const key = `${t.addedBy}/${o}`;
    let f = byKey.get(key);
    if (!f) byKey.set(key, (f = { parent: t.addedBy, kids: [], merge: null, lane: 1, o }));
    f.kids.push(t.id);
  }
  // families in the order they start; each takes the lowest lane free over its rows
  const order = [...byKey.values()].sort((a, b) => row.get(a.parent) - row.get(b.parent));
  const busy = []; // per lane: [from, to] intervals
  for (const f of order) {
    const kidSet = new Set(f.kids);
    const last = Math.max(...f.kids.map((id) => row.get(id)));
    const m = tasks.findIndex((t, i) => i > last && !lane.has(t.id) && !t.grew && (t.after || []).some((d) => kidSet.has(d)));
    f.merge = m >= 0 ? tasks[m].id : null;
    const from = row.get(f.parent);
    const to = m >= 0 ? m : last;
    const pl = lane.get(f.parent) || 0;
    let k = pl + 1;
    while (k < MAX_LANE && (busy[k] || []).some(([a, b]) => from <= b && to >= a)) k += 1;
    k = Math.min(k, MAX_LANE);
    (busy[k] = busy[k] || []).push([from, to]);
    f.lane = k;
    for (const id of f.kids) lane.set(id, k);
  }
  fams.push(...order);
  return { lane, fams, lanes: Math.max(0, ...fams.map((f) => f.lane)) };
}

let graph = null; // the last layout, for drawWires

function taskRow(t, lane) {
  const v = S.view;
  const cls = { done: 'done', skipped: 'skipped', running: 'run', checking: 'run', blocked: 'blk', failed: 'fail' }[t.status] || 'pend';
  const plan = t.kind === 'plan';
  const no = plan ? '' : taskNo(t.id);
  const agentId = t.agent === 'auto' ? 'claude' : t.agent;
  const lastLeg = t.legs && t.legs.length ? v.legs.find((l) => l.n === t.legs[t.legs.length - 1]) : null;
  const meta = [];
  const nodeText = { done: '✓', blk: '?', fail: '✗', skipped: '–', run: '' }[cls] ?? String(no);
  if (!plan) meta.push(sizePips(t.size));
  if (agentId !== 'claude') {
    const a = S.agents[agentId] || { name: agentId, color: 'var(--muted)' };
    meta.push(h('span', { class: 'ag', style: `--c:${a.color}` }, a.name));
  }
  if (t.status === 'checking') meta.push(h('span', { class: 'm hot' }, 'running the check'));
  else if (t.status === 'blocked') meta.push(h('span', { class: 'm warn' }, 'needs your answer'));
  else if (t.status === 'failed') meta.push(h('span', { class: 'm bad' }, `failed ${t.attempts}×`));
  else if (t.status === 'done' && isReview(t)) meta.push(h('span', { class: 'm' }, t.found ? `+${t.found} new task${t.found === 1 ? '' : 's'}` : 'nothing left to add'));
  else if (t.status === 'done' && plan) meta.push(h('span', { class: 'm' }, `${t.found != null ? t.found : v.tasks.length - 1} tasks planned`));
  else if (t.status === 'done') {
    const p = parseStat(t.diffstat);
    if (p) meta.push(h('span', { class: 'm stat' }, h('span', { class: 'add' }, `+${p.add}`), h('span', { class: 'del' }, `−${p.del}`), h('span', { class: 'files' }, `${p.files} file${p.files === 1 ? '' : 's'}`)));
    else meta.push(h('span', { class: 'm' }, 'no file changes'));
    if (t.check) meta.push(h('span', { class: `m ${t.check.ok ? 'ok' : 'bad'}`, title: `The check ${t.check.ok ? 'passed' : 'failed'}` }, t.check.ok ? 'check ✓' : 'check ✗'));
  } else if (t.status === 'pending' && (t.legs || []).length) meta.push(h('span', { class: 'm warn' }, `attempt ${(t.legs || []).length + 1}`));
  else if (t.status === 'pending') {
    const wait = (t.after || []).map(findTask).find((d) => d && !['done', 'skipped'].includes(d.status));
    if (wait) meta.push(h('span', { class: 'm' }, wait.kind === 'plan' ? 'after the plan' : `after #${taskNo(wait.id)}`));
  }
  meta.push(originTag(t));
  const live = t.status === 'running' && lastLeg && lastLeg.last ? h('div', { class: 'live' }, lastLeg.last.slice(0, 120)) : null;
  const time = taskTime(t);
  return h(
    'div',
    { class: `row ${cls}${plan ? ' plan' : ''}${t.id === S.task ? ' sel' : ''}${lane ? ' side' : ''}`, 'data-id': t.id, style: `--x:${laneX(lane)}px`, onclick: () => pickTask(t.id) },
    h('div', { class: `node${originOf(t) ? ` o-${originOf(t)}` : ''}` }, nodeText),
    h(
      'div',
      { class: 'body' },
      h('div', { class: 'l1' }, h('span', { class: 't', title: plan && t.summary ? plain(t.summary) : taskName(t) }, no ? h('span', { class: 'no' }, `#${no}`) : null, taskName(t)), time ? h('span', { class: 'time' }, time) : null),
      meta.some(Boolean) ? h('div', { class: 'l2' }, meta) : null,
      live,
    ),
  );
}

function renderList() {
  const v = S.view;
  const el = $('chain');
  const scroll = el.scrollTop;
  graph = layout(v.tasks);
  const gutter = laneX(graph.lanes) + 16;
  const rows = v.tasks.map((t) => taskRow(t, graph.lane.get(t.id) || 0));
  const g = h('div', { class: 'graph', style: `--gutter:${gutter}px` }, svgEl('svg', { class: 'wires', id: 'wires' }), rows);
  put(el, g, ['applied'].includes(v.status) ? null : h('button', { class: 'add-task', onclick: addTask }, '+ Add a task'));
  el.scrollTop = scroll;
  drawWires();
  if (S.scrolledFor !== v.id) {
    S.scrolledFor = v.id;
    const cur = el.querySelector('.row.run') || el.querySelector('.row.blk') || el.querySelector('.row.pend');
    if (cur) {
      const top = cur.offsetTop - el.clientHeight / 3;
      if (top > 0) el.scrollTop = top;
    }
  }
}

const SVGNS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs) => {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
};

/** Draw the lines between the task nodes (after layout: rows have their heights). */
function drawWires() {
  const svg = $('wires');
  if (!svg || !graph || !S.view || !svg.parentElement.offsetHeight) return;
  const g = svg.parentElement;
  const pos = new Map();
  for (const row of g.querySelectorAll('.row')) {
    const node = row.querySelector('.node');
    pos.set(row.dataset.id, { y: row.offsetTop + node.offsetTop + node.offsetHeight / 2, x: laneX(graph.lane.get(row.dataset.id) || 0) });
  }
  const tasks = S.view.tasks;
  const st = new Map(tasks.map((t) => [t.id, t.status]));
  const started = (id) => !['pending', 'blocked'].includes(st.get(id)) || false;
  const paths = [];
  const line = (d, cls) => paths.push(svgEl('path', { d, class: cls }));
  // the main line, node to node
  const main = tasks.filter((t) => !graph.lane.get(t.id));
  for (let i = 1; i < main.length; i += 1) {
    const a = pos.get(main[i - 1].id);
    const b = pos.get(main[i].id);
    if (a && b) line(`M${a.x} ${a.y}V${b.y}`, `w${started(main[i].id) ? '' : ' todo'}`);
  }
  // side lanes: branch off the parent, through the family, back into the main line
  for (const f of graph.fams) {
    const p = pos.get(f.parent);
    const kids = f.kids.map((id) => pos.get(id)).filter(Boolean);
    if (!p || !kids.length) continue;
    const x = laneX(f.lane);
    const first = kids[0];
    const cls = (id) => `w o-${f.o}${started(id) ? '' : ' todo'}`;
    const bend = Math.min(16, (first.y - p.y) / 2);
    line(`M${p.x} ${p.y}C${p.x} ${p.y + bend} ${x} ${p.y + bend * 0.4} ${x} ${p.y + bend * 1.6}V${first.y}`, cls(f.kids[0]));
    for (let i = 1; i < kids.length; i += 1) line(`M${x} ${kids[i - 1].y}V${kids[i].y}`, cls(f.kids[i]));
    const m = f.merge && pos.get(f.merge);
    if (m) {
      const last = kids[kids.length - 1];
      const b2 = Math.min(16, (m.y - last.y) / 2);
      line(`M${x} ${last.y}V${m.y - b2 * 1.6}C${x} ${m.y - b2 * 0.4} ${m.x} ${m.y - b2} ${m.x} ${m.y}`, cls(f.merge));
    }
  }
  svg.setAttribute('width', String(laneX(graph.lanes) + 10));
  svg.setAttribute('height', String(g.scrollHeight));
  svg.replaceChildren(...paths);
}
new ResizeObserver(() => requestAnimationFrame(drawWires)).observe(document.getElementById('chain'));

// ------------------------------------------------------------------ detail

let detailKey = '';

function renderDetail(full) {
  const v = S.view;
  const t = curTask();
  const el = $('det');
  if (!t) return put(el, h('div', { class: 'pane hint' }, 'No task yet.'));
  const leg = curLeg();
  const key = `${v.id}/${t.id}/${leg ? leg.n : '-'}/${S.tab}`;
  if (key !== detailKey) full = true;
  detailKey = key;
  const head = detailHead(t, leg);
  const tabs = detailTabs(t, leg);
  const foot = detailFoot(t, leg);
  if (full) {
    const pane = h('div', { class: 'pane', id: 'pane' });
    put(el, head, tabs, pane, foot);
    renderPane(t, leg, pane);
  } else {
    el.children[0].replaceWith(head);
    el.children[1].replaceWith(tabs);
    const focused = document.activeElement && document.activeElement.id === 'msg-input' ? document.activeElement : null;
    if (!focused) el.children[3].replaceWith(foot);
    if (S.tab === 'live') updateTyping(leg);
  }
}

const TASK_STATE = { done: ['Done', 'ok'], running: ['Running', 'run'], checking: ['Checking', 'run'], blocked: ['Needs you', 'warn'], failed: ['Failed', 'bad'], skipped: ['Skipped', 'muted'], pending: ['Waiting', 'muted'] };

function detailHead(t, leg) {
  const v = S.view;
  const [stLabel, stCls] = TASK_STATE[t.status] || [t.status, 'muted'];
  const crumb = h('div', { class: 'crumb' }, h('span', { class: 'k' }, isReview(t) ? 'Review' : t.kind === 'plan' ? 'Planner' : `Task #${taskNo(t.id)}`), h('span', { class: `st ${stCls}` }, stLabel), originTag(t, true));
  const legs = t.legs || [];
  if (legs.length > 1) {
    const tries = h('span', { class: 'tries', title: 'Each attempt is a fresh agent' });
    legs.forEach((n, i) => {
      const l = v.legs.find((x) => x.n === n);
      const bad = l && !['running', 'done', 'split', 'plan'].includes(l.outcome);
      tries.append(h('button', { class: `${leg && leg.n === n ? 'on' : ''}${bad ? ' bad' : ''}`, title: l ? `Leg ${n}: ${l.outcome}${l.summary ? `\n${plain(l.summary).slice(0, 300)}` : ''}` : '', onclick: () => ((S.leg = n), (S.pinned = true), renderDetail(true)) }, `try ${i + 1}${bad ? ` · ${l.outcome}` : ''}`));
    });
    crumb.append(tries);
  }
  const stat = (label, value, cls, title) => h('div', { class: `stat${cls ? ` ${cls}` : ''}`, title: title || '' }, h('span', { class: 'sl' }, label), h('span', { class: 'sv' }, value));
  const stats = h('div', { class: 'stats' });
  if (t.kind !== 'plan') stats.append(stat('Difficulty', t.size ? sizePips(t.size, true) : h('span', { class: 'none' }, 'no estimate'), '', 'Estimated by the agent that planned it'));
  if (leg) {
    if (isRunningLeg(leg)) stats.append(stat('Running', h('span', { 'data-since': leg.startedAt }, fmtMs(Date.now() - leg.startedAt))));
    else stats.append(stat('Took', fmtMs(legs.reduce((s, n) => s + ((v.legs.find((x) => x.n === n) || {}).ms || 0), 0)), '', legs.length > 1 ? `${legs.length} attempts together` : ''));
    if (leg.ctxPct) stats.append(stat('Context', h('span', { class: `ctx${leg.ctxPct >= 50 ? ' hot' : ''}` }, h('i', {}, h('u', { style: `width:${Math.min(100, leg.ctxPct)}%` })), `${leg.ctxPct}%`), '', 'How full the agent’s context got'));
    if (leg.usage && leg.usage.input + leg.usage.output) stats.append(stat('Tokens', fmtTok(leg.usage.input + leg.usage.output)));
    if (v.check && t.kind !== 'plan') stats.append(stat('Check', t.check ? (t.check.ok ? h('span', { class: 'okc' }, '✓ passed') : h('span', { class: 'badc' }, '✗ failed')) : t.status === 'checking' ? 'running…' : '—', '', v.check));
    const a = S.agents[leg.agent] || { name: leg.agent };
    stats.append(stat('Agent', `${a.name}${leg.model && leg.model !== 'default model' ? ` · ${leg.model}` : ''}`, 'agent'));
  } else {
    const a = S.agents[t.agent === 'auto' ? 'claude' : t.agent] || { name: t.agent };
    stats.append(stat('Agent', a.name, 'agent'), stat('Model size', t.tier || 'standard'));
  }
  return h(
    'div',
    { class: 'dh' },
    h('div', { class: 'dh-bar' }, h('button', { class: 'back', onclick: () => showDetail(false) }, h('i', { class: 'chev' }), 'Tasks'), h('span', { class: 'dh-chain' }, v.title)),
    crumb,
    h('h2', {}, taskName(t)),
    stats,
  );
}

function detailTabs(t, leg) {
  const tab = (id, label, badge, cls) => h('button', { class: `tab${S.tab === id ? ' on' : ''}`, onclick: () => ((S.tab = id), renderDetail(true)) }, label, badge ? h('em', { class: cls || '' }, badge) : null);
  const v = S.view;
  const notes = (v.notes || []).length + (v.decisions || []).length;
  return h(
    'div',
    { class: 'tabs' },
    tab('live', isRunningLeg(leg) ? 'Live' : leg ? 'Result' : 'Brief', isRunningLeg(leg) ? '●' : '', 'live'),
    leg ? tab('brief', 'Brief') : null,
    t.kind !== 'plan' ? tab('changes', 'Changes', t.changed && t.changed.length ? String(t.changed.length) : '') : null,
    v.check && t.kind !== 'plan' ? tab('check', 'Check', t.check ? (t.check.ok ? '✓' : '✗') : '', t.check ? (t.check.ok ? 'ok' : 'bad') : '') : null,
    tab('notes', 'Notes', notes ? String(notes) : ''),
    leg ? tab('raw', 'Raw') : null,
  );
}

function detailFoot(t, leg) {
  const v = S.view;
  const foot = h('div', { class: 'df' });
  const running = isRunningLeg(leg);
  const resumable = leg && leg.sessionId && S.agents[leg.agent] && S.agents[leg.agent].resumable;
  if (running) {
    if (v.canMessage) {
      const input = h('input', { type: 'text', id: 'msg-input', placeholder: 'Message the agent…', title: 'It reads your message at its next step' });
      const send = () => {
        const text = input.value.trim();
        if (!text) return;
        input.value = '';
        run(() => api('message', v.id, text));
      };
      input.addEventListener('keydown', (e) => e.key === 'Enter' && send());
      foot.append(h('div', { class: 'msg' }, input, h('button', { class: 'btn send', title: 'Send', onclick: send }, '↑')));
    } else foot.append(h('span', { class: 'sp' }, 'When it ends: the check runs, then a commit, then the next task starts in a fresh agent.'));
    if (resumable) foot.append(h('button', { class: 'btn', title: 'Pause the chain and open this agent’s session as a Claude chat', onclick: () => takeover(leg.n) }, 'Take over'));
    return foot;
  }
  let text = '';
  if (t.status === 'pending' && !(t.legs || []).length) text = t.after && t.after.length ? 'Waits for the tasks before it.' : 'Waits for its turn.';
  else if (t.status === 'pending') text = 'Runs again soon, with what the last attempt left as a note.';
  if (text) foot.append(h('span', { class: 'sp' }, text));
  else foot.append(h('span', { class: 'sp' }));
  if (['failed', 'skipped'].includes(t.status)) foot.append(h('button', { class: 'btn', onclick: () => retryTask(t) }, 'Run again'));
  if (!['done', 'skipped', 'running', 'checking'].includes(t.status)) foot.append(h('button', { class: 'btn quiet', onclick: () => run(() => api('skip', v.id, t.id)) }, 'Skip task'));
  if (leg && v.workDir && !REMOTE) foot.append(h('button', { class: 'btn quiet', onclick: () => run(() => api('openTerminal', v.id)) }, 'Terminal here'));
  if (resumable && !['applied'].includes(v.status)) foot.append(h('button', { class: 'btn', title: 'Pause the chain and open this agent’s session as a Claude chat', onclick: () => takeover(leg.n) }, 'Open in a chat'));
  return foot;
}

const OUTCOME = { done: ['Done', 'ok'], split: ['Done in part, the rest split off', 'ok'], plan: ['Planned', 'ok'], block: ['Asked you', 'warn'], stopped: ['Stopped', 'muted'], takeover: ['Taken over in a chat', 'muted'] };

/** What a finished leg did, as a card at the top of its feed. */
function resultCard(t, leg) {
  const text = leg.summary || (leg.result && leg.result.summary) || '';
  const [label, cls] = OUTCOME[leg.outcome] || [leg.outcome === 'running' ? 'Running' : `Ended: ${leg.outcome}`, 'bad'];
  const p = t.kind !== 'plan' && leg === curLegOf(t) ? parseStat(t.diffstat) : null;
  return h(
    'div',
    { class: `result ${cls}` },
    h('div', { class: 'rh' }, h('span', { class: 'badge' }, label), p ? h('span', { class: 'stat' }, h('span', { class: 'add' }, `+${p.add}`), h('span', { class: 'del' }, `−${p.del}`), h('span', { class: 'files' }, `${p.files} file${p.files === 1 ? '' : 's'}`)) : null),
    text ? md(text) : h('div', { class: 'hint' }, 'No summary.'),
  );
}
const curLegOf = (t) => (t.legs && t.legs.length ? S.view.legs.find((l) => l.n === t.legs[t.legs.length - 1]) : null);

async function renderPane(t, leg, pane) {
  S.rows.clear();
  const v = S.view;
  if (S.tab === 'live') {
    if (!leg) {
      put(pane, h('div', { class: 'brief-note' }, t.status === 'skipped' ? 'Skipped. Its brief:' : 'Not started yet. This is what its agent will get:'), t.body ? md(t.body, 'doc') : h('div', { class: 'hint' }, '(no brief)'));
      return;
    }
    const key = `${v.id}/${leg.n}`;
    if (!S.logs.has(key)) S.logs.set(key, await api('log', v.id, leg.n));
    if (detailKey !== `${v.id}/${t.id}/${leg.n}/live`) return;
    const running = isRunningLeg(leg);
    put(pane, running ? null : resultCard(t, leg), running ? null : h('div', { class: 'feed-h' }, 'What it did'), h('div', { class: 'feed', id: 'feed' }));
    appendEntries(pane, S.logs.get(key));
    updateTyping(leg);
    pane.scrollTop = running ? pane.scrollHeight : 0;
  } else if (S.tab === 'brief') {
    const text = leg ? await api('brief', v.id, leg.n) : t.body;
    put(pane, leg ? h('div', { class: 'brief-note' }, 'Exactly what this agent got:') : null, md(text || '(empty)', 'doc'));
  } else if (S.tab === 'changes') {
    const d = await api('diff', v.id, t.id);
    if (!d || !d.trim()) return put(pane, h('div', { class: 'hint' }, t.status === 'done' ? 'No file changes.' : 'No changes yet.'), REMOTE ? null : h('button', { class: 'btn sm', style: 'margin-top:10px', onclick: () => api('openDiff', v.id) }, 'Open git review'));
    const lines = d.split('\n');
    const shown = lines.slice(0, 4000);
    put(
      pane,
      h('div', { class: 'pane-h' }, h('span', { class: 'hint' }, shortStat(t.diffstat)), REMOTE ? null : h('button', { class: 'btn sm', onclick: () => api('openDiff', v.id) }, 'Open git review')),
      h('div', { class: 'diff' }, shown.map((l) => h('div', { class: l.startsWith('diff --git') ? 'file' : l.startsWith('@@') ? 'hunk' : l.startsWith('+') && !l.startsWith('+++') ? 'a' : l.startsWith('-') && !l.startsWith('---') ? 'r' : '' }, l || ' '))),
      lines.length > shown.length ? h('div', { class: 'hint' }, `… ${lines.length - shown.length} more lines: open git review`) : null,
    );
  } else if (S.tab === 'check') {
    const c = t.check;
    put(pane, h('div', { class: 'pane-h' }, h('code', { class: 'cmd' }, v.check), h('span', { class: c ? (c.ok ? 'okc' : 'badc') : 'hint' }, c ? `${c.ok ? '✓ passed' : '✗ failed'} in ${fmtMs(c.ms)}` : 'not run yet')), c ? h('pre', { class: 'pre' }, c.output || '(no output)') : null);
  } else if (S.tab === 'notes') {
    const list = (items, empty) => (items.length ? h('ul', { class: 'nlist' }, items.map((x) => h('li', {}, x))) : h('div', { class: 'hint' }, empty));
    const dec = (d) => [h('div', { class: 'dq' }, mdLine(d.question)), h('div', { class: 'da' }, h('i', { class: 'arrow' }, '→'), mdLine(d.answer), h('span', { class: `by ${d.by}` }, d.by === 'default' ? 'its own proposal, nobody answered' : d.by === 'agent' ? 'decided by the agent' : 'you'))];
    put(
      pane,
      h(
        'div',
        { class: 'notes' },
        h('section', {}, h('h3', {}, 'The goal'), md(v.goal, 'doc')),
        h('section', {}, h('h3', {}, 'Notes the agents pass on'), list((v.notes || []).map((n) => mdLine(n)), 'None yet.')),
        h('section', {}, h('h3', {}, 'Decisions'), list((v.decisions || []).map(dec), 'None yet.')),
        t.hints && t.hints.length ? h('section', {}, h('h3', {}, 'Notes for this task’s next attempt'), list(t.hints.map((x) => mdLine(x)), '')) : null,
        v.rules ? h('section', {}, h('h3', {}, 'House rules'), md(v.rules, 'doc')) : null,
      ),
    );
  } else if (S.tab === 'raw' && leg) {
    const key = `${v.id}/${leg.n}`;
    if (!S.raw.has(key)) S.raw.set(key, await api('raw', v.id, leg.n));
    put(pane, h('div', { class: 'brief-note' }, 'What the agent CLI printed (click a line to unfold it).'), h('div', { class: 'raw', id: 'raw' }, S.raw.get(key).map(rawLine)));
    pane.scrollTop = pane.scrollHeight;
  }
}

const rawLine = (l) => h('div', { onclick: (e) => e.currentTarget.classList.toggle('open') }, l);

const VERB = { read: 'Read', edit: 'Edit', run: 'Run', search: 'Search', tool: 'Tool' };
const SHOW_ACTS = 5; // actions shown in a group before "N more"

/** The target of an action: a file as name + folder, anything else as one line. */
function actTarget(e) {
  const t = String(e.t || '');
  if ((e.k === 'read' || e.k === 'edit') && /[\\/]/.test(t) && !/\s/.test(t.trim())) return h('span', { class: 'o', title: t }, h('b', {}, base(t)), h('span', { class: 'dir' }, dirOf(t)));
  return h('span', { class: `o${e.k === 'run' ? ' cmd' : ''}`, title: t }, t, e.d && e.d !== 'check' ? h('span', { class: 'dir' }, e.d) : null);
}

/** A group of consecutive actions (reads, edits, commands): long groups fold their older lines. */
function actsGroup(feed) {
  const last = feed.lastElementChild;
  if (last && last.classList.contains('acts')) return last;
  const more = h('button', { class: 'more', hidden: true, onclick: () => (g.classList.add('open'), (more.hidden = true)) });
  const g = h('div', { class: 'acts' }, more);
  feed.append(g);
  return g;
}
function foldActs(g) {
  const n = g.querySelectorAll(':scope > .act').length;
  const more = g.querySelector('.more');
  if (g.classList.contains('open') || n <= SHOW_ACTS + 1) return (more.hidden = true);
  more.hidden = false;
  more.textContent = `${n - SHOW_ACTS} earlier action${n - SHOW_ACTS === 1 ? '' : 's'}`;
}

function appendEntries(pane, entries) {
  const feed = pane.querySelector('#feed');
  if (!feed) return;
  const stick = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 40;
  const touched = new Set();
  for (const e of entries) {
    if (e.k === 'end') {
      const row = S.rows.get(e.ref);
      if (!row) continue;
      const act = row.querySelector('.ev');
      put(act.querySelector('.r'), act.querySelector('.r .ed') || null, h('span', { class: e.ok ? 'okc' : 'badc' }, e.ok ? '✓' : '✗'));
      if (!e.ok) row.classList.add('failed');
      if (e.out) {
        act.classList.add('click');
        const out = h('div', { class: 'outp', hidden: e.ok }, e.out);
        row.append(out);
        act.addEventListener('click', () => (out.hidden = !out.hidden));
      }
      continue;
    }
    if (VERB[e.k]) {
      // the leg's own check and the final "done" line are shown elsewhere
      const verb = e.k === 'run' && e.d === 'check' ? 'Check' : VERB[e.k];
      const ev = h('div', { class: `ev k-${e.k}` }, h('span', { class: 'v' }, verb), actTarget(e), h('span', { class: 'r' }, e.add != null ? h('span', { class: 'ed' }, h('span', { class: 'add' }, `+${e.add}`), h('span', { class: 'del' }, `−${e.del || 0}`)) : null));
      const row = h('div', { class: 'act' }, ev);
      const g = actsGroup(feed);
      g.append(row);
      touched.add(g);
      if (e.id) S.rows.set(e.id, row);
      continue;
    }
    let el = null;
    if (e.k === 'say') el = h('div', { class: 'say' }, md(e.t));
    else if (e.k === 'todo') el = h('div', { class: 'todo' }, (e.items || []).map((x) => h('div', { class: x.done ? 'd' : x.now ? 'n' : '' }, h('i'), x.t)));
    else if (e.k === 'ask') el = h('div', { class: 'card warn' }, h('b', {}, 'Asked you'), mdLine(e.t, 'div'));
    else if (e.k === 'user') el = h('div', { class: 'you' }, h('div', { class: 'bubble' }, e.t), h('span', { class: 'who' }, 'You'));
    else if (e.k === 'error') el = h('div', { class: 'card bad' }, h('b', {}, 'Error'), h('div', {}, e.t));
    else if (e.k === 'grew') el = h('div', { class: 'card grew' }, h('i', { class: 'fork' }), h('div', {}, e.t));
    else if (e.k === 'info') {
      // the leg's header line and its closing "done: …" repeat what the page already shows
      if (/^Leg \d+ · /.test(e.t) || /^(done|split|plan): /.test(e.t)) continue;
      el = h('div', { class: 'info' }, e.t);
    }
    if (el) feed.append(el);
  }
  for (const g of touched) foldActs(g);
  if (stick) pane.scrollTop = pane.scrollHeight;
}

function updateTyping(leg) {
  const pane = $('pane');
  if (!pane || S.tab !== 'live') return;
  const has = pane.querySelector('.typing');
  const want = isRunningLeg(leg);
  if (want && !has) pane.append(h('div', { class: 'typing' }, h('i'), h('i'), h('i')));
  if (!want && has) has.remove();
}

// ------------------------------------------------------------------ actions

async function run(fn) {
  try {
    const r = await fn();
    if (S.sel) {
      S.view = await api('view', S.sel).catch(() => S.view);
      S.viewAt = Date.now();
      followRunning();
      renderHeader();
      renderAttn();
      renderList();
      renderDetail(false);
    }
    return r;
  } catch (err) {
    alertBox(err);
  }
}

function alertBox(err) {
  const msg = String((err && err.message) || err).replace(/^Error invoking remote method 'api': (Error: )?/, '');
  openModal(h('h2', {}, 'Autopilot'), h('div', { class: 'err-text' }, msg), h('div', { class: 'foot' }, h('button', { class: 'btn primary', onclick: closeModal }, 'OK')));
}

async function takeover(n) {
  await run(() => api('takeover', S.view.id, n));
  // The chat opens in Vice on the PC; on the phone it is in the session list.
  if (REMOTE) alertBox('The chat is open in Vice on your PC. Go back to the phone app\'s home screen to find it under "On your PC".');
}

function retryTask(t) {
  const note = h('textarea', { rows: 3, placeholder: 'Optional: what should the agent do differently?' });
  openModal(
    h('h2', {}, `Run "${t.title}" again`),
    h('div', { class: 'field' }, h('label', {}, 'A note for the agent'), note),
    h('div', { class: 'foot' }, h('button', { class: 'btn quiet', onclick: closeModal }, 'Cancel'), h('button', { class: 'btn primary', onclick: () => (closeModal(), run(() => api('retry', S.view.id, t.id, note.value))) }, 'Run again')),
  );
}

function addTask() {
  const title = h('input', { type: 'text', placeholder: 'What to do' });
  const body = h('textarea', { rows: 6, placeholder: 'The brief: everything the agent needs (it sees only this, the goal and the notes).' });
  openModal(
    h('h2', {}, 'Add a task'),
    h('div', { class: 'field' }, h('label', {}, 'Title'), title),
    h('div', { class: 'field' }, h('label', {}, 'Brief'), body),
    h('div', { class: 'foot' }, h('button', { class: 'btn quiet', onclick: closeModal }, 'Cancel'), h('button', { class: 'btn primary', onclick: () => title.value.trim() && (closeModal(), run(() => api('addTask', S.view.id, title.value.trim(), body.value.trim()))) }, 'Add')),
  );
  setTimeout(() => title.focus(), 0);
}

function applyChain() {
  const v = S.view;
  openModal(
    h('h2', {}, `Apply to ${v.baseBranch}`),
    h('p', {}, `Merges ${v.branch} into ${v.baseBranch} in ${v.repo}. ${v.workIn === 'worktree' ? 'Your folder must be on ' + v.baseBranch + ' without uncommitted changes.' : ''}`),
    h('div', { class: 'foot' }, h('button', { class: 'btn quiet', onclick: closeModal }, 'Cancel'), h('button', { class: 'btn primary', onclick: () => (closeModal(), run(() => api('apply', v.id))) }, 'Merge')),
  );
}

function removeChain() {
  const v = S.view;
  const del = h('input', { type: 'checkbox', checked: v.status === 'applied' });
  openModal(
    h('h2', {}, 'Remove this chain'),
    h('p', {}, 'Its record and worktree go. Nothing in your folder changes.'),
    h('label', { class: 'check' }, del, `Also delete the branch ${v.branch}${v.status === 'applied' ? '' : ' (its work is not applied)'}`),
    h(
      'div',
      { class: 'foot' },
      h('button', { class: 'btn quiet', onclick: closeModal }, 'Cancel'),
      h(
        'button',
        {
          class: 'btn danger',
          onclick: async () => {
            closeModal();
            try {
              await api('remove', v.id, del.checked);
              S.chains = S.chains.filter((c) => c.id !== v.id);
              await selectChain((S.chains[0] || {}).id || null);
            } catch (err) {
              alertBox(err);
            }
          },
        },
        'Remove',
      ),
    ),
  );
}

// ------------------------------------------------------------------ menus

function openMenu(anchor, items) {
  const m = $('menu');
  put(m, items);
  m.hidden = false;
  const r = anchor.getBoundingClientRect();
  m.style.left = `${Math.min(r.left, window.innerWidth - m.offsetWidth - 8)}px`;
  m.style.top = `${r.bottom + 4}px`;
  setTimeout(() => document.addEventListener('mousedown', closeMenuOutside), 0);
}
function closeMenuOutside(e) {
  if ($('menu').contains(e.target)) return;
  closeMenu();
}
function closeMenu() {
  $('menu').hidden = true;
  document.removeEventListener('mousedown', closeMenuOutside);
}
const mi = (label, fn, cls) => h('button', { class: cls || '', onclick: () => (closeMenu(), fn()) }, label);

function chainMenu(anchor) {
  const items = S.chains.map((c) => {
    const [label, color] = STATE[c.status] || [c.status, 'var(--muted)'];
    return h('button', { onclick: () => (closeMenu(), selectChain(c.id)) }, h('span', { class: 't' }, c.title), h('span', { class: `state ${c.status}`, style: `--c:${color}` }, `${label} · ${c.done}/${c.total}`));
  });
  openMenu(anchor, [...items, items.length ? h('hr') : null, mi('Start autopilot…', () => newAutopilot(S.view ? S.view.cwd : '')), mi('Settings', openSettings)]);
}

function moreMenu(anchor) {
  const v = S.view;
  openMenu(anchor, [
    REMOTE ? null : mi('Open the folder', () => api('openFolder', v.cwd)),
    !REMOTE && v.workIn === 'worktree' ? mi('Open its worktree', () => api('openFolder', v.workDir)) : null,
    REMOTE ? null : mi('Terminal here', () => run(() => api('openTerminal', v.id))),
    REMOTE ? null : mi('Git review', () => run(() => api('openDiff', v.id))),
    ['running', 'planning'].includes(v.status) ? mi('Pause now (stop the running leg)', () => run(() => api('pause', v.id, true))) : null,
    // the header has no room for Stop on a phone
    narrowQuery.matches && !['stopped', 'done', 'applied'].includes(v.status) ? mi('Stop the chain', () => run(() => api('stop', v.id)), 'danger') : null,
    narrowQuery.matches && v.status === 'done' && !REMOTE ? mi('Git review', () => run(() => api('openDiff', v.id))) : null,
    v.status !== 'applied' ? h('hr') : null,
    v.status !== 'applied' ? mi(v.keepGoing ? 'End when the tasks are done' : 'Keep going until I stop it', () => run(() => api('keepGoing', v.id, !v.keepGoing))) : null,
    v.status !== 'applied' ? mi(v.decide ? 'Ask me when only I can decide' : 'Let agents decide on their own', () => run(() => api('decide', v.id, !v.decide))) : null,
    h('hr'),
    mi('Remove…', removeChain, 'danger'),
  ]);
}

// ------------------------------------------------------------------ modal forms

function openModal(...kids) {
  put($('sheet'), kids);
  $('modal').hidden = false;
}
function closeModal() {
  $('modal').hidden = true;
}
$('modal').addEventListener('mousedown', (e) => e.target === $('modal') && closeModal());
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeModal();
    closeMenu();
  }
});

function newAutopilot(cwd) {
  const folder = h('input', { type: 'text', value: cwd || '', placeholder: 'C:\\code\\project' });
  const info = h('div', { class: 'hint' });
  const goal = h('textarea', { rows: 6, placeholder: 'The whole job, for a stranger: what to build or fix, constraints, what done means.' });
  const check = h('input', { type: 'text', placeholder: 'Optional, e.g. npm run typecheck (the planner may propose one)' });
  const workIn = h('select', {}, h('option', { value: 'auto' }, 'Automatic (worktree; Unity and big repos: the folder)'), h('option', { value: 'worktree' }, 'Its own worktree (your folder stays as it is)'), h('option', { value: 'folder' }, 'The folder itself, on a new branch'));
  const keepGoing = h('input', { type: 'checkbox' });
  const decide = h('input', { type: 'checkbox', checked: !!(S.settings && S.settings.decide) });
  const err = h('div', { class: 'err-text' });
  const look = async () => {
    const r = folder.value.trim() ? await api('folderInfo', folder.value.trim()) : null;
    put(info, r ? (r.ok ? `git repository · on ${r.branch}` : r.error) : '');
  };
  folder.addEventListener('change', look);
  look();
  const start = async () => {
    put(err);
    try {
      const id = await api('start', { cwd: folder.value.trim(), goal: goal.value.trim(), check: check.value.trim(), workIn: workIn.value, keepGoing: keepGoing.checked, decide: decide.checked });
      closeModal();
      const st = await api('state');
      S.chains = st.chains;
      await selectChain(id);
    } catch (e) {
      put(err, String(e.message || e).replace(/^Error invoking remote method 'api': (Error: )?/, ''));
    }
  };
  openModal(
    h('h2', {}, 'Start autopilot'),
    h('div', { class: 'field' }, h('label', {}, 'Project folder (a git repository)'), h('div', { class: 'row' }, folder, REMOTE ? null : h('button', { class: 'btn', onclick: async () => { const p = await api('pickFolder'); if (p) { folder.value = p; look(); } } }, 'Browse…')), info),
    h('div', { class: 'field' }, h('label', {}, 'Goal'), goal),
    h('div', { class: 'field' }, h('label', {}, 'Check after every task'), check),
    h('div', { class: 'field' }, h('label', {}, 'Where it works'), workIn),
    h('label', { class: 'check' }, keepGoing, 'Keep going until I stop it (when the tasks run out, a review finds the next ones)'),
    h('label', { class: 'check' }, decide, 'Let agents decide on their own (for when I am away; decisions are listed)'),
    err,
    h('div', { class: 'foot' }, h('button', { class: 'btn quiet', onclick: closeModal }, 'Cancel'), h('button', { class: 'btn primary', onclick: start }, 'Start')),
  );
  setTimeout(() => (cwd ? goal : folder).focus(), 0);
}

async function openSettings() {
  const s = await api('state').then((st) => st.settings);
  const detected = h('div', { class: 'hint' }, 'Looking for the agent CLIs…');
  const num = (key, label, step = 1) => {
    const i = h('input', { type: 'number', value: s[key], step: String(step), min: '0', style: 'width:90px' });
    i.dataset.key = key;
    return h('label', { class: 'check' }, i, label);
  };
  const nums = [num('maxLegs', 'legs at most per chain'), num('maxHours', 'hours of work at most', 0.5), num('maxTasks', 'tasks at most per chain'), num('maxAttempts', 'attempts per task'), num('askMin', 'min before a question takes its proposal (0: always wait)'), num('idleMin', 'min of silence before a leg is stopped'), num('legTimeoutMin', 'min at most per leg'), num('wrapPct', '% context: ask the agent to hand the rest on'), num('loopNudge', 'same failure this many times: tell the agent to step back; twice: stop it (0: off)')];
  const review = h('input', { type: 'checkbox', checked: s.review !== false });
  const mcpBlock = h('input', { type: 'text', value: (s.mcpBlock || []).join(', '), placeholder: 'none', title: 'MCP servers the agents never get, e.g. a bot that posts or deletes on a live service.' });
  const mcp = h('input', { type: 'text', value: (s.mcpAllow || []).join(', '), placeholder: 'all of yours', title: 'Empty: every MCP server your normal chats have. Or a comma-separated list of server names. Tools that wait for you, upload or post stay off.' });
  const decideDefault = h('input', { type: 'checkbox', checked: !!s.decide });
  const rows = Object.values(S.agents).map((a) => {
    const cfg = s.agents[a.id];
    const on = h('input', { type: 'checkbox', checked: cfg.enabled });
    on.dataset.agent = a.id;
    const tiers = ['light', 'standard', 'heavy'].map((t) => {
      const i = h('input', { type: 'text', value: cfg.tiers[t].model, placeholder: `${t}: default model` });
      i.dataset.agent = a.id;
      i.dataset.tier = t;
      i.title = `${t} tasks: model id (empty: the CLI's default)`;
      return i;
    });
    return h('div', { class: 'agent-row' }, h('label', { class: 'check' }, on, h('span', { class: 'ag', style: `--c:${a.color}` }, a.name)), h('div', { class: 'tiers' }, tiers));
  });
  const notify = h('input', { type: 'checkbox', checked: s.notify });
  const phone = h('input', { type: 'checkbox', checked: s.phone });
  const skill = await api('skill');
  const skillBox = h('input', { type: 'checkbox', checked: skill.installed });
  openModal(
    h('h2', {}, 'Autopilot settings'),
    h('div', { class: 'hint' }, 'Agents (models per task size: light / standard / heavy; empty = the CLI’s default)'),
    rows,
    detected,
    h('div', { class: 'field' }, h('label', {}, 'Limits and fail-safes'), nums),
    h('div', { class: 'field' }, h('label', {}, 'MCP servers the agents may use (empty: all of yours, like a normal chat; asking you, uploading and posting always stay off)'), mcp),
    h('div', { class: 'field' }, h('label', {}, 'MCP servers they never get (e.g. a bot that posts or deletes on a live service)'), mcpBlock),
    h('label', { class: 'check' }, review, 'Before a chain ends, review the branch against the goal and add what is missing'),
    h('label', { class: 'check' }, decideDefault, 'New chains: agents decide on their own instead of asking'),
    h('label', { class: 'check' }, notify, 'Notify me when a chain ends, asks or gets stuck'),
    h('label', { class: 'check' }, phone, 'Also send those to my phone (Vice webhook)'),
    h('label', { class: 'check' }, skillBox, 'Install the /autopilot skill for Claude Code'),
    h(
      'div',
      { class: 'foot' },
      h('button', { class: 'btn quiet', onclick: closeModal }, 'Cancel'),
      h(
        'button',
        {
          class: 'btn primary',
          onclick: async () => {
            const patch = { notify: notify.checked, phone: phone.checked, review: review.checked, decide: decideDefault.checked, mcpAllow: mcp.value.split(',').map((x) => x.trim()).filter(Boolean), mcpBlock: mcpBlock.value.split(',').map((x) => x.trim()).filter(Boolean), agents: {} };
            for (const i of $('sheet').querySelectorAll('input[data-key]')) patch[i.dataset.key] = Number(i.value);
            for (const i of $('sheet').querySelectorAll('input[data-agent]')) {
              const p = (patch.agents[i.dataset.agent] = patch.agents[i.dataset.agent] || { tiers: { ...s.agents[i.dataset.agent].tiers } });
              if (i.type === 'checkbox') p.enabled = i.checked;
              else p.tiers[i.dataset.tier] = { ...p.tiers[i.dataset.tier], model: i.value.trim() };
            }
            S.settings = await api('saveSettings', patch);
            if (skillBox.checked !== skill.installed) await api(skillBox.checked ? 'installSkill' : 'removeSkill');
            closeModal();
          },
        },
        'Save',
      ),
    ),
  );
  api('detect').then((d) => put(detected, Object.entries(d).map(([id, r]) => `${S.agents[id].name}: ${r.ok ? r.version : r.error}`).join(' · ')));
}

// ------------------------------------------------------------------ live updates

window.vice.on('chain', async (msg) => {
  const i = S.chains.findIndex((c) => c.id === msg.id);
  if (msg.removed) {
    if (i >= 0) S.chains.splice(i, 1);
    if (S.sel === msg.id) await selectChain((S.chains[0] || {}).id || null);
    return;
  }
  if (i >= 0) S.chains[i] = msg.summary;
  else S.chains.unshift(msg.summary);
  if (!S.sel) return selectChain(msg.id);
  if (msg.id !== S.sel) return;
  const prevTask = S.task;
  const prevLeg = curLeg();
  S.view = msg.view;
  S.viewAt = Date.now();
  followRunning();
  renderHeader();
  if (S.answering == null || !document.activeElement || document.activeElement.tagName !== 'TEXTAREA') renderAttn();
  renderList();
  const nowLeg = curLeg();
  renderDetail(prevTask !== S.task || (prevLeg && nowLeg && prevLeg.n !== nowLeg.n) || (!prevLeg && !!nowLeg));
});

window.vice.on('log', (batch) => {
  for (const { chain, n, entries } of batch) {
    const key = `${chain}/${n}`;
    if (!S.logs.has(key)) continue; // fetched in full when shown
    const list = S.logs.get(key);
    const last = list.length ? list[list.length - 1].i || 0 : 0;
    const fresh = entries.filter((e) => !(e.i <= last));
    if (!fresh.length) continue;
    list.push(...fresh);
    if (list.length > 800) list.splice(0, list.length - 800);
    const leg = curLeg();
    if (chain === S.sel && leg && leg.n === n && S.tab === 'live' && $('pane')) appendEntries($('pane'), fresh);
  }
});

window.vice.on('raw', (batch) => {
  for (const { chain, n, line } of batch) {
    const key = `${chain}/${n}`;
    if (!S.raw.has(key)) continue;
    const list = S.raw.get(key);
    list.push(line);
    if (list.length > 1500) list.splice(0, list.length - 1500);
    const leg = curLeg();
    if (chain === S.sel && leg && leg.n === n && S.tab === 'raw' && $('raw')) {
      const pane = $('pane');
      const stick = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 40;
      $('raw').append(rawLine(line));
      if (stick) pane.scrollTop = pane.scrollHeight;
    }
  }
});

window.vice.on('select', async ({ chain }) => {
  if (chain && (await tabs.oldest())) await selectChain(chain);
});
// No 'launch' handler: opening Autopilot for a folder always opens a new tab, which picks the
// folder up from state() (a handler here would open the form in every tab already open).
window.vice.on('features', (f) => {
  S.features = f || {};
  if (!S.view) renderEmpty();
});

// running clocks and countdowns: once a second, only while something runs and the tab is visible
setInterval(() => {
  if (document.hidden || !S.view) return;
  for (const el of document.querySelectorAll('[data-since]')) el.textContent = (el.dataset.short ? fmtShort : fmtMs)(Date.now() - Number(el.dataset.since));
  for (const el of document.querySelectorAll('[data-rest]')) el.textContent = restText(Number(el.dataset.rest));
  for (const el of document.querySelectorAll('[data-deadline]')) {
    const t = S.view.tasks.find((x) => x.status === 'blocked');
    if (t) el.textContent = deadlineText(t);
  }
  if (S.view.runningLeg) {
    const el = document.querySelector('[data-active]');
    if (el) el.textContent = fmtMs(S.view.activeMs + (Date.now() - S.viewAt));
  }
}, 1000);

init();
