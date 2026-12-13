---
name: autopilot
description: Hand a long, multi-step job to Vice Autopilot, which runs it as a chain of fresh headless agents (one per task, each with a clean context, checked and committed after each) instead of one ever-growing chat. Use when the user says /autopilot, "put this on autopilot", "run this autonomously", "otopilota al", "otonom yürüt", "keep going until it is done while I'm away", or gives work too long for one chat (a feature across many files, a migration, a long plan).
---

# Autopilot: a chain of fresh agents

Autopilot (a Vice module) runs a job in the background as legs: a planner splits the goal into tasks,
then one fresh agent per task works on Autopilot's own git branch. After each task Autopilot runs the
check and commits; a failure puts the folder back and the task runs again with the error. The user
watches, answers questions and can take over any leg in the Autopilot tab.

Tools (Vice Agent Tools; load them with ToolSearch "autopilot_" if they are deferred):
`autopilot_start`, `autopilot_status`, `autopilot_control`.

## Starting a chain

1. Make sure you understand the job. If something only the user can decide is open, ask now
   (this chat is the last place where a person answers quickly).
2. Write the `goal` for a stranger: what to build or fix, constraints, decisions already made, what
   done means. The agents never see this conversation.
3. Pass `check` when the project has a build, typecheck or test command (it runs after every task;
   it must pass on the code as it is now).
4. Pass `tasks` only when you already know the steps well. Each task body is a complete brief: the
   agent that does it sees only that, the goal, and earlier agents' summaries and notes. Otherwise
   leave tasks out and the planner makes them.
5. Pass `rules` for house rules every agent must keep.
6. Pass `decide: true` when the user will be away or asks for full autonomy: agents then decide on
   their own instead of asking (each decision is listed for the user). Pass `keepGoing: true` when
   the user wants it to run until they stop it: when the tasks run out, a review finds the next
   improvements toward the goal.
7. Call `autopilot_start`. Tell the user in one or two lines that the chain runs, on which branch, and
   that they can follow it in the Autopilot tab. Do not wait for it or poll it.

The folder must be a git repository with at least one commit. Unity projects and big repos work on
a new branch in the folder itself (it must have no uncommitted changes); other repos work in a
separate worktree, so the user's folder stays as it is until they apply the result.

The plan is only a start. Agents add tasks when they find more work, and before the chain ends a
review checks the branch against the goal and adds what is missing, so a 10-task plan may end at 20.
The Autopilot tab marks those tasks as new. Each agent sees the tasks still to do, and a new task that
repeats an open or skipped one is left out (its brief goes to the open task as a hint).

## Later

- `autopilot_status` (with or without `chain`) shows progress, questions and failures.
- `autopilot_control` answers a waiting question, messages the running agent, pauses, continues,
  stops, skips or retries a task, adds a task (`task`: an id to run it right after, or `first`;
  without it the task goes to the end), `move`s a task that has not run (`task` = id, `text` = the id
  to run it after, or `first`), replaces the house rules every agent follows (`rules`; a leading `+`
  appends), turns `grow` off (agents' follow-ups wait as proposals in `autopilot_status`; splits still
  run) or on, turns `keep-going` or `decide` on or off (text: on / off), or opens the chain in the
  Autopilot tab. The user can do all of this from any chat,
  also from the phone: they ask you, you call these tools.
- `apply` merges the chain's branch into the branch it started from. Do it only when the user asks.
