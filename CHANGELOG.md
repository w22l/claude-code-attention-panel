# Changelog

## 0.5.1

Answer from the keyboard.

- `/attention` asks for the keyboard for the pane, starting on the first unanswered item (it is refused while you are typing in the prompt or a dialog is open).
- The item that has the keyboard shows `▶` and a border; while the pane has the keyboard the other items get matching padding so nothing shifts, and without it the layout is as before.
- Keys act only on that item: `y` / `n` for yes and no, `1`-`8` for options in order (pick, or tick on a several-at-once item), `s` to send ticks, `r` for Reply…. Enter presses the focused button or sends a field; Tab moves through the controls; Shift+Tab goes back where your terminal supports it.
- The hint line shows only the keys that item has right now. There are no shortcuts while a reply field is open, and none on mobile.
- One limit: moving the keyboard to the first item on `/attention`, into the reply field after `r` and back on Cancel, and off a removed control could not be checked by the tests. Check them in a live session.
- 74 tests in all, all passing.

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
