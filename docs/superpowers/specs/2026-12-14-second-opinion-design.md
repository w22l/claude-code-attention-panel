# Second opinion (0.7.0)

Date: 2026-12-14. Status: draft for the owner's approval. No product code is written before that approval.

## Intent

Some questions need you, and you would decide better with a second view in front of you. A persona you chose (an AEC expert, an M&A banker, the generalist) can comment on an open item: which way it leans and why. It never answers the item, and Claude never hears about it. This is phase 2 of the delegation project; phase 1 (0.6.0, merged 2026-12-14) built the delegate runner, the personas and setup that this reuses.

## Decided by the owner

- A second opinion is produced **on request**, by a button on each open item (2026-12-14). Nothing is sent to a model until the button is pressed.

## Goals

- A **Second opinion** button on every open, unanswered item.
- A short comment from the active persona, shown dim under the item: a leaning and its reasons.
- The same safety as a delegate run: the panel starts opencode itself, every tool denied, the persona's model, the answer read only from the process it started.
- One model at a time per session: a delegate job that arrives while an opinion is running waits for it to finish; when both are queued, delegate jobs go first.
- The comment goes away when the item is answered, removed or reworded.

## Non-goals

- Automatic comments (can come later as an opt-in setting).
- Following up: no chat with the persona, no "ask again with this extra fact".
- Comments from several personas side by side.
- Turning a comment into an answer, a button or a standing rule.
- The cross-project view and notifications (phase 3), nudges and the daily digest (phase 4).

## Anti-goals

- Any path by which a second opinion reaches Claude: not in a prompt, not in the list file, not in a tool result.
- Any path by which it answers an item or pre-selects one.
- A failed comment that blocks the pane, or pauses delegation.

## Constraints

- Mod API of Claude Code 2.1.332 and opencode 2.5.1 (standalone, inline config), as in phase 1.
- The runner's guarantees stay as they are: persona.md and item.json are re-read after the run and a change voids the result; the run config is inline; a time limit stops the process.
- Prompts the mod sends to Claude never carry item text. A second opinion sends none.
- Opinions are stored in the mod's store, never in the list file Claude reads and writes.
- With a cloud persona, pressing the button sends the item's text to that provider. With the default local model it stays on the machine. The README says so.

## Approaches considered

- **A. A button on each item (chosen by the owner).** Simple; the owner decides what is sent; reuses the runner.
- **B. Automatic for items kept for the owner.** Comments waiting when the owner returns, but item text goes to the model unasked, including always-yours items such as credentials. Left for a later opt-in.
- **C. A chat with the persona.** The most useful, and a different product: it needs a conversation view and follow-up turns. Out of scope.

The second opinion runs in opencode with the persona's model, the same as a delegate (owner-agreed in phase 1), rather than through the engine's own model call, because the persona's model is the point.

## Design

### The comment

The instruction (fixed words; the item and persona reach opencode only as the two files, as for a delegate):

`Give your leaning on the question in item.json as the persona in persona.md. Use only what those two files say. Do not answer it for the owner; say which way you lean and why. Reply with one line of JSON and nothing else: {"leaning": "...", "reasons": "..."}. Keep leaning to a few words and reasons to three sentences.`

The last line of the process's output that parses to an object with string `leaning` and `reasons` is used. `leaning` over 120 characters, `reasons` over 600, or either empty gives no comment. Both are cleaned of control characters before they are stored, and drawn as plain dim text (never through the command-colour rule). A leaning that equals an option's label gets no button, no tick and no highlight.

### Where it shows

Under the item, dim, in the same place as a delegate's reasoning:

- while it runs: `Second opinion from <persona>: thinking…` (queued: `waiting…`)
- once it is in: `Second opinion from <persona> (<age>): <leaning>. <reasons>`
- on failure or timeout: a toast `Second opinion failed: <short reason>` and nothing under the item

The button key is `opinion:<id>`. Label: `Second opinion`; once a comment exists, `Ask again` (it replaces the old comment). The button is shown on open items with no response, on every surface including mobile. It is not shown on an item that is already answered. It works with delegation off.

### The runner

`hooks/delegate.ts` splits its inside in two: `runAgent($, { item, persona, timeLimitSec, instruction })` does everything common (run folder, the two files, the inline config, spawn, progress pane, time limit, the integrity re-check) and returns the process's stdout and outcome; `runDelegate` calls it with `INSTRUCTION` and `checkAnswer`, with its behaviour unchanged; a new `runOpinion` calls it with the opinion instruction and the opinion parser. All existing delegate tests pass unchanged.

### The queue

An opinion request is a job in a second FIFO queue in `hooks/route.ts`. The existing pump drains the delegate queue first and the opinion queue when it is empty, so only one opencode runs at a time in a session. A running opinion is never cancelled: a delegate job that arrives meanwhile waits until it ends (at most the time limit; the owner asked for it). One request per item at a time (a second press while one is queued or running does nothing). At most 5 opinion requests wait; a sixth press toasts `Too many second opinions waiting.`. Opinion runs do not count against the delegate budget and never count as failures: a failed opinion cannot pause delegation. A request whose item has been answered, removed or reworded by the time it runs is dropped.

