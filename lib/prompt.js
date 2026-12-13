'use strict';
// What each leg is told. A leg is a fresh agent with no memory of the chain: its brief carries the
// goal, what earlier legs did, their notes, the user's decisions and its own task.

const AGENT_HINTS = {
  claude: 'claude: Claude Code. Best for design decisions, tricky code, reviews.',
  codex: 'codex: Codex. Good for well-specified implementation work.',
  gemini: 'gemini: Gemini. Large context; good for wide reading, docs, mechanical changes.',
};

function bullets(list, empty = '(none)') {
  return list && list.length ? list.map((x) => `- ${x}`).join('\n') : empty;
}

function decisionsText(chain) {
  return bullets((chain.decisions || []).map((d) => `${d.question} → ${d.answer}${d.by === 'default' ? ' (nobody answered in time; this was the proposed default)' : ''}`));
}

const DECIDE_RULE = 'The user is away and lets agents decide on their own: never end with "block". When something needs a decision, pick the most reasonable option that is easy to change later, go on with it, and record it in "notes" as "Decision: <what> (<why>)". Do nothing that cannot be undone outside this branch (publishing, pushing, deleting data outside the project).';

function planPrompt(chain, task, { agents = ['claude'], workDir } = {}) {
  return [
    'You are the planner of a Vice Autopilot chain. Autopilot runs a long job as a series of fresh agents: each one gets ONE task with a written brief, does it, and ends; Autopilot then runs the check, commits, and starts the next agent with the next task. No agent remembers anything; they hand over only through the code, the briefs and short notes.',
    '',
    '## The goal',
    chain.goal,
    '',
    `Project folder: ${workDir}`,
    chain.check ? `Check command (given by the user; keep it): ${chain.check}` : 'Check command: none given yet; propose one in "check" if the project has a build, typecheck or tests worth running after every task.',
    chain.rules ? `\n## House rules from the user\n${chain.rules}` : '',
    (chain.decisions || []).length ? `\n## Decisions the user made\n${decisionsText(chain)}` : '',
    task.hints && task.hints.length ? `\n## Notes for this attempt\n${bullets(task.hints)}` : '',
    '',
    '## What to do',
    '- Look at the project only as much as you need to plan well (structure, the code the goal touches, how it builds). Do not change any file: Autopilot throws away any change the planner makes.',
    '- Split the goal into tasks a fresh agent can finish in one sitting: roughly 10 to 40 minutes of work each, well under half of its context. Prefer fewer, meaningful tasks over many tiny ones; 3 to 12 is typical.',
    '- Every task must leave the project building and the check passing. Order them so that holds; use "after" for real dependencies only.',
    '- Write each task body as a complete brief: goal, the files and functions involved, the exact steps or approach, and what done means. The agent sees nothing else of this plan.',
    '- The plan is a starting point, not a contract: agents add tasks when they find more work, and a review at the end checks the branch against the goal. Plan what you can see clearly; do not pad the plan with guesses.',
    `- Agents you may assign (use "auto" unless one clearly fits better): ${agents.map((a) => AGENT_HINTS[a] || a).join(' ')}`,
    '- "notes": facts every agent must know about this project (how to build, conventions, traps). Keep them short.',
    chain.decide ? `- ${DECIDE_RULE} Plan with reasonable assumptions and say them in the task bodies.` : '- If the goal is unclear in a way that changes the plan, answer with action "block": one question and the answer you propose. Otherwise plan; make reasonable assumptions and say them in the task bodies.',
    '',
    'Finish with the structured result.',
  ]
    .filter((l) => l !== '')
    .join('\n')
    .replace(/\n(## )/g, '\n\n$1');
}

/** A review leg: the tasks ran out; check the branch against the goal and plan what is still missing. */
function reviewPrompt(chain, task, { agents = ['claude'], workDir } = {}) {
  const done = chain.tasks.filter((t) => t.kind !== 'plan' && t.status === 'done');
  const skipped = chain.tasks.filter((t) => t.kind !== 'plan' && t.status === 'skipped');
  return [
    `You are the reviewer of a Vice Autopilot chain (Review round ${task.round || 1}). Autopilot runs a long job as a series of fresh agents, one task each; every task so far is done and committed on this branch. Your job: check the branch against the goal and plan what is still missing.`,
    '',
    '## The goal',
    chain.goal,
    '',
    `Project folder: ${workDir} (branch ${chain.branch}, started from ${chain.baseCommit.slice(0, 10)}: \`git diff ${chain.baseCommit.slice(0, 10)}\` shows all the work)`,
    chain.check ? `Check command: ${chain.check}` : '',
    `\n## Done so far (${done.length} tasks)\n${bullets(done.map((t) => `${t.title}${t.summary ? `: ${t.summary}` : ''}`))}`,
    skipped.length ? `\n## Skipped by the user (do not plan them again)\n${bullets(skipped.map((t) => t.title))}` : '',
    `\n## Notes from earlier agents\n${bullets(chain.notes)}`,
    chain.rules ? `\n## House rules from the user\n${chain.rules}` : '',
    (chain.decisions || []).length ? `\n## Decisions the user made\n${decisionsText(chain)}` : '',
    task.hints && task.hints.length ? `\n## Notes for this review\n${bullets(task.hints)}` : '',
    '',
    '## What to do',
    '- Read the diff and the code the goal touches; run the check. Do not change any file: Autopilot throws away any change the reviewer makes.',
    '- Look for what the goal needs and the branch lacks: missing parts, broken or untested paths, inconsistencies between tasks, loose ends earlier agents left.',
    chain.keepGoing
      ? '- The user wants this chain to keep going until they stop it. Once the goal is met, plan the next most valuable improvements toward it: edge cases, tests, robustness, error handling, performance, polish. Real value only, no busywork. Return no tasks only if nothing is worth an agent\'s time.'
      : '- If the goal is met and nothing important is missing, return action "plan" with no tasks and say why in "summary": the chain then ends. Do not invent work.',
    '- New tasks follow the planner rules: each one a complete brief a fresh agent can finish in one sitting, leaving the check passing; "after" only for real dependencies (ids of new tasks).',
    `- Agents you may assign (use "auto" unless one clearly fits better): ${agents.map((a) => AGENT_HINTS[a] || a).join(' ')}`,
    '- "notes": new facts every agent must know about the project, if any. "title" and "check": \'\'.',
    chain.decide ? `- ${DECIDE_RULE}` : '- If only the user can decide how to go on, answer with action "block": one question and the answer you propose.',
    '',
    'Finish with the structured result.',
  ]
    .filter((l) => l !== '')
    .join('\n')
    .replace(/\n(## )/g, '\n\n$1');
}

function taskPrompt(chain, task, { leg, workDir, check } = {}) {
  const done = chain.tasks.filter((t) => t.kind !== 'plan' && t.status === 'done' && t.id !== task.id);
  const total = chain.tasks.filter((t) => t.kind !== 'plan').length;
  // what other agents will do: shown so this one does not do it, or propose it again
  const open = chain.tasks.filter((t) => t.kind !== 'plan' && !t.review && t.id !== task.id && ['pending', 'blocked', 'failed'].includes(t.status));
  const OPEN_MAX = 80;
  const openList = open.length
    ? `\n## Still to do (${open.length} task${open.length === 1 ? '' : 's'} other agents will take; not yours)\n${bullets(open.slice(0, OPEN_MAX).map((t) => `${t.id} ${t.title}`))}${open.length > OPEN_MAX ? `\n- … and ${open.length - OPEN_MAX} more` : ''}`
    : '';
  return [
    `You are agent ${leg} of a Vice Autopilot chain: a series of fresh agents, each doing one task of a bigger job. You have no memory of earlier agents; this brief is everything you know. They handed over through the code (already committed) and the notes below.`,
    '',
    '## The whole job',
    chain.goal,
    '',
    `## Done so far (${done.length} of ${total} tasks)`,
    bullets(done.map((t) => `${t.title}${t.summary ? `: ${t.summary}` : ''}`)),
    '',
    '## Notes from earlier agents',
    bullets(chain.notes),
    (chain.decisions || []).length ? `\n## Decisions\n${decisionsText(chain)}` : '',
    openList,
    '',
    `## Your task: ${task.title}`,
    task.body || task.title,
    task.hints && task.hints.length ? `\n## Notes for this attempt\n${bullets(task.hints)}` : '',
    '',
    '## How to work',
    `- Work only in ${workDir}. Do not commit, switch branches, stash or push: Autopilot commits your work after you end.`,
    check
      ? `- When the task is done, make sure it builds. Autopilot runs \`${check}\` after you; if it fails, your work is thrown away and the task runs again. Run it yourself before you finish.`
      : '- When the task is done, make sure the project still builds and nothing you touched is broken.',
    '- You have the tools of the user\'s normal Claude chats: their MCP servers (Vice: notes, board, Crew helper agents, Unity logs and builds; Unity\'s editor tools when the project is open in Unity; others they added), skills and the web. Use them when they help the task. Never publish, upload, post or message anyone, and never push.',
    chain.grow === false
      ? '- Stay on your task. Other work the goal needs that you notice: put it in "next", do not do it. The user reviews those as proposals before any becomes a task, so keep each one short and say why it matters. Leave out what a task under "Still to do" already covers.'
      : '- Stay on your task. Other work the goal needs that you notice: put it in "next", do not do it. First check "Still to do": if a task there already covers it, do not add it again; say what you found in "summary" (Autopilot also drops near-repeats of open tasks).',
    '- Change the project early: read what the task needs, then make the change. A leg that only reads and plans hands the next agent nothing but a summary.',
    '- If the task is much bigger than its brief suggests, finish a coherent part that builds (a real change, not only reading or a plan), then end with action "split" and the rest as tasks in "next".',
    chain.decide ? `- ${DECIDE_RULE} Never ask in prose: nobody reads it.` : '- If only the user can decide something, end at once with action "block" (one question, and the answer you propose), before you change files. Never ask in prose: nobody reads it.',
    '- A message from the user or from Autopilot may arrive while you work. Follow it.',
    chain.rules ? `\n## House rules from the user\n${chain.rules}` : '',
    '',
    'Finish with the structured result: what you did in "summary", facts later agents need in "notes". Notes are about the project only (how to build, conventions, traps you hit), none already listed above, and never about Autopilot, git, commits or this working folder: Autopilot handles those.',
  ]
    .filter((l, i, a) => !(l === '' && a[i - 1] === ''))
    .join('\n');
}

const WRAP_MESSAGE =
  'Autopilot: your context is getting full. Finish the step you are on, make sure the project builds, then end now with action "split": what is done in "summary", and the remaining work of this task as tasks in "next" (complete briefs).';

/** The same command failed the same way again and again. */
const loopMessage = (cmd, n) =>
  `Autopilot: \`${String(cmd).slice(0, 200)}\` has now failed the same way ${n} times. Running it again will not help. Step back: read the error and the code it points at, question your assumption, try a different approach. If you cannot get past it, finish a part that builds and end with "split" (the rest in "next"), or, if only the user can settle it, end with "block".`;
const userMessage = (text) => `Message from the user, who is watching this chain:\n${text}`;

module.exports = { planPrompt, reviewPrompt, taskPrompt, WRAP_MESSAGE, loopMessage, userMessage };
