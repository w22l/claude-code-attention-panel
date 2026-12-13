import { expect, test } from 'claude-code/testing'

import { startKeyOf } from '../hooks/register'
import { ATTENTION, PANE, START, list, saved, session } from './world'
import type { Entry } from './world'

// What the person holds the pane with: the keyboard, or not.
const KEYS = { ...PANE, props: { ...PANE.props, isFocused: true } }

// The person's ring landing on a control: the event as the engine raises it.
const moveTo = ($: { ui: { focus: (e: never) => Promise<unknown> } }, element: string) =>
  $.ui.focus({ component: 'Pane', requestId: 'attention', plugin: 'attention-panel', element, origin: { kind: 'person' } } as never)

const A: Entry = { id: 'a', kind: 'sign-off', title: 'Approve A' }
const B: Entry = { id: 'b', kind: 'sign-off', title: 'Approve B' }
const REVIEW: Entry = { id: 'r', kind: 'review', title: 'Review the plan' }
const CHOICE: Entry = { id: 'c', kind: 'decision', title: 'Pick a region', answer: { type: 'choice', options: ['EU', 'US', 'Asia'] } }
const MULTI: Entry = {
  id: 'm',
  kind: 'decision',
  title: 'Which checks?',
  answer: { type: 'multi', options: ['Lint', 'Unit', 'Types'], recommended: ['Lint'] },
}
const TEXT: Entry = { id: 't', kind: 'blocked', title: 'Base URL', answer: { type: 'text' } }

const hotkeyOf = async (ui: { find: (q: { key: string }) => Promise<{ props: Record<string, unknown> } | undefined> }, key: string) =>
  (await ui.find({ key }))?.props.hotkey

test('/attention gives the pane the keyboard, and still opens it when the ring cannot be moved', async ($, on) => {
  const world = session(on, list(A, B))
  await $.session.start(START)
  world.opens.length = 0

  const ran = await $.command.run(ATTENTION)
  expect(world.opens.length).toBe(1)
  expect(world.opens[0]?.focus).toBe(true)
  expect(world.opens[0]?.id).toBe('attention')
  expect(String(ran.text)).toContain('2 open items')
})

test('the focused item is marked and only it has hotkeys', async ($, on) => {
  session(on, list(A, B))
  await $.session.start(START)

  const ui = await $.ui.mount(KEYS)
  await moveTo($, 'yes:a')
  expect((await ui.find({ type: 'Text', text: /Approve A/ }))?.text).toBe('▶ Approve A')
  expect((await ui.find({ type: 'Text', text: /Approve B/ }))?.text).toBe('Approve B')
  expect(await hotkeyOf(ui, 'yes:a')).toBe('y')
  expect(await hotkeyOf(ui, 'no:a')).toBe('n')
  expect(await hotkeyOf(ui, 'yes:b')).toBeUndefined()
  expect(await hotkeyOf(ui, 'no:b')).toBeUndefined()
  expect(await hotkeyOf(ui, 'reply:b')).toBeUndefined()

  // The border is the theme's own colour, on the focused item alone.
  const marked = await ui.findAll({ type: 'Box' })
  expect(marked.filter(box => box.props.borderStyle !== undefined).map(box => box.props.borderColor)).toEqual(['claude'])
  await ui.unmount()
})

test('y answers only the focused item', async ($, on) => {
  const world = session(on, list(A, B))
  await $.session.start(START)

  const ui = await $.ui.mount(KEYS)
  await moveTo($, 'yes:b')
  // The key `y` is armed on b's button alone; pressing what it is armed on answers b.
  expect(await hotkeyOf(ui, 'yes:a')).toBeUndefined()
  expect(await hotkeyOf(ui, 'yes:b')).toBe('y')
  await ui.press({ key: 'yes:b' })
  expect(saved(world).map(item => item.response)).toEqual([undefined, 'accepted'])

  // Moving the ring moves every hotkey with it.
  await moveTo($, 'no:a')
  expect(await hotkeyOf(ui, 'yes:a')).toBe('y')
  expect(await hotkeyOf(ui, 'no:a')).toBe('n')
  await ui.unmount()
})

test('option buttons get 1 to 8 in order, multi gets s for send', async ($, on) => {
  session(on, list(CHOICE, MULTI))
  await $.session.start(START)

  const ui = await $.ui.mount(KEYS)
  await moveTo($, 'pick:c:1')
  expect([await hotkeyOf(ui, 'pick:c:0'), await hotkeyOf(ui, 'pick:c:1'), await hotkeyOf(ui, 'pick:c:2')]).toEqual(['1', '2', '3'])
  expect([await hotkeyOf(ui, 'pick:m:0'), await hotkeyOf(ui, 'submit:m')]).toEqual([undefined, undefined])

  await moveTo($, 'pick:m:2')
  expect([await hotkeyOf(ui, 'pick:m:0'), await hotkeyOf(ui, 'pick:m:1'), await hotkeyOf(ui, 'pick:m:2')]).toEqual(['1', '2', '3'])
  expect(await hotkeyOf(ui, 'submit:m')).toBe('s')
  expect(await hotkeyOf(ui, 'reply:m')).toBe('r')
  expect(await hotkeyOf(ui, 'pick:c:0')).toBeUndefined()
  await ui.unmount()
})

