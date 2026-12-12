'use strict';
// Autopilot tab: one chain at a time. Header (goal, folder, branch, progress, controls), an attention
// strip only when the user is needed, the chain of tasks on the left and the selected leg on the
// right (Live / Brief / Changes / Check / Notes / Raw).
// Everything that comes from agents is shown with textContent only.

const $ = (id) => document.getElementById(id);
const api = (method, ...args) => window.vice.invoke('api', method, ...args);
// Opened from Vice's phone app: things that only open on the PC (folders, terminals, git review,
// file pickers) are left out.
const REMOTE = !!(window.vice && window.vice.remote);
// Phone-sized: the task list and the selected task are two screens instead of two columns.
const narrowQuery = window.matchMedia('(max-width: 640px)');
const showDetail = (on) => document.getElementById('app').classList.toggle('show-det', !!on);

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

const fmtMs = (ms) => {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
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
/** '2 files changed, 3 insertions(+), 1 deletion(-)' -> '2 files · +3 −1' */
function shortStat(s) {
  if (!s || !/changed/.test(s)) return s || '';
  const n = (re) => Number((s.match(re) || [])[1] || 0);
  const f = n(/(\d+) files? changed/);
  return `${f} file${f === 1 ? '' : 's'} · +${n(/(\d+) insertions?/)} −${n(/(\d+) deletions?/)}`;
}
const isReview = (t) => t.kind === 'plan' && !!t.review;
const taskName = (t) => (t.kind === 'plan' && !t.review ? 'Plan the work' : t.title);
const taskNo = (id) => S.view.tasks.filter((x) => x.kind !== 'plan').findIndex((x) => x.id === id) + 1;
/** Where a task that was not in the first plan came from. */
function grewFrom(t) {
  if (!t.grew) return '';
  if (t.origin === 'user') return 'added by you';
  const by = t.addedBy && S.view.tasks.find((x) => x.id === t.addedBy);
  if (t.origin === 'review' || (by && by.review)) return 'found in a review';
  if (by) return t.origin === 'split' ? `split off task ${taskNo(by.id)}` : `found by task ${taskNo(by.id)}`;
  return 'added on the way';
}
const newBadge = (t) => (t.grew ? h('span', { class: 'new', title: `Not in the first plan: ${grewFrom(t)}` }, 'new') : null);
const base = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || p;

const STATE = {
  planning: ['Planning', 'var(--accent)'],
  running: ['Running', 'var(--accent)'],
  waiting: ['Waiting for you', 'var(--warn)'],
  resting: ['Waiting for a limit', '#4c8df6'],
  paused: ['Paused', 'var(--warn)'],
  stopped: ['Stopped', 'var(--muted)'],
  done: ['Done', 'var(--ok)'],
  applied: ['Applied', 'var(--ok)'],
};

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
};

// ------------------------------------------------------------------ data

