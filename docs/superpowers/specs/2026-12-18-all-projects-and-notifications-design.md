# One pane for all projects, and notifications when you are away (0.8.0)

Date: 2026-12-18. Status: approved by the owner's goal of 2026-12-18 ("finish up all the outstanding features"); the calls below are Claude's, and are listed at the end. This is phase 3 of the delegation project (tracker rows 3.1 to 3.3).

## Intent

Questions wait in many projects at once, and the person is often away from the machine. Two things follow. First, one place to see what is waiting everywhere, not only in the project whose Claude Code session is in front of them. Second, a nudge on their own notification channel when something is **blocked** and they have not been at the keyboard for a while.

## Goals

- `/attention all` shows the open items of every project the mod has seen, grouped by project, most recently active first.
- The status line says how many items wait in other projects.
- A new `blocked` item, seen while the owner is away, raises one native notification, once, even with two sessions open on the project; it is taken back when the item is answered.
- All of it is read-only or advisory: nothing in this phase answers an item, writes a list file, or tells Claude anything.

## Non-goals

- Answering an item of another project from the all-projects view. The Claude that asked lives in another session; an answer written to its list file would not reach it with the owner's authority the way an answer in its own pane does (the answer path sends that session a prompt). The view shows where to go instead.
- Notifying for items of projects with no session running (nothing is running to notice them).
- Notifications for kinds other than `blocked`; stale-item reminders and a daily digest (phase 4).
- Remote or mobile delivery of its own: the engine's notification channel decides where a notification goes.

## Anti-goals

- A prompt to Claude from any part of this phase.
- A write to any list file, or to anything outside the mod's store.
- A flood: one notification per blocked item, ever; none while the owner is active.
- A view that stalls the pane: reading many projects must be bounded.

## Constraints

- Mod API of Claude Code 2.1.332: `$.ui.notify(text, { title?, key? })` raises a native notification through the person's own channel (`preferredNotifChannel`) and `$.ui.cancelNotify(key)` takes it back; `$.store` is shared by every session of the plugin (4 MiB in all); `$.fs.read` reads absolute paths.
- Hooks-module rules from earlier phases: `$` is passed only straight into a named function; atoms are declared in the file that reads them; id-keyed maps are `Map` or null-prototype objects.
- Text drawn or sent is cleaned of control, format, line and paragraph separator characters first (the shared cleaning in `hooks/opinion.ts`).
- All 314 existing tests keep passing. Version 0.8.0.

## Approaches considered

- **A. A registry in the shared store, read directly (chosen).** Each session records its project (root, list file, time seen) in the plugin's store; the view reads each project's list file itself. No server, no new process, works with no other session running.
- B. Each session publishes a summary of its own list to the store; the view reads only summaries. Cheaper reads, but stale whenever that session is closed or slow, and it copies item text into the store.
- C. One long-lived hub process. A different product.

For "away": **last activity** (any prompt submitted, a command, a turn started, or a press or focus move in the pane) is cheap and needs no new API. The alternative, terminal focus, is not available to a mod.

## Design

### The registry (3.1, 3.2)

Store key `projects`: `{ [root]: { file, at } }`, with `root` and `file` absolute paths (≤ 500 characters each) and `at` an ISO time. A session writes its own entry at session start and again whenever the stored `at` is more than one hour old (never more often, to keep store writes few). At most 50 entries; adding past 50 drops the one with the oldest `at`. A project not seen for 90 days is dropped when any session writes. Loading validates every field and drops junk. Writes go through one serialised writer (the pattern of `editVerdicts`).

### The view (3.2)

`/attention all` opens the pane in an "All projects" view, in the way `/attention log` does (its own atom and `closeViews` handling). Contents, newest project first, the current project first of all:

```
All projects
claude-code-attention-panel (this project)   2 waiting
  1. ▶ decision  Which database for the cache?       2d
  2.   blocked   Need the production password         5h
payments-api                                   1 waiting
  /Users/kwl/code/payments-api
  1.   sign-off  Approve the release notes           1d
old-site                                       list unreadable
[ Close ]
```