test('eight options take 1 to 8', async ($, on) => {
  const options = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
  session(on, list({ id: 'e', kind: 'decision', title: 'Eight', answer: { type: 'choice', options } }))
  await $.session.start(START)

  const ui = await $.ui.mount(KEYS)
  await moveTo($, 'pick:e:0')
  expect(await hotkeyOf(ui, 'pick:e:7')).toBe('8')
  await ui.unmount()
})

const hintOf = async (ui: { find: (q: { type: string; text: RegExp }) => Promise<{ text: string } | undefined> }) =>
  (await ui.find({ type: 'Text', text: /^Tab next/ }))?.text

test('the hint lists only the keys the focused item has', async ($, on) => {
  session(on, list(A, REVIEW, CHOICE, { ...MULTI, answer: { type: 'multi', options: ['Lint', 'Unit', 'Types'], recommended: ['Lint'] } }))
  await $.session.start(START)

  const ui = await $.ui.mount(KEYS)
  await moveTo($, 'yes:a')
  expect(await hintOf(ui)).toBe('Tab next · y/n answer · r reply')
  await moveTo($, 'yes:r')
  expect(await hintOf(ui)).toBe('Tab next · y answer · r reply')
  await moveTo($, 'pick:c:0')
  expect(await hintOf(ui)).toBe('Tab next · 1–3 pick · r reply')
  await moveTo($, 'pick:m:0')
  expect(await hintOf(ui)).toBe('Tab next · 1–3 pick · s send · r reply')
  await ui.unmount()
})

test('a typed-answer item has no hotkeys and its hint says so', async ($, on) => {
  session(on, list(TEXT))
  await $.session.start(START)

  const ui = await $.ui.mount(KEYS)
  await moveTo($, 'text:t')
  expect(await hintOf(ui)).toBe('Tab next')
  await ui.unmount()
})

test('nothing is highlighted when the pane does not have the keyboard', async ($, on) => {
  session(on, list(A, B))
  await $.session.start(START)

  const ui = await $.ui.mount(KEYS)
  await moveTo($, 'yes:a')
  expect((await ui.find({ type: 'Text', text: /Approve A/ }))?.text).toBe('▶ Approve A')

  // The person hands the keyboard back: the highlight, hotkeys and hint go.
  await ui.redraw(PANE.props)
  expect((await ui.find({ type: 'Text', text: /Approve A/ }))?.text).toBe('Approve A')
  expect(await hotkeyOf(ui, 'yes:a')).toBeUndefined()
  expect(await hintOf(ui)).toBeUndefined()
  expect((await ui.findAll({ type: 'Box' })).some(box => box.props.borderStyle !== undefined)).toBe(false)

  // And they come back with the keyboard.
  await ui.redraw(KEYS.props)
  expect((await ui.find({ type: 'Text', text: /Approve A/ }))?.text).toBe('▶ Approve A')
  await ui.unmount()
})

test('the pane with the keyboard but the ring on no item shows no highlight, only Tab next', async ($, on) => {
  session(on, list(A))
  await $.session.start(START)

  const ui = await $.ui.mount(KEYS)
  expect((await ui.find({ type: 'Text', text: /Approve A/ }))?.text).toBe('Approve A')
  expect(await hotkeyOf(ui, 'yes:a')).toBeUndefined()
  expect(await hintOf(ui)).toBe('Tab next')
  await ui.unmount()
})

test('an answered or removed focused item leaves no stale highlight', async ($, on) => {
  const world = session(on, list(A, B))
  await $.session.start(START)

  const ui = await $.ui.mount(KEYS)
  await moveTo($, 'yes:a')
  await ui.press({ key: 'yes:a' })
  // a is answered: it draws its answer, no mark, and no item has hotkeys.
  expect((await ui.find({ type: 'Text', text: /Approve A/ }))?.text).toBe('Approve A')
  expect(await hotkeyOf(ui, 'yes:b')).toBeUndefined()
  expect(await hotkeyOf(ui, 'change:a')).toBeUndefined()
  expect(await hintOf(ui)).toBe('Tab next')

  // Focus b, then Claude resolves b: its id is gone and nothing is marked.
  await moveTo($, 'yes:b')
  expect(await hotkeyOf(ui, 'yes:b')).toBe('y')
  world.text = list({ ...A, response: 'accepted' }, { ...B, done: true })
  await $.command.run(ATTENTION)
  await ui.redraw()
  expect((await ui.findAll({ type: 'Text', text: /▶/ })).length).toBe(0)
  expect(await ui.find({ key: 'yes:b' })).toBeUndefined()

  // Even if the same id comes back, the old mark does not.
  world.text = list({ ...A, response: 'accepted' }, B)
  await $.command.run(ATTENTION)
  await ui.redraw()
  expect(await hotkeyOf(ui, 'yes:b')).not.toBe('y')
  await ui.unmount()
})

