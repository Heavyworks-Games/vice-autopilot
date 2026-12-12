'use strict';
// The final answers every leg must give, enforced by the CLI itself (claude --json-schema,
// codex --output-schema, agy --json-schema). Strict form (every property required, no extra
// properties) because Codex's structured output accepts nothing else: "none" is '' or [].

const fs = require('fs');
const path = require('path');

const str = (description) => ({ type: 'string', description });

// An estimate for the user, so they see at a glance which tasks are big; it changes nothing in the run.
const SIZE = {
  type: 'integer',
  enum: [1, 2, 3, 4, 5],
  description: 'Estimated difficulty for the user: 1 trivial, 2 small, 3 medium, 4 hard, 5 very hard or uncertain.',
};

const NEXT_ITEM = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: str('Short imperative title.'),
    body: str('Everything a fresh agent needs to do it: goal, files, steps, what done means.'),
    size: SIZE,
  },
  required: ['title', 'body', 'size'],
};

/** A task leg's answer. */
const TASK_RESULT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['done', 'split', 'block'],
      description: 'done: the task is finished and builds. split: part is done and builds, the rest is in next. block: you need the user to decide something.',
    },
    summary: str('What you did, in 1-3 sentences, for the user and the next agents.'),
    notes: { type: 'array', items: { type: 'string' }, description: 'Up to 5 short facts later agents must know (where things are, decisions, traps). [] if none.' },
    question: str("block: one clear question for the user. '' otherwise."),
    proposal: str("block: the answer you would pick if the user does not reply in time, and why in a few words. '' otherwise."),
    next: { type: 'array', items: NEXT_ITEM, description: 'split: the remaining work as new tasks. done: follow-up tasks you found that the goal needs. [] if none.' },
  },
  required: ['action', 'summary', 'notes', 'question', 'proposal', 'next'],
};

const PLAN_TASK = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: str('Short id, unique in the plan, e.g. "t1".'),
    title: str('Short imperative title.'),
    body: str('Everything a fresh agent needs: goal, the files involved, exact steps, what done means. It sees nothing else of this plan.'),
    agent: { type: 'string', enum: ['auto', 'claude', 'codex', 'gemini'], description: 'Who does it; auto unless the plan says otherwise.' },
    tier: { type: 'string', enum: ['light', 'standard', 'heavy'], description: 'Model size: light for mechanical work, heavy only for tricky design or subtle bugs.' },
    size: SIZE,
    after: { type: 'array', items: { type: 'string' }, description: 'Ids of tasks that must be done first. [] if none.' },
  },
  required: ['id', 'title', 'body', 'agent', 'tier', 'size', 'after'],
};

/** The planner leg's answer. */
const PLAN_RESULT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['plan', 'block'], description: 'plan: the tasks are ready (a review: the tasks still missing, [] if none). block: the goal is unclear; ask.' },
    summary: str('The approach in 1-3 sentences.'),
    title: str('A short title for the whole job (max 60 characters).'),
    check: str("A command that must pass after every task (build, typecheck, tests), run in the project folder. '' if there is none worth running."),
    notes: { type: 'array', items: { type: 'string' }, description: 'Up to 8 short facts every agent must know about this project. [] if none.' },
    question: str("block: one clear question. '' otherwise."),
    proposal: str("block: the answer you would pick if nobody replies. '' otherwise."),
    tasks: { type: 'array', items: PLAN_TASK, description: 'plan: the tasks in order. [] when blocking.' },
  },
  required: ['action', 'summary', 'title', 'check', 'notes', 'question', 'proposal', 'tasks'],
};

/** The schema file (codex and agy take a path) in `dir`; written when missing or out of date. */
function schemaFile(kind, dir) {
  const file = path.join(dir, `${kind}.schema.json`);
  const text = JSON.stringify(kind === 'plan' ? PLAN_RESULT : TASK_RESULT, null, 1);
  try {
    if (fs.readFileSync(file, 'utf8') === text) return file;
  } catch {
    /* missing */
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

const schemaText = (kind) => JSON.stringify(kind === 'plan' ? PLAN_RESULT : TASK_RESULT);

module.exports = { TASK_RESULT, PLAN_RESULT, schemaFile, schemaText };
