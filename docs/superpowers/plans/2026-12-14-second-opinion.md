# Second Opinion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A **Second opinion** button on each open item makes the active persona comment (a leaning and reasons) under the item, without ever answering it or telling Claude.

**Architecture:** Split the delegate runner's common part into `runAgent`, add an opinion instruction, parser and per-project store (`hooks/opinion.ts`), a second FIFO queue drained by the existing pump after delegate jobs (`hooks/route.ts`), and a button plus dim text in the pane (`hooks/register.tsx`).

**Tech Stack:** TypeScript/TSX hooks module on the Claude Code mod API, tests in `claude-code/testing` run by `claude plugin test`.

**Spec:** `docs/superpowers/specs/2026-12-14-second-opinion-design.md` (approved 2026-12-14).

## Global Constraints

- Button key `opinion:<id>`; label `Second opinion`, and `Ask again` once a comment exists. No hotkey.
- Shown on every open, unanswered item (judged or not, any kind, mobile too); works with delegation off.
- Dim lines, exactly: `Second opinion from <persona>: waiting…`, `Second opinion from <persona>: thinking…`, `Second opinion from <persona> (<age>): <leaning>. <reasons>`. Drawn as a plain dim `Text` (never through `partsOf`/`line()`).
- Toasts, exactly: `Too many second opinions waiting.`, `Second opinion failed: <short reason>`, `opencode was not found.`
- Limits: `leaning` ≤ 120 chars, `reasons` ≤ 600, both non-empty; at most 100 stored opinions per project (oldest dropped); at most 5 requests waiting; one request per item at a time; one opencode at a time per session, delegate jobs first, a running opinion is never cancelled.
- The opinion instruction, exactly: `Give your leaning on the question in item.json as the persona in persona.md. Use only what those two files say. Do not answer it for the owner; say which way you lean and why. Reply with one line of JSON and nothing else: {"leaning": "...", "reasons": "..."}. Keep leaning to a few words and reasons to three sentences.`
- A comment is shown, and a queued request runs, only while the item is open, unanswered, and both `fingerprint(item)` (hooks/gate.ts) and the pane's `shownOf(item)` still equal the stored `fp` and `seen`.
- No prompt to Claude from any part of this feature; nothing written to the list file; `answer()` never called; no `response` written.
- The persona is read when the button is pressed and fixed in the request; at run time a deleted persona falls back to `generalist`, then the first persona, and the comment and log name the persona actually used.
- Opinion runs never count against the delegate budget, never count as failures, never pause delegation. Log entries use route `opinion` and take no part in overturn marking.
- Runner guarantees stay: run files re-read after the run (a change voids the result), inline run config, time limit from settings, control characters stripped before display.
- Version 0.7.0. All 255 existing tests keep passing. Work on branch `second-opinion`; no push or merge without the owner.

## Review Focus

1. The item is answered while its opinion is running or queued: nothing is stored or shown, nothing is written to the item. (Task 3)
2. The item is reworded, including only its recommended options, while a request waits: the request is dropped, no model runs. (Task 3)
3. Model output with escape sequences, control characters or backtick spans: shown as plain dim text, never coloured as a command. (Tasks 2 and 4)
4. A delegate job queued while an opinion runs waits for it; with both queued the delegate goes first. (Task 3)
5. An item id containing `:` or a duplicate id: the button and the keyboard focus attribution stay correct, a double press does nothing. (Task 4)

---

### Task 1: Split `runAgent` out of `runDelegate`

**Files:**
- Modify: `hooks/delegate.ts`
- Test: `tests/delegate.test.tsx`

