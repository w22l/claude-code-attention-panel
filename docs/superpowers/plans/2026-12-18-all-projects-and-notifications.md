# All Projects and Notifications Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/attention all` shows the open items of every project the mod has seen, and a new `blocked` item raises one native notification when the owner is away.

**Architecture:** A registry of projects in the shared store and a reader for other projects' list files (`hooks/projects.ts`); an all-projects view drawn like the log view (`hooks/projects.tsx`); last-activity tracking and a once-per-item notification step in the existing 5-second refresh (`hooks/register.tsx`).

**Tech Stack:** TypeScript/TSX hooks module on the Claude Code mod API, tests in `claude-code/testing` run by `claude plugin test`.

**Spec:** `docs/superpowers/specs/2026-12-18-all-projects-and-notifications-design.md`.

## Global Constraints

- No `$.prompt`, no list-file write, no `answer()` anywhere in this feature. Item text only goes to the pane and the owner's own notification channel, cleaned of control, format, line and paragraph separator characters (`/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu` → space, collapse, trim).
- Registry: store key `projects` = `{ [root]: { file, at } }`; `root` and `file` absolute, ≤ 500 characters each; `at` ISO time; written at session start and again only when the stored `at` is more than 1 hour old; at most 50 entries (oldest `at` dropped); entries not seen for 90 days dropped on write; every field validated on load; one serialised writer; id-keyed maps are `Map` or null-prototype objects.
- View: at most 20 projects read, at most 5 open items each (`+ N more`), title clipped to 60 characters; concurrent reads, each with its error caught (`list unreadable`); read only while the view is open, every 5 seconds; the current project first, then newest `at`. Read-only; the bottom line reads `To answer, use the session in that project.`
- Status line: ` · N in other projects` when N > 0; N recomputed at most once a minute; never computed when the registry holds only this project.
- Away: no activity, in this session or any other (store key `active`, an ISO time any session writes when the stored one is over a minute old), for `notifyAwayMinutes` (default 10; `0` = always away; invalid or negative = 10). Activity = `prompt.submit`, `turn.start`, `command.run`, and a press, answer or focus move in the pane.
- Notification: only for an open `blocked` item that was not open at session start and has no entry in store key `notified:${root}` (`{ [id]: { at, by, cancelled? } }`, newest 200 kept); the claim `{ at, by: sessionId }` is written there and read back BEFORE `$.ui.notify`, which is called only if the entry still names this session (best effort across processes); title `Blocked in <project name>`; text the item's cleaned title clipped to 120 characters, or `An item is blocked and waiting on you.` when `notifyIncludeTitle` is off; key `blocked:<root>:<id>`; `$.ui.cancelNotify(key)` by ANY session that sees an item with a `notified` entry answered, closed or removed, once (the entry is marked `cancelled` and stays); a throwing notify is swallowed.
- Options in `.claude-plugin/plugin.json` `userConfig`: `notifyBlocked` (boolean, true), `notifyAwayMinutes` (default 10), `notifyIncludeTitle` (boolean, true).
- All 314 existing tests keep passing. Version 0.8.0. Branch `phase3-all-projects`; no merge without the end-of-goal PR process.

## Review Focus

1. A project list that is huge, nested, or not JSON, or a registry entry pointing at a directory or a file that is not a list: the view shows `list unreadable` for it and the rest still draw. (Task 1 and 2)
2. Two sessions on one project, and a session restart: one notification per blocked item, not one per session or per restart. (Task 3)
3. An item that is `blocked` and already answered or closed before the next refresh: no notification. An item reworded or re-added with the same id: still one. (Task 3)
4. Hostile text in an item title, project folder name or path (escape sequences, bidi overrides, newlines): cleaned in the view and the notification. (Tasks 2 and 3)
5. A hand-edited registry (a `__proto__` root, a relative path, a non-string `at`, 10,000 entries): loaded safely and bounded. (Task 1)

---

### Task 1: The registry and the readers (`hooks/projects.ts`)

