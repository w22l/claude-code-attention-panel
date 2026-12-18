# Changelog

## 0.9.0

Reminders and the digest. 2026-12-19.

- Items waiting too long: an open item that has waited `staleDays` whole days or more (option, default 2) has its age drawn with `⚠` in the pane, and a dim line above the list counts them (`2 waiting 2 days or more`). An item you answered that Claude has not closed yet waits on Claude, not you: it is not marked, counted or reminded of.
- While you are away, and not before `digestHour`, one reminder a day per list file, **Waiting on you in <project>**, `2 items have waited 2 days or more: <title>` (the item that has waited longest; no title with `notifyIncludeTitle` off). Claimed once a local day in the store (`nudged:<list file>`) across sessions and projects sharing the list, best effort, and taken back, where the channel supports it, once nothing waits too long. `nudgeStale` (on) turns it off; the marker stays.
- `/attention digest` shows the last 24 hours of every project the all-projects view shows (this one first; another project with no list is left out): Asked, Answered with the exact counts by you, by each delegate persona and by a rule, Overturned, the delegate's runs and second opinions, and the item waiting longest. At most 5 titles a section, `quiet` for a project with nothing, `list unreadable` for a list that cannot be read. Read-only, and nothing is sent to Claude.
- The daily digest: from `digestHour` (default 9, local), once a day per list file when the last 24 hours held activity, a toast when you are at this session's keyboard or one notification with the counts only when you are away (active only in another session: nothing yet, and nothing claimed). Claimed in the store (`digest:<list file>`), best effort; quiet days send nothing. A claim dated after today counts as none. `digestDaily` (on) turns it off.
- The digest draws the item waiting longest on a quiet day too. The decision log records when an answer was overturned (`overturnedAt`). The claims are keyed by list file, like `notified:`, and are not swept.
- Fixed: notifications for blocked items were never sent when the list's path was long. 0.8.0 named each notification after the path and the item id, and the host refuses a key over 64 characters, so for most real projects the notification failed silently. Every notification key is now a hash of its parts, at most 36 characters. A 0.8.0 record of an item that was never notified has nothing to take back, and is not migrated.
- 499 tests in all; every 0.8.0 test still passes, with the notification keys it expects now built by the new key helper instead of spelled out, and the tests' host now refuses a key over 64 characters as the real one does.

## 0.8.0

All projects, and notifications when you are away. 2026-12-18.