- Project name is the folder's name, drawn as plain dim or normal text (cleaned); the path under every other project.
- Each project shows its open items (kind, title clipped to 60, age), at most 5, then `+ N more`. At most 20 projects are read; the rest are summarised as `+ N more projects`.
- The lists are read with `$.fs.read` and the existing list parser, when the view is open and then every 5 seconds while it stays open (not otherwise). A missing, unreadable or invalid list shows `list unreadable` for that project; one slow or failing read never blocks the others (read them concurrently, each with its error caught).
- Read-only: no buttons on items, no writes. A line at the bottom says: `To answer, use the session in that project.`
- Works on every surface; no Input.

The status line gains ` · N in other projects` when N > 0. N is cached: recomputed at most once a minute, from the same reads (at most 20 projects), only counting open items of other projects. It is never computed when the registry holds only the current project.

### Away and notifications (3.3)

Activity is recorded in memory as `lastActive` (a time): on `prompt.submit`, `turn.start`, `command.run`, and on a press, answer or focus move in the pane. The owner is **away** when `now - lastActive` is at least `notifyAwayMinutes` (default 10).

When the routine refresh (every 5 seconds) finds an open item of kind `blocked` that was not open when the session started and has not been notified, and the owner is away: take a store entry `notified:${root}` (`{ [id]: ISO }`, newest 200 kept), write the id into it first and only then notify, so two sessions racing cannot both notify (a session that finds the id already there does nothing). The notification:

- title: `Blocked in <project name>`
- text: the item's title cleaned and clipped to 120 characters, or, with `notifyIncludeTitle` off, `An item is blocked and waiting on you.`
- key: `blocked:<root>:<id>`

When that item is answered, closed or removed, the session that sent it calls `$.ui.cancelNotify(key)` at the next refresh (best effort). A notify that throws is swallowed; the id stays recorded (no retry storm).

Options (plugin `userConfig`): `notifyBlocked` (boolean, default true), `notifyAwayMinutes` (default 10; a number if the engine supports a number option, else a string parsed as a positive integer), `notifyIncludeTitle` (boolean, default true). With `notifyBlocked` off nothing is notified.

### Safety

- No `$.prompt` anywhere in this phase; no list-file write; no `answer()`.
- Item text reaches only the owner's own notification channel and the pane, cleaned.
- The registry and the notified record live in the unguarded store file, like the other store keys; the README says so. A registry entry is only a pointer to a file the mod reads; a hand-edited entry can make the mod read another file as a list (read-only, parsed as JSON, nothing shown beyond item kind, title and age).
- Bounded work: 20 projects, 5 items each, a read per project at most every 5 seconds while the view is open.

### Files

- `hooks/projects.ts` (new): the registry (load, register, serialised edit), reading other projects' lists, the cached count, the all-projects view's data, the notified record, and the away clock helpers.
- `hooks/projects.tsx` (new, or part of setup.tsx if the loader requires): the view's drawing and its atom.
- `hooks/register.tsx`: the `all` verb, registering the project, `lastActive` updates, the status line, the notification step in the refresh, and the options.
- `.claude-plugin/plugin.json`: three options, version 0.8.0. `types/index.d.ts`: types.
- README, CHANGELOG.

## Success factors (the tracker rows are done when these hold)

- **3.1** This design is committed, and a builder check has read it.
- **3.2** With two projects registered, `/attention all` in either lists both projects' open items with counts, the current project first. A project whose list is missing or invalid shows `list unreadable` and does not affect the rest. Nothing is written to any list file, no prompt is sent, and no model or process is run to draw it. At most 20 projects and 5 items each are read and drawn. The status line shows the other-projects count. The registry is bounded at 50 entries and validated on load. Verified by tests and by a live check with two scratch projects.
- **3.3** A `blocked` item added while the owner is away raises exactly one notification, even with two sessions on the project; none while the owner is active; none for other kinds; none for items already open at session start; the notification is taken back when the item is answered; the text is cleaned; `notifyBlocked` off silences it; a failing notify does not break the pass. Verified by tests (the notify calls are recorded) and, as far as the engine allows, by a live check.

## Left to the builder

The exact layout within the sketch above; how the view is wired to the pane within the existing view handling; the name of the shared cleaning helper if it has to be moved out of `hooks/opinion.ts`.

## Calls Claude made

- The all-projects view is read-only, and answering stays in each project's own session.
- Away means no activity for 10 minutes (an option), measured inside this session.
- Only `blocked` items notify; once per item; title included by default (an option turns it off).
- Registry limits: 50 projects, 90 days; view limits: 20 projects, 5 items each.
- The other-projects count is recomputed at most once a minute.
- Version 0.8.0.
