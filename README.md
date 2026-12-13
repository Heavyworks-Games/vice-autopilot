# Autopilot for Vice

A [Vice](https://github.com/Heavyworks-Games/vice) module that runs a **long job as a chain of fresh
agents** instead of one ever-growing chat. A planner splits the goal into tasks; each task gets a
clean headless Claude with a written brief, then a check and a commit; the next agent picks up from
the code and the notes. Nothing depends on one chat's context, so it can run for hours.

```
goal ─▶ planner ─▶ task 1 ─▶ check + commit ─▶ task 2 ─▶ … ─▶ review against the goal ─▶ done
          │          (fresh agent, own brief)       ▲              │
          └── notes, decisions, summaries ──────────┘   more tasks ◀┘
```

- **Start it from a chat.** Talk the job through in a normal Claude chat, then `/autopilot` (or
  "put this on autopilot"). Claude writes the goal for a stranger, adds the check command and
  starts the chain; the chat can close.
- **Each task, a clean agent.** It gets the goal, what earlier agents did and noted, your
  decisions, and its own task. It hands over with a structured result (summary, notes, follow-up
  tasks, or a question), enforced by the CLI.
- **The work can grow.** Agents add tasks they find, split a task that is bigger than its brief,
  and a review checks the branch against the goal before the chain ends. The tab marks those tasks
  as new and says where they came from. Agents see what is still to do, and a repeat of an open or
  skipped task is left out. Turn `grow` off and their follow-ups wait as proposals for you instead.
- **Your branch is never touched.** The chain works on `autopilot/<name>` in its own worktree
  (Unity projects and big repos: on a new branch in the folder itself). *Apply* merges it.
- **A normal chat's tools.** Agents get every MCP server your chats have (Vice tools such as Crew,
  notes and Unity logs; Unity MCP; connectors), skills and the web, in "don't ask" mode. Asking
  you, uploading a build and the build pipeline stay off, and you can block whole servers.

## Fail-safes

| When | What Autopilot does |
| --- | --- |
| The check fails after a task | Puts the folder back, keeps the work as a patch, runs the task again with the output |
| An agent goes quiet or runs too long | Stops it (15 min silence, 60 min per task by default) and retries with a note |
| The same command fails the same way again and again | Tells the agent to step back; twice as often, stops the leg |
| The context fills up | At 60 % the agent is told to finish a part that builds and hand the rest on |
| A usage limit is hit | Waits until it resets, then goes on by itself |
| An agent needs a decision | That task waits, others go on; after a set time its own proposal is taken. Or let agents decide on their own (for when you are away) |
| Several tasks fail in a row, or the check is broken before any change | Pauses and notifies you (also on your phone through the Vice webhook) |
| Limits | 60 legs, 8 hours and 60 tasks per chain by default; Continue allows more |
| Vice restarts | The chain picks up where it was |

## The tab

The tasks on the left are drawn as a graph, like a git history: work that grew out of a task (split
off it, found by it, found in a review) branches off it on a side lane and joins the main line again
at the task that waits on it. Each task shows its estimated difficulty (five bars, 1 to 5, given by
the agent that planned it), and the progress strip at the top weighs tasks by it. The selected task
is on the right with **Live** (what the agent does, step by step) or **Result** once it ended,
**Brief** (exactly what it was told), **Changes**, **Check**, **Notes** and **Raw** (the CLI's own
stream). What agents write is shown as formatted Markdown (tables, lists, code), built without HTML.
Message the running agent, or **Take over in a chat**: the leg's session
opens as a real Claude chat (`claude --resume`), the chain pauses, and Continue commits what you
changed and goes on. Per chain: *Keep going until I stop it* (a review keeps finding the next
improvements) and *Let agents decide on their own*.

## Tools (through [Agent Tools](https://github.com/Heavyworks-Games/vice-agent-tools))

| Tool | What it does |
| --- | --- |
| `autopilot_start` | Start a chain: `{ goal, cwd?, check?, rules?, tasks?, workIn?, keepGoing?, decide? }` |
| `autopilot_status` | A chain's tasks, what runs now, questions and decisions; or the list of chains |
| `autopilot_control` | `answer`, `message`, `pause`, `continue`, `stop`, `skip`, `retry`, `add` (optionally after a task), `move`, `rules`, `grow`, `keep-going`, `decide`, `apply`, `open` |

Any chat can call these, so you can follow and steer a chain from any agent, also from Vice on your
phone. The **/autopilot skill** is installed for Claude Code on first start (Settings can remove it).

## On your phone

With Vice Remote Access (Vice 0.2.5 or newer), Autopilot is listed under **Modules** in the phone app.
There the task list and the selected task are two screens: follow a chain live, answer its questions,
message the running agent, pause, stop, add tasks or start a new chain. Things that only open on the PC
(folders, terminals, git review) are left out. A read-only phone can watch, but not act.

## Requirements

- Vice with [Agent Tools](https://github.com/Heavyworks-Games/vice-agent-tools)
- Claude Code (`claude`) signed in; Codex and Gemini adapters exist but are off by default
- The project must be a git repository with at least one commit

## Development

```
npm test
```

The tests run the engine and the backend against a fake Claude CLI (`test/fake-claude.js`) that
speaks the same stream-json; no tokens are used.

MIT License.