**Interfaces:**
- Produces:
  ```ts
  export type AgentRun =
    | { kind: 'done'; output: string; durationMs: number }
    | { kind: 'failed' | 'timeout' | 'invalid'; why: string; durationMs: number; isOpencodeMissing?: boolean }
  export async function runAgent($: EngineInterface, input: Input & { instruction: string }): Promise<AgentRun>
  ```
  `Input` is the existing `{ item, persona, timeLimitSec }`. `runAgent` does everything `runDelegate` does up to and including the integrity re-check, passing `input.instruction` to opencode in place of `INSTRUCTION`, and returns the process's stdout as `output`; it never rejects. `runDelegate` becomes `runAgent` with `INSTRUCTION` plus `checkAnswer`, returning exactly the `RunResult` it returns today.

- [ ] **Step 1: Write the failing test** `'runAgent hands back the output and uses the instruction it is given'` in tests/delegate.test.tsx: spawn yields `{"x":1}`; `runAgent` with instruction `HELLO` → `{ kind: 'done', output: contains '{"x":1}' }`, and the spawn argv's last element is `HELLO`.
- [ ] **Step 2:** `claude plugin test .` — Expected: FAIL (`runAgent` not exported).
- [ ] **Step 3: Implement** the split in `hooks/delegate.ts`; the inner `delegate(...)` helper takes the instruction as a parameter.
- [ ] **Step 4:** `claude plugin test .`, `claude plugin validate .`, `npx -p typescript tsc -p .` — Expected: all 255 existing tests and the new one PASS, validate clean, tsc exit 0.
- [ ] **Step 5: Commit** `refactor: runAgent, the part of the delegate runner both runs share`.

### Task 2: The opinion's parser and store

**Files:**
- Create: `hooks/opinion.ts`
- Modify: `types/index.d.ts` (`Opinion`, `OpinionView`, `DelegationView.opinions?`, `LogEntry.route` gains `'opinion'`), `hooks/log.ts` (`forgetStale` also removes `opinions:` keys)
- Test: `tests/opinion.test.tsx` (direct calls with `tests/fake-engine.ts`)

**Interfaces:**
- Produces, in `types/index.d.ts`:
  ```ts
  export type Opinion = { fp: string; seen: string; persona: string; leaning: string; reasons: string; at: string }
  export type OpinionView = { state: 'waiting' | 'thinking' | 'done'; persona: string; text?: string; at?: string }
  ```
  `DelegationView` gains `opinions?: Record<string, OpinionView>` (item id → view).
- Produces, in `hooks/opinion.ts`:
  ```ts
  export const OPINION_INSTRUCTION: string          // Global Constraints, verbatim
  export const MAX_OPINIONS = 100
  export type Parsed = { ok: true; leaning: string; reasons: string } | { ok: false; why: string }
  export function parseOpinion(output: string): Parsed
  export async function loadOpinions($: EngineInterface, root: string): Promise<Record<string, Opinion>>   // key `opinions:${root}`; junk entries dropped
  export async function editOpinions($: EngineInterface, root: string, edit: (all: Record<string, Opinion>) => void): Promise<void>
  ```
  `parseOpinion`: the last output line that parses to an object with string `leaning` and `reasons` wins; both are cleaned (every control character, newlines included, becomes a space, then collapsed and trimmed); empty or over-limit → `{ ok: false, why }`. `editOpinions` is serialised (one turn at a time, read fresh inside the turn, like `editVerdicts` in hooks/route.ts) and keeps the newest `MAX_OPINIONS` by `at`.

- [ ] **Step 1: Write the failing tests:** `'the last JSON line with both fields wins'`; `'control characters and escape sequences are removed'` (input holds `\u001b]52;c;x\u0007`, a newline and a backtick span; the backtick span survives as text); `'over-long or empty fields are refused'` (121-char leaning, 601-char reasons, empty each); `'not JSON gives not ok'`; `'the store keeps the newest hundred'` (105 saved, the 5 oldest gone); `'a hand-edited store with junk entries loads what is valid'`; `'two edits at once both land'`; `'the stale-project sweep removes opinions: keys'`.
- [ ] **Step 2:** `claude plugin test .` — Expected: FAIL.
- [ ] **Step 3: Implement** `hooks/opinion.ts`, the types, and the `forgetStale` prefix.
- [ ] **Step 4:** full suite, validate, tsc — Expected: PASS.
- [ ] **Step 5: Commit** `feat: the second opinion's parser and store`.