**Files:**
- Create: `hooks/projects.ts`
- Modify: `hooks/register.tsx`, `hooks/format.ts` (move `parse` and what it needs, and `ageOf`, so `projects.ts` can use them without importing `register.tsx`; no behaviour change)
- Test: `tests/projects.test.tsx` (direct calls with `tests/fake-engine.ts`)

**Interfaces:**
- Produces:
  ```ts
  export type ProjectEntry = { file: string; at: string }
  export type ViewItem = { kind: string; title: string; age?: string }
  export type ProjectView = { root: string; name: string; file: string; isCurrent: boolean; open: ViewItem[]; moreItems: number; error?: 'unreadable' }
  export const MAX_PROJECTS = 50, KEEP_DAYS = 90, REGISTER_MS = 3_600_000, VIEW_PROJECTS = 20, VIEW_ITEMS = 5
  export const cleanText: (text: string) => string
  export async function loadProjects($: EngineInterface): Promise<Map<string, ProjectEntry>>
  export async function registerProject($: EngineInterface, root: string, file: string): Promise<void>
  export async function readProjects($: EngineInterface, current: string): Promise<{ projects: ProjectView[]; moreProjects: number }>
  export async function countOthers($: EngineInterface, current: string): Promise<number>
  export async function takeNotified($: EngineInterface, root: string, id: string): Promise<boolean>   // claim, read back, true only if the stored claim names this session ($.session.id())
  export async function markCancelled($: EngineInterface, root: string, id: string): Promise<boolean> // true the first time only
  export async function noteActive($: EngineInterface): Promise<void>                                  // writes store key `active` when the stored time is over a minute old
  export async function lastActiveShared($: EngineInterface): Promise<number | undefined>
  export function awayMinutesOf(raw: unknown): number                                                   // invalid or negative → 10; 0 allowed
  export const isAway: (lastActive: number, now: number, minutes: number) => boolean
  ```
  `registerProject` writes only when the root's stored `at` is older than `REGISTER_MS`, absent, or its stored `file` differs. `readProjects` shows entries that share one `file` once (newest `at`) and treats as current the entry whose `root` or `file` equals the session's. `takeNotified` returns true exactly once per (root, id) across callers, by reading and writing inside one serialised turn. `readProjects` reads each registered project's `file` with `$.fs.read`, parses with the moved `parse`, and keeps only open (not done) items; names come from the last path segment of `root`, cleaned.

- [ ] **Step 1: Write the failing tests** `tests/projects.test.tsx`: `'a project is registered once an hour at most'`; `'the registry keeps 50 projects and drops the oldest'`; `'entries unseen for 90 days are dropped on write'`; `'a hand-edited registry loads safely'` (Review Focus 5: `__proto__` root, relative file, non-string `at`, 10,000 entries); `'two projects are read, the current one first, then newest'`; `'an unreadable, invalid or non-list file shows list unreadable and the others still draw'` (Review Focus 1); `'at most 20 projects and 5 items each are drawn, with the counts of the rest'`; `'done items are not counted'`; `'hostile titles and folder names are cleaned'` (Review Focus 4); `'takeNotified is true once per id for two callers sharing a store'` (two fake engines with different session ids, serial and interleaved), and `'markCancelled is true once'`; `'noteActive writes at most once a minute'`; `'awayMinutesOf'` (0, 10, -3, 'x', 2.5); `'countOthers counts open items of other projects only'`; `'isAway'` boundary cases.
- [ ] **Step 2:** `claude plugin test .` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `hooks/projects.ts`; move `parse`, `ageOf` (and the helpers they need) into `hooks/format.ts` and import them back in `register.tsx`.
- [ ] **Step 4:** `claude plugin test .`, `claude plugin validate .`, `npx -p typescript tsc -p .` — Expected: all 314 existing tests and the new ones PASS; validate clean; tsc exit 0.
- [ ] **Step 5: Commit** `feat: the project registry and readers`.

### Task 2: The all-projects view, registration and the status count

**Files:**
- Create: `hooks/projects.tsx` (the view's atom and drawing, in the manner of `hooks/setup.tsx`'s log view)
- Modify: `hooks/register.tsx` (the `all` verb, registering, the status count, `closeViews`), `hooks/setup.tsx` only if `closeViews` lives there, `types/index.d.ts`
- Test: `tests/projects-view.test.tsx` (through the mod world, `tests/world.ts`; see `tests/delegation-pane.test.tsx`)

