# Reminders for items that wait too long, and a daily digest (0.9.0)

Date: 2026-12-18. Status: approved by the owner's goal of 2026-12-18 ("finish the outstanding tasks and meeting the success factors"); the calls below are Claude's, and are listed at the end. This is phase 4 of the delegation project (tracker rows 4.1 to 4.3). It builds on phase 3 (0.8.0): the project registry, the away clock and the notification helpers.

## Intent

An item that has waited for days is easy to forget, especially when the owner is away. Two aids: a reminder for items that have waited too long, and a once-a-day summary of what was asked, who answered it, and what was overturned, so the owner can see what happened without reading every pane.

## Goals

- Items that have waited a number of days show it in the pane, and a header line counts them.
- An owner who is away gets one reminder notification per project per day while stale items remain, and it is taken back when none remain.
- `/attention digest` shows, for the last 24 hours and for every registered project, what was asked, who answered it (the owner, a delegate persona, or a standing rule), what was overturned, and how the delegate fared.
- Once a day, after a set hour, the owner is told the digest is ready: a toast when active, a native notification when away.
- Everything is read-only or advisory: no answer is written, no list file is written, nothing is sent to Claude.

## Non-goals

- Answering from the digest or the reminder; reminders for items of projects with no session running; an email or other channel of the mod's own; digest history older than 24 hours; editing the schedule from a UI (options only); a digest of second-opinion text.

## Anti-goals

- A flood: at most one reminder per project per day, and one digest notification per project per day.
- A prompt to Claude from any part of this phase, or a write outside the mod's store.
- A digest that reveals more than the pane already shows the owner: titles are cleaned and clipped; delegate reasoning is not included.

## Constraints

- The engine API and hooks-module rules of phases 1 to 3: `$.ui.notify` and `$.ui.cancelNotify`, the shared store (4 MiB for the whole plugin), `$` passed only straight into a named function, id-keyed maps as `Map` or null-prototype objects, all drawn or sent text cleaned (`cleanText`).
- Item ages are known only to the day: Claude's tool writes `since` as a date (`2026-12-13`), and `respondedAt` is a full time. A date is read as the start of that day, local time.
- All existing tests keep passing. Version 0.9.0.

## Approaches considered

- **A. Compute from what is already stored (chosen).** The list files hold `since`, `done`, `response`, `answeredBy`, `respondedAt`; the decision log in the store (`log:${root}`) holds delegate outcomes and overturns. The digest is a read of these, with no new bookkeeping.
- B. A new event record written whenever anything happens. More exact, but it duplicates the log and the list, and misses everything before it was installed.
- C. Ask a model to write the digest. A cost and a privacy question for no gain: the facts are countable.

## Design

### Stale items (4.2)

An open item is **stale** when its age is at least `staleDays` (option; default 2) whole days, counted by the same arithmetic as the age the pane already draws (`ageOf` in `hooks/format.ts`), so the marker, the header count and the reminder always agree. An item with no readable `since` is never stale.

- Pane: the age shown on an item already reads `today`, `2d`; a stale item's age is drawn with a leading `⚠ `. A dim line above the list, `N waiting <staleDays> days or more` (`day` when `staleDays` is 1; `since` is a UTC date and the count is whole UTC days, so an item counts from exactly `staleDays`), shows when N > 0. Plain text, no colour rule.
- Reminder: on the routine refresh, when the owner is **away** (phase 3) and the project has at least one stale open item and no reminder has been raised for it today, raise `$.ui.notify` with title `Waiting on you in <project>` and text `<N> items have waited <staleDays> days or more: <first stale title, cleaned, clipped to 80>` (singular for one: `1 item has waited 1 day or more`). The claim is recorded first in store key `nudged:<list file>` (keyed by the list's absolute path, as phase 3's `notified:` is; `{ day, by, cancelled? }`, `day` the local calendar date `YYYY-MM-DD`), read back, and only if it still names this session does the session notify (best effort across processes, as in phase 3). At most one per list file per local day, and not before `digestHour` local time. The notification key is `stale:<list file>`, cleaned and clipped. A claim dated after today is no claim. When no stale items remain and the entry is not `cancelled`, any session that sees it calls `cancelNotify` for that key and marks the entry `cancelled`, once.
- Options: `nudgeStale` (boolean, default true), `staleDays` (default 2; invalid or below 1 means 2).
- An item that is answered but not yet closed is excluded from the marker, the header count and the reminder: it waits on Claude, not on you.
- Phase 3's `notifyIncludeTitle` applies: when it is off, the reminder text is only `<N> items have waited <staleDays> days or more`, with no item title.

### The digest (4.3)

`/attention digest` opens the pane in a "Digest" view (the same way `/attention all` opens its view). For the projects the all-projects view shows (the phase 3 registry and its presentation rules: this project first, even before it is registered; another project whose list file does not exist is left out; at most 20), over the last 24 hours (now minus 24 h):

```
Daily digest · Fri 18 Dec
claude-code-attention-panel
  Asked (3):      Which database for the cache? · Rotate the production key · …
  Answered (2):   by you 1 · by delegate generalist 1 · by a rule 0
  Overturned (1): Name the CSV row helper
  Delegate: 4 runs · 1 escalated · 0 failed · 1 timed out · 2 comments asked for
  Waiting longest: Approve the release notes · 4d
```