- `/attention all` shows the open items of every project the mod has seen, the current one first, then the others by most recent activity: at most 20 projects and 5 items each (blocked first), with `+ N more`. A list that exists but cannot be read shows `list unreadable` and does not hold up the rest. A list not made yet says `nothing waiting` for this project; another project without a list is left out and not counted. It is read-only: no buttons on items, nothing written to any list, and it says `To answer, use the session in that project.` While it is open the lists are read every five seconds.
- The status line adds ` · N in other projects`. The count is worked out at most once a minute, and not at all while no other project is registered.
- A registry of projects in the mod's store: a session adds its project once its list exists (and again when the entry is over an hour old or the list moved), up to 50 projects, none older than 90 days. A project appears once you have had a session in it with this version.
- A `blocked` item still open and unanswered once you are away raises one notification through your own notification channel, once for each item, even with two sessions open on the project or two projects sharing one list file. More than three at once raise one notification. With delegation on, an item waits until the router has judged it or 10 minutes have passed, so one the delegate answers in that time never notifies. It is taken back, where the channel supports it, when the item is answered, closed or removed. An id reused a day after its notification was taken back can notify again.
- You are away after `notifyAwayMinutes` (default 10; `0` means always) without activity. Activity is your own prompts and commands, the turns they start, and presses, submitted fields and keyboard moves in the pane, in any session. Prompts from plugins, scripts, delegates, the mod or other sessions do not count. Items already open when a session starts are never notified.
- Three new options: `notifyBlocked` (on), `notifyAwayMinutes` (10), `notifyIncludeTitle` (on; off hides the item's title, though the heading `Blocked in <folder name>` still shows on a locked screen).
- Best effort across sessions: two sessions rarely both notify. The registry, the notified record and the activity time sit in the same unguarded store file as the other keys, and a hand-edited registry entry can make the mod read another file as a list (read-only; only kind, title and age are shown).
- 413 tests in all; every 0.7.0 test still passes.

## 0.7.0

Second opinion. Ask your active persona which way an open item leans, and why. Nothing is sent to a model until you press the button.

- A **Second opinion** button on every open, unanswered item, with delegation on or off. A dim line under the item shows the persona and `waiting…` or `thinking…`, then its leaning and reasons with their age. The button reads **Ask again** once a comment exists.
- It never answers the item: no button, no tick, no `response`. It is never written to the list file, and Claude is never told about it, in a prompt or a tool result. Comments live in the mod's store, up to 100 a project, and go when the item is answered, removed or reworded (a change of its recommended options included).
- It runs as a delegate does: `opencode run --standalone`, every tool denied by config (see the Code Mode limit in the README), the persona's model, inline config, the delegation time limit, the run files checked again afterwards. What the model writes is cleaned of control, zero-width and direction-changing characters and drawn as plain dim text, so a backtick span is not drawn as a command.
- One `opencode` run at a time in a session (the gate's classifier can still run during one). A comment waits behind delegate jobs; one that is running is never cancelled. At most 5 requests wait, one per item. Two sessions on one project can each run a comment at once.
- A comment does not count against the delegate budget, and a failed one never pauses delegation. A failure shows a toast.
- Items kept for you (credentials, irreversible actions, publishing, spending, outside the project) can be sent on request. With a cloud persona the item's text goes to that provider; with the local default it stays on your machine.
- Each run is logged as an `opinion` entry in `/attention log`.
- 314 tests in all; every 0.6.0 test still passes.

## 0.6.0

Delegated answers. A separate AI agent, under a persona you choose, can answer routine items while you are away. Off by default.

- Three modes, set only by you with `/attention mode off|partial|full` (from your own prompt, not from scripts, the SDK or another session) or in setup. `partial` keeps the floor, security and permission requests for you; `full` keeps the floor. The floor is credentials, irreversible actions, publishing, spending and anything outside the project.
- A gate for each new item: word rules first, then a classifier. A rule hit never reaches the classifier. Any doubt or error goes to you. Items open when you turn delegation on, items with nothing to pick (**Done**, **Reviewed**) and items you overturned stay with you.
- The panel starts the delegate itself: `opencode run --standalone` with a deny-all tool policy passed inline in its environment (no policy file), the local `ollama/qwen4:35b-a3b-nvfp4` by default or the persona's model, and a time limit. It reads the answer only from opencode's own output and checks it against the item. With cmux, a pane shows the run's progress; it is not read back. The run files are re-checked after each run.
- Three starter personas (`aec-expert`, `ma-banker`, `generalist`), and `/attention setup` in six steps: mode, persona, new persona, model (with a test), limits, summary.
- In the pane: `Answered by <persona>` with the reasoning, **Overturn**, `kept for you: <reason>` on held items (with the delegate's reasoning when it escalated), `delegate answering…` on the item being answered, a header with the mode, persona and count, and a band with **Resume** when delegation is paused.
- Standing rules: **Always answer this way** answers an exact repeat of a question. Never for floor items. Listed and deleted in setup.
- A budget of 20 delegated or rule answers a session, a pause after three failed runs in a row, and a pause with a band when opencode is not found.
- A decision log of every answer (yours too, while delegation is on) and every item sent to you (`/attention log`, export to JSON Lines in setup). Each project keeps its newest 1,000 entries, at most 256 KB; projects untouched for 30 days lose their log at session start.
- Claude is always told about a delegate's or a rule's answer, in fixed words with no item text, even with *Tell Claude when you answer* off.
- A guard that refuses Claude's file tools and shell commands naming the delegation files. It is a guard against mistakes, not a sandbox: Claude runs as your user, so a deliberate attempt is not prevented. On opencode 2.5.1 the policy does not block its "Code Mode" tool. Cloud models send the item text to the provider. One session per project delegates.
- The mod is now several files in `hooks/` instead of one.
- Live-test fixes: the run config now declares an `ollama/` model for standalone opencode (which does not find local models itself), the progress pane is closed by its full `surface:<n>` ref, and the default time limit is 600 s (a cold model took 263 s).
- 255 tests in all; every 0.5.0 and 0.5.1 test still passes.

## 0.5.1

Answer from the keyboard.

- `/attention` asks for the keyboard for the pane, starting on the first unanswered item (it is refused while you are typing in the prompt or a dialog is open).
- The item that has the keyboard shows `▶` and a border; while the pane has the keyboard the other items get matching padding so nothing shifts, and without it the layout is as before.
- Keys act only on that item: `y` / `n` for yes and no, `1`-`8` for options in order (pick, or tick on a several-at-once item), `s` to send ticks, `r` for Reply…. Enter presses the focused button or sends a field; Tab moves through the controls; Shift+Tab goes back where your terminal supports it.
- The hint line shows only the keys that item has right now. There are no shortcuts while a reply field is open, and none on mobile.
- One limit: moving the keyboard to the first item on `/attention`, into the reply field after `r` and back on Cancel, and off a removed control could not be checked by the tests. Check them in a live session.
- 75 tests in all, all passing.

## 0.5.0

Answers that fit the question. An item is no longer only accepted or rejected.

- Claude says what kind of answer an item needs, and the pane draws the control for it: yes or no (`confirm`), one of several options (`choice`), several at once (`multi`, with ticks and a Submit), or a field to type in (`text`). `attention_add` takes `answer_type`, `options` and `recommended`.
- Items without a recommendation can be answered too: **Approve** / **Reject** on a sign-off, **Done** on a blocked item and **Reviewed** on a review item, which also close it.
- **Reply…** on every item opens a field for an answer in your own words; **Change** takes an answer back.
- Your answer is written to the item as `response`, `selected` and `note`. The prompt sent to Claude still carries the item's id and nothing from the file, nor what you typed.
- An answer is refused when the item was reworded or its options changed after the pane drew it.
- Each open item shows how long it has waited.
- A command in an item's title, detail or recommendation is drawn in the shell's colour, at full strength: what stands between backticks, or a shell line written as `! …`. Claude is told to put commands between backticks.
- Hardening: every change to the list goes through one path that does not throw, so a read-only or vanished file is a message, not a failed hook; `git` is asked for the project root once per session instead of on every read; a file that has not changed costs one read; the session's start waits at most a second for the first read; two items with one id no longer blank the pane, and are flagged.
- `attention_add` now refuses an id it could not name in a prompt (anything but letters, digits, dots, dashes and underscores).
- Thirty-seven new tests.

## 0.4.0

The list now keeps itself, in every project, without a line in `CLAUDE.md`.

- Claude is told about the list in its system prompt: add an item in the same turn in which it asks you for something.
- Two tools for Claude, `attention_add` and `attention_resolve`. They create the list when it does not exist, change one entry and keep the rest, and refuse to rewrite a file that is not valid JSON.
- A missed ask is flagged: when an answer asks you for something and no item was added in that turn, the pane shows a line with **Ask Claude to list it** and **Dismiss**.
- The status line shows how many items are open; a new item raises a toast once.
- Nothing vanishes: an item with an unknown `kind` is shown under **Other**; entries without an `id` or `title` are counted on a line of their own; a file that stops parsing leaves the last good list on screen, marked as stale.
- A missing list is no longer worded as a problem: the pane says nothing is waiting and where the list will be created.
- New options: Tell Claude to keep the list (on), Ask Claude automatically when an ask is missed (off).
- Changes to the list file take turns, so parallel tool calls or a button press during one cannot overwrite each other.
- Nineteen new tests.

## 0.3.0

- Recommendations: an item may carry a `recommendation`. The pane shows it with Accept and Reject buttons.
- Pressing a button writes `response` and `respondedAt` onto the item in the list file and, unless turned off, sends Claude a short prompt naming the item and the answer.
- New option: Tell Claude when you answer.
- Tests for accepting, rejecting and a missing list, run on the terminal and desktop surfaces.

## 0.2.2

- Section headings are coloured by kind, using Claude Code theme colours so they follow your theme.
- Open items are numbered down the pane instead of bulleted.
- Wrapped lines of a title, detail or path now align under the text, not under the number.

## 0.2.1

- The pane and `/attention` now distinguish a missing list from one that is not a valid JSON array.
- Added a licence file, a disclaimer, a step-by-step guide and diagrams.
- Manifest: author, repository and keywords.

## 0.2.0

- Reads the list from the current project (`.claude/action-items.json` by default) instead of a fixed path.
- In a git worktree, reads the list from the main checkout.
- New option: the path of the action items file.

## 0.1.0

- First version: a pane listing open action items, and the `/attention` command.