async function init() {
  const st = await api('state');
  S.chains = st.chains;
  S.settings = st.settings;
  S.features = st.features || {};
  for (const a of st.agents) S.agents[a.id] = a;
  const pick = st.select || (S.chains.find((c) => ['running', 'planning', 'waiting'].includes(c.status)) || S.chains[0] || {}).id;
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

function renderHeader() {
  const v = S.view;
  const c = v.counts;
  let [label, color] = STATE[v.status] || [v.status, 'var(--muted)'];
  if (v.status === 'planning' && v.tasks.some((t) => t.review && t.status === 'running')) label = 'Reviewing';
  const bar = h('div', { class: 'bar' });
  const real = v.tasks.filter((t) => t.kind !== 'plan');
  for (const t of real) bar.append(h('i', { class: { done: 'd', running: 'r', checking: 'r', blocked: 'b', failed: 'f', skipped: 's' }[t.status] || '' }));
  if (!real.length) bar.append(h('i', { class: v.status === 'planning' ? 'r' : '' }));
  const actions = h('div', { class: 'actions' });
  const act = (text, fn, cls = 'btn') => h('button', { class: cls, onclick: () => run(fn) }, text);
  if (['running', 'planning'].includes(v.status)) {
    actions.append(v.pauseAfterLeg ? h('button', { class: 'btn', disabled: true }, 'Pausing…') : act('Pause', () => api('pause', v.id)), act('Stop', () => api('stop', v.id), 'btn danger'));
  } else if (['paused', 'stopped', 'resting', 'waiting'].includes(v.status)) {
    // waiting: the answer in the strip is what moves it on
    if (v.status !== 'waiting') actions.append(act('Continue', () => api('resume', v.id), 'btn primary'));
    if (v.status !== 'stopped') actions.append(act('Stop', () => api('stop', v.id), 'btn danger'));
  } else if (v.status === 'done') {
    if (!REMOTE) actions.append(act('Git review', () => api('openDiff', v.id)));
    actions.append(act(`Apply to ${v.baseBranch}`, () => applyChain(), 'btn primary'));
  }
  actions.append(h('button', { class: 'btn icon', title: 'More', onclick: (e) => moreMenu(e.currentTarget) }, '⋯'));
  put(
    $('hd'),
    h(
      'div',
      { class: 'goal' },
      h('button', { class: 'picker', title: 'Chains', onclick: (e) => chainMenu(e.currentTarget) }, h('img', { src: '../icon.svg', alt: '' }), h('h1', {}, v.title), h('span', { class: 'caret' }, '▼')),
      h(
        'div',
        { class: 'meta' },
        h('span', { class: `state ${v.status}`, style: `--c:${color}` }, label),
        REMOTE ? h('span', { class: 'chip', title: v.cwd }, base(v.cwd)) : h('button', { class: 'chip', title: `${v.cwd}\nClick: open the folder`, onclick: () => api('openFolder', v.cwd) }, base(v.cwd)),
        h('span', { class: 'chip', title: v.workIn === 'worktree' ? `Works in its own worktree: ${v.workDir}` : 'Works in your folder itself' }, `⑂ ${v.branch}`),
        v.keepGoing ? h('span', { class: 'chip mode', title: 'Keeps going until you stop it: when the tasks run out, a review finds the next ones. ⋯ menu to turn off.' }, '↻ keeps going') : null,
        v.decide ? h('span', { class: 'chip mode', title: 'Agents decide on their own instead of asking you; their decisions are in Notes. ⋯ menu to turn off.' }, '⚑ decides itself') : null,
        h('span', {}, `started ${ago(v.createdAt)} · ${v.legs.length} leg${v.legs.length === 1 ? '' : 's'} · `, h('span', { 'data-active': '1' }, fmtMs(v.activeMs)), ' of work'),
      ),
    ),
    h('div', { class: 'prog' }, h('div', { class: 'row' }, h('span', {}, h('b', {}, String(c.done)), ` of ${c.total || '…'} tasks done`, c.grew ? h('span', { class: 'grew-n', title: `${c.planned} planned at the start, ${c.grew} added while it ran` }, ` · +${c.grew} new`) : null), h('span', {}, `limit ${v.limits.maxLegs} legs · ${v.limits.maxHours}h`)), bar),
    actions,
  );
}

function renderAttn() {
  const v = S.view;
  const el = $('attn');
  const blocked = v.tasks.find((t) => t.status === 'blocked');
  const strip = (cls, icon, title, sub, ...buttons) => h('div', { class: `attn ${cls}` }, h('div', { class: 'ic' }, icon), h('div', { class: 'tx' }, h('b', {}, title), sub ? h('div', { class: 'sub' }, sub) : null), ...buttons);
  if (blocked) {
    const tx = h('div', { class: 'tx' }, h('b', {}, `"${blocked.title}" asks: `), blocked.question);
    if (blocked.proposal) tx.append(h('div', { class: 'sub', 'data-deadline': blocked.deadline || '' }, deadlineText(blocked)));
    if (S.answering === blocked.id) {
      const ta = h('textarea', { rows: 2, placeholder: 'Your answer…' });
      const send = () => run(async () => (await api('answer', v.id, blocked.id, ta.value), (S.answering = null)));
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send();
      });
      tx.append(h('div', { class: 'answer' }, ta, h('button', { class: 'btn primary', onclick: send }, 'Send'), h('button', { class: 'btn quiet', onclick: () => ((S.answering = null), renderAttn()) }, 'Cancel')));
      put(el, h('div', { class: 'attn' }, h('div', { class: 'ic' }, '?'), tx));
      setTimeout(() => ta.focus(), 0);
      return;
    }
    put(
      el,
      h(
        'div',
        { class: 'attn' },
        h('div', { class: 'ic' }, '?'),
        tx,
        blocked.proposal ? h('button', { class: 'btn quiet', title: `Go on with: ${blocked.proposal}`, onclick: () => run(() => api('accept', v.id, blocked.id)) }, 'Let it decide') : null,
        h('button', { class: 'btn primary', onclick: () => ((S.answering = blocked.id), renderAttn()) }, 'Answer'),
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
  if (run) return h('span', { 'data-since': run.startedAt }, fmtMs(Date.now() - run.startedAt));
  return fmtMs(legs.reduce((s, l) => s + (l.ms || 0), 0));
}

function taskRow(t, i) {
  const v = S.view;
  const cls = { done: 'done', skipped: 'skipped', running: 'run', checking: 'run', blocked: 'blk', failed: 'fail' }[t.status] || 'pend';
  const agentId = t.agent === 'auto' ? 'claude' : t.agent;
  const a = S.agents[agentId] || { name: agentId, color: 'var(--muted)' };
  const lastLeg = t.legs && t.legs.length ? v.legs.find((l) => l.n === t.legs[t.legs.length - 1]) : null;
  const sub = [];
  sub.push(h('span', { class: 'ag', style: `--c:${a.color}` }, a.name));
  if (t.status === 'running') sub.push(`· ${lastLeg && lastLeg.last ? lastLeg.last.slice(0, 60) : 'working'}`);
  else if (t.status === 'checking') sub.push('· running the check');
  else if (t.status === 'blocked') sub.push('· needs your answer');
  else if (t.status === 'failed') sub.push(`· failed ${t.attempts}×`);
  else if (t.status === 'done' && isReview(t)) sub.push(t.found ? `· +${t.found} new task${t.found === 1 ? '' : 's'}` : '· nothing left to add');
  else if (t.status === 'done' && t.kind === 'plan') sub.push(`· ${t.found != null ? t.found : v.tasks.length - 1} tasks${v.check ? ` · check: ${v.check.length > 28 ? `${v.check.slice(0, 28)}…` : v.check}` : ''}`);
  else if (t.status === 'done') sub.push(`· ${shortStat(t.diffstat) || 'done'}${t.check ? ` · check ${t.check.ok ? '✓' : '✗'}` : ''}`);
  else if (t.status === 'pending' && (t.legs || []).length) sub.push(`· attempt ${(t.legs || []).length + 1}`);
  else if (t.status === 'pending' && t.after && t.after.length && t.after.some((d) => (v.tasks.find((x) => x.id === d) || {}).status !== 'done')) sub.push('· waits on earlier tasks');
  if (t.grew) sub.push(`· ${grewFrom(t)}`);
  const dot = { done: '✓', blocked: '?', failed: '✗', skipped: '–' }[t.status] || (cls === 'run' ? '' : t.kind === 'plan' ? '↻' : String(i));
  return h(
    'div',
    { class: `leg ${cls}${t.id === S.task ? ' sel' : ''}`, onclick: () => ((S.task = t.id), (S.leg = null), (S.pinned = true), renderList(), renderDetail(true), narrowQuery.matches && showDetail(true)) },
    h('div', { class: 'dot' }, dot),
    h('div', { class: 'lt' }, h('div', { class: 't', title: t.kind === 'plan' && t.summary ? t.summary : '' }, taskName(t), newBadge(t)), h('div', { class: 's' }, sub)),
    h('div', { class: 'rt' }, taskTime(t)),
  );
}

function renderList() {
  const v = S.view;
  const el = $('chain');
  const scroll = el.scrollTop;
  const groups = { Done: [], Now: [], Next: [] };
  let i = 0;
  for (const t of v.tasks) {
    if (t.kind !== 'plan') i += 1;
    const g = ['done', 'skipped'].includes(t.status) ? 'Done' : ['running', 'checking', 'blocked', 'failed'].includes(t.status) ? 'Now' : 'Next';
    groups[g].push(taskRow(t, i));
  }
  const kids = [];
  for (const [name, rows] of Object.entries(groups)) {
    if (!rows.length) continue;
    kids.push(h('div', { class: 'sec' }, h('span', {}, name), name === 'Done' && rows.length > 1 ? h('span', {}, String(rows.length)) : null));
    kids.push(h('div', {}, rows));
  }
  if (!['applied'].includes(v.status)) kids.push(h('button', { class: 'btn quiet sm add-task', onclick: addTask }, '+ Add a task'));
  put(el, kids);
  el.scrollTop = scroll;
}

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

function detailHead(t, leg) {
  const v = S.view;
  const idx = v.tasks.filter((x) => x.kind !== 'plan').indexOf(t) + 1;
  const k = h('div', { class: 'k' }, isReview(t) ? 'Review' : t.kind === 'plan' ? 'Planner' : `Task ${idx}`);
  if (t.grew) k.append(' ', newBadge(t), ` ${grewFrom(t)}`);
  const legs = t.legs || [];
  if (legs.length > 1) {
    k.append(' · attempts:');
    for (const n of legs) {
      const l = v.legs.find((x) => x.n === n);
      k.append(h('button', { class: leg && leg.n === n ? 'on' : '', title: l ? `${l.outcome}: ${l.summary || ''}` : '', onclick: () => ((S.leg = n), (S.pinned = true), renderDetail(true)) }, `leg ${n}${l && l.outcome !== 'running' && l.outcome !== 'done' && l.outcome !== 'split' && l.outcome !== 'plan' ? ` · ${l.outcome}` : ''}`));
    }
  } else if (leg) k.append(` · leg ${leg.n}`);
  const facts = h('div', { class: 'facts' });
  if (leg) {
    const a = S.agents[leg.agent] || { name: leg.agent };
    facts.append(h('span', {}, 'Agent ', h('b', {}, `${a.name}${leg.model && leg.model !== 'default model' ? ` · ${leg.model}` : ''}`)));
    if (isRunningLeg(leg)) facts.append(h('span', {}, 'Running ', h('b', { 'data-since': leg.startedAt }, fmtMs(Date.now() - leg.startedAt))));
    else facts.append(h('span', {}, 'Took ', h('b', {}, fmtMs(leg.ms))));
    if (v.check && t.kind !== 'plan') facts.append(h('span', {}, 'Check ', h('b', {}, t.check ? (t.check.ok ? 'passed' : 'failed') : t.status === 'checking' ? 'running…' : v.check.length > 40 ? `${v.check.slice(0, 40)}…` : v.check)));
    if (leg.ctxPct) facts.append(h('span', { class: `ctx${leg.ctxPct >= 50 ? ' hot' : ''}`, title: 'How full the agent’s context got' }, 'Context ', h('i', {}, h('u', { style: `width:${leg.ctxPct}%` })), h('b', {}, `${leg.ctxPct}%`)));
    if (leg.usage && leg.usage.input + leg.usage.output) facts.append(h('span', {}, 'Tokens ', h('b', {}, fmtTok(leg.usage.input + leg.usage.output))));
  } else {
    const a = S.agents[t.agent === 'auto' ? 'claude' : t.agent] || { name: t.agent };
    facts.append(h('span', {}, 'Agent ', h('b', {}, a.name)), h('span', {}, 'Size ', h('b', {}, t.tier)));
  }
  return h('div', { class: 'dh' }, h('button', { class: 'back', onclick: () => showDetail(false) }, '‹ All tasks'), k, h('h2', {}, taskName(t)), facts);
}

function detailTabs(t, leg) {
  const tab = (id, label, badge) => h('button', { class: `tab${S.tab === id ? ' on' : ''}`, onclick: () => ((S.tab = id), renderDetail(true)) }, label, badge ? h('em', {}, badge) : null);
  const v = S.view;
  const notes = (v.notes || []).length + (v.decisions || []).length;
  return h(
    'div',
    { class: 'tabs' },
    tab('live', 'Live'),
    tab('brief', 'Brief'),
    t.kind !== 'plan' ? tab('changes', 'Changes', t.changed && t.changed.length ? `${t.changed.length} file${t.changed.length === 1 ? '' : 's'}` : '') : null,
    v.check && t.kind !== 'plan' ? tab('check', 'Check', t.check ? (t.check.ok ? '✓' : '✗') : '') : null,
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
      const input = h('input', { type: 'text', id: 'msg-input', placeholder: 'Message the agent… (it reads it at its next step)' });
      const send = () => {
        const text = input.value.trim();
        if (!text) return;
        input.value = '';
        run(() => api('message', v.id, text));
      };
      input.addEventListener('keydown', (e) => e.key === 'Enter' && send());
      foot.append(h('div', { class: 'msg' }, input, h('button', { class: 'btn', onclick: send }, 'Send')));
    } else foot.append(h('span', { class: 'sp' }, 'When it ends: the check runs, then a commit, then the next task starts in a fresh agent.'));
    if (resumable) foot.append(h('button', { class: 'btn primary', title: 'Pause the chain and open this agent’s session as a Claude chat', onclick: () => takeover(leg.n) }, 'Take over in a chat'));
    return foot;
  }
  let text = '';
  if (t.status === 'pending' && !(t.legs || []).length) text = t.after && t.after.length ? 'Waits for the tasks before it.' : 'Waits for its turn.';
  else if (t.status === 'pending') text = 'Runs again soon, with what the last attempt left as a note.';
  else if (leg && leg.summary) text = leg.summary.split('\n')[0];
  foot.append(h('span', { class: 'sp', title: leg && leg.summary ? leg.summary : '' }, text));
  if (['failed', 'skipped'].includes(t.status)) foot.append(h('button', { class: 'btn', onclick: () => retryTask(t) }, 'Run again'));
  if (!['done', 'skipped', 'running', 'checking'].includes(t.status)) foot.append(h('button', { class: 'btn quiet', onclick: () => run(() => api('skip', v.id, t.id)) }, 'Skip task'));
  if (leg && v.workDir && !REMOTE) foot.append(h('button', { class: 'btn quiet', onclick: () => run(() => api('openTerminal', v.id)) }, 'Terminal here'));
  if (resumable && !['applied'].includes(v.status)) foot.append(h('button', { class: 'btn', title: 'Pause the chain and open this agent’s session as a Claude chat', onclick: () => takeover(leg.n) }, 'Open in a chat'));
  return foot;
}

async function renderPane(t, leg, pane) {
  S.rows.clear();
  const v = S.view;
  if (S.tab === 'live') {
    if (!leg) {
      put(pane, h('div', { class: 'hint' }, t.status === 'skipped' ? 'Skipped.' : 'Not started yet. Its brief:'), t.body ? h('pre', { class: 'pre', style: 'margin-top:8px' }, t.body) : null);
      return;
    }
    const key = `${v.id}/${leg.n}`;
    if (!S.logs.has(key)) S.logs.set(key, await api('log', v.id, leg.n));
    if (detailKey !== `${v.id}/${t.id}/${leg.n}/live`) return;
    put(pane);
    appendEntries(pane, S.logs.get(key));
    updateTyping(leg);
    pane.scrollTop = pane.scrollHeight;
  } else if (S.tab === 'brief') {
    const text = leg ? await api('brief', v.id, leg.n) : t.body;
    put(pane, leg ? h('div', { class: 'hint', style: 'margin-bottom:8px' }, 'Exactly what this agent got:') : null, h('pre', { class: 'pre' }, text || '(empty)'));
  } else if (S.tab === 'changes') {
    const d = await api('diff', v.id, t.id);
    if (!d || !d.trim()) return put(pane, h('div', { class: 'hint' }, t.status === 'done' ? 'No file changes.' : 'No changes yet.'), REMOTE ? null : h('button', { class: 'btn sm', style: 'margin-top:10px', onclick: () => api('openDiff', v.id) }, 'Open git review'));
    const lines = d.split('\n');
    const shown = lines.slice(0, 4000);
    put(
      pane,
      h('div', { style: 'display:flex;gap:8px;margin-bottom:6px' }, h('span', { class: 'hint', style: 'flex:1' }, shortStat(t.diffstat)), REMOTE ? null : h('button', { class: 'btn sm', onclick: () => api('openDiff', v.id) }, 'Open git review')),
      h('div', { class: 'diff' }, shown.map((l) => h('div', { class: l.startsWith('diff --git') ? 'file' : l.startsWith('@@') ? 'hunk' : l.startsWith('+') && !l.startsWith('+++') ? 'a' : l.startsWith('-') && !l.startsWith('---') ? 'r' : '' }, l || ' '))),
      lines.length > shown.length ? h('div', { class: 'hint' }, `… ${lines.length - shown.length} more lines: open git review`) : null,
    );
  } else if (S.tab === 'check') {
    const c = t.check;
    put(pane, h('div', { class: 'hint', style: 'margin-bottom:8px' }, `\`${v.check}\` ${c ? `${c.ok ? 'passed' : 'failed'} in ${fmtMs(c.ms)}` : 'has not run for this task yet'}.`), c ? h('pre', { class: 'pre' }, c.output || '(no output)') : null);
  } else if (S.tab === 'notes') {
    const list = (items, empty) => (items.length ? h('ul', {}, items.map((x) => h('li', {}, x))) : h('div', { class: 'hint' }, empty));
    put(
      pane,
      h(
        'div',
        { class: 'notes' },
        h('h3', {}, 'The goal'),
        h('pre', { class: 'pre' }, v.goal),
        h('h3', {}, 'Notes the agents pass on'),
        list(v.notes || [], 'None yet.'),
        h('h3', {}, 'Decisions'),
        list((v.decisions || []).map((d) => `${d.question} → ${d.answer}${d.by === 'default' ? ' (its own proposal; nobody answered in time)' : d.by === 'agent' ? ' (decided by the agent on its own)' : ''}`), 'None yet.'),
        t.hints && t.hints.length ? [h('h3', {}, 'Notes for this task’s next attempt'), list(t.hints, '')] : null,
        v.rules ? [h('h3', {}, 'House rules'), h('pre', { class: 'pre' }, v.rules)] : null,
      ),
    );
  } else if (S.tab === 'raw' && leg) {
    const key = `${v.id}/${leg.n}`;
    if (!S.raw.has(key)) S.raw.set(key, await api('raw', v.id, leg.n));
    put(pane, h('div', { class: 'hint', style: 'margin-bottom:6px' }, 'What the agent CLI printed (click a line to unfold it).'), h('div', { class: 'raw', id: 'raw' }, S.raw.get(key).map(rawLine)));
    pane.scrollTop = pane.scrollHeight;
  }
}

const rawLine = (l) => h('div', { onclick: (e) => e.currentTarget.classList.toggle('open') }, l);

const VERB = { read: 'Read', edit: 'Edited', run: 'Ran', search: 'Searched', tool: 'Used' };

function appendEntries(pane, entries) {
  const stick = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 40;
  const typing = pane.querySelector('.typing');
  for (const e of entries) {
    let el = null;
    if (e.k === 'end') {
      const row = S.rows.get(e.ref);
      if (!row) continue;
      put(row.querySelector('.r'), h('span', { class: e.ok ? 'okc' : 'badc' }, e.ok ? '✓' : '✗'));
      if (e.out) {
        row.classList.add('click');
        const out = h('div', { class: 'outp', hidden: e.ok }, e.out);
        row.after(out);
        row.addEventListener('click', () => (out.hidden = !out.hidden));
      }
      continue;
    }
    if (VERB[e.k]) {
      const verb = e.k === 'run' && e.d === 'check' ? 'Check' : VERB[e.k];
      el = h('div', { class: 'ev' }, h('span', { class: 'v' }, verb), h('span', { class: 'o', title: e.t }, e.t, e.d && e.d !== 'check' ? h('small', {}, e.d) : null), h('span', { class: 'r' }, e.add != null ? [h('span', { class: 'add' }, `+${e.add}`), ' ', h('span', { class: 'del' }, `−${e.del || 0}`)] : ''));
      if (e.id) S.rows.set(e.id, el);
    } else if (e.k === 'say') el = h('div', { class: 'say' }, e.t);
    else if (e.k === 'todo') el = h('div', { class: 'todo' }, (e.items || []).map((x) => h('div', { class: x.done ? 'd' : x.now ? 'n' : '' }, x.t)));
    else if (e.k === 'ask') el = h('div', { class: 'ev ask note' }, h('span', { class: 'v' }, 'Asked'), h('span', { class: 'o' }, e.t), h('span', { class: 'r' }));
    else if (e.k === 'user') el = h('div', { class: 'ev user' }, h('span', { class: 'v' }, 'You'), h('span', { class: 'o' }, e.t), h('span', { class: 'r' }));
    else if (e.k === 'error') el = h('div', { class: 'ev err note' }, h('span', { class: 'v' }, 'Error'), h('span', { class: 'o' }, e.t), h('span', { class: 'r' }));
    else if (e.k === 'grew') el = h('div', { class: 'ev grew note' }, h('span', { class: 'v' }, 'Plan'), h('span', { class: 'o' }, e.t), h('span', { class: 'r' }));
    else if (e.k === 'info') el = h('div', { class: 'ev note' }, h('span', { class: 'v' }), h('span', { class: 'o hint' }, e.t), h('span', { class: 'r' }));
    if (el) pane.insertBefore(el, typing || null);
  }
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

window.vice.on('select', ({ chain }) => chain && selectChain(chain));
window.vice.on('launch', ({ cwd }) => newAutopilot(cwd));
window.vice.on('features', (f) => {
  S.features = f || {};
  if (!S.view) renderEmpty();
});

// running clocks and countdowns: once a second, only while something runs and the tab is visible
setInterval(() => {
  if (document.hidden || !S.view) return;
  for (const el of document.querySelectorAll('[data-since]')) el.textContent = fmtMs(Date.now() - Number(el.dataset.since));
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