### Task 3: Running opinions: `runOpinion`, the queue and `requestOpinion`

**Files:**
- Modify: `hooks/delegate.ts` (`runOpinion`), `hooks/route.ts` (queue, pump, `requestOpinion`, mirror), `hooks/log.ts` (nothing for overturn: `opinion` entries are never marked)
- Test: `tests/opinion-routing.test.tsx` (through the mod world, `tests/world.ts`; see `tests/routing.test.tsx` for setup)

**Interfaces:**
- Consumes: `runAgent`, `AgentRun` (Task 1); `OPINION_INSTRUCTION`, `parseOpinion`, `editOpinions`, `loadOpinions`, `Opinion`, `OpinionView` (Task 2); `RouterDeps`, `note`, `loadPersonas`, `loadSettings`, `fingerprint`.
- Produces:
  ```ts
  // delegate.ts
  export type OpinionRun =
    | { outcome: 'answered'; leaning: string; reasons: string; durationMs: number }
    | { outcome: 'invalid' | 'timeout' | 'failed'; why: string; durationMs: number; isOpencodeMissing?: boolean }
  export async function runOpinion($: EngineInterface, input: Input): Promise<OpinionRun>
  // route.ts
  export async function requestOpinion($: EngineInterface, deps: RouterDeps, id: string): Promise<string | undefined>
  ```
  `requestOpinion` returns a toast text to show, or `undefined`. It: finds the open, unanswered item (else returns undefined); does nothing if that id already has a request waiting or running; returns `Too many second opinions waiting.` when 5 are waiting; reads the active persona name now; stores `{ id, item, seen: deps.shownOf(item), fp: fingerprint(item), persona }` in the opinion queue; mirrors `OpinionView` state `waiting`; starts the pump without awaiting it.
- The pump takes a delegate job first; only when the delegate queue is empty does it take an opinion request. A running opinion is not cancelled. Before running, a request is dropped (no run, no log) if the item is gone, answered, or no longer matches `fp` and `seen`. On run: state `thinking`; resolve the persona by name with the fallback in Global Constraints; `runOpinion` with the settings' `timeLimitSec`. After the run, re-check the item against `fp` and `seen`: if it changed, store nothing. On `answered`, `editOpinions` stores `{ fp, seen, persona: usedName, leaning, reasons, at }` and the view becomes `done`. On any other outcome a toast `Second opinion failed: <why clipped to 80>` (or `opencode was not found.` when `isOpencodeMissing`) is shown with `$.ui.toast`, and the view is removed. Every run writes a log entry `{ id, title (clipped 200), route: 'opinion', persona, model, outcome, reasoning: leaning clipped 200, durationMs }`. Failures never touch `failures`, `count` or `pausedBy`.

- [ ] **Step 1: Write the failing tests:**
  - `'pressing the button runs opencode with the opinion instruction and shows the comment'`: spawn argv ends with `OPINION_INSTRUCTION`; the store holds the opinion; no `$.prompt.submit`; the list file text is byte-identical; no `response` on the item.
  - `'a delegate job waits for a running opinion and goes before a waiting one'` (Review Focus 4): with an opinion running, route a routine item; with two opinions and one delegate job queued, the order of spawns is delegate, opinion, opinion.
  - `'an item answered while its opinion runs gets nothing stored'` (Review Focus 1).
  - `'a reworded item drops its waiting request'`, including a change only of `answer.recommended` (Review Focus 2): no spawn for it.
  - `'a second press while one is waiting does nothing'` and `'the sixth waiting request is refused with the toast'`.
  - `'a failed, timed-out or invalid run toasts, stores nothing, and leaves delegation alone'` (budget count, failures, pausedBy unchanged).
  - `'opencode missing gives its own toast'`.
  - `'a deleted persona falls back and the comment names the persona used'`.
  - `'the log entry is written with route opinion and is never marked overturned'`.
  - `'delegation off still runs an opinion'`.
