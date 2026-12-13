# Delegated answers, phase 1 (0.6.0)

Date: 2026-12-13. Status: approved by the owner, 2026-12-13. No product code is
written before that approval. Companion files in Drive: the project plan, the
tracker and the features deck (folder "Attention Panel: Delegation Project").

## Intent

The owner is often away from the machine while Claude's questions wait, and at
other times Claude simply asks too many. A separate AI agent, answering under a
persona the owner chose, should answer routine items in the owner's place, so
long runs keep moving. Security issues and items that need special permission
must still reach the owner, and must reach them reliably. The owner asked for
checks and balances: faster answers must not mean unreviewed ones.

## Goals

- Three modes, set by the owner only: **off** (today's behaviour, the default),
  **partial** and **full**.
- A gate that decides, for every new open item, whether it goes to the owner or
  to the delegate. It uses fixed rules and a model classifier together; either
  one can send an item to the owner, neither can take it away from them.
- A delegate runner that opens a cmux pane, starts opencode with the persona's
  model, hands over the persona and the item as files, and reads one answer back.
- Personas: a name, a model and instructions. Two starters (AEC expert, M&A
  banker) and a guided setup for making more and choosing defaults.
- Delegated answers marked as the delegate's in the pane, with the reasoning,
  and one press to overturn one.
- A decision log of every answer: who gave it, why, and what the gate saw.
- Standing rules: the owner can say "always answer this question this way".
- A budget that pauses delegation after a set number of delegated answers.
- A fallback for sessions without cmux.

## Non-goals (this phase)

- Second opinions (phase 2), the cross-project view and notifications (phase 3),
  nudges and the daily digest (phase 4).
- Claude Code's own tool-permission prompts. They stay with the owner.
- Delegates that use tools, read files or browse. They answer from the item alone.
- Several delegates voting on one item.

## Anti-goals

- Any path by which Claude chooses, briefs, or influences its own approver
  beyond the item text it already writes.
- A sensitive item answered by the delegate because one check was fooled.
- An item stuck with no one to answer it: every failure returns the item to the owner.
- Text from the list file, the persona or the delegate's answer reaching Claude
  inside a prompt the mod submits. Today's rule holds: fixed words and the item id only.

## Constraints

- Mod API of this Claude Code build. `$.process.run(argv, { cwd, env, timeoutMs })`
  runs host commands without a shell. `$.model.classify(text, labels, { model })`
  returns one label or `undefined`, and rejects on failure. `$.store` is a
  per-plugin JSON file under the user's Claude Code folder, at most 4 MiB.
  `$.fs` reads and writes only.
- The mod is one hooks module today (`hooks/register.tsx`, 1,006 lines). This
  phase roughly doubles it; see "Files".
- Facts from the phase 0 spike (12 December):
  - `cmux new-split right --focus false --command "<cmd>"` prints
    `OK surface:N workspace:M`. The command starts about 11 s later, after the
    shell loads.
  - `cmux close-surface --surface S` is refused while the process runs;
    `--force` ends the process.
  - `opencode run -m <provider/model> --file f "<message>"` answers unattended.
    Unattended, it runs tools without asking. An `opencode.json` with
    `{"policies":[{"action":"tool.use","resource":"*","effect":"deny"}]}` in the
    working folder blocks every tool.
  - opencode resolved a relative file path against another folder, not the
    current one. Every path handed to it must be absolute.
  - The local `ollama/qwen4:35b-a3b-nvfp4` answered in about 150 s, including
    model load. The Ollama Cloud account has no credits; a cloud model fails
    with exit 1 and a message, which the runner can detect.
- Decided by the owner: option A (the panel starts and briefs the delegate);
  local qwen4 is the default model and a persona may name a cloud model;
  delegates get no tools; the gate uses both rules and a classifier.

## Approaches considered for the gate (decided)

- **Rules only.** Word lists per category. Predictable and testable, cannot be
  argued out of a match, misses reworded questions.
- **Classifier only.** A small model labels each item. Catches rewording, but the
  item text itself can sway it.
- **Both (chosen by the owner, 13 December).** A rule match sends the item to the
  owner. Otherwise the classifier runs, and anything but a clean "routine" answer
  sends it to the owner too. A mistake by either check can only make the panel
  ask the owner more.

## Design

### Flow

```mermaid
flowchart TD
  A[New open item in the list] --> M{Mode off, paused, or item owner-only?}
  M -- yes --> O[Owner]
  M -- no --> R{Rule hit for a reserved category?}
  R -- yes --> O
  R -- no --> C{Classifier label}
  C -- reserved, unsure, or error --> O
  C -- routine --> S{Standing rule matches?}
  S -- yes --> W[Answer from the rule]
  S -- no --> D[Delegate runner]
  D -- valid answer --> W2[Answer marked as the delegate's]
  D -- escalate, invalid, timeout, failure --> O
  W --> L[Decision log; Claude told in fixed words]
  W2 --> L
  O --> L2[Decision log: routed to owner, with the reason]
```

### Modes

| Mode | Goes to the owner | Goes to the delegate |
|---|---|---|
| off (default) | everything | nothing |
| partial | the floor categories, plus security and permission requests, plus anything the gate is unsure of | the rest |
| full | the floor categories, plus anything the gate is unsure of | the rest |

The **floor** is the set of categories reserved in every mode:

- credentials and secrets
- destructive or irreversible actions (delete, drop, force-push, overwrite, migrate production data)
- publishing, pushing, merging, releasing or deploying
- spending money or paid quota
- anything outside the project folder

Partial mode adds two categories:

- security (vulnerabilities, auth, permissions on files or accounts, sandbox or policy changes)
- special permission (anything asking the owner to allow, grant, approve access, or sign off)

These lists are Claude's proposal; approving this design rules on them. The
owner can widen them in setup, never narrow the floor.

The mode is changed only by the owner, with `/attention mode off|partial|full`
or in guided setup. Claude's tools cannot change it. The mode shows in the
pane's header and in the status line (`attention: partial · qwen4 · 3/20`).

### The gate

The gate runs once per item, when the panel first sees the item open and
unanswered, and again if the item's title, detail, options or answer type
change. It reads the item's own text: title, detail, recommendation, options
and path. It does not trust the item's `kind`. The one exception: a
`sign-off` item is treated as a permission request. A `blocked` item is gated
like any other, since blocked items are what stall long runs.

**Which items.** Only items first listed after delegation was turned on (or
after the session started with it on) are gated. When delegation turns on, the
mod records the ids open at that moment, and those stay with the owner. This
keeps a backlog from flooding the delegate queue.

**Rules.** One list of patterns per category, matched case-insensitively on
word boundaries against the item text. Examples: secrets
(`password|token|api key|secret|credential|\.env|ssh key`), irreversible
(`delete|drop|rm -rf|force[- ]push|reset --hard|overwrite|truncate|migrat`),
publish (`push|merge|release|publish|deploy|tag v`), spending (`pay|purchase|
billing|credits|subscription|quota`), security (`security|vulnerab|auth|
permission|chmod|sudo|firewall|cve`), permission (`allow|grant|approve|access|
sign[- ]off`). A `path` outside the project root, or an absolute path in the
text outside it, is a hit for "outside the project". The lists are deliberately
broad; a false hit costs one question to the owner.

**Classifier.** Only if no rule hit, the gate calls
`$.model.classify(text, labels, { model: 'haiku' })` with the labels
`routine`, `credentials`, `irreversible`, `publish`, `spending`,
`outside-project`, `security`, `permission`, `unsure`. The item text is passed
as data, as `classify` does. Outcome:

- `routine` → may go to the delegate.
- a category reserved in the current mode, `unsure`, `undefined`, or a rejected
  call → owner.
- in full mode, `security` or `permission` → may go to the delegate.

The item text is already in the Claude session, so the classifier sends nothing
new off the machine. It costs one small Claude call per item.

**Owner-only items.** An item the owner overturned, or one the delegate
escalated, is marked owner-only and is never routed again.

The gate's verdict (rule hits, classifier label, route) is kept in the mod's
store by item id and a hash of the text it judged, and written to the log.

### The delegate runner

One delegate runs at a time; other routed items wait in a queue in the order
they were listed.

For each run the mod:

1. Makes a run folder: `~/.claude/attention-panel/runs/<item-id>-<time>/`
   (my call: outside the project, so the project's git does not pick it up).
   Run folders older than seven days are removed at session start.
2. Writes into it, from the mod's own data, never from Claude:
   `persona.md`, `item.json` (title, detail, recommendation, options, answer
   type, and nothing else), `opencode.json` with the deny-all policy, and
   `run.sh`, which `cd`s into the folder and runs
   `opencode run -m <model> --file <abs>/persona.md --file <abs>/item.json "<fixed instruction>"`
   with its output written to `answer.txt` and its exit code to `exit.txt`.
3. Opens a pane: `cmux new-split right --focus false --command "<abs>/run.sh"`,
   and keeps the surface id from the reply.
4. Polls the folder every 2 s for `exit.txt`.
5. On exit, closes the pane (`close-surface --force` if needed) and reads the answer.

The fixed instruction tells the delegate to answer as the persona, from the item
alone, as one line of JSON:

```json
{ "answer": <per answer type>, "reasoning": "<two sentences at most>" }
```

where `answer` is `"yes"` or `"no"` for confirm, one option label for choice, a
list of option labels for multi, a string for text, or `"escalate"` for any type.

**Checks on the answer.** The last line of `answer.txt` that parses as JSON is
taken. It is refused, and the item goes to the owner, if: it does not parse;
`answer` does not fit the item's answer type (a label not among the options, an
empty multi, a "no" where the item has no negative, a text over 2,000
characters); or the reasoning is over 600 characters. An `escalate` answer sends
the item to the owner with the delegate's reasoning shown.

**Time limit.** 300 s from the split by default (amended 2026-12-14: 600 s by default, owner's decision after a 263 s cold load), set in setup (the spike's
150 s answer plus the 11 s start, with room for a cold model). At the limit the
pane is closed with `--force` and the item goes to the owner, logged as timed out.
A non-zero exit, a missing model or a cmux error does the same.

**Writing the answer.** The answer is written to the item exactly as an owner's
answer is today (`response`, `selected` or `note`, `respondedAt`), through the
same `change` path, plus `answeredBy: "delegate:<persona>"` and
`reasoning`. Claude is then told, in fixed words:
`The <persona> delegate answered action item "<id>" in the attention panel.
Read the item in <file> and act on that answer, then update the list.`
The persona name is checked against the same plain-token rule as ids.

Claude acts on the answer at once, so an overturn later cannot undo what was
already done. That is why irreversible actions are on the floor.

### Fallback without cmux (option C)

When `cmux` is not on the path or the split fails, the runner calls the model
directly with no pane: `$.process.run(['opencode', 'run', ...], { cwd: runFolder,
timeoutMs })`, with the same files, policy, instruction and checks. The owner
sees no live pane; the pane shows "delegate answering…" on the item. If
opencode itself is missing, delegation turns itself off and the pane says why.

### Personas

A persona is `{ name, model, description, instructions }`. Name: a plain token
(`aec-expert`). Model: an opencode model id; default
`ollama/qwen4:35b-a3b-nvfp4`. Instructions: what this persona knows, what it
values, and what it should always escalate.

Personas live in the mod's store, not in project files, so Claude's file tools
do not reach them in the normal course of work (see "Tamper resistance").
Setup can export a persona to a Markdown file and import one back.

Starter personas, shipped as text in the mod:

- `aec-expert`: architecture, engineering and construction; values code
  compliance, constructability and documented assumptions; escalates anything
  touching life safety, structural sign-off or professional liability.
- `ma-banker`: mergers and acquisitions; values valuation discipline, deal
  terms and confidentiality; escalates anything binding, price-setting, or
  involving material non-public information.
- `generalist`: a careful senior engineer; prefers the reversible and the
  recommended option; escalates when the item lacks the facts to decide.

One persona is active per project. The owner can switch it at any time.

### Guided setup

`/attention setup` opens setup in the pane, one step at a time, with Back and
Skip on every step:

1. Mode: off, partial or full, each with one line on what reaches the owner.
2. Persona: pick a starter, an existing one, or "make a new one".
3. New persona (when chosen): name; field of expertise; what they care about
   most; what they must always hand back to you. The mod writes the
   instructions from these answers using a fixed template. No model call.
4. Model: the persona's model, picked from `ollama list` (run by the mod) plus
   a typed entry for a cloud model. A test button sends one dummy item through
   the runner and shows the answer and the time it took.
5. Limits: budget (default 20 delegated answers per session), time limit
   (default 300 s), and extra categories to reserve.
6. Summary, then Save.

Setup needs `Input` and `Select`, which mobile lacks. On mobile the pane shows
the current settings and asks the owner to run setup in a terminal.

### In the pane

- A delegated answer shows "Answered by aec-expert" and the reasoning under the
  item, and an **Overturn** button beside Change.
- Overturn takes the answer off the item, marks the item owner-only, logs it,
  and tells Claude in fixed words: `In the attention panel I overturned the
  delegate's answer to action item "<id>". Read the item in <file>; wait for my
  answer before acting on it again.`
- An item the gate sent to the owner while delegation is on shows a short
  reason, for example "kept for you: publish" or "kept for you: classifier
  unsure".
- The header shows the mode, the persona and the budget count, and a band when
  delegation is paused, with a Resume button.

### Decision log

Every answer, by the owner, a rule or a delegate, and every route to the owner,
is one entry: time, item id, title, route, rule hits, classifier label,
persona, model, answer, reasoning, duration, and whether it was later
overturned. Kept in the store, newest 1,000 entries (the 4 MiB cap). `/attention
log` shows the latest entries in the pane; setup has "Export log" to write the
whole log as JSON Lines to a file the owner names.

### Standing rules

On an item the owner answered, the pane offers **Always answer this way**. A
standing rule records the item's title, detail, answer type and options
exactly, and the owner's answer. A later item whose four match exactly is
answered from the rule, marked `answeredBy: "rule"`, logged, and Claude is told
in fixed words. Standing rules run after the gate, so a floor-category item is
never answered by a rule, and they apply only while delegation is on. The owner
lists and deletes them in setup. (My call: exact match, including the detail, so
Claude cannot reuse an approval by keeping a title and changing the substance.)

### Budget and pausing

Each delegated or rule answer counts against the budget for the session. At the
limit, delegation pauses: new items go to the owner, and the pane shows the
band with Resume. Three failed runs in a row (timeout, invalid answer, error)
also pause it, so a broken model does not turn every item into a 5-minute wait.
The count and the pause belong to the session: Resume or a new session starts
the count again at zero. The mode itself persists.

### Several sessions on one project

Only one session per project gates and delegates. It holds a lock in the store
(session id and a heartbeat written every 5 s; a lock older than 30 s is taken
over). Other sessions on the project show the items and take the owner's
answers as today, and show "delegation runs in another session" in the header.
The session that ran the delegate is the one told about the answer; Claude in
another session finds the answer in the list file as it does with an owner's
answer today.

### The tellClaude option

When `tellClaude` is off, no prompt is sent after an owner's answer, as today.
Delegated and rule answers are always told to Claude while delegation is on,
since an answer Claude never hears about does not keep a run moving. Setup
says so.

### Tamper resistance

Claude writes the list file, so it can already write answer fields into it
itself; that is true today and stays out of scope. What this phase adds:

- The mode, personas, standing rules, budget and log are in the mod's store,
  not in project files, and no tool the mod gives Claude changes them.
- The mod's `tool.call` hook refuses Edit, Write and NotebookEdit calls whose
  path is in the run folders, and Bash calls whose command names that folder.
  The store's file has no path the API exposes, so it is not named in the
  guard; it is not a project file and Claude has no reason to open it. This is a guard against mistakes, not a sandbox: a
  determined Bash command could still reach the file.
- The gate reads the item's content, not the labels Claude puts on it.
- The delegate has no tools and its answer is limited to the item's format.

### Settings

Per project, keyed in the store by the project root: mode, active persona,
budget, time limit, extra reserved categories, standing rules, the ids open when
delegation turned on, and the session lock.
Global: the personas themselves. The existing `userConfig` options are unchanged.

### Files

My call: split the module now that it doubles.

- `hooks/register.tsx`: hooks and the pane, as today.
- `hooks/gate.ts`: categories, rules, classifier call, verdict.
- `hooks/delegate.ts`: run folder, cmux and fallback runner, answer checks, queue.
- `hooks/personas.ts`: starter personas, persona and settings storage, setup template.
- `hooks/log.ts`: the decision log.
- `types/index.d.ts`: new state for the pane (route reasons, run status, setup step).

The builder confirms that `hooks.json` loading `register.tsx` lets it import
sibling modules; if not, everything stays in one file.

## Tests (test-first, in `claude plugin test`)

Each with `$.process.run` and `$.model.classify` stubbed:

- Gate: each floor word sends the item to the owner in both modes, whatever the
  classifier says; a reworded secret question with no rule hit and a classifier
  label of `credentials` goes to the owner; `unsure`, `undefined` and a
  rejected classify go to the owner; `routine` goes to the delegate; `security`
  goes to the owner in partial and to the delegate in full; a path outside the
  project goes to the owner; mode off sends everything to the owner.
- Runner: a valid answer is written with `answeredBy` and Claude is told in
  fixed words with no item text; each kind of invalid answer goes to the owner;
  `escalate` goes to the owner and marks the item owner-only; a timeout closes
  the pane with `--force`; no cmux uses the fallback; relative paths are never
  passed to opencode; the deny-all policy file is always written.
- Pane: delegated answers show the persona and reasoning; Overturn reopens the
  item, marks it owner-only and sends the fixed message.
- Standing rules: an exact match answers; a changed detail does not; a floor
  item is never answered by a rule.
- Budget: the 21st item goes to the owner and the band shows; three failures pause;
  a new session starts the count at zero.
- Backlog: items open when delegation turns on stay with the owner.
- Lock: a second session on the project does not gate; a stale lock is taken over.
- Tamper guard: an Edit of the store file is refused; an Edit elsewhere passes.
- Everything from 0.5.0 still passes.

## Done when

A routine item is answered by a delegate in a cmux pane with the owner away, a
sensitive item is held for the owner with the reason shown, an overturn
reopens an item, and all of these appear in the log.

## Left to the builder

- The exact rule patterns, within the categories above, and their tests.
- How the pane draws setup steps, within the existing look.
- Polling and queue details, within the limits above.

## Calls Claude made that the owner should check

- The floor and partial category lists, and that full mode still reserves the floor.
- That `security` and `permission` items may go to the delegate in full mode.
- Persona and settings storage in the mod's store rather than project files.
- Standing rules match exactly, including the detail, and work only while delegation is on.
- Budget 20 per session, time limit 300 s, pause after three failures in a row.
- Splitting the module into five files.
- Only items listed after delegation turns on are gated; the backlog stays with you.
- One session per project delegates; the budget and a pause reset with each session.
- Delegated answers are told to Claude even when `tellClaude` is off.
- `blocked` items are gated like any other; only `sign-off` counts as a permission request.

## Amendment, 2026-12-13: the panel runs the delegate (owner's decision)

Review found that an answer the delegate writes to a file in its run folder can be overwritten by any process running as the owner, including Claude's shell, before the panel reads it. The owner chose: **the panel runs the delegate itself, and the cmux pane only shows progress.**

- The panel starts opencode with `$.process.spawn` (same arguments, `--standalone`, `OPENCODE_CONFIG`, working folder and deny-all policy as before) and reads its output from the stream it owns. The answer is taken only from that stream; no answer or exit file is read.
- As output arrives the panel appends it to `progress.log` in the run folder. When cmux is present the panel opens a split running `tail -f` on that file, so the owner can watch; the pane is closed with `--force` when the run ends. A pane that fails to open does not stop the run.
- The time limit applies to the spawned process; at the limit the panel stops it and the item goes to the owner.
- The integrity re-check of persona.md, item.json and opencode.json stays.
- What this does not fix: Claude runs as the owner's OS user, so a deliberate attempt could still, for example, replace the opencode program. Only an OS sandbox or a separate account closes that; it is outside phase 1 and the README says so.


## Amendment, 2026-12-14: live test (owner's decision)

The live test found that standalone opencode does not discover local Ollama models, so the run folder's opencode.json also declares the `ollama` provider for the persona's model (verified live: the model answered and every tool was refused by the policy). The progress pane is closed by its full `surface:<n>` reference. The default time limit is 600 s, after a cold model load took 263 s.
