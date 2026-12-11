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

function planPrompt(chain, task, { agents = ['claude'], workDir } = {}) {
  return [
    'You are the planner of a Vice Relay chain. Relay runs a long job as a series of fresh agents: each one gets ONE task with a written brief, does it, and ends; Relay then runs the check, commits, and starts the next agent with the next task. No agent remembers anything; they hand over only through the code, the briefs and short notes.',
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
    '- Look at the project only as much as you need to plan well (structure, the code the goal touches, how it builds). Do not change any file: Relay throws away any change the planner makes.',
    '- Split the goal into tasks a fresh agent can finish in one sitting: roughly 10 to 40 minutes of work each, well under half of its context. Prefer fewer, meaningful tasks over many tiny ones; 3 to 12 is typical.',
    '- Every task must leave the project building and the check passing. Order them so that holds; use "after" for real dependencies only.',
    '- Write each task body as a complete brief: goal, the files and functions involved, the exact steps or approach, and what done means. The agent sees nothing else of this plan.',
    '- The last task reviews the whole change against the goal and fixes what is missing or inconsistent.',
    `- Agents you may assign (use "auto" unless one clearly fits better): ${agents.map((a) => AGENT_HINTS[a] || a).join(' ')}`,
    '- "notes": facts every agent must know about this project (how to build, conventions, traps). Keep them short.',
    '- If the goal is unclear in a way that changes the plan, answer with action "block": one question and the answer you propose. Otherwise plan; make reasonable assumptions and say them in the task bodies.',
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
  return [
    `You are agent ${leg} of a Vice Relay chain: a series of fresh agents, each doing one task of a bigger job. You have no memory of earlier agents; this brief is everything you know. They handed over through the code (already committed) and the notes below.`,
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
    '',
    `## Your task: ${task.title}`,
    task.body || task.title,
    task.hints && task.hints.length ? `\n## Notes for this attempt\n${bullets(task.hints)}` : '',
    '',
    '## How to work',
    `- Work only in ${workDir}. Do not commit, switch branches, stash or push: Relay commits your work after you end.`,
    check
      ? `- When the task is done, make sure it builds. Relay runs \`${check}\` after you; if it fails, your work is thrown away and the task runs again. Run it yourself before you finish.`
      : '- When the task is done, make sure the project still builds and nothing you touched is broken.',
    '- Stay on your task. Other work the goal needs that you notice: put it in "next", do not do it.',
    '- If the task is much bigger than its brief suggests, finish a coherent part that builds, then end with action "split" and the rest as tasks in "next".',
    '- If only the user can decide something, end at once with action "block" (one question, and the answer you propose), before you change files. Never ask in prose: nobody reads it.',
    '- A message from the user or from Relay may arrive while you work. Follow it.',
    chain.rules ? `\n## House rules from the user\n${chain.rules}` : '',
    '',
    'Finish with the structured result: what you did in "summary", facts later agents need in "notes". Notes are about the project only (how to build, conventions, traps you hit), none already listed above, and never about Relay, git, commits or this working folder: Relay handles those.',
  ]
    .filter((l, i, a) => !(l === '' && a[i - 1] === ''))
    .join('\n');
}

const WRAP_MESSAGE =
  'Relay: your context is getting full. Finish the step you are on, make sure the project builds, then end now with action "split": what is done in "summary", and the remaining work of this task as tasks in "next" (complete briefs).';

const userMessage = (text) => `Message from the user, who is watching this chain:\n${text}`;

module.exports = { planPrompt, taskPrompt, WRAP_MESSAGE, userMessage };