- **Asked**: open or closed items whose `since` date is yesterday or today (a date-only `since` makes this a day-level cut). **Answered**: items whose `respondedAt` is within 24 hours; the answerer is `you` when `answeredBy` is absent, `delegate <persona>` for `delegate:<persona>`, `a rule` for `rule`. **Overturned**: entries of the project's decision log (store key `log:${root}`) with `overturned` and `overturnedAt` (the time of the overturn; `markOverturned` now stores it; an older entry without it falls back to `at`) within 24 hours, by title. **Delegate**: counts of log entries within 24 hours by outcome (runs = routes `delegate` with an outcome), and `comments asked for` = entries of route `opinion`. **Waiting longest**: the oldest open item and its age.
- A section with nothing says `none`. Titles are cleaned and clipped to 60; each list shows at most 5 titles then `+ N more`. A project with nothing at all in the window is shown as `quiet` on one line.
- The reads are the same bounded reads as the all-projects view (ranged, 3-second timeout, `list unreadable` on failure); the logs come from the store, no process or model runs.
- (Integration with the final phase 3, 0.9.0.) A list that does not exist is not unreadable: another project with no list is left out (its log activity is then not shown), and this project with no list yet holds nothing, its log still counting (`quiet` when the log is quiet too). `list unreadable` is for a list that exists and cannot be read.
- Read-only. Bottom line: `Nothing here is sent to Claude.`

### Once a day (4.3)

Option `digestDaily` (boolean, default true) and `digestHour` (0 to 23, default 9, local time). On the routine refresh, when the local time is at or after `digestHour`, this session has not delivered today's digest for its project (store key `digest:<list file>` = `{ day, by }`, claimed and read back as above), and the window holds any activity for the project (an item asked or answered, an overturn, or a delegate run), the session delivers: a toast `Daily digest ready: /attention digest` when the owner is active in this session (its own activity within `notifyAwayMinutes`; active only in another session: nothing sent, nothing claimed), or `$.ui.notify` (title `Daily digest · <project>`, text `<asked> asked, <answered> answered (<by delegates> by delegates), <overturned> overturned`) when away. Quiet days deliver nothing.

### Safety

- No `$.prompt`, no list-file write, no `answer()`. Text only from list titles, persona names and project names, cleaned.
- New store keys: `nudged:<list file>`, `digest:<list file>`; each holds a day and a session id; bounded (one entry per list file). Like phase 3's `notified:<list file>` they are not swept by `forgetStale`.
- Bounded work: 20 projects, 5 titles per section, one read per project at most every 5 seconds while the view is open.

### Files

- `hooks/digest.ts` (new): the window arithmetic, `staleOf`, the digest data from list items and log entries, the claims for reminders and digests.
- `hooks/digest.tsx` (new, or part of `projects.tsx`): the view and its atom.
- `hooks/register.tsx`: the `digest` verb, the stale marker and header line, the reminder and daily steps in the refresh, options.
- `.claude-plugin/plugin.json`: four options (`nudgeStale`, `staleDays`, `digestDaily`, `digestHour`); version 0.9.0. `types/index.d.ts`. README, CHANGELOG.

## Success factors (the tracker rows are done when these hold)

- **4.1** This design is committed and a builder check has read it.
- **4.2** A project with a stale open item, and the owner away, gets exactly one reminder per local day, even with two sessions on the project; none while the owner is active, none when nothing is stale, none for an item with no `since`; it is taken back when no stale item remains; `nudgeStale` off silences it; stale items are marked in the pane and counted in a header line; no prompt, no list write; a failing notify does not break the pass.
- **4.3** `/attention digest` lists asked, answered (by you, a delegate persona or a rule), overturned and delegate counts for the last 24 hours, for every registered project (current first, at most 20), with unreadable lists shown as such and no writes, prompts, processes or model runs; the daily delivery happens once per project per day after `digestHour`, only when there was activity, as a toast when active and a native notification when away; `digestDaily` off silences it; every window edge (an `at` exactly 24 h old, a day boundary, a date-only `since`) is tested.

## Settled from the builder check (Claude's calls)

- Answered and closed items stay in the list file (the mod never prunes it), so Asked and Answered read them; a bounded reader returns all items (at most 500 per list) next to the open-only one used by the all-projects view.
- Staleness and the pane's age use the same day arithmetic (`ageOf`). The once-a-day claims (`nudged:`, `digest:`) and `digestHour` use the local calendar date and local time. A date-only `since` is compared as a date string for the digest's Asked cut.
- One digest claim per project per local day, whatever the channel: a toast at the keyboard, or a native notification when away; an owner who leaves later that day gets nothing more. A claim whose delivery throws stays claimed (no retry storm).
- Each session delivers for its own project only; a project with no session running gets no delivery (its digest is still in `/attention digest`).
- The delivery check runs at most every 10 minutes once `digestHour` is reached and today's claim is not made: it reads the list (3-second bound) and the log first, and claims and delivers only if the window holds activity. An unreadable list still counts log-only activity (overturns, delegate runs).
- `digest` is a view like `all`: the same mechanism, mutually exclusive with the other views.
- The phase 3 away and notify helpers are used as built in `hooks/notify.ts` (read their real signatures when building the steps that need them).

## Left to the builder

The exact layout within the sketch; the date formatting; where the view's atom lives; how `staleDays` etc. are parsed (the phase 3 option helper).

## Calls Claude made

- Staleness is measured in whole days because `since` is a date; default 2 days.
- Reminders and the daily digest notify only when the owner is away (a toast otherwise for the digest; nothing otherwise for a reminder, since the pane already marks stale items).
- One reminder per project per day; one digest per project per day; quiet days send nothing.
- The digest covers every registered project, reads each list again and the logs from the store, and shows no delegate reasoning.
- The digest's "asked" count is by date, so it can include items asked earlier on the previous day than 24 hours ago.
- Version 0.9.0.
