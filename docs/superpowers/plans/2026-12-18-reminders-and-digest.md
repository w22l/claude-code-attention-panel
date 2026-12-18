# Reminders and Daily Digest Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stale open items are marked in the pane and reminded about when the owner is away, and `/attention digest` plus a once-a-day delivery summarise what was asked, answered and overturned.

**Architecture:** A data module (`hooks/digest.ts`) holds the day arithmetic, staleness, the bounded read of all items, the digest data from lists and the decision log, and the once-a-day claims. Two later tasks wire it in: the stale marker and reminder step in the refresh (`register.tsx`, using phase 3's away and notify helpers), and the digest view with its daily delivery.

**Tech Stack:** TypeScript/TSX hooks module on the Claude Code mod API, tests in `claude-code/testing` run by `claude plugin test`.

**Spec:** `docs/superpowers/specs/2026-12-18-reminders-and-digest-design.md`.

## Global Constraints

- No `$.prompt`, no list-file write, no `answer()`. Drawn or sent text is cleaned with `cleanText` (hooks/projects.ts) and clipped (titles 60 in the digest, 80 in the reminder).
- Stale: an open item whose age in whole days, by the same arithmetic as `ageOf` (hooks/format.ts), is at least `staleDays` (default 2; invalid or below 1 → 2); an item with no readable `since` is never stale. The age text of a stale item is drawn with a leading `⚠ `; a dim header line `N waiting more than <staleDays> days` (`day` for 1) shows when N > 0; an item answered but not yet closed is excluded from the marker, the count and the reminder.
- Reminder: only when the owner is away (phase 3); title `Waiting on you in <project>`; text `<N> items have waited more than <staleDays> days: <first stale title, cleaned, clipped to 80>` (singular for one item or one day); key `stale:<root>`; at most one per project per local day, claimed in store key `nudged:${root}` = `{ day, by, cancelled? }` (`day` = local `YYYY-MM-DD`), written and read back BEFORE notify, notify only if the entry still names this session; when no stale item remains and the entry is not `cancelled`, call `cancelNotify` for the key and mark `cancelled`, once; options `nudgeStale` (boolean, default true), `staleDays`.
- Digest (last 24 hours, every registered project, this project first, at most 20; 5 titles per section then `+ N more`): Asked (items whose `since` date string is yesterday's or today's local date), Answered (items with `respondedAt` within 24 h, by `you` when `answeredBy` is absent, `delegate <persona>` for `delegate:<persona>`, `a rule` for `rule`), Overturned (log entries with `overturned` whose `overturnedAt`, else `at`, is within 24 h), Delegate (log entries within 24 h by outcome: runs, escalated, failed, timed out; `comments asked for` = route `opinion` entries), Waiting longest (the oldest open item and its age). Empty section: `none`; a project with nothing in the window: `quiet`. Lists are read with the phase 3 bounded read (ranged, 3-second timeout, `list unreadable`); the logs come from the store; no process or model runs. Bottom line `Nothing here is sent to Claude.`
- Daily: option `digestDaily` (boolean, true) and `digestHour` (0–23, default 9; invalid → 9), local time. Once the hour is reached and today's claim (`digest:${root}` = `{ day, by }`) is not made, at most every 10 minutes: read the window's data for this project; if it holds any activity (an item asked or answered, an overturn, a delegate run; log-only activity counts when the list is unreadable), claim and read back, then deliver: a toast `Daily digest ready: /attention digest` when the owner is active, or `$.ui.notify` titled `Daily digest · <project>` with `<asked> asked, <answered> answered (<n> by delegates), <overturned> overturned` when away. Quiet days send nothing. A claim whose delivery throws stays claimed.
- `markOverturned` (hooks/log.ts) also stores `overturnedAt` (ISO time); `forgetStale` also removes `nudged:` and `digest:` keys of stale projects.
- Bounded: 20 projects, 500 items per list, 5 titles per section.
- All existing tests keep passing. Version 0.9.0. Branch `phase4-digest`; phase 3 helpers (`hooks/notify.ts`, the `/attention all` view mechanism) are used as built.

## Review Focus

1. Window edges: an `at` exactly 24 hours old, midnight crossings, a date-only `since` in another time zone's "today", a `respondedAt` in the future. (Task 1)
2. Two sessions on one project: one reminder and one digest per local day, not one per session; a restart does not repeat. (Tasks 2 and 3)
3. A reminder for an item answered a moment ago; a digest of a project whose list is unreadable or missing; a log with thousands of entries. (Tasks 1, 2 and 3)
4. Hostile titles, persona names and folder names in the digest and the reminder. (Tasks 1 to 3)
5. The owner is active all day: no reminder, a toast for the digest only; the owner away all day: one of each. (Tasks 2 and 3)

---

### Task 1: The data module (`hooks/digest.ts`)

**Files:**
- Create: `hooks/digest.ts`
- Modify: `hooks/log.ts` (`markOverturned` stores `overturnedAt`; `forgetStale` also removes `nudged:`/`digest:`), `types/index.d.ts` (`LogEntry.overturnedAt?: string`)
- Test: `tests/digest.test.tsx` (direct calls with `tests/fake-engine.ts`)

**Interfaces:**
- Produces:
  ```ts
  export const STALE_DAYS_DEFAULT = 2, DIGEST_HOUR_DEFAULT = 9, MAX_LIST_ITEMS = 500, DELIVER_EVERY_MS = 600_000
  export const staleDaysOf: (raw: unknown) => number          // invalid or < 1 → 2
  export const digestHourOf: (raw: unknown) => number         // integer 0–23, else 9
  export const localDay: (now: number) => string             // 'YYYY-MM-DD', local time
  export function isStale(item: ActionItem, now: number, staleDays: number): boolean
  export function staleItems(items: ActionItem[], now: number, staleDays: number): ActionItem[]   // open only, oldest first
  export type DigestProject = { root: string; display: { name: string; path: string }; isCurrent: boolean; error?: 'unreadable'; asked: string[]; answered: { title: string; by: string }[]; overturned: string[]; delegate: { runs: number; escalated: number; failed: number; timedOut: number; comments: number }; waitingLongest?: { title: string; age: string }; moreAsked: number; moreAnswered: number; moreOverturned: number; isQuiet: boolean }
  export async function buildDigest($: EngineInterface, current: string, now: number): Promise<{ projects: DigestProject[]; moreProjects: number }>
  export async function activityFor($: EngineInterface, root: string, file: string, now: number): Promise<{ asked: number; answered: number; byDelegates: number; overturned: number; runs: number; listReadable: boolean }>
  export async function claimDay($: EngineInterface, key: 'nudged' | 'digest', root: string, day: string): Promise<boolean>   // claim, read back, true only if the stored entry names this session
  export async function markNudgeCancelled($: EngineInterface, root: string): Promise<boolean>        // true once
  ```
  `buildDigest` and `activityFor` read each list with a bounded reader that returns ALL items (at most `MAX_LIST_ITEMS`; add it beside the open-only reader in hooks/projects.ts without changing that one) and each project's log with `readLog`.

- [ ] **Step 1: Write the failing tests** `tests/digest.test.tsx`: stale arithmetic agrees with `ageOf` for `since` of today, yesterday, 2 and 3 days ago, a date-only and a full ISO value, a missing and an unparseable value (Review Focus 1); `'staleItems is open only, oldest first'`; `'staleDaysOf and digestHourOf reject junk'`; `'localDay crosses midnight and a time-zone offset correctly'`; `'asked: since yesterday or today by date string'`; `'answered by you, a delegate persona and a rule within 24 hours, exactly 24 h old in or out as specified, future respondedAt excluded'`; `'overturned uses overturnedAt, falls back to at'`; `'delegate counts by outcome and comments asked for'`; `'at most 5 titles per section with the +N counts'`; `'a quiet project is quiet; an unreadable list shows unreadable but still counts log activity'` (Review Focus 3); `'a log with thousands of entries is read once and bounded'`; `'hostile titles and persona names are cleaned'` (Review Focus 4); `'the current project first, at most 20 projects'`; `'claimDay is true once per day for two sessions sharing a store and false the next call'` (Review Focus 2) and `'markNudgeCancelled is true once'`; `'markOverturned stores overturnedAt'`; `'forgetStale removes nudged: and digest: keys of stale projects only'`; `'no prompt, no list write'`.
- [ ] **Step 2:** `claude plugin test .` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `claude plugin test .`, `claude plugin validate .`, `npx -p typescript tsc -p .` — Expected: all existing and new tests PASS.
- [ ] **Step 5: Commit** `feat: the digest and staleness data module`.

### Task 2: Stale marker and reminders

**Files:** Modify `hooks/register.tsx` (the age drawing, the header line, the reminder step in the refresh, options), `.claude-plugin/plugin.json` (`nudgeStale`, `staleDays`); Test `tests/stale.test.tsx` (through the mod world).

**Interfaces:** Consumes Task 1 and phase 3's `hooks/notify.ts` (away check, notify wrapper). Produces: the behaviour in Global Constraints.

- [ ] **Step 1: Write the failing tests:** `'a stale item's age is drawn with ⚠ and the header counts them'`; `'a fresh item and an item with no since are not marked'`; `'away with a stale item: exactly one reminder, with the project name, count and first stale title'`; `'not while active'`; `'once per local day: not again at the next refresh, again the next day'`; `'two sessions on the project: one reminder'` (Review Focus 2); `'an item answered a moment ago gets no reminder'` (Review Focus 3); `'when nothing is stale any more the reminder is taken back, once'`; `'nudgeStale off silences it'`; `'a throwing notify does not break the pass'`; `'hostile titles are cleaned and clipped to 80'`; `'no prompt, no list write'`.
- [ ] **Step 2–5:** run FAIL; implement; run PASS (full suite, validate, tsc); **Commit** `feat: mark stale items and remind when away`.

### Task 3: The digest view and the daily delivery

**Files:** Create `hooks/digest.tsx` (the view and its atom, built the way the all-projects view of phase 3 is); Modify `hooks/register.tsx` (the `digest` verb, the delivery step), `.claude-plugin/plugin.json` (`digestDaily`, `digestHour`); Test `tests/digest-view.test.tsx` (through the mod world).

**Interfaces:** Consumes Task 1's `buildDigest`, `activityFor`, `claimDay`, phase 3's view mechanism and notify helpers. Produces `/attention digest` (reply `Digest opened in the attention pane.`; the usage line lists it; mutually exclusive with the other views; `Close` key `close-digest`), and the daily delivery of Global Constraints. A project whose list cannot be read carries both `error: 'unreadable'` and, with no log activity, `isQuiet: true`: the view draws `list unreadable` in preference to `quiet` (it may still draw the log sections it has).

**Waiting longest** uses the same predicate as the stale marker (Task 2's `waitingStale` in `hooks/stale.ts`): an item that is answered but not yet closed waits on Claude, not on the owner, and is not counted as waiting.

- [ ] **Step 1: Write the failing tests:** `'the view shows asked, answered by you / delegate / rule, overturned, delegate counts and waiting longest for every registered project, the current first'`; `'a quiet project is one line; an unreadable list says so, unreadable drawn rather than quiet'`; `'read-only: no list write, no prompt, no process, no model'`; `'the view re-reads every 5 seconds while open, not otherwise'`; `'the bottom line reads Nothing here is sent to Claude.'`; `'mobile draws it'`; `'before digestHour nothing is delivered'`; `'after it, with activity and the owner active: one toast, no notification'`; `'away: one native notification with the counts'` (Review Focus 5); `'no activity: nothing and the day is not claimed'`; `'once per day with two sessions and across a restart'` (Review Focus 2); `'the check runs at most every 10 minutes'`; `'digestDaily off silences it'`; `'a throwing notify leaves the day claimed and breaks nothing'`; `'hostile text is cleaned'`.
- [ ] **Step 2–5:** run FAIL; implement; run PASS; **Commit** `feat: /attention digest and the daily digest`.

### Task 4: Docs, version, live check

**Files:** `README.md` ("Reminders" and "Daily digest" sections; "What the mod touches": `nudged:` and `digest:` keys, the notifications raised, the list files and logs it reads), `CHANGELOG.md` (0.9.0, test count from the final run), `.claude-plugin/plugin.json` (0.9.0, description).

- [ ] **Step 1:** Write the docs in the README's voice, checking every statement against the code. **Step 2:** validate, tsc, test — all pass. **Step 3: Commit** `0.9.0: reminders and a daily digest`.

### Final: review and live check

- [ ] Whole-branch review with this plan's Review Focus.
- [ ] Live check in cmux test sessions: scratch projects with an old open item (`since` several days back) and a few answered items; `/attention digest` lists them correctly; with `digestHour` set to the current hour and `notifyAwayMinutes` 0, the daily delivery fires once and not again; a stale item gets its `⚠` age and, with the away time at 0, a single reminder.
