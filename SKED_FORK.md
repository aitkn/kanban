# aitkn fork of Kanban

This is [cline/kanban](https://github.com/cline/kanban) with a few changes the Sked AI team
runs with. Every change is marked `sked fork:` in the source (`git grep "sked fork"`).

## Install

Download the tarball from the newest release on
[aitkn/kanban releases](https://github.com/aitkn/kanban/releases) and install it globally. It
replaces the official `kanban` command:

```bash
npm i -g https://github.com/aitkn/kanban/releases/download/v0.1.70-sked.18/kanban-0.1.70-sked.18.tgz
kanban --version   # 0.1.70-sked.18
```

To go back to the official build: `npm i -g kanban@latest`.

A fork build never updates itself: the official build auto-installs `kanban@latest` from npm on
startup, which would silently replace the fork. `kanban update` prints this page's release link
instead. To upgrade, install the newer release tarball.

## What differs from upstream

| Change | Upstream | Fork |
|---|---|---|
| File lock stale timeout (`src/fs/locked-file-system.ts`) | 10s | 30s |
| Workspace git metadata poll (`src/server/workspace-metadata-monitor.ts`) | 1s | 10s |
| Card detail "Changes" panel (`web-ui/src/components/card-detail-view.tsx`) | a diff column beside the agent, loaded with `workspace.getChanges` on open, on every metadata update and every 1s | removed: the agent takes the full width and opening a card loads no diff; the git history view (Ctrl+G) still shows diffs |
| Self-update (`src/update/update.ts`) | from npm on startup | off for `-sked.N` versions |
| Autonomous Claude cards (`src/terminal/agent-session-adapters.ts`) | `--permission-mode auto` | `--dangerously-skip-permissions`, unless `KANBAN_CLAUDE_SKIP_PERMISSIONS=0`; the sidebar Kanban agent keeps auto mode |
| Board save conflict (`web-ui/src/runtime/use-workspace-persistence.ts`) | adopts the server revision, skips the reload, then saves the stale board over the server's | reloads the server board and drops the local edit, with the existing toast |
| Move to Done (`web-ui/src/hooks/use-linked-backlog-task-actions.ts`, `web-ui/src/stores/board-persistence-confirmations.ts`) | stops the session and deletes the worktree before the move is saved | waits until the server has the move; if it is lost, touches nothing and warns |
| Lost Start (`web-ui/src/hooks/use-board-interactions.ts`) | a Start dropped by a conflict leaves the agent running on a Backlog card | the card moves beside its session (only for a session started after the card was created) |
| Hidden agent terminals (`web-ui/src/terminal/persistent-terminal-manager.ts`, `web-ui/src/hooks/use-persistent-terminal-cleanup.ts`) | every card terminal a tab has shown stays connected and keeps parsing output until refresh | the shown terminal, the sidebar agent and the 3 most recently hidden stay connected; older ones close and restore from the server when reopened; a card's hidden terminals close when it leaves In Progress/Review |
| Agent and shell processes (`src/terminal/pty-host/`, `src/terminal/session-manager.ts`) | children of the runtime; a restart or crash kills every running agent | run in a detached PTY host; a restart with `--skip-shutdown-cleanup`, or a crash, leaves them running and the new runtime reattaches them |
| Stop on shutdown (`src/terminal/session-manager.ts`) | an agent stopped by shutdown can be relaunched by its exit handler (it dies with the runtime) | never relaunched |
| Claude turn ends on background work (`src/trpc/hooks-api.ts`, `src/trpc/background-work-holds.ts`, `src/commands/hook-events/claude-hook-events.ts`) | Stop moves the card to Review while background Bash, subagents or Monitor are still running; it bounces back when Claude resumes | the card stays in In Progress as "Waiting on background job (N)" until a turn ends with nothing outstanding |
| Claude waiting for the user (`src/terminal/session-state-machine.ts`, `src/commands/hook-events/approval-hook-events.ts`, `web-ui/src/utils/pending-approval.ts`) | a permission prompt moves the card to Review as if done, any tool finishing (a parallel call, a subagent) pulls it back while the prompt is still open, and an MCP elicitation form (Supabase `apply_migration`) leaves it in In Progress; auto-review can commit it mid-task | the card goes to Review marked "Waiting for your approval: <tool or MCP server>" and fires the ready notification; only that prompt's answer releases it; auto-review skips it |
| Hook debug log (`src/commands/hook-events/hook-debug-log.ts`) | none; hook delivery failures are silent | `KANBAN_HOOK_DEBUG_LOG=<file>` appends one JSON line per hook |
| Linked backlog cards (`src/core/task-board-mutations.ts`, `web-ui/src/hooks/use-linked-backlog-task-actions.ts`) | a card linked to several prerequisites auto-starts when the FIRST one moves from Review to Done | auto-starts when the LAST one does (join), counting cross-project prerequisites too (see "Blocked cards" below); only Review to Done counts, so a prerequisite moved to Done from another column, or deleted, just drops its link; a blocked backlog card shows a link badge with the number of prerequisites, on any board, that are not done |
| Card id and prerequisites (`src/core/task-board-mutations.ts`, `web-ui/src/components/dependencies/depends-on-chips.tsx`, `web-ui/src/components/dependencies/task-id-badge.tsx`) | no card id on the card; a link disappears once a prerequisite is done or the waiting card starts | every card shows its id (click to copy) and keeps a `dependsOn` list of the cards it was linked to (`kanban task list` prints it); only an unlink removes an entry, and `task unlink --task-id <id> --linked-task-id <id>` does so after the live link is gone. Links made before this build are recorded the next time the board is read (`src/state/workspace-state.ts`). The chips are coloured by the prerequisite's current column: Backlog red, In Progress orange, Review yellow, Done green, deleted grey and struck through. Clicking a chip opens that card the way clicking it does; a Done or deleted one shows a toast instead |
| Needed-by chips and link arrows (`web-ui/src/components/dependencies/needed-by-chips.tsx`, `web-ui/src/components/dependencies/task-link-chips.tsx`, `web-ui/src/components/dependencies/dependency-draft-overlay.tsx`, `web-ui/src/hooks/use-task-link-removal.ts`, `src/server/cross-project-unlink.ts`) | an arrow is drawn between every pair of linked cards (while one is in Backlog); hovering an arrow shows a delete button, which removes only the live link | no arrow for a saved link: the arrow is drawn only while the user drags a new link, and disappears once it is saved. Instead every card also shows, in a "Needed by" row under its prerequisite chips (its own icon and label), the cards whose `dependsOn` names it, on this board or another project's (`db#c64f9`), coloured and opened like prerequisite chips; a Done one is green and shows a toast. Each chip, in either row, has a small "x" (on hover or keyboard focus) that removes the whole link, as `task unlink --task-id <waiting> --linked-task-id <prerequisite>` does: the `dependsOn` entry and any live link. When the waiting card is on another project's board, the runtime edits that board (`runtime.unlinkCrossProjectDependent`) and pushes it to open browsers. A dependent that was deleted, or whose project was removed, has no `dependsOn` left to show, so it has no chip |
| Linking running cards (`src/core/task-board-mutations.ts`, `src/commands/task.ts`, `web-ui/src/hooks/use-linked-backlog-task-actions.ts`) | a same-board link needs at least one Backlog card; with exactly one, that card becomes the waiting one whatever order `task link` was given | any two cards that are not Done can be linked. `task link --task-id A --linked-task-id B` always records that A depends on B, in A's `dependsOn`, so both cards show it in their chips. Only a Backlog waiting card also gets the live link in `board.dependencies` that auto-starts it; a waiting card in In Progress or Review gets just the `dependsOn` entry, which never starts, stops or blocks it, and `task link` prints `"dependency": null` (it is messaged when its prerequisites are done: see the next row). The web UI's ⌘-click link keeps the upstream direction (a Backlog card linked to a non-Backlog one waits on it); two non-Backlog cards link source-depends-on-target. `task unlink --task-id A --linked-task-id B` and the chip "x" remove such a link |
| Telling running cards their prerequisites are done (`src/server/running-dependent-notifier.ts`, `src/server/task-session-prompt.ts`, `src/server/cross-project-auto-start.ts`, `src/core/task-prerequisites.ts`, `web-ui/src/runtime/prerequisites-done-notice.ts`) | none | when a card moves from Review to Done (the moment Backlog waiters auto-start), the runtime finds every card in In Progress or Review, on any board, that names it among its prerequisites and now has none open (a deleted card or a removed project counts as done), and types one line into that card's agent session through `sendTaskSessionInput`, then Enter 200 ms later (a native Cline session gets it as one message): `[kanban] All prerequisites of this card are done: <ref>, <ref>. Re-check what blocked you and continue.` The refs are all the card's prerequisites as `task list` writes them; the prefix up to the colon is what the sked_ai card protocol matches on. It rides on `runtime.startCrossProjectDependents`, which `kanban task done` and the web UI already call once per saved Review to Done move, and is serialized with the cross-project starts; the caller passes `startingTaskIds` (the same-board Backlog cards it is auto-starting) so they are not messaged too. A card is messaged once per unblocking (its prerequisites and when each last moved), so two prerequisites finishing together message it once. A card whose session is not running is never started: the runtime logs `[kanban] Could not tell ...`, every open browser shows a warning toast naming the card, and `task done` lists it in `prerequisitesDoneNotifyFailedTasks`; the Done move never fails for it. Delivered messages are toasted too and listed in `prerequisitesDoneNotifiedTasks` |
| Cross-project prerequisites (`src/commands/task-cross-project-link.ts`, `src/commands/task.ts`, `src/core/task-board-mutations.ts`) | `task link` only links two tasks on the same board | `task link --linked-project-path <path>` (or `--linked-project-id <id>`) records that a card depends on a task on another project's board, as a `dependsOn` entry with `projectId`. Both projects must be added to Kanban and the other task must exist and not be done. The ref is not in `board.dependencies` and is never reoriented, but it blocks the card and starts it like a same-board link (see "Blocked cards" below). `task unlink --task-id --linked-task-id --linked-project-path\|--linked-project-id` removes it (the ID form also works after that project was removed). `task list` prints each `dependsOn` entry's `ref`: `<taskId>` on the same board, `<shortName>#<taskId>` across projects |
| Cross-project chips (`src/server/cross-project-task-refs.ts`, `src/server/workspace-registry.ts`, `web-ui/src/components/dependencies/depends-on-chips.tsx`, `web-ui/src/hooks/use-cross-project-task-navigation.ts`) | none | a cross-project ref shows as a `<shortName>#<taskId>` chip (`db#c64f9`) beside the same-board chips, in the same colours. The runtime state stream's project summaries carry each project's `shortName`, `referencedTasks` (every task another board references, with its title and column) and `dependentTasks` (every card on another board that references one of its tasks, for "Needed by" chips), rebuilt whenever any board or session changes, so a chip follows the other card without a reload. The column includes live terminal session state, as the project task counts do: a card whose agent finished its turn shows Review even while nobody has that project open and its saved board still says In Progress. That needs the project's sessions loaded in this runtime, which is true for any project with a running or reattached agent; a project not opened since a restart, and native Cline sessions, show the saved column. A board that fails to read keeps its last-read status rather than turning its chips grey. Setting a short name relabels the chips in open browsers. A card that was deleted, or whose project was removed, shows grey and struck through. The tooltip names the project and the card. Clicking a chip switches to that project and opens the card there the way clicking it does (In Progress/Review: its detail view; Backlog: its editor); a Done or deleted card shows a toast and stays on this project. The jump adds one browser history entry, so Back returns to the previous project and card |
| Blocked cards (`src/core/task-prerequisites.ts`, `src/server/cross-project-auto-start.ts`, `src/commands/task.ts`, `web-ui/src/hooks/use-blocked-task-start-gate.ts`, `web-ui/src/components/dependencies/blocked-task-start-dialog.tsx`) | a manual start ignores links; a waiting card auto-starts on its same-board links only | a card is blocked while any prerequisite in its `dependsOn` or its live links, on this board or another project's, exists and is not Done (a cross-project card's column includes live session state, as its chip does). The Start button and a drag from Backlog into In Progress open a "Start a blocked task?" dialog listing each open prerequisite (`db#c64f9`, its column and title) with "Start anyway"; Start all skips blocked cards. `kanban task start` refuses a blocked card with `"ok": false` and `openPrerequisites`, and `--force` starts it anyway. When a card moves from Review to Done (the web UI, auto-review, or `kanban task done`), the runtime starts every backlog card on the other boards that names it and is blocked by nothing else, with a session and worktree, whether or not that project is open (`runtime.startCrossProjectDependents`); `task done` reports them as `crossProjectAutoStartedTasks`, the web UI as a toast. A prerequisite that was deleted, or whose project was removed, does not block |
| Task start under load (`src/workspace/task-worktree.ts`, `src/server/task-start-guard.ts`, `src/server/task-start-self-check.ts`, `src/server/task-start-log.ts`, `src/commands/task.ts`) | a Start waits about 5s for another card's worktree setup on the same repo, then fails with "Lock file is already being held"; the web UI's move back to Backlog after a failed start is lost to a board conflict or a closed page, leaving the card In Progress with a spinner, no session and often no worktree; `kanban task start` does nothing on a card whose saved summary says "running", even with no process behind it | a Start waits up to 3 minutes for that setup. A failed start turns the card red ("Failed to start (worktree\|session): ...") and writes a line to `~/.cline/kanban/task-start.log`. A self-check (30s after startup, then every minute) starts an In Progress card that no agent was ever launched for, once per move; `kanban task start` always lets the runtime decide and reports `sessionStarted`; a restart reattaches each agent in its real state (`live-sessions.json`, see "Agents survive a Kanban restart") (see "Task start under load" below) |
| Saved sessions (`src/core/project-sessions.ts`, `src/state/workspace-state.ts`, `src/server/workspace-registry.ts`, `web-ui/src/hooks/use-workspace-sync.ts`, `web-ui/src/runtime/use-workspace-persistence.ts`) | a tab keeps the sessions of every project it has shown and saves them all into the project it is on, and nothing removes a deleted card's, so each project's `sessions.json` grows to hold every session of every project, posted and rewritten with each board save | a project's `sessions.json` holds its own sessions only (see "Saved sessions" below) |
| "All projects" board (`src/server/projects-overview.ts`, `src/server/projects-clear-done.ts`, `src/server/cross-project-auto-start.ts`, `web-ui/src/utils/project-colors.ts`, `web-ui/src/components/project-navigation-panel.tsx`, `web-ui/src/components/clear-trash-dialog.tsx`, `src/server/workspace-registry.ts`, `src/trpc/projects-api.ts`, `web-ui/src/components/all-projects/`, `web-ui/src/hooks/use-all-projects-view.ts`, `web-ui/src/hooks/use-projects-overview.ts`, `web-ui/src/hooks/use-cross-project-task-navigation.ts`, `web-ui/src/components/board-card.tsx`) | none | an "All projects" entry above the project list shows one read-only board with the four columns holding every registered project's cards, each labelled `<shortName>#<taskId>` and in its live column (the same rule as cross-project chips: a card whose agent ended its turn shows Review while nobody has that project open; a project whose sessions this runtime has not loaded shows the saved column). No drag, create, Done, Restore, link or Commit/Open PR there, and no Kanban agent panel or project terminal. A Backlog card has Start (`projects.startTask`, `startTask` in `src/server/cross-project-auto-start.ts`, `use-start-all-projects-task.ts`): the runtime starts it on its own project, which need not be open, as `kanban task start` does. It checks the card's prerequisites (its board's links and `dependsOn`, cross-project ones, live columns) with the shared rule; while any is open it starts nothing and the browser asks in the same blocked-start dialog as the card's board, naming each `<shortName>#<taskId>`, and "Start anyway" sends it again with force. Otherwise it sets up the worktree, starts the agent session and moves the card to In Progress, in the same queue as cross-project auto-start, so the two never start one card twice; the board then refreshes from the projects_updated that follows, and a failed start shows a toast naming the card. The other edit is Clear Done (`src/server/projects-clear-done.ts`, `projects.clearDone`, after the usual confirmation): the runtime deletes every project's Done cards (the saved Done column plus cards whose interrupted agent it holds, exactly what the board shows in Done) under each board's lock, as `kanban task delete --column done` does, drops their sessions, tells open tabs, then deletes their worktrees one at a time; a project it cannot change is named and the others are still cleared. Each card's left edge has its project's colour, and the sidebar shows the same colour as a dot by each project (`web-ui/src/utils/project-colors.ts`: assigned in sidebar order, so adding a project can shift the colours after it). Each card shows its "Depends on" and "Needed by" chips as on its board, coloured by the linked card's live column and without a remove button; a chip opens its card as clicking that card here does (`use-all-projects-task-references.ts`). Done shows each project's 5 newest cards and counts the rest; the response also carries the Done cards left out that a shown card is linked to, either way (`linkedDoneCards`), so no chip reads "card deleted" for them. The URL carries `?view=all`, so a refresh stays in it. Clicking a card opens it on its project as clicking it there does: In Progress and Review open the detail view, and closing it (its Back button or browser Back) returns to the board, also after a chip in it jumped to another project; a Backlog card opens in its own board's editor, which leaves the view (Back returns). The browser reads the board (`projects.overview`) only while showing it, again after each projects_updated (at most every 500 ms); the runtime answers from the boards it read for that projects_updated plus the sessions in memory, so it reads no board and polls no project's git |
| Project short names (`src/core/project-short-name.ts`, `src/commands/project.ts`, `src/state/workspace-state.ts`) | none | an optional, unique `shortName` per project in `workspaces/index.json`, set with `kanban project short-name --set <name>` and removed with `--clear`; `kanban project list` shows each project's short name. Without one, a project shows its ID minus the prefix ending in `-` or `_` that every project ID shares (with two or more projects), or its full ID when there is no such prefix or the result is empty or taken. No two projects display the same name: a set name that equals the ID of a project added later shows as its own full ID instead. An older build drops all short names the next time it rewrites `index.json` (adding or removing a project) |

### Board writes under load

The three board rows above fix lost board writes: a CLI-created card vanishing, a deleted card
coming back, and a card moved to Done jumping back to Review with its session and worktree
gone. Reported upstream as [cline/kanban#674](https://github.com/cline/kanban/issues/674), tracked
as sked_ai#4951.

### Task start under load

The web UI starts a card in three steps: it moves the card to In Progress (a board save), asks the runtime
for the worktree, then asks it to launch the agent. On a busy machine (sked_ai, card 4fe16 on 2026-11-26)
this left cards In Progress with no session and no worktree:

- `git worktree add` plus `git submodule update --init` hold a per-repo lock. skedai-web clones its `db`
  submodule over SSH, about 36s under load, and a second Start gave up on the lock after about 5s.
- The web UI then moved the card back to Backlog, but only locally. A board write by anyone else in that
  moment (another tab, an agent's `kanban task` command) reloads the server's board and drops the local
  edit. A page closed or reloaded mid-start never sends the remaining steps at all.

Now:

- The worktree setup lock waits up to 3 minutes, so starts on one repo queue instead of failing.
- Every start (web UI, CLI, cross-project auto-start including its worktree step, the self-check)
  passes one guard in the runtime. It
  runs one start of a task at a time and records a failure where the browser cannot lose it: the card's
  session turns `failed`, shown as a red icon and "Failed to start (worktree|session): <error>" instead of
  the spinner, and `~/.cline/kanban/task-start.log` gets one JSON line naming the project, task, step and
  error (moved to `task-start.log.1` past 5 MB).
- A self-check runs 30s after startup and then every minute. It starts an In Progress card once per move
  when no agent was ever launched for it (no session, the default one an opened terminal makes, or a failed
  start), its worktree is missing or has no changes or commits of its own, no start of it is running, and it
  was moved more than 90s ago. It logs `abandoned` when it finds one and `retried` when the start worked; a
  failed retry leaves the card red. A card whose agent ran and died (a reboot) is left for a resume.
  `KANBAN_TASK_START_SELF_CHECK=0` turns it off.
- `kanban task start` on an In Progress card always asks the runtime, which reuses a live session and
  launches one otherwise. The reply has `"sessionStarted": true` when it launched one, and `false` with
  "is already running" when a session was running or awaiting review.

### Saved sessions

A project's sessions are those of the cards on its board (Done included), of those cards' terminals, of its
board terminal and sidebar agents, and any with a live process, even when its card was deleted. One rule
(`selectProjectSessions`) decides that for what a browser posts with a board save, what the runtime saves,
what it loads into the project's terminal manager, and what it sends to browsers and the CLI. A tab drops the
previous project's sessions when it switches.

- On startup, and after the port is open, the runtime removes everything else from every project's
  `sessions.json` and logs `Removed N saved sessions of other projects or deleted cards from <project>.` It
  does not change the board revision, so no open tab sees a conflict. Each file too large from before costs
  about a second, once.
- Cleaning never removes a session the PTY host still runs or one in `live-sessions.json`. A project is
  skipped when it has no `board.json`, or when a PTY host is listening but does not answer: then its board
  saves drop nothing either, until a restart can ask again. An agent the host listed but the runtime could
  not attach keeps its saved session in the same way.
- A tab opened before the upgrade posts its whole map until it is reloaded; the runtime saves only the
  project's own part.

### Hidden agent terminals

Upstream keeps every card terminal a tab has shown connected: each one holds two WebSockets and
parses its agent's full TUI output on the main thread. A tab got slower with every card viewed until
it was refreshed, and with enough cards it could run out of browser WebSockets, at which point the
board stream could not reconnect and cards stopped showing. The fork caps hidden terminals at
`MAX_PARKED_PERSISTENT_TERMINALS` (3). Reopening a closed one replays the server's copy of the screen
and its 10,000-line scrollback. Text that only ever lived in the browser is not replayed: a
local Clear, the `[kanban] session exited` line, and the scroll position.

### Agents survive a Kanban restart

Agent and shell terminals run in a separate PTY host process (`dist/pty-host.js`) that Kanban starts
on first use. Restarting Kanban with `--skip-shutdown-cleanup`, or Kanban crashing, leaves every
agent running mid-turn. On startup Kanban reattaches each card to its process, with the screen and
scrollback intact. The resurrect skill is only needed after a reboot or after the host itself died.

- Each reattached agent keeps the state it had: running, or waiting for review after its turn ended.
  The runtime writes the states of its live sessions to
  `~/.cline/kanban/workspaces/<project>/live-sessions.json` about a second after each change and on
  shutdown, and lays that file over `sessions.json` on startup. Without it, a turn that ended after the
  last board save of that project came back as running: `sessions.json` is written only by a browser
  that has the project open, so the card sat In Progress while its agent waited at the prompt.
- A normal shutdown (without `--skip-shutdown-cleanup`) still stops every agent, as upstream does.
  Removing a project or moving a card to Done stops its agents too.
- The host exits on its own 30 seconds after Kanban is gone and no agent is running. Its log is
  `~/.cline/kanban/pty-host-<port>.log`. There is one host per Kanban home and port, and its socket is
  in `/tmp/kanban-pty-<uid>/`. Kanban refuses that directory unless it belongs to you with mode 700.
- `KANBAN_PTY_HOST=0` starts new terminals inside Kanban as upstream does. Sessions an earlier run
  left in a host are still reattached.
- Not reattached: Codex's output-based prompt detection and a pending workspace-trust auto-confirm.
  Hooks still update card state. Windows always runs terminals inside Kanban.

**Upgrading to the first build with the host still kills the running agents**, because they are
children of the old Kanban. From then on, restarts keep them.

**Before going back to the official build or an older fork build, stop your cards or kill the host**
(`pkill -f pty-host.js`, which kills every agent in it). Otherwise the agents keep running where the
older Kanban cannot see them, and resuming those cards starts a second agent in the same worktree.

For maintainers: changing `PTY_HOST_PROTOCOL_VERSION` gives the new Kanban a new host, so the agents
running in the old host are left unseen in exactly that way. Bump it only with a migration plan.

### Background work keeps a Claude card In Progress

Claude Code's Stop hook payload lists the session's in-flight background work in `background_tasks`
(background Bash, background subagents, Monitor). When that list is not empty the turn ended only to
wait: Claude starts a new turn by itself when a task finishes, and that turn's Stop decides the column.
Auto-commit and auto-PR act only on the Review column, so they no longer fire in the middle of the work.

If a task ends without Claude resuming (a task stopped from Claude's `/tasks` view records its end in
the transcript but starts no turn), Kanban notices on a re-check every 15 seconds that reads only the
bytes appended to the session transcript, and moves the card to Review. A Claude Code without the
field, or a transcript Kanban cannot read, gets the upstream behaviour. A job that hangs keeps the card
In Progress, labelled with the number of jobs it is waiting on. A Kanban restart forgets the re-check;
the card then waits for Claude's next Stop.

A permission prompt or MCP form raised meanwhile (for example by a background subagent) ends the wait
and shows the card as waiting for your approval, as described below. After the answer the card is In
Progress again until Claude's next Stop.

This is deliberate for jobs meant to run forever too: a dev server, a watcher, `tail -f` or a persistent
Monitor started in the background keeps the card In Progress, labelled "Waiting on background job (N)",
for as long as it runs. The card never reaches Review on its own, and that includes a turn that ends
with Claude asking you a question, so no ready-for-review signal fires. Stop the job (Claude's `/tasks`)
or move the card yourself. Moving to Review anyway would let auto-commit and auto-PR fire mid-work, which
is what this change exists to prevent.

### Waiting for your approval

A Claude card whose agent is blocked on the user, either a permission prompt or an MCP elicitation
form, sits in Review with a gold border, a shield icon and "Waiting for your approval", naming the
tool or MCP server. It returns to In Progress only when a hook shows the agent moved on:
`ElicitationResult` (for a form), the `PostToolUse` of the same tool call, a new prompt, or the end of
the turn. Another tool finishing does not release it. Auto-commit and auto-PR never act on a card in
this state, and its Commit / Open PR buttons are hidden, because their trailing Enter would answer the
open dialog.

Claude's `PermissionRequest` payload has no `tool_use_id`, so a prompt is matched to its tool call by
tool name plus a hash of the tool input (`AskUserQuestion` and `ExitPlanMode` by name alone, because
Claude rewrites their input before `PostToolUse`). Answering in the terminal does not release the card: a "No"
fires no hook while Claude waits for the user to type, and the keypress cannot tell it from "Yes". So
after a "Yes" the card keeps waiting until the approved tool finishes.

`KANBAN_HOOK_DEBUG_LOG=/path/hooks.jsonl` in the environment that starts `kanban` logs every hook
Kanban receives (event, notification type, tool, `tool_use_id`, agent, permission mode, what Kanban
derived from it, and whether the runtime accepted it). Agents inherit it, so set it before starting
the cards you want to trace.

### `KANBAN_CLAUDE_SKIP_PERMISSIONS`

This is on by default: autonomous Claude cards run with `--dangerously-skip-permissions`, which means
no permission checks of any kind. Upstream runs them with `--permission-mode auto`, whose classifier
refuses tool calls it cannot evaluate; on a long unattended card that halts the agent until someone
switches modes by hand. Plan-mode starts are unaffected (they still start in `--permission-mode plan`),
and so is a card whose agent arguments already set a permission mode. The sidebar Kanban agent is not a
card and runs in the main checkout, so it always keeps `--permission-mode auto`.

To get upstream's auto mode back for cards, set `KANBAN_CLAUDE_SKIP_PERMISSIONS` to `0`, `false`, `no`,
`off` or an empty value in the environment that starts `kanban`:

```bash
KANBAN_CLAUDE_SKIP_PERMISSIONS=0 kanban
```

The settings dialog always shows the default command (`claude --dangerously-skip-permissions`); it
cannot see the runtime's environment.

## Cutting a release on a new upstream version

```bash
git fetch upstream --tags
git checkout -b sked/vX.Y.Z vX.Y.Z
git cherry-pick <previous sked/... branch commits>   # or: git rebase --onto vX.Y.Z <old tag> <old branch>
npm version X.Y.Z-sked.1 --no-git-tag-version
npm ci && npm --prefix web-ui ci
npm run typecheck && npm run test:fast && npm run web:test
SENTRY_AUTH_TOKEN= npm run build && npm pack
git commit -am "chore(release): vX.Y.Z-sked.1" && git tag vX.Y.Z-sked.1 && git push origin sked/vX.Y.Z vX.Y.Z-sked.1
# then create a GitHub release for the tag and attach kanban-X.Y.Z-sked.1.tgz
```

Run the tests with `KANBAN_RUNTIME_PORT` unset. A shell started inside a Kanban card inherits
the running board's port, which fails `test/runtime/server/middleware.test.ts`.
