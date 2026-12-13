# Keyboard use and a highlighted item (0.5.1)

Date: 2026-12-13. Status: approved by the owner, 2026-12-13 (short design for a small change).

## Intent
The owner wants to work the attention pane without the mouse and always see which item and which button has the keyboard.

## What exists
The engine already gives a pane that has the keyboard: Tab / Shift+Tab walk its elements, arrows scroll, a Button's `hotkey` presses it, and a `ui.focus` hook fires before the focus ring moves (with the element's key). `$.ui.open({ id, focus: true })` gives a pane the keyboard; `$.ui.focus({ requestId, key })` moves the ring. The 0.5.0 pane uses none of these. Every control's key names its item: `yes:<id>`, `no:<id>`, `accept:<id>`, `reject:<id>`, `pick:<id>:<n>`, `submit:<id>`, `reply:<id>`, `text:<id>`, `note:<id>`, `cancel:<id>`, `change:<id>`.

## Approaches
- **Build on the engine's focus and hotkeys (chosen).** Small; works the same as every other pane; Tab order stays the engine's.
- A custom key handler in a `Client` region: full control, but redraws the pane as raw cells and loses the native controls. Rejected.

## Design
- `/attention` opens the pane with `focus: true`, then moves the ring to the first open item's first control.
- A `ui.focus` hook on the pane records which item holds the ring (item id parsed from the element key) in a `focused` state value; it always calls `next(e)`.
- The focused item is drawn with a border in the theme's `claude` colour and a `▶` before its title; others unchanged. Nothing is highlighted while the pane does not have the keyboard (`isFocused` false).
- Hotkeys only on the focused item's controls, so a key can never answer another item: `y` the positive confirm button, `n` the negative, `1`–`8` the option buttons in order (pick, or tick on a multi), `r` Reply…, and `s` Send ticks on a multi. Enter on a focused button presses it (engine behaviour); Enter in a field sends it (existing).
- A dim hint line at the bottom while the pane has the keyboard: `Tab next · y/n answer · 1–8 pick · r reply · s send`, showing only the keys the focused item has.
- Mobile: no hotkeys or hint (no keyboard focus there); the rest unchanged.

## Non-goals
Custom key bindings, vim keys, changing the engine's Tab order, keyboard control of the delegation features (they arrive in 0.6.0 and inherit this).

## Left to the builder
How to find the first control's key; border style; how tests move focus (the harness's `$.ui.focus` or a fired `ui.focus` event).