### Storage

`opinions:${root}` in the store: `{ [itemId]: { fp, persona, leaning, reasons, at } }`, with `fp` the item's fingerprint (title, detail, recommendation, answer type, options, path, kind) and `seen` the pane's `shownOf` text, which also covers the recommended options. An opinion is shown, and a queued request runs, only while both still match. An opinion is shown only while its item is open, unanswered, and its fingerprint is unchanged; otherwise it is dropped at the next refresh. At most 100 opinions per project (oldest dropped). All writes go through one serialised writer, as for verdicts. The store sweep that already prunes old projects also removes `opinions:` keys.

### Persona and model

The active persona from settings, read when the button is pressed and fixed in the request, so the comment, the log and the queue all name the same persona. If that persona has been deleted by the time the run starts, the run uses `generalist` (then the first persona) and the comment and log name the persona actually used. The model is the persona's. The time limit is the delegation time limit setting. If opencode is not found, the run fails when it starts and the owner sees the toast `opencode was not found.`; there is no probe at press time.

### The log

A log entry per request: route `opinion`, the persona, model, outcome (`answered` for a comment, `invalid`, `timeout`, `failed`), the leaning (clipped to 200) in `reasoning`, duration. `/attention log` shows it as `<time> <id> opinion <outcome>`. Not counted in the export differently from other entries.

### Safety

- No prompt: the code that stores and draws an opinion never calls `$.prompt`. A test asserts no prompt is submitted by a request.
- Not in the list file: a test asserts the list file is byte-identical after an opinion arrives.
- Never an answer: a test asserts that `answer()` is never called, and no `response` field is written.
- The floor: pressing the button on a floor item (credentials, destructive, publishing, spending, outside the project) works, since the owner asked, but the README states that its text goes to the persona's model.
- The tamper guard, the integrity re-check and the inline run config apply as for a delegate. As in phase 1, the store file itself is not guarded against Claude's ordinary file tools; the README already says so.

### Files

- `hooks/delegate.ts`: split out `runAgent`; add `runOpinion`, the opinion instruction and parser.
- `hooks/opinion.ts` (new): the opinion store (load, save, drop), `OPINION_INSTRUCTION`, the parser.
- `hooks/route.ts`: the opinion queue and its place in `pump`, `requestOpinion`.
- `hooks/register.tsx`: the button, the dim text, dropping stale opinions on refresh.
- `types/index.d.ts`: `Opinion`; `DelegationView` gains `opinions: Record<string, string>` for the pane (state shown per item: `waiting`, `thinking`, or the stored text) and the `LogEntry` route `'opinion'`.
- `README.md`, `CHANGELOG.md` (0.7.0), `.claude-plugin/plugin.json` (0.7.0).

## Tests (test-first, in `claude plugin test`)

- The button appears on open unanswered items only; not on answered ones.
- Pressing it runs opencode with the opinion instruction and the persona's model; the comment appears; no prompt, no write to the list file, no answer.
- A comment shows only while the fingerprint is unchanged; answering, removing or rewording the item drops it.
- A delegate job waiting beside an opinion goes first; one opencode at a time.
- A second press while one is pending does nothing; the sixth waiting request is refused with the toast.
- A failed, timed-out or invalid run shows a toast, stores nothing and does not pause delegation or touch the budget.
- A leaning that equals an option label gives no button or tick.
- Control characters in the output never reach the pane; a backtick span in the reasons is not drawn as a command.
- The delegate tests all pass unchanged after the `runAgent` split.
- opencode missing: toast, nothing queued.
- The log entry is written, with the right route and outcome.

## Settled from the builder check (Claude's calls)

- The one-opencode-at-a-time rule is per session. Delegate runs are also serialised across sessions by the project lock; opinions take no lock. Two sessions on one project can each run an opinion at once, and the `thinking…` text shows only in the session that was asked. The README says so.
- "Reworded" uses both the fingerprint and `shownOf`, as the delegate path does.
- The button is on every open, unanswered item, whether or not the router has judged it, including items under "Other".
- The text is drawn as a plain dim `Text`, like a delegate's reasoning is today. The command-colour rule (`partsOf`) is left alone.
- `opinion` log entries take no part in overturn marking and in no per-day delegate counts.

## Left to the builder

The exact wording of toasts within the lines above; how the `thinking…` state is mirrored into the pane; the opinion age format (as for an item's age).

## Calls Claude made that the owner should check

- The comment is a leaning plus reasons, not a recommendation among the item's options, and never a button.
- Opinions work with delegation off, and are not limited by the delegate budget.
- Delegate runs always go before opinions; at most 5 opinions wait.
- Floor items can be sent on request (the owner pressed the button), with the README's warning about cloud personas.
- Opinions live in the mod's store and vanish when the item changes or is answered.
- Version 0.7.0.
