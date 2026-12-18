# attention-panel

A Claude Code mod that keeps a pane beside the chat listing what is waiting on you in the current project: things only you can do, decisions to make, work to sign off, and things to review. You answer in the pane, in the form the question needs: a yes or a no, one of several options, several options at once, or a line you type. It also adds the `/attention` command.

Long sessions bury the moments where Claude needs you. This pane keeps them in one place until you deal with them.

With delegation turned on, a separate agent can answer routine items in your place; see [Delegated answers](#delegated-answers). On any open item you can also ask a persona for a second opinion; see [Second opinion](#second-opinion). To see what waits in every project at once, run `/attention all`; see [All projects](#all-projects). When something blocks Claude and you are away, the mod can notify you; see [Notifications](#notifications). Items that have waited too long are marked, and you are reminded of them once a day when you are away; see [Waiting too long](#waiting-too-long). `/attention digest` shows what happened in the last 24 hours, and the mod tells you once a day when there is something to see; see [Digest](#digest).

The list keeps itself: the mod tells Claude about it in every project, gives Claude two tools to add and resolve items, and flags any answer that asks you for something without listing it. The status line shows how many items are open even when the pane is closed.

![Illustration of the attention pane beside the chat](docs/pane.svg)

*An illustration of the layout with made-up items, not a screenshot.*

- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Step-by-step guide](#step-by-step-guide)
- [Keyboard](#keyboard)
- [File format](#file-format)
- [Options](#options)
- [Delegated answers](#delegated-answers)
- [Second opinion](#second-opinion)
- [All projects](#all-projects)
- [Notifications](#notifications)
- [Troubleshooting](#troubleshooting)
- [What the mod touches](#what-the-mod-touches)
- [Disclaimer](#disclaimer)
- [License](#license)

## How it works

The mod reads a JSON file in your project and draws its open items. Claude (or you) edits the file; the pane re-reads it every five seconds. When you answer an item in the pane, the mod writes your answer onto that item in the file and tells Claude.

```mermaid
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#16181d", "primaryTextColor": "#e6edf3", "primaryBorderColor": "#5c6370", "lineColor": "#8b949e", "edgeLabelBackground": "#16181d", "fontFamily": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"}}}%%
flowchart LR
    A["Claude adds and resolves items<br/>(or you edit the list)"] --> B[".claude/action-items.json<br/>in the project"]
    B -- "re-read every 5 seconds" --> C["attention-panel mod"]
    C --> D["Pane beside the chat"]
    E["/attention"] --> C
    classDef claude fill:#16181d,stroke:#d97757,stroke-width:2px,color:#d97757
    classDef file fill:#16181d,stroke:#ffc107,stroke-width:2px,color:#ffc107
    classDef mod fill:#16181d,stroke:#b1b9f9,stroke-width:2px,color:#b1b9f9
    classDef pane fill:#16181d,stroke:#4eba65,stroke-width:2px,color:#4eba65
    classDef plain fill:#16181d,stroke:#5c6370,stroke-width:1px,color:#c9d1d9
    class A claude
    class B file
    class C mod
    class D pane
    class E plain
    linkStyle default stroke:#8b949e,color:#e6edf3
```

Claude is told about the list in its system prompt and has two tools for it, so the left-hand box happens without any setup. If an answer asks you for something and the list did not change, the pane flags it.

The diagram colours match the pane: orange for Claude, amber for a decision, blue for the mod's own steps, green for what you end up seeing.

Each project has its own list. If the session is in a git worktree, the mod reads the list from the main checkout, so a project has one list wherever the session happens to be:

```mermaid
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#16181d", "primaryTextColor": "#e6edf3", "primaryBorderColor": "#5c6370", "lineColor": "#8b949e", "edgeLabelBackground": "#16181d", "fontFamily": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"}}}%%
flowchart TD
    S["Session's project root"] --> Q{"Inside a git<br/>repository?"}
    Q -- "no" --> R1["Use the project root"]
    Q -- "yes" --> G["Ask git for the<br/>main checkout"]
    G --> R2["Use the main checkout,<br/>even from a worktree"]
    R1 --> F["Read .claude/action-items.json<br/>there"]
    R2 --> F
    classDef plain fill:#16181d,stroke:#5c6370,stroke-width:1px,color:#c9d1d9
    classDef decide fill:#16181d,stroke:#ffc107,stroke-width:2px,color:#ffc107
    classDef mod fill:#16181d,stroke:#b1b9f9,stroke-width:2px,color:#b1b9f9
    classDef pane fill:#16181d,stroke:#4eba65,stroke-width:2px,color:#4eba65
    class S,R1,R2 plain
    class Q decide
    class G mod
    class F pane
    linkStyle default stroke:#8b949e,color:#e6edf3
```

## Requirements

- Claude Code with support for mods (hooks modules). This mod was written against Claude Code 2.1.311. The mod API is early access and may change between releases.
- A terminal session to run the install command. Once installed at user scope the mod also loads in the desktop app.
- `git` on the path, only if you want the worktree behaviour. Without it the mod uses the session's project root.

## Step-by-step guide

### 1. Install the mod

At the prompt of a terminal session:

```
/plugin install attention-panel --marketplace w22l/claude-code-attention-panel
```

Or from a shell:

```
claude plugin install attention-panel --marketplace w22l/claude-code-attention-panel
```

In the desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `w22l/claude-code-attention-panel`, then **Add plugin**.

You will be asked, in order:

1. `Add marketplace?` Answer `y`.
2. A scope. Choose **user** to have the pane in every project, or **project** for this one only.
3. The mod's one option, the path of the list file. Press Enter to keep the default.

When you see `Installed attention-panel. Plugin is now active.`, it is running. No restart is needed.

### 2. The list for a project

You can skip this step: Claude creates the list the first time it needs you. To start one yourself, create `.claude/action-items.json` in the project's root folder with an empty list:

```json
[]
```

Or start with one item:

```json
[
  {
    "id": "release-notes",
    "kind": "sign-off",
    "title": "Approve the release notes",
    "detail": "Draft is ready; nothing ships until this is approved.",
    "path": "/path/to/project/docs/release-notes.md",
    "since": "2026-01-15"
  }
]
```

While the file does not exist, the pane says nothing is waiting and shows the exact path where the list will be, which is the quickest way to check a hand-made file is in the right place.

### 3. Open the pane

Type:

```
/attention
```

The pane opens and the command reports how many items are open and which file they came from. Other forms of the command: `/attention all` (every project, see [All projects](#all-projects)), `/attention digest` (the last 24 hours, see [Digest](#digest)), `/attention mode off|partial|full`, `/attention log` and `/attention setup`. On a wide terminal the pane also opens by itself when a session starts; on a narrow one, use the command.

### 4. Claude keeps the list current

You do not need to set anything up. In every project where the mod is active:

- **Claude is told about the list.** The mod adds a short section to Claude's system prompt: add an item in the same turn in which you ask the person for something, and mark it done when it is settled. No line in `CLAUDE.md` is needed.
- **Claude has two tools for it.** `attention_add` adds an item (or updates the one with that id), with the kind of answer it needs, and `attention_resolve` marks one done. They create the file if it does not exist, keep every other entry as it is, and refuse to touch a file that is not valid JSON, so the list cannot be broken by a half-finished edit.
- **A missed ask is flagged.** When Claude's answer asks you for something (a question, "let me know", "I need your approval") and no item was added during that turn, the pane shows a line saying so, which stays until an item is added or you clear it, with two buttons: **Ask Claude to list it** sends Claude one short prompt to add what it asked for, and **Dismiss** clears the line. Turn on the *Ask Claude automatically* option to have the prompt sent without the press.
- **You see it without the pane.** The status line shows `3 waiting on you` while anything is open, and a new item raises a toast once.

The check for a missed ask is a list of phrases, in English and Chinese. It will sometimes flag an answer that only asked a rhetorical question; dismiss it. It is there for the case that matters: Claude waiting on you while the list says nothing is.

To turn the instruction and the tools off and keep the list yourself, switch off *Tell Claude to keep the list*. A line in `CLAUDE.md` still works either way:

```
Keep `.claude/action-items.json` current. Add an item whenever something needs me:
a decision, a sign-off, a review, or a step only I can do. Give each item a kind
(blocked, decision, sign-off or review), a one-line title, a short detail, and the
full path of the file to look at. Set `done` to true when it is resolved; do not
delete resolved items.
```

### 5. Resolve items

A **Done** button on a blocked item and a **Reviewed** button on a review item close it from the pane. Otherwise, when something is dealt with, Claude marks it done; you can also set `"done": true` on the item yourself. The item leaves the open groups and is counted on the `N done` line at the bottom. Keeping resolved items in the file gives you a record; delete them whenever you want a clean slate.

### 6. Answer in the pane

Each open item is drawn with the control its question needs. Claude says which when it adds the item; when it does not, the item's kind decides.

```
Decide (2)
1. Which checks should block a merge?                      2d
   [x] Lint   [ ] Unit tests   [x] Type check   [ ] E2E
   [ Submit 2 selected ]  [ Reply… ]

2. Choose the hosting region
   Claude recommends: Tokyo is nearest to most users.
   [ Tokyo (recommended) ]  [ Singapore ]  [ Frankfurt ]  [ Reply… ]

Blocked on you (1)
3. What should the API base URL be?
   > Type your answer                               (enter to send)

Sign off (1)
4. Approve the release notes
   [ Approve ]  [ Reject ]  [ Reply… ]
```

| The question | What you see | What a press does |
|---|---|---|
| Yes or no (`confirm`) | **Accept** / **Reject** under a recommendation. Otherwise worded for the kind: **Approve** / **Reject** on a sign-off; one button, **Done**, on a blocked item; one, **Reviewed**, on a review item | Answers at once. **Done** and **Reviewed** also close the item |
| One of several (`choice`) | A button per option; the one Claude would pick is marked `(recommended)` | Answers at once with that option |
| Several at once (`multi`) | A tick per option, with Claude's picks ticked to start, and **Submit N selected** | A press on an option ticks or unticks it; nothing is sent until Submit |
| Something only you know (`text`) | A field | Enter sends what you typed |

Every item that is not itself a field also has **Reply…**, which opens a field under it: use it when none of the buttons says what you mean ("neither, use Sydney"). **Cancel** puts the field away.

When you answer, three things happen:

1. The mod writes your answer onto the item in the list file: `response`, with `selected` (the options you picked) or `note` (what you typed), and the time.
2. The controls are replaced by a line recording it, for example `You chose: Lint, Type check`, with a **Change** button. Change takes the answer back and asks again; Claude is not told until you answer anew.
3. The mod sends Claude a short prompt naming the item, so Claude reads your answer from the file, acts on it and marks the item done.

If you would rather answer without Claude starting a turn, turn off the **Tell Claude when you answer** option: your answer is still saved in the file, and Claude sees it the next time it reads the list.

Before writing, the mod reads the file again and compares the item with what the pane drew. If the question was reworded or its options changed in between, nothing is written and a toast says `The question changed; look again.`, so a yes never lands on wording you did not see.

In the mobile app, which draws no fields yet, the buttons work and a `text` item says to answer in the chat.

### 7. Use it in another project

Nothing to install again if you chose user scope. Repeat steps 2 and 4 in the other project. Each project's pane shows only that project's list.

## Keyboard

`/attention` asks for the keyboard for the pane (it is refused while you are typing in the prompt or a dialog is open) and starts on the first unanswered item. The item that has the keyboard is marked with `▶` and drawn inside a border; while the pane has the keyboard the other items get matching padding so nothing shifts.

Keys act only on that item, so a key never answers another one:

| Key | What it does |
|---|---|
| `y` / `n` | Yes and no on a yes-or-no item. An item with one button (**Done**, **Reviewed**) takes `y` only |
| `1`–`8` | The options in order: picks one, or ticks and unticks it on a several-at-once item |
| `s` | Sends the ticks (once at least one is ticked) |
| `r` | **Reply…** |
| Enter | Presses the focused button, or sends what you typed in a field |
| Tab / Shift+Tab | Tab moves through the controls; Shift+Tab goes back where your terminal supports it |

The hint line at the bottom of the pane lists only the keys the item has right now. While a reply field is open the item has no shortcuts, so what you type is never taken for a key. The mobile app has no keyboard use.

One limit: moving the keyboard to the first item when you run `/attention`, into the reply field after `r` and back on Cancel, and off a control that disappears could not be checked by the tests. Check them in a live session.

The views that `/attention log`, `/attention setup`, `/attention all` and `/attention digest` open do not take the keyboard, so you type in the prompt as usual. Their Close button works by pointer; run plain `/attention` to go back to the list.

## File format

The file is a JSON array. Each item is an object:

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Stable identifier, unique within the file |
| `kind` | yes | One of `blocked`, `decision`, `sign-off`, `review` |
| `title` | yes | One line saying what is needed |
| `detail` | no | One or two sentences of context |
| `path` | no | The file or folder to look at. A full path is easiest to find from anywhere |
| `since` | no | The date the item was raised |
| `done` | no | `true` removes the item from the open groups and counts it as done |
| `recommendation` | no | Claude's proposed answer, one short sentence, shown above the controls until answered |
| `answer` | no | The answer the item needs: `{ "type": "confirm" \| "choice" \| "multi" \| "text", "options": [...], "recommended": [...] }`. See below |
| `response` | written by the mod | `accepted` or `rejected` for a yes or no; `answered` when you picked options or typed |
| `selected` | written by the mod | The options you picked, in the order they are listed |
| `note` | written by the mod | What you typed, exactly as typed |
| `respondedAt` | written by the mod | When you answered, as an ISO timestamp |

The pane groups open items by kind, in this order:

| Kind | Heading in the pane | Heading colour | Use it for |
|---|---|---|---|
| `blocked` | Blocked on you | Error colour (red in the default themes) | Work that cannot continue until you act |
| `decision` | Decide | Warning colour (amber) | A choice that is yours to make |
| `sign-off` | Sign off | Success colour (green) | Finished work waiting for your approval |
| `review` | Review | Suggestion colour (blue) | Something worth reading, with no deadline |

The colours are Claude Code theme colours, so they follow whichever theme you use. Open items are numbered down the pane, across the groups, so you can refer to one by number ("do item 3"). A long title, detail or path wraps under its own text, clear of the number. Beside the title the pane shows how long the item has waited, from `since`: `today`, `2d`, `3w`. A command you are asked to run is drawn in the colour the prompt uses for a shell line, so it stands out from the dim detail around it: anything between backticks, or a line written as `! …` up to its end.

The `answer` field:

| `type` | `options` | `recommended` |
|---|---|---|
| `confirm` | not used | not used |
| `choice` | 2 to 8 labels, each different, at most 60 characters | at most one of the labels |
| `multi` | the same | any of the labels |
| `text` | not used | not used |

Without an `answer`, an item with a `recommendation` gets **Accept** and **Reject**, whatever its kind, as in 0.4.0. Without either, a sign-off, a review and a blocked item get the buttons of their kind, and a decision gets **Reply…** alone. An `answer` that breaks the rules above (a hand edit, say) is passed over and the item is drawn the same way; `attention_add` refuses such an answer and says what to put right. It also refuses an `id` that is not 1 to 64 letters, digits, dots, dashes or underscores.

A complete example:

```json
[
  {
    "id": "api-key",
    "kind": "blocked",
    "title": "Add the API key to .env",
    "detail": "Only you can create this file.",
    "path": "/path/to/project/.env.example",
    "since": "2026-01-15"
  },
  {
    "id": "hosting-region",
    "kind": "decision",
    "title": "Choose the hosting region",
    "detail": "Three options are compared in the note.",
    "path": "/path/to/project/docs/hosting.md",
    "recommendation": "Tokyo is nearest to most users.",
    "answer": { "type": "choice", "options": ["Tokyo", "Singapore", "Frankfurt"], "recommended": ["Tokyo"] },
    "since": "2026-01-15"
  },
  {
    "id": "merge-checks",
    "kind": "decision",
    "title": "Which checks should block a merge?",
    "answer": { "type": "multi", "options": ["Lint", "Unit tests", "Type check", "E2E"], "recommended": ["Lint", "Type check"] },
    "since": "2026-01-15"
  },
  {
    "id": "release-notes",
    "kind": "sign-off",
    "title": "Approve the release notes",
    "path": "/path/to/project/docs/release-notes.md",
    "since": "2026-01-16"
  },
  {
    "id": "migration-plan",
    "kind": "review",
    "title": "Read the migration plan",
    "path": "/path/to/project/docs/migration-plan.md",
    "since": "2026-01-16"
  },
  {
    "id": "logo",
    "kind": "decision",
    "title": "Pick a logo",
    "done": true
  }
]
```

Nothing in the file is dropped silently:

- An item with a `kind` outside the four values is shown last, under **Other**.
- A field of the wrong type (a number where a sentence should be) is left out of the drawing, and written back as it was.
- An entry without an `id` or a `title` cannot be shown; the pane counts such entries on a line of its own.
- When two items share an `id`, both are shown, the pane says so, and only the first has controls.
- If the file stops being a valid JSON array (a half-finished edit, say), the pane says so and keeps showing the last list it could read until the file is repaired.
- If the file does not exist, the pane says nothing is waiting and where the list will be created.

## Options

| Option | Default | Meaning |
|---|---|---|
| Action items file (`file`) | `.claude/action-items.json` | Where the list lives. A path relative to the project root, or an absolute path |
| Tell Claude when you answer (`tellClaude`) | on | After you answer an item in the pane, send Claude a short prompt so it acts at once. Off: the answer is only saved in the file |
| Tell Claude to keep the list (`instructClaude`) | on | Add the instruction to Claude's system prompt and register the `attention_add` and `attention_resolve` tools. Off: the mod only reads the list |
| Ask Claude automatically when an ask is missed (`autoCapture`) | off | When an answer asks you for something and the list did not change, send Claude the prompt to list it without waiting for you to press the button. Costs one short extra turn each time it fires |
| Notify when something is blocked on you (`notifyBlocked`) | on | Raise one notification when a blocked item appears while you are away. See [Notifications](#notifications) |
| Minutes before you count as away (`notifyAwayMinutes`) | 10 | How long without activity before you count as away. `0` means always away. A value that is not a number, or is negative, means 10 |
| Show the item's title in the notification (`notifyIncludeTitle`) | on | Off: the notification only says an item is blocked and waiting on you. The reminder of items waiting too long then carries no title either |
| Remind me of items that have waited too long (`nudgeStale`) | on | While you are away, from `digestHour`, one reminder a day per list when items have waited `staleDays` days or more. See [Waiting too long](#waiting-too-long) |
| Days before an item counts as waiting too long (`staleDays`) | 2 | Whole days. 1 or more; anything else means 2 |
| Tell me once a day that the digest is ready (`digestDaily`) | on | Once a day, from `digestHour`, when the last 24 hours in the project saw activity. Off: nothing is sent; `/attention digest` still works. See [Digest](#digest) |
| Hour of the daily digest (`digestHour`) | 9 | The local hour, 0 to 23, from which the daily digest is delivered. Anything else means 9 |

Change them in the plugin's settings in the config menu. Use a relative path to give every project its own list at the same place, for example `docs/action-items.json`. An absolute path points every project at one shared list.

## Delegated answers

Off by default. When on, the mod can hand routine items to a separate AI agent, called a delegate, that answers in your place under a persona you chose, so a long run keeps moving while you are away. Anything sensitive, and anything the mod is unsure of, still comes to you.

### Modes

Set the mode with `/attention mode off|partial|full`, or in `/attention setup`. Only you can: the command works from your own prompt (the composer, Remote Control or a Slack ping) and is refused from scripts, the SDK or another session. The mod gives Claude no tool that changes the mode. See the limits below for the gaps.

| Mode | Comes to you | Goes to the delegate |
|---|---|---|
| `off` | everything | nothing |
| `partial` | the floor, security and permission requests, and anything the mod is unsure of | the rest |
| `full` | the floor, and anything the mod is unsure of | the rest |

The floor is always yours, in every mode: credentials and secrets, irreversible actions (delete, drop, force-push, overwrite, migrate), publishing (push, merge, release, deploy), spending money or quota, and anything outside the project folder. You can reserve more categories in setup. You cannot remove a floor category.

### How an item is judged

For each new open item the mod reads the item's own words (title, detail, recommendation, options and path), not the `kind` Claude gave it. A `sign-off` counts as a permission request.

1. Rules first. A word list for each category. A hit on a category reserved in the current mode sends the item to you, and the classifier is never asked, so text written to talk it round changes nothing.
2. Then a classifier, a small Claude model that labels the item. A clean `routine` goes on. In `full` mode a `security` or `permission` label goes on too, unless you reserved that category in setup; in `partial` mode both stay with you. Any other label, `unsure`, or an error sends the item to you.

Any doubt goes to you. The lists are broad on purpose: a false hit costs you one question.

Some items are never delegated:

- Items open when you turn delegation on stay with you. Only items listed afterwards are judged.
- Items with nothing to pick: a blocked or review item with no answer set (the pane's **Done** or **Reviewed**), and an item that asks for no answer.
- An item you overturned, or the delegate escalated. It stays yours for good.
- Any item while delegation is paused, and in a session that does not hold the delegation lock (see the limits below).

The pane shows why an item stayed with you, for example `kept for you: publish`.

### How a delegate runs

The mod runs the delegate itself:

- It writes a run folder under `~/.claude/attention-panel/runs/` with the persona and the item. Folders older than seven days are removed at session start.
- It starts `opencode run --standalone` in that folder, with the persona's model and a config that denies every tool. The config goes to opencode inline in its environment, not as a file, and config files in the folder are ignored. The default is the local `ollama/qwen4:35b-a3b-nvfp4`. A persona may name another model, including a cloud one.
- It reads the answer only from opencode's own output. The last line that is JSON with an `answer` counts. The answer must fit the item: an option exactly as written, a yes or no for a confirm, text of at most 2,000 characters, and reasoning of at most 600. Anything else goes to you.
- If you use cmux, it opens a pane beside the chat that follows the run's progress. The pane only shows. Nothing is read back from it, and closing it does not change the answer. Without cmux there is no pane and the run goes on.
- It checks the run files again after the run. If the persona or the item changed, the answer is thrown away.

An answer of `escalate`, a timeout, a bad answer, a non-zero exit or a failure to start sends the item to you with the reason.

Limits, set in setup:

- Time limit: 600 seconds a run, to leave room for a cold model load (one took 263 s). At the limit the mod stops opencode and the item comes to you.
- For a model that is not `ollama/...` (a cloud model, say), the run config holds only the policy. That provider must already work for standalone opencode on its own. This is not verified live.
- Budget: 20 delegated or rule answers a session. At the limit, delegation pauses and the pane shows a band with **Resume**. Resume starts the count again.
- Three failed runs in a row also pause it, with the same band and **Resume**.
- If opencode is not installed, delegation turns itself off and the band says so. Install opencode and set the mode again.

The count and the pause belong to the session. A new session starts at zero. The mode stays.

### Personas and setup

A persona is a name, a model and instructions: what it knows, what it values and what it must always hand back to you. Three come with the mod:

- `aec-expert`: architecture, engineering and construction. Hands back life safety, structural sign-off and professional liability.
- `ma-banker`: mergers and acquisitions. Hands back anything binding, price-setting or involving material non-public information.
- `generalist`: a careful senior engineer who prefers the reversible and recommended option. This is the default.

`/attention setup` opens setup in the pane. Every step has Back and Skip. On step 1 Back reads Close, and on step 6 Skip reads Close without saving.

1. Mode.
2. Persona: a starter, one you made, or a new one.
3. New persona: a name, a field, what it cares about and what it must hand back to you. The mod writes the instructions from a fixed template. No model is used.
4. Model: pick from `ollama list`, or type a cloud model. **Test the model** sends one dummy item through the same runner and shows the answer and the time.
5. Limits: budget, time limit, extra categories to reserve, your standing rules (with **Delete**), and **Export log**.
6. Summary, then **Save**.

Setup needs fields and lists, which the mobile app does not draw. There, run setup in a terminal.

### In the pane

- The header shows `Delegation: mode · persona · count/budget`, and the status line shows the mode.
- A delegated answer says `Answered by <persona>`, shows the reasoning, and has an **Overturn** button beside **Change**. Overturn takes the answer off, makes the item yours for good, and tells Claude to wait for your answer.
- An item kept for you shows `kept for you: <reason>`. When the delegate escalated it, its reasoning is shown dimmed beneath.
- The item a delegate is answering now shows `delegate answering…`.
- When delegation is paused the header shows a band with the reason and, for a budget or failures pause, **Resume**.
- In a session that is not the one delegating, the header says so.

### Standing rules

On an item you answered, **Always answer this way** saves a rule: the title, detail, answer type and options exactly as written, and your answer. A later item that matches all four exactly gets that answer, marked `Answered by a standing rule`. One changed word in the detail means no match.

Rules apply only while delegation is on, and only to an item the gate would have given to the delegate, so a floor item is never answered by a rule. A rule answer counts against the budget. You list and delete rules in setup.

### The log

`/attention log` shows the latest entries in the pane. Setup exports the whole log as JSON Lines to a path you give. An entry holds the time, the item's id and title, who answered (a rule, a delegate, you, or the item went to you), the rule hits, the classifier's label, the persona, the model, the answer, the reasoning, how long it took, and whether it was overturned. Your own answers are logged while delegation is on. Titles and reasons are clipped to 200 characters, a typed answer to 500 and reasoning to 600. Each project keeps its newest 1,000 entries, and no more than 256 KB of them. At session start the log, verdicts and lock of any other project untouched for 30 days are dropped; its settings stay.

### What Claude is told

Claude is always told about a delegate's or a rule's answer, in fixed words with no item text: who answered, the item's id and the list file. That holds even with *Tell Claude when you answer* off, since an answer Claude never hears about does not keep a run moving. That option still controls the prompt after your own answers. Claude acts on a delegate's answer at once, so an overturn cannot undo work already done. This is why irreversible actions are on the floor.

### Limits to know about

- The guard on the delegation files is a guard against mistakes, not a sandbox. The mod refuses Claude's file tools and shell commands that name `~/.claude/attention-panel/`, but Claude runs as your user account. A deliberate attempt, for example replacing the opencode program, is not prevented. Only an OS sandbox or a separate account does that.
- The run files are re-checked after each run, and a change voids the answer. That catches an edit the guard missed. It does not catch an edit put back before the run ends, nor a replaced opencode.
- On opencode 2.5.1 the policy does not block its "Code Mode" tool. In review it ran without file, shell, web or MCP access, but the policy alone does not stop it.
- A cloud model sends the item's text, with the persona, to its provider. The local default stays on your machine. The classifier is a Claude (haiku) call and sends nothing the session does not already hold.
- Only one session per project delegates. It holds a lock in the mod's store, renewed once per routing pass (about every 5 seconds) and taken over after 30 seconds of silence. Other sessions show the items, take your answers, and say that delegation runs elsewhere. If the session holding the lock stalls for more than 30 seconds (for example a suspended laptop) while a delegate is running or queued, the session that takes over can run that item's delegate again: a second model call, and with a cloud model a second send of the item text. Only one answer can land.
- The policy denies every tool, so delegates are meant to answer from the item alone. See the Code Mode limit above.
- The mode, personas, standing rules, owner-only ids, the log and the lock live in the mod's store: a JSON file Claude Code keeps for the plugin under your Claude Code configuration folder. The guard covers `~/.claude/attention-panel/`, and the mod cannot name the store's path, so the guard does not cover it. The mod gives Claude no tool that changes these, but Claude's ordinary file tools could edit that file (for example a persona's instructions, or the mode).
- Claude writes the list file, so it could write an answer onto an item itself, even one marked `answeredBy: "delegate:…"`. Preventing that is out of scope: such an answer is drawn as the delegate's, labelled, and can be overturned like one.

### Requirements for delegation

- `opencode` on the path.
- Ollama, with the model pulled, for the default model (`ollama pull qwen4:35b-a3b-nvfp4`). A cloud model needs an account with its provider.
- `cmux`, optional. It gives the progress pane.

## Second opinion

A **Second opinion** button on an open item asks your active persona which way it leans and why. The comment is for you to read. It never answers the item, and Claude is never told about it.

It works with delegation off, on any kind of item, and on the mobile app. There is no key for it.

### What you do and what you see

1. Press **Second opinion** under an open item that has no answer. The button is on the first item with a given `id`, and not on an answered item.
2. A dim line appears under the item: `Second opinion from <persona>: waiting…` while the request is queued, then `thinking…` while the model runs.
3. When it is in, the line reads `Second opinion from <persona> (<age>): <leaning>. <reasons>`. The age is `today`, `2d` or `3w`, as for an item.
4. The button now reads **Ask again**. Pressing it asks again, and the new comment replaces the old one.

Nothing is sent to a model until you press the button. The persona is the one active in setup at the moment you press. If it is deleted before the run starts, the run uses `generalist`, then the first persona, and the comment names the persona that was used.

If the run fails, times out or gives something unreadable, a toast says `Second opinion failed: <short reason>` and nothing is drawn under the item (after Ask again, the previous comment stays). If `opencode` is not found, the toast says `opencode was not found.` Too many waiting gives `Too many second opinions waiting.`

### What it is not

- It is never an answer. It is not a button or a tick, it does not choose an option, and it writes no `response`.
- It is never written to the list file. Claude reads and writes that file, so the comment is kept in the mod's store.
- Claude is never told about it: no prompt, no tool result. A request sends nothing to Claude. Claude's ordinary file tools could still read the comment from the mod's unguarded store file, as they could read the settings; the run folder is guarded.

What the model writes is cleaned of terminal control characters and look-alike text tricks (zero-width and direction-changing characters) before it is stored or drawn. It is drawn as plain dim text, so a command between backticks in it is not drawn as a command.

### How it runs

It runs as a delegate does: `opencode run --standalone` in a run folder with the persona and the item, the persona's model, a config that denies every tool passed inline (see the Code Mode limit under [Limits to know about](#limits-to-know-about)), and the delegation time limit from setup. The run files are checked again after the run, and a change voids the comment. A comment is at most 120 characters of leaning and 600 of reasons, both required.

- One `opencode` run at a time in a session (the gate's classifier can run during one). A comment waits behind delegate jobs, and when both are queued the delegate goes first.
- A comment that is running is never cancelled. A delegate that arrives meanwhile waits for it, at most the time limit, or runs beside another session's delegate run.
- One request per item at a time: pressing again while it waits or runs does nothing. At most 5 requests wait. The queue is in the session's memory, so a session that ends or starts again drops the requests still waiting.
- Two sessions on one project can each run a comment at once. Delegate runs take the project's lock; comments do not. The `waiting…` and `thinking…` lines show only in the session you pressed the button in.
- A comment does not count against the delegate budget. A failed comment never counts as a failed run and never pauses delegation.

### When the comment goes away

The comment is shown only while the item is open, unanswered and as it was when you asked. It is dropped when the item is answered, closed, removed or reworded. A change to its title, detail, recommendation, kind, path, answer type or options counts as reworded, and so does a change to its recommended options. A request still waiting when that happens is dropped without a run, and one that finishes after it is thrown away.

Up to 100 comments are kept per project; past that the oldest go. They live in the mod's store, not in the list file, and are dropped with the rest of a project's data after 30 days untouched. The comment record keeps the item's wording as a hash, not as text. The decision log keeps the item's title as text (clipped to 200 characters), and the run folder keeps the item's title, detail, recommendation and options in `item.json` for up to 7 days. As with the settings, Claude's ordinary file tools could edit the store file; the guard does not cover it.

### Items kept for you

You can ask about an item the mod keeps for you (credentials, irreversible actions, publishing, spending, anything outside the project). The button is yours to press, so it works. With a cloud persona, pressing it sends the item's text to that provider. With the default local model, it stays on your machine. 0.7.0 is the first version that can write the text of a credentials or spending item to disk under `runs/`: it does so when you press the button on one.

Each run is logged. `/attention log` shows it as an `opinion` entry with the time, id, route and outcome; the leaning is in the log export only.

## All projects

`/attention all` opens the pane on a view of every project the mod has seen, so you do not have to go from session to session to find what is waiting. It shows the open items of each project, the project you are in first, then the others with the most recently active first.

```
All projects

claude-code-attention-panel (this project)  2 waiting
1. blocked  Need the production password  today
2. decision  Which database for the cache?  2d

payments-api  1 waiting
/Users/you/code/payments-api
1. sign-off  Approve the release notes  1d

old-site  list unreadable
/Users/you/code/old-site

[ Close ]
To answer, use the session in that project.
```

- Each project shows its folder's name, then its open items: the kind, the title (clipped to 60 characters) and how long it has waited (`today`, `3d`, `2w`). Blocked items come first, then the order of the file. At most 5 items a project, then `+ N more`. Other projects also show their path.
- At most 20 projects are read; the rest are summarised as `+ N more projects`.
- The pane does not scroll. With up to 20 projects and up to 5 items each, a short terminal can hide the end of the view, the **Close** button and the bottom line included; a taller terminal or fewer projects shows it all.
- A list that exists but is not valid, is too big, is a folder, or does not answer within three seconds shows `list unreadable` for that project. The others still draw.
- A list that does not exist yet is not an error. For the project you are in, the view says `nothing waiting`. Another project whose list does not exist is left out of the view and of the count, and takes none of the 20 places. A disk that never answers is read once, not again every five seconds: later reads wait on that one.
- While the view is open, the lists are read again every five seconds. Nothing is read for it while it is closed.
- It is read-only. There are no buttons on the items, and nothing is written to any list. At the bottom it says `To answer, use the session in that project.` An answer reaches Claude through the session that asked, so answering happens there.
- **Close** returns you to the list, and running `/attention`, `/attention digest`, `/attention log` or `/attention setup` replaces the view.

The status line adds ` · N in other projects` when open items wait elsewhere, for example `2 waiting on you · 3 in other projects`. The count is worked out at most once a minute, from the same lists (at most 20 projects), and is not worked out at all while no other project is registered.

### Which projects it knows

The mod keeps a list of projects in its store (the `projects` key). A session adds its own project once its list exists (at the start, or within five seconds of Claude creating the list), with the project root and the absolute path of its list, and again only when the stored time is over an hour old or the list's path changed. The root is the main checkout when you are in a git worktree, as for the list. So a project appears in the view after you have opened a session in it with this version and it has a list, and not before.

- At most 50 projects are kept. Adding one past that drops the one seen longest ago.
- A project not seen for 90 days is dropped the next time any session writes the list of projects.
- Two entries that point at the same list file are shown once.
- Entries are checked when read; one that is not whole is ignored.

### Limits of the projects list

The registry (`projects`), the record of notified items and the activity time live in the same unguarded store file as the settings and the log. Claude's ordinary file tools could edit that file. A hand-edited registry entry can make the mod read another file as a list. The read is read-only, the file is parsed as JSON and only an item's kind, title and age are shown, but the mod would read it. Entries that are not an absolute path or not whole are ignored.

## Notifications

When an item of kind `blocked` is still open and unanswered once you are away, the mod raises one notification: **Blocked in <project>**, with the item's title as its text. Nothing else in the list notifies on its own: not decisions, sign-offs or reviews. Two other notifications have their own options: the reminder of items that have waited too long (`nudgeStale`, see [Waiting too long](#waiting-too-long)) and the daily digest (`digestDaily`, see [Digest](#digest)).

- **Once for each item.** It is not raised again, even in another session, or in a session of another project that shares the same list file (the record is kept per list file). An id that comes back as a new item more than a day after its notification was taken back can notify again.
- **One for many.** When more than three new blocked items would notify at once, one notification says `N items are blocked in <project>`. It is taken back once none of them is still waiting.
- **Not before the delegate, but not for ever.** With delegation partial or full, a blocked item is held until the delegate has judged it or 10 minutes have passed: if the delegate answers it within that time, you are not notified; if it is kept for you (or the delegate fails or escalates), you are, once. An item queued behind others may be announced when the 10 minutes run out, and then taken back if the delegate answers it later.
- **Only when you are away.** You are away when you have done nothing for 10 minutes (the `notifyAwayMinutes` option). What counts as activity is what you do yourself: a prompt or a command you send (from the terminal, Remote Control or a Slack ping), the turn it starts, and a press, a submitted field or a move of the keyboard in the pane. Typing in a field does not count, until you submit it. Prompts sent by plugins, scripts, delegates, the mod itself, a `/loop` or other sessions do not count: they would keep you "active" exactly while Claude works on without you.
- **Shared across sessions.** Activity in one session counts for all of them (it is written to the mod's store at most once a minute), so being busy in one project does not make you away in another.
- **Only for what appears while a session runs.** Items already open when a session starts are never notified by it, and a session that starts later does the same. A list that does not exist yet starts empty, so its first items can notify.
- **Taken back when answered, where the channel supports it.** When the item is answered, closed or removed, the notification is cancelled. Any session on the project can do it, and only once. A channel that cannot take a notification back (a plain terminal bell, for example) leaves it where it is, and the mod counts it as done. If taking it back fails outright, the mod tries again at most twice more, a minute or more apart, and then leaves it.
- A notification that fails to send is not tried again.

Three options, in the plugin's settings:

| Option | Default | Meaning |
|---|---|---|
| `notifyBlocked` | on | Off: no blocked item is notified. The reminder of items waiting too long (`nudgeStale`) and the daily digest (`digestDaily`) have their own options |
| `notifyAwayMinutes` | 10 | Minutes without activity before you count as away. `0` means always away, which is useful for trying it. A value that is not a number, or is negative, means 10 |
| `notifyIncludeTitle` | on | Off: the notification says `An item is blocked and waiting on you.` and nothing of the item's title. Its heading, `Blocked in <folder name>`, still shows, on a locked screen too |

The notification goes through the channel Claude Code uses for your own notifications, so where it lands (desktop, phone) is decided there, not by this mod. The item's title is cleaned of control and invisible characters and clipped to 120 characters first.

Limits to know about:

- The store has no atomic operation. Each session claims the item in the store and reads the claim back before it notifies, so two sessions rarely both notify. It is best effort: in a rare race you could get two. You would not miss one.
- Notifications work only for projects with a session running. A project with no session is not watched.
- The notification is taken back only when the list is read cleanly. A deleted or unreadable list does not take it back until the list reads cleanly again.

## Waiting too long

An open item that has waited `staleDays` whole days or more (2 by default) counts as waiting too long. Its age is counted the way the pane draws it, from the date in its `since` field; an item with no readable date never counts.

- **In the pane.** Its age is drawn with a warning sign, for example `⚠ 3d`, and a dim line above the list counts them: `2 waiting 2 days or more` (`day` for one). The days are whole days from the date in `since`, which the tool writes as a UTC date.
- **Only what waits on you.** An item you have answered in the pane and Claude has not closed yet waits on Claude, not on you: it is not marked, counted or reminded of.
- **A reminder when you are away.** While you are away (the same `notifyAwayMinutes` and the same activity as [Notifications](#notifications)), the mod raises one notification for the project: **Waiting on you in <project>**, with the text `2 items have waited 2 days or more: <title>` (`1 item has waited 1 day or more` for one), the title being that of the item that has waited longest. With `notifyIncludeTitle` off the text stops at the count. Titles are cleaned of control and invisible characters and clipped to 80 characters.
- **Not before `digestHour`.** The reminder waits for the same local hour as the daily digest (9 by default), so a session left running overnight does not ping you at midnight, and the reminder and the digest arrive together.
- **Once a day per list.** At most one reminder per list file per local calendar day, even with several sessions open on it, or several projects that share one list file: a session claims the day in the mod's store (`nudged:<list file>`) and reads the claim back before it notifies. The store has no atomic operation, so this is best effort: in a rare race two sessions could both remind you. Nothing is claimed while you are active, so an absence later that day still gets its reminder. A claim dated after today (a hand edit, or a clock that once ran ahead) counts as no claim.
- **Taken back, where the channel supports it,** once nothing waits too long any more (answered, closed or removed). Only a list that was read cleanly takes it back; a missing or unreadable list does not. A reminder taken back is not raised again the same day.
- A project whose list does not exist yet has nothing waiting: nothing is marked and nothing is sent.
- A reminder that fails to send is not tried again that day. It is independent of `notifyBlocked`: `nudgeStale` turns it off. The marker and the count in the pane stay either way.
- Like the notifications, it works only for a project with a session running. With many projects open, each project's session sends its own reminder.

## Digest

`/attention digest` opens the pane on what happened in the last 24 hours, in every project the [All projects](#all-projects) view shows: the project you are in first (even with no list yet), then the others with a list, most recently active first, at most 20 (then `+ N more projects`). Another project whose list file does not exist is left out, its decision log activity (overturns, delegate runs) included.

```
Daily digest · Fri 18 Dec

claude-code-attention-panel (this project)
Asked (1): Which database for the cache?
Answered (3): by you 1 · by delegate generalist 1 · by a rule 1
Rotate the production key · Pick a region · Tabs or spaces
Overturned (1): Name the CSV row helper
Delegate: 4 runs · 1 escalated · 0 failed · 1 timed out · 2 comments asked for
Waiting longest: Approve the release notes · 4d

payments-api  quiet
/Users/you/code/payments-api
Waiting longest: Approve the release notes · 1w

[ Close ]
Nothing here is sent to Claude.
```

- **Asked**: items whose `since` date is today or yesterday. It is a cut by date, not by the hour: `since` usually holds a date only, so an item raised early yesterday counts too. Both the local and the UTC date are accepted.
- **Answered**: items whose `respondedAt` is within the last 24 hours, with the exact counts by who answered: `by you`, `by delegate <persona>` (the three personas with the most answers; the rest as `+ N by other delegates`) and `by a rule`. The titles follow on the next line.
- **Overturned**: answers you overturned in the last 24 hours, from the project's decision log (the time of the overturn, or of the entry for one logged before 0.9.0).
- **Delegate**: the delegate runs in the last 24 hours (answered, escalated, failed, timed out) and the second opinions asked for. `Delegate: none` when there were none.
- **Waiting longest**: the open item that has waited longest, and its age, shown on a quiet day too. An item answered and not yet closed does not count. Only the newest 500 items of the list are looked at, so in a longer list an older item may be missed.
- At most 5 titles a section, then `+ N more`. A section with nothing says `none`. Titles and persona names are cleaned and clipped to 60 characters.
- A project with nothing in the window is drawn as `quiet` beside its name, with only its waiting-longest line under it. A list that exists and cannot be read says `list unreadable`, and shows only what its decision log holds (overturns, delegate runs).
- The lists are read as the All projects view reads them (by range, three seconds at most each), the decision logs from the mod's store. While the view is open it is read again every five seconds. It is read-only: no buttons on items, nothing written, nothing sent to Claude, no process or model run. **Close** returns you to the list.
- Only the newest 500 items of a list and the newest 1,000 log entries are looked at.
- The pane does not scroll. The view lists up to 20 projects with up to 5 titles a section, so a short terminal can hide its end, the **Close** button and the bottom line included; a taller terminal or fewer projects shows it all.

### Once a day

From `digestHour` (9 by default, local time), a session checks at most every 10 minutes whether its project's last 24 hours held anything: an item asked or answered, an overturn, or a delegate run (second opinions alone do not count). If so, it tells you once:

- a toast, `Daily digest ready: /attention digest`, when you are at the keyboard of this session (its own activity, or its start, within `notifyAwayMinutes`). If you are active only in another session, nothing is sent and the day is not claimed: this session tells you when you come back to it, or by a notification once you are away;
- a notification through your own channel when you are away (as `notifyAwayMinutes` decides), titled **Daily digest · <project>**, with counts only: `1 asked, 3 answered (1 by delegates), 1 overturned`. No title of any item is in it, and it is not taken back.

Once per list file per day, even with several sessions open on it, several projects sharing the list, or after a restart: the day is claimed in the mod's store (`digest:<list file>`) and read back before anything is sent. As with the reminder this is best effort: in a rare race two sessions could both tell you. A claim dated after today counts as no claim. A quiet day sends nothing and claims nothing, so activity later that day is delivered at the next check. A project whose list does not exist yet still counts its decision log. A delivery that fails is not tried again that day. `digestDaily` off sends nothing; `/attention digest` still works. Like the notifications, it works only for a project with a session running, and with many projects open each project's session sends its own; `/attention digest` shows them all.

## Troubleshooting

| What you see | Likely cause | What to do |
|---|---|---|
| The pane does not appear at start | The terminal is too narrow for a pane to open unasked | Run `/attention`, or widen the terminal |
| "Nothing is waiting on you" with a path under it | The list does not exist yet | Nothing to do: Claude creates it at that path the first time it needs you. Change the `file` option to keep it elsewhere |
| "Claude asked you for something that is not in this list" | An answer contained a question or a request and no item was added in that turn | Press **Ask Claude to list it**, or **Dismiss** if it was not a real ask |
| Claude never adds items | *Tell Claude to keep the list* is off, or the installed version is older than 0.4.0 | Turn the option on; update the plugin |
| The pane shows a different project's items | The `file` option is an absolute path | Set it back to a relative path |
| In a worktree the pane shows the main checkout's list | Intended: one list per project | Set an absolute path if you really want a per-worktree list |
| An item is missing | `done` is `true`, or the entry has no `id` or `title` (the pane then shows "1 entry could not be shown") | Correct the item |
| "The action list is not a valid JSON array" | A syntax error, or the top level is not an array | Fix the file; the pane refreshes within five seconds. Until then it shows the last list it could read |
| An item shows no controls | It is already answered (press **Change** to answer again), or another item above it has the same `id` | Press Change; give each item its own `id` |
| `The question changed; look again.` | The item was reworded, or its options changed, between the pane drawing it and your press | Read the item as it now stands and answer again |
| A `text` item says "Answer this one in the chat." | The mobile app draws no fields yet | Answer in the chat, or on another device |
| An item has only **Reply…** | It is a decision with no recommendation and no `answer` | Reply in words; ask Claude to give options next time |
| Claude edits the file itself instead of calling `attention_add` | The mod's tools did not connect when the session started (seen on a start-up where many MCP servers timed out together) | Nothing is lost: the pane reads the file whoever wrote it. Restart the session to get the tools back |
| Pressing a button says the list could not be updated | The file changed to invalid JSON, or is not writable | Fix the file and press again |
| `/attention` is not recognised | The mod is not installed or not active in this session | Run the install command again and check the scope |

## What the mod touches

- With delegation off, and until you press Second opinion, it reads one file: the action list, every five seconds and at the start and end of each turn. A file that has not changed costs that one read and nothing more. It also reads its own settings and its stored second opinions (`opinions:<project>`) in the mod's store on every routing pass, and the tool guard checks each tool call Claude makes.
- With delegation off, and unless you press Second opinion (see below), it writes to that same file in two cases, and touches no other file:
  - when you answer an item in the pane: it sets `response`, `respondedAt` and, as the answer has them, `selected` or `note` on the one item (and `done` for a press on Done or Reviewed); a press on Change removes them again;
  - when Claude calls `attention_add` or `attention_resolve`: it adds, updates or marks done the one item named. Every other entry, and every field it does not know, is written back unchanged. These two tools run without a permission prompt: the mod answers them itself, and the one list file is all they can change. Changes to the file take turns, so two of them at once cannot overwrite each other.
- It adds one section to Claude's system prompt, describing the list and when to update it. The section names the file path and nothing from the file.
- It reads the text of Claude's final answer of each turn, in memory, to check it against a list of asking phrases. The answer is not stored, logged or sent anywhere.
- It submits a prompt to Claude in two cases (three with *Ask Claude automatically* on): when you answer an item in the pane, and when you press **Ask Claude to list it**. With delegation on there are more: when a delegate or a standing rule answers an item, and when you press **Overturn**. Those prompts are fixed words too; see [Delegated answers](#delegated-answers). Each prompt is fixed text plus, for an answer, the item's `id` and one of the words `accepted`, `rejected` or `answered`. No title, detail, recommendation or option is ever included, and neither is what you typed in a field: Claude reads the answer from the file. So nothing written in the file or by Claude is passed back to Claude as if you had typed it.
- It sets one status line entry and raises a toast when a new item appears. The toast shows the item's title.
- It runs one command, `git rev-parse --git-common-dir`, in the project root, once per session, to find the main checkout. With delegation on it also runs `opencode`, `cmux`, `ollama list` (in setup) and a few file commands, as described under Delegated answers.
- With delegation on it also writes delegate and rule answers onto items in the list; writes the run files and `progress.log` under `~/.claude/attention-panel/runs/`; writes a log export to a path you give; logs your own answers; and runs `opencode`, `tee`, `cmux` and `ollama list`. It keeps the mode, personas, standing rules and decision log in the mod's own store, not in the project. Second opinions are kept there too, up to 100 a project.
- When you press **Second opinion** it runs `opencode` (and `tee`, and `cmux` if you use it) as a delegate run does, with the persona's model, even with delegation off. It writes the run files and `progress.log` under `~/.claude/attention-panel/runs/`, stores the comment and a hash of the item's wording in the mod's store (`opinions:<project>`), writes a log entry (`log:<project>`), and runs `mkdir` for the run folder. It sends Claude nothing and writes nothing to the list file. The item's text goes to the persona's model, which is a cloud provider if the persona names one. See [Second opinion](#second-opinion).
- At every session start, whatever the mode, it removes run folders under `~/.claude/attention-panel/runs/` older than 7 days, and it lists the keys of its own store and drops the log, verdicts, lock and second opinions of any other project untouched for 30 days. Settings are kept.
- It makes no network requests itself. With delegation on, or when you ask for a second opinion, the persona's model may: see [Delegated answers](#delegated-answers) and [Second opinion](#second-opinion).
- It keeps what you have begun and not sent (ticks, an open reply field) in the session's memory, not in the file.
- It keeps a registry of the projects you have used it in under the store key `projects` (the root and list path of each, and when last seen; at most 50, none older than 90 days), and a record of the notifications it has raised for each list under `notified:<list file>` (the item ids, when, by which session, whether it was taken back, and the batch it was announced in; the newest 200 a list). These records (`projects`, `notified:<list file>`, and the claims `nudged:<list file>` and `digest:<list file>` below) are not swept automatically; they are small and bounded. To clear one, close Claude Code and delete its key from the mod's store file. It keeps the time you were last active under `active`.
- When you run `/attention all`, and every minute for the status line count, it checks which registered list files exist and reads those of the other registered projects (at most 20), read-only. It writes to none of them and tells Claude nothing. It shows only each item's kind, title and age.
- When a blocked item is still open and unanswered once you are away, it raises a notification through your own notification channel, and cancels it when the item is answered, where the channel supports that. It sends Claude nothing and writes nothing to the list.
- For items waiting too long, it keeps the day it last reminded you of each list under `nudged:<list file>` (the day, which session, whether it was taken back), and raises at most one reminder a list a day while you are away, from `digestHour`, taken back once nothing waits too long. See [Waiting too long](#waiting-too-long).
- For the digest, it keeps the day it last told you of each list under `digest:<list file>` (the day and which session), and raises at most one toast or notification a list a day. When you run `/attention digest`, and every five seconds while that view is open, it reads the same lists as `/attention all` (read-only) and the decision logs in its store. When you overturn an answer, the log entry records when (`overturnedAt`). See [Digest](#digest).
- It registers one command (`/attention`), one pane and two tools.

The mod is a few files in [`hooks/`](hooks/): `register.tsx` holds the hooks and the pane. Read them before installing.

## Disclaimer

This software is provided "as is", without warranty of any kind. Use it at your own risk. The author accepts no responsibility or liability for any loss, damage or other consequence arising from its use, and offers no support, maintenance or guarantee that it will keep working with future versions of Claude Code. See the [LICENSE](LICENSE) for the full terms.

This is an independent project. It is not affiliated with, endorsed by or supported by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic.

## License

[MIT](LICENSE)