test('an id with a colon is attributed correctly', async ($, on) => {
  session(on, list({ id: 'x', kind: 'decision', title: 'Plain x', answer: { type: 'choice', options: ['A', 'B'] } }, { id: 'x:1', kind: 'sign-off', title: 'Colon x1' }))
  await $.session.start(START)

  const ui = await $.ui.mount(KEYS)
  await moveTo($, 'yes:x:1')
  expect((await ui.find({ type: 'Text', text: /Colon x1/ }))?.text).toBe('▶ Colon x1')
  expect((await ui.find({ type: 'Text', text: /Plain x/ }))?.text).toBe('Plain x')
  expect(await hotkeyOf(ui, 'pick:x:0')).toBeUndefined()
  expect(await hotkeyOf(ui, 'yes:x:1')).toBe('y')

  // `pick:x:1` is the second option of x, not anything of x:1.
  await moveTo($, 'pick:x:1')
  expect((await ui.find({ type: 'Text', text: /Plain x/ }))?.text).toBe('▶ Plain x')
  expect((await ui.find({ type: 'Text', text: /Colon x1/ }))?.text).toBe('Colon x1')
  expect(await hotkeyOf(ui, 'pick:x:1')).toBe('2')
  expect(await hotkeyOf(ui, 'yes:x:1')).toBeUndefined()
  await ui.unmount()
})

test('the focus hook never denies a move, even for a control it does not know', async ($, on) => {
  const world = session(on, list(A))
  await $.session.start(START)
  const ui = await $.ui.mount(KEYS)

  expect(await moveTo($, 'capture')).toEqual({})
  expect(await moveTo($, 'yes:nobody')).toEqual({})
  expect(await moveTo($, 'yes:a')).toEqual({})
  expect(world.focuses.map(move => move.element)).toEqual(['capture', 'yes:nobody', 'yes:a'])
  await ui.unmount()
})

test('mobile draws no hotkeys or hint', async ($, on) => {
  session(on, list(A))
  await $.session.start(START)

  const ui = await $.ui.mount({ ...KEYS, surface: 'mobile' })
  await moveTo($, 'yes:a')
  expect((await ui.find({ type: 'Text', text: /Approve A/ }))?.text).toBe('Approve A')
  expect(await hotkeyOf(ui, 'yes:a')).toBeUndefined()
  expect(await hintOf(ui)).toBeUndefined()
  await ui.unmount()
})

test('no hotkeys while the reply field is open', async ($, on) => {
  session(on, list(A, CHOICE))
  await $.session.start(START)

  const ui = await $.ui.mount(KEYS)
  await moveTo($, 'reply:a')
  expect(await hotkeyOf(ui, 'yes:a')).toBe('y')
  await ui.press({ key: 'reply:a' })
  expect(await ui.find({ key: 'note:a' })).toBeDefined()
  expect(await hotkeyOf(ui, 'yes:a')).toBeUndefined()
  expect(await hotkeyOf(ui, 'no:a')).toBeUndefined()
  expect(await hintOf(ui)).toBe('Tab next')

  await moveTo($, 'pick:c:0')
  expect(await hotkeyOf(ui, 'pick:c:0')).toBe('1')
  await ui.press({ key: 'reply:c' })
  expect(await hotkeyOf(ui, 'pick:c:0')).toBeUndefined()
  await ui.unmount()
})

test('the held item takes the same space as the others: border on it, padding on them', async ($, on) => {
  session(on, list(A, B))
  await $.session.start(START)

  const ui = await $.ui.mount(KEYS)
  await moveTo($, 'yes:a')
  const boxes = (await ui.findAll({ type: 'Box' })).filter(box => box.props.borderStyle !== undefined || box.props.padding === 1)
  expect(boxes.map(box => [box.props.borderStyle, box.props.padding])).toEqual([['round', undefined], [undefined, 1]])
  await ui.unmount()
})

test('the ring starts on the first unanswered item', () => {
  const answered = { id: 'a', kind: 'sign-off', title: 'A', response: 'accepted' } as never
  const open = { id: 'b', kind: 'sign-off', title: 'B' } as never
  const only = { id: 'z', kind: 'sign-off', title: 'Z', response: 'accepted' } as never
  expect(startKeyOf([answered, open])).toBe('yes:b')
  expect(startKeyOf([answered])).toBe('change:a')
  expect(startKeyOf([])).toBeUndefined()
  expect(startKeyOf([only, answered])).toBe('change:z')
})

test('space is reserved only while the pane has the keyboard, and never on mobile', async ($, on) => {
  session(on, list(A, B))
  await $.session.start(START)
  const framed = async (ui: { findAll: (q: { type: string }) => Promise<Array<{ props: Record<string, unknown> }>> }) =>
    (await ui.findAll({ type: 'Box' })).filter(box => box.props.borderStyle !== undefined || box.props.padding === 1).length

  const ui = await $.ui.mount(PANE)
  await moveTo($, 'yes:a')
  expect(await framed(ui)).toBe(0)
  await ui.redraw(KEYS.props)
  expect(await framed(ui)).toBe(2)
  await ui.unmount()

  const phone = await $.ui.mount({ ...KEYS, surface: 'mobile' })
  expect(await framed(phone)).toBe(0)
  await phone.unmount()
})