**Interfaces:**
- Consumes: Task 1's exports.
- Produces: `/attention all` (reply text `All projects opened in the attention pane.`); the usage line for an unknown verb lists `/attention all`; `statusOf` gains the other-projects count; the view closes with its `Close` button (key `close-all`) and with the other views.

- [ ] **Step 1: Write the failing tests:** `'the session registers its project at start'`; `'/attention all lists every registered project with counts, the current one first'`; `'a project with an unreadable list shows list unreadable'`; `'the view is read-only: no list file is written, no prompt is sent, no model or process runs'`; `'the view refreshes every 5 seconds while open and not otherwise'` (count the fake reads); `'the status line shows N in other projects, recomputed at most once a minute'`; `'no count is computed with only this project registered'`; `'the Close button and /attention close the view'`; `'mobile draws the view without Input'`; `'the bottom line names the way to answer'`.
- [ ] **Step 2:** run — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** full suite, validate, tsc — Expected: PASS.
- [ ] **Step 5: Commit** `feat: /attention all, one pane for all projects`.

### Task 3: Away tracking and blocked notifications

**Files:**
- Modify: `hooks/register.tsx` (activity tracking, the notification step in the refresh, cancelling), `.claude-plugin/plugin.json` (three options), `hooks/projects.ts` if a helper is needed
- Test: `tests/notify.test.tsx` (through the mod world; record `ui.notify` and `ui.cancelNotify` calls — extend `tests/world.ts` with handlers that record them, keeping existing uses working)

**Interfaces:**
- Consumes: `isAway`, `takeNotified`, `cleanText`, `registerProject` (Task 1).
- Produces: the behaviour in Global Constraints; exported `notifyText(project: string, title: string, includeTitle: boolean): { title: string; text: string }` in `hooks/projects.ts` for direct tests.

- [ ] **Step 1: Write the failing tests:** `'a blocked item added while away raises one notification with the project name and the cleaned title'`; `'none while the owner is active'` (a prompt, a command, a pane press and a focus move each reset the clock); `'none for decision, sign-off or review items'`; `'none for items already open at session start'`; `'one notification with two sessions on the project'` (Review Focus 2: two mod instances sharing a store, or a pre-recorded `notified` entry); `'activity in another session keeps this one from notifying'` (the shared `active` time); `'any session cancels an answered item's notification, once'`; `'one notification across a restart'`; `'an item answered before the next refresh gets none'` (Review Focus 3); `'answering cancels the notification by its key'`; `'notifyBlocked off silences it'`; `'notifyIncludeTitle off sends the fixed text'`; `'the id is recorded before notify, and a throwing notify does not break the pass'`; `'hostile titles are cleaned and clipped to 120'` (Review Focus 4); `'no prompt, no list write'`.
- [ ] **Step 2:** run — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** full suite, validate, tsc — Expected: PASS.
- [ ] **Step 5: Commit** `feat: notify when a blocked item waits and you are away`.

### Task 4: Docs, version, live check

**Files:** `README.md` (a section "All projects" and one "Notifications"; update "What the mod touches": the registry key, the other projects' list files it reads, notifications raised, `notified:` record), `CHANGELOG.md` (0.8.0, test count from the final run), `.claude-plugin/plugin.json` (version 0.8.0, description).

- [ ] **Step 1:** Write the docs in the README's voice (plain, short, second person), checking every statement against the code.
- [ ] **Step 2:** `claude plugin validate .`, `npx -p typescript tsc -p .`, `claude plugin test .` — Expected: all pass.
- [ ] **Step 3: Commit** `0.8.0: all projects and notifications`.

### Final: review and live check

- [ ] Whole-branch review by a fresh reviewer, with this plan's Review Focus.
- [ ] Live check in cmux test sessions: two scratch projects, `/attention all` in each lists both; add a `blocked` item to one while its session sits idle past a short `notifyAwayMinutes` and watch for the notification through the engine's channel as far as it can be seen; answer it and see it taken back.
