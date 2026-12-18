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

Store key `projects`: `{ [root]: { file, at } }`, with `root` and `file` absolute paths (≤ 500 characters each) and `at` an ISO time. A session writes its own entry once its list file exists (at session start, or on the first refresh after the list is created) and again whenever the stored `at` is more than one hour old or its `file` differs from the one stored (never more often, to keep store writes few). The key is the project root the rest of the mod uses (the main checkout when the session is in a git worktree). When the view reads, entries that share one `file` are shown once (the newest `at`), and the current project is the entry whose `root` or `file` equals this session's. At most 50 entries; adding past 50 drops the one with the oldest `at`. A project not seen for 90 days is dropped when any session writes. Loading validates every field and drops junk. Writes go through one serialised writer (the pattern of `editVerdicts`).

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
- The lists are read with `$.fs.read` and the existing list parser, when the view is open and then every 5 seconds while it stays open (not otherwise). A list that exists but is unreadable or invalid (or a directory, too big, or slower than 3 seconds) shows `list unreadable` for that project; one slow or failing read never blocks the others (read them concurrently, each with its error caught, and at most one read in flight per file). A list that does not exist is not an error: for the current project the view says `nothing waiting`; another project's row is left out of the view and the count and uses no read slot (amended in the final review wave). Blocked items are listed first in each project, then the file order.
- Read-only: no buttons on items, no writes. A line at the bottom says: `To answer, use the session in that project.`
- Works on every surface; no Input.

The status line gains ` · N in other projects` when N > 0. N is cached: recomputed at most once a minute, from the same reads (at most 20 projects), only counting open items of other projects. It is never computed when the registry holds only the current project.

### Away and notifications (3.3)

Activity is recorded on `prompt.submit`, `turn.start`, `command.run`, and on a press, answer or focus move in the pane. It is kept in memory (`lastActive`) and also shared: any session writes the time to store key `active` when the stored value is more than a minute old, so activity in one session counts for all of them (an owner busy in project X is not away from project Y). The owner is **away** when `now` minus the newer of the two times is at least `notifyAwayMinutes` (default 10; `0` means always away; a value that is not a number, or is negative, means 10).

When the routine refresh (every 5 seconds) finds an open item of kind `blocked` that was not open when the session started and has not been notified, and the owner is away: claim the id in store key `notified:${file}`, keyed by the list's absolute path so projects that share one list share one record (`{ [id]: { at, by, cancelled?, batch? } }`, newest 200 kept): if the id is there, do nothing (unless its entry was cancelled over 24 hours ago, an id reused for a new item: then it is replaced); else write `{ at, by: <this session's id> }`, read the entry back, and notify only if it still names this session. The store has no compare-and-set across processes, so this is best effort: two sessions racing in the same instant very rarely both notify, and the worst case is a duplicate notification, never a missed one. The notification:

- title: `Blocked in <project name>`
- text: the item's title cleaned and clipped to 120 characters, or, with `notifyIncludeTitle` off, `An item is blocked and waiting on you.`
- key: `blocked:<file>:<id>`
- more than 3 claimed in one pass: one notification `N items are blocked in <project>`, key `blocked:<file>:batch:<time>`, recorded as `batch` on each id's entry and cancelled once none of the batch is still waiting.
- with delegation partial or full, an item is held (not claimed) until the router has judged it for the owner: a stored owner verdict for its wording, or the item is in the backlog or owner-only. One the delegate answers is never notified.

When an item with a `notified` entry is seen answered, closed or removed by any session of the project, that session calls `$.ui.cancelNotify(key)` (the key is `blocked:<file>:<id>`, the same for every session) and marks the entry `cancelled`, once (best effort; the entry stays so the item is never notified twice). A session that starts later treats items already open as known and never notifies for them, and does not record them. A notify that throws is swallowed; the id stays recorded (no retry storm).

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
- **3.2** With two projects registered, `/attention all` in either lists both projects' open items with counts, the current project first. A project whose list is invalid shows `list unreadable` and does not affect the rest; one whose list does not exist is left out (the current project says `nothing waiting`). Nothing is written to any list file, no prompt is sent, and no model or process is run to draw it. At most 20 projects and 5 items each are read and drawn. The status line shows the other-projects count. The registry is bounded at 50 entries and validated on load. Verified by tests and by a live check with two scratch projects.
- **3.3** A `blocked` item added while the owner is away raises exactly one notification, even with two sessions on the project; none while the owner is active; none for other kinds; none for items already open at session start; the notification is taken back when the item is answered; the text is cleaned; `notifyBlocked` off silences it; a failing notify does not break the pass. Verified by tests (the notify calls are recorded) and, as far as the engine allows, by a live check.

## Settled from the builder check (Claude's calls)

- The once-per-item guarantee is best effort across processes (claim, read back, notify only if the claim is ours). The store has no atomic primitive.
- Activity is shared across sessions (a throttled `active` time in the store), so an owner busy in one project is not "away" in another.
- Items open when a session starts are never notified by that session, and are not recorded; a session that starts later does the same.
- Any session can cancel a notification; the key is deterministic.
- Typing into a pane field is not counted as activity; a focus move or press in the pane is.
- Activity counts only the owner's own origins: a prompt or command from `composer`, `bridge`, `slack-ping` or `auto-continuation`, and a main-loop turn only when such a prompt started it. A prompt from the mod itself (capture request, delegate answer), another plugin, a peer, a task notification or a `/loop` is not the owner at the keyboard; counting it would keep them "active" exactly while Claude works on without them.
- A deleted list file does not take notifications back until the next clean read: a failed read and a missing file look the same on the board. A failed first read does not set the items open at the start (a list that does not exist yet starts empty).
- `notifyAwayMinutes`: `0` means always away (useful for testing), an invalid or negative value means 10.
- Final review wave (owner's coordinator rulings, 2026-12-19): `list unreadable` is only for a list that exists; a project is registered only once its list exists. The notified record and the notification key are per absolute list file, not per root. With delegation on, a blocked item's notification waits for the router's owner verdict. More than 3 at once batch into one. A cancelled entry over 24 hours old no longer blocks its id. All of a session's notify state starts over at each session start.

## Left to the builder

The exact layout within the sketch above; how the view is wired to the pane within the existing view handling; the name of the shared cleaning helper if it has to be moved out of `hooks/opinion.ts`.

## Calls Claude made

- The all-projects view is read-only, and answering stays in each project's own session.
- Away means no activity for 10 minutes (an option), measured inside this session.
- Only `blocked` items notify; once per item; title included by default (an option turns it off).
- Registry limits: 50 projects, 90 days; view limits: 20 projects, 5 items each.
- The other-projects count is recomputed at most once a minute.
- Version 0.8.0.