- [ ] **Step 2:** run — Expected: FAIL.
- [ ] **Step 3: Implement** `runOpinion`, the queue and `requestOpinion`; extend the existing `mirror` to fill `delegation.opinions`.
- [ ] **Step 4:** full suite, validate, tsc — Expected: PASS (all existing routing and delegate tests unchanged).
- [ ] **Step 5: Commit** `feat: second opinions run behind delegate jobs`.

### Task 4: The pane: button, text, stale drops, keyboard attribution

**Files:**
- Modify: `hooks/register.tsx`
- Test: `tests/opinion-pane.test.tsx`

**Interfaces:**
- Consumes: `requestOpinion` (Task 3); `loadOpinions`, `editOpinions` (Task 2); `delegation.opinions` and `dv.opinions[id]` (Task 3).
- Produces: the button and text of Global Constraints; `ownerOf(key, items)` (the keyboard's focus attribution) also recognises `opinion:<id>` as that item's control; `refresh` drops stored opinions whose item is gone, answered, done, or whose `fp`/`seen` no longer match, through `editOpinions`; the pane reads each item's opinion from the store on refresh into the `delegation.opinions` mirror (state `done`, with `text` = `<leaning>. <reasons>` and `at`).
- The button's `onPress` calls `requestOpinion` and shows the returned toast text when there is one. The age is drawn with the existing item-age function.

- [ ] **Step 1: Write the failing tests:**
  - `'the button is on every open unanswered item and not on answered ones'` (including an `Other` kind and an unjudged item; and on mobile).
  - `'the button reads Ask again once a comment exists'`.
  - `'a comment is drawn as plain dim text, with a backtick span and an escape sequence left plain'` (Review Focus 3): the Text has `dimColor` and no `bashBorder` colour; no ESC in any text.
  - `'a leaning equal to an option label draws no extra button or tick'`.
  - `'pressing it shows waiting, then thinking, then the comment'`.
  - `'an id with a colon and a duplicate id keep the button and the focus attribution right'` (Review Focus 5): `ownerOf('opinion:a:b', items)` names item `a:b`; a double press queues one request.
  - `'answering the item removes its stored opinion at the next refresh'`.
  - `'no hotkey is set on the button'`.
- [ ] **Step 2:** run — Expected: FAIL.
- [ ] **Step 3: Implement** in `hooks/register.tsx`.
- [ ] **Step 4:** full suite, validate, tsc — Expected: PASS.
- [ ] **Step 5: Commit** `feat: the pane's Second opinion button and comment`.

### Task 5: Docs, version, live check

**Files:** `README.md` (a "Second opinion" section: the button, what it shows, never an answer, never told to Claude, on request only, one model at a time per session, two sessions can overlap, floor items can be sent on request, a cloud persona sends the item's text to its provider, opinions live in the store and vanish with the item), `CHANGELOG.md` (0.7.0, the test count from the final run), `.claude-plugin/plugin.json` (version 0.7.0, description adds "and can ask a persona for a second opinion").

- [ ] **Step 1:** Write the docs, matching the README's voice (plain, short, second person).
- [ ] **Step 2:** `claude plugin validate .`, `npx -p typescript tsc -p .`, `claude plugin test .` — Expected: all pass.
- [ ] **Step 3: Commit** `0.7.0: second opinion`.

### Final: review and live check

- [ ] Whole-branch review by a fresh reviewer, with this plan's Review Focus.
- [ ] Live check in a cmux test session with the local model: press the button on a choice item and on a floor item; the comment appears dim under the item in about 1 to 2 minutes; the list file is unchanged; answering the item removes the comment; the progress pane opens and closes.
