import type { ProcessRunResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import type { ActionItem } from '../types'
import { formatOf } from '../hooks/format'
import { fingerprint } from '../hooks/gate'
import { hash } from '../hooks/opinion'
import { PANE, START, list, saved, session } from './world'
import type { Entry } from './world'

const NOW = Date.parse('2026-12-13T10:00:00Z')
const KEYS = { ...PANE, props: { ...PANE.props, isFocused: true } }
const MOBILE = { ...PANE, surface: 'mobile' as const }

const DB: Entry = { id: 'pick-db', kind: 'decision', title: 'Which database for the cache layer?', answer: { type: 'choice', options: ['Postgres', 'Redis'] } }
const OTHER: Entry = { id: 'o', kind: 'something-else', title: 'An unusual kind' }
const SIGN: Entry = { id: 's', kind: 'sign-off', title: 'Approve the release' }
const DONE: Entry = { id: 'd', kind: 'sign-off', title: 'Approved already', response: 'answered' }

const ran = (stdout = '', exitCode = 0): ProcessRunResult => ({ exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false })
const leaning = (lean = 'Postgres', reasons = 'It is the team standard.') => `${JSON.stringify({ leaning: lean, reasons })}\n`

type Ending = { output?: string; code?: number }
type Pane = { find: (q: Record<string, unknown>) => Promise<{ text?: string; props: Record<string, unknown> } | undefined>; findAll: (q: Record<string, unknown>) => Promise<Array<{ text?: string; props: Record<string, unknown> }>>; press: (q: { key: string }) => Promise<unknown> }

// A world where opencode answers at once with `output`, or, with `isHeld`, only when the test ends the run.
function opinions(on: Parameters<typeof session>[0], initial: string, options: { output?: string; isHeld?: boolean } = {}) {
  const world = session(on, initial, NOW)
  world.store['settings:/proj'] = { mode: 'off', timeLimitSec: 30 }
  world.exec = argv => (argv[0] === 'mkdir' || argv[0] === 'rm' || argv[0] === 'tee' ? ran() : ran('', 1))
  const spawns: string[][] = []
  const held: Array<(ending: Ending) => void> = []
  world.spawn = async function* (request, signal) {
    spawns.push([...request.argv])
    let ending: Ending | undefined = { output: options.output ?? leaning() }
    if (options.isHeld) {
      ending = await new Promise<Ending | undefined>(resolve => {
        held.push(resolve)
        signal.addEventListener('abort', () => resolve(undefined))
      })
    }
    if (ending === undefined) return { code: null, signal: 'SIGTERM' }
    if (ending.output) yield { stream: 'stdout' as const, text: ending.output }

    return { code: ending.code ?? 0, signal: null }
  }
  const finish = async (index: number, ending: Ending = { output: leaning() }) => {
    held[index]?.(ending)
    await world.clock.advance(100)
  }

  return { world, spawns, finish }
}

// What the pane reads an item as (register.tsx's shownOf).
const shownOf = (item: ActionItem): string => JSON.stringify([item.kind, item.title, item.detail, item.path, item.recommendation, formatOf(item)])
const labelOf = async (ui: Pane, id: string) => (await ui.find({ key: `opinion:${id}` }))?.text
const COMMENT = /^Second opinion from /
const commentOf = async (ui: Pane) => (await ui.findAll({ type: 'Text', text: COMMENT })).map(one => one.text)
const moveTo = ($: { ui: { focus: (e: never) => Promise<unknown> } }, element: string) =>
  $.ui.focus({ component: 'Pane', requestId: 'attention', plugin: 'attention-panel', element, origin: { kind: 'person' } } as never)

test('the button is on every open unanswered item and not on answered ones', async ($, on) => {
  opinions(on, list(DB, OTHER, SIGN, DONE))
  await $.session.start(START)
  for (const surface of [PANE as typeof PANE | typeof MOBILE, MOBILE]) {
    const ui = await $.ui.mount(surface)
    expect(await labelOf(ui, 'pick-db')).toBe('Second opinion')
    expect(await labelOf(ui, 'o')).toBe('Second opinion')
    expect(await labelOf(ui, 's')).toBe('Second opinion')
    expect(await ui.find({ key: 'opinion:d' })).toBeUndefined()
    await ui.unmount()
  }
})

test('the button reads Ask again once a comment exists', async ($, on) => {
  const { world } = opinions(on, list(DB))
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(1000)

  expect(await labelOf(ui, 'pick-db')).toBe('Ask again')
  expect(await commentOf(ui)).toEqual(['Second opinion from generalist (today): Postgres. It is the team standard.'])
  await ui.unmount()
})

test('a comment is drawn as plain dim text, with a backtick span and an escape sequence left plain', async ($, on) => {
  const { world } = opinions(on, list(DB), { output: leaning('Use `rm -rf x` \u001b[31mred', 'Run `npm test` \u001b]0;title\u0007first.') })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(1000)

  const texts = await ui.findAll({ type: 'Text', text: COMMENT })
  expect(texts.length).toBe(1)
  expect(texts[0]?.text).toContain('`rm -rf x`')
  expect(texts[0]?.props.dimColor).toBe(true)
  expect(texts[0]?.props.color).toBeUndefined()
  // Not drawn in pieces: no Text carries the command colour.
  const coloured = (await ui.findAll({ type: 'Text' })).filter(one => one.props.color === 'bashBorder')
  expect(coloured).toEqual([])
  for (const one of await ui.findAll({ type: 'Text' })) expect(one.text ?? '').not.toContain('\u001b')
  await ui.unmount()
})

test('a leaning equal to an option label draws no extra button or tick', async ($, on) => {
  const { world } = opinions(on, list(DB), { output: leaning('Redis') })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  const before = (await ui.findAll({ type: 'Button' })).map(one => one.props.label)
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(1000)
  const after = (await ui.findAll({ type: 'Button' })).map(one => one.props.label)

  expect(after.length).toBe(before.length)
  expect(after.filter(label => label === 'Redis').length).toBe(before.filter(label => label === 'Redis').length)
  expect((await commentOf(ui))[0]).toContain('Redis. ')
  expect(saved(world)[0]?.response).toBeUndefined()
  await ui.unmount()
})

test('pressing it shows waiting, then thinking, then the comment', async ($, on) => {
  const { world, spawns, finish } = opinions(on, list(DB, SIGN), { isHeld: true })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:pick-db' })
  await ui.press({ key: 'opinion:s' })
  await world.clock.advance(100)

  expect(spawns.length).toBe(1)
  expect(await commentOf(ui)).toEqual(['Second opinion from generalist: thinking…', 'Second opinion from generalist: waiting…'])
  expect(await labelOf(ui, 'pick-db')).toBe('Second opinion')
  // A press while it thinks or waits does nothing.
  await ui.press({ key: 'opinion:pick-db' })
  await ui.press({ key: 'opinion:s' })
  await world.clock.advance(100)
  expect(spawns.length).toBe(1)

  await finish(0)
  expect(await commentOf(ui)).toEqual(['Second opinion from generalist (today): Postgres. It is the team standard.', 'Second opinion from generalist: thinking…'])
  expect(await labelOf(ui, 'pick-db')).toBe('Ask again')
  await ui.unmount()
})

test('an id with a colon and a duplicate id keep the button and the focus attribution right', async ($, on) => {
  const AB: Entry = { id: 'a:b', kind: 'sign-off', title: 'Colon item' }
  const A: Entry = { id: 'a', kind: 'sign-off', title: 'Plain a' }
  const { world, spawns } = opinions(on, list(A, AB, { ...A, title: 'Second a' }), { isHeld: true })
  await $.session.start(START)
  const ui = await $.ui.mount(KEYS)

  // `opinion:a:b` belongs to item a:b; `opinion:a` is item a's and never a:b's.
  await moveTo($, 'opinion:a:b')
  expect((await ui.find({ type: 'Text', text: /Colon item/ }))?.text).toBe('▶ Colon item')
  expect((await ui.find({ type: 'Text', text: /Plain a/ }))?.text).toBe('Plain a')
  await moveTo($, 'opinion:a')
  expect((await ui.find({ type: 'Text', text: /Plain a/ }))?.text).toBe('▶ Plain a')
  expect((await ui.find({ type: 'Text', text: /Colon item/ }))?.text).toBe('Colon item')

  // The duplicate draws no button of its own; a double press queues one request.
  expect((await ui.findAll({ key: 'opinion:a' })).length).toBe(1)
  await ui.press({ key: 'opinion:a' })
  await ui.press({ key: 'opinion:a' })
  await world.clock.advance(100)
  expect(spawns.length).toBe(1)
  expect((await commentOf(ui)).length).toBe(1)
  await ui.unmount()
})

test('an id that is a property name is read as its own', async ($, on) => {
  const { world } = opinions(on, list({ id: 'constructor', kind: 'sign-off', title: 'Ctor' }, { id: '__proto__', kind: 'sign-off', title: 'Proto' }))
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await world.clock.advance(100)

  expect(await commentOf(ui)).toEqual([])
  expect(await labelOf(ui, 'constructor')).toBe('Second opinion')
  expect(await labelOf(ui, '__proto__')).toBe('Second opinion')
  await ui.unmount()
})

test('answering the item removes its comment at the next refresh', async ($, on) => {
  const { world } = opinions(on, list(DB))
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(1000)
  expect((await commentOf(ui)).length).toBe(1)

  await ui.press({ key: 'pick:pick-db:1' })
  await world.clock.advance(1000)
  expect(await commentOf(ui)).toEqual([])
  expect(await ui.find({ key: 'opinion:pick-db' })).toBeUndefined()
  await ui.unmount()
})

test('no hotkey is set on the button', async ($, on) => {
  opinions(on, list(SIGN))
  await $.session.start(START)
  const ui = await $.ui.mount(KEYS)
  await moveTo($, 'yes:s')

  expect((await ui.find({ key: 'yes:s' }))?.props.hotkey).toBe('y')
  expect((await ui.find({ key: 'opinion:s' }))?.props.hotkey).toBeUndefined()
  await ui.unmount()
})

// Final fix wave.
test('C1: a done comment under an item reworded since is not drawn, and the button reads Second opinion', async ($, on) => {
  const { world } = opinions(on, list(DB))
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(1000)
  expect((await commentOf(ui)).length).toBe(1)

  // Reworded in the file; the pane draws it before the next routing pass prunes the comment.
  // A routing pass waits at its settings read, so the comment's view is the one the pass left.
  let release = () => {}
  world.settingsHold = new Promise<void>(resolve => {
    release = resolve
  })
  world.text = list({ ...DB, title: 'Which store for the session cache?' })
  for (let i = 0; i < 60 && (await ui.find({ type: 'Text', text: /session cache/ })) === undefined; i++) await world.clock.advance(100)
  expect((await ui.find({ type: 'Text', text: /session cache/ }))?.text).toBeDefined()
  expect(await commentOf(ui)).toEqual([])
  expect(await labelOf(ui, 'pick-db')).toBe('Second opinion')
  release()
  await ui.unmount()
})

test('C2: a request that throws shows a toast', async ($, on) => {
  const { world } = opinions(on, list(SIGN))
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  let isFailing = true
  world.store = new Proxy(world.store, {
    get(target, key) {
      if (isFailing && typeof key === 'string' && key.startsWith('settings:')) throw new Error('store unavailable')

      return target[key as string]
    },
  })
  await ui.press({ key: 'opinion:s' })
  await world.clock.advance(100)
  isFailing = false

  expect(world.toasts).toContain('Second opinion failed: could not start it.')
  await ui.unmount()
})

test('C3: stored comments reach the pane when the list could not be read at session start', async ($, on) => {
  const world = session(on, undefined, NOW)
  world.store['settings:/proj'] = { mode: 'partial', timeLimitSec: 30 }
  world.store['opinions:/proj'] = { a: { fp: 'x', seen: 'y', persona: 'generalist', leaning: 'Yes', reasons: 'Why.', at: new Date(NOW - 60_000).toISOString() } }
  world.readFailure = 'EIO'
  let latest: { opinions?: Record<string, unknown> } | undefined
  on('state.set', (_, e, next) => {
    const write = e as { plugin?: string; key?: string; value?: { value?: unknown } }
    if (write.plugin === 'attention-panel' && write.key === 'delegation') latest = write.value?.value as typeof latest

    return next(e)
  })
  await $.session.start(START)
  await world.clock.advance(5000)

  expect(latest?.opinions?.a).toMatchObject({ state: 'done', text: 'Yes. Why.' })
})

test('Gemini G4 (revised): an open item behind a closed one with the same id gets no button, no comment and no run', async ($, on) => {
  const X: Entry = { id: 'x', kind: 'sign-off', title: 'Open x' }
  const { world, spawns } = opinions(on, list({ ...X, title: 'Closed x', done: true }, X))
  // A comment stored for the open x by hand: the first item with the id is the closed one, so it is not shown and is pruned.
  world.store['opinions:/proj'] = {
    x: { fp: hash(fingerprint(X as ActionItem)), seen: hash(shownOf(X as ActionItem)), persona: 'generalist', leaning: 'Approve', reasons: 'Fine.', at: new Date(NOW - 60_000).toISOString() },
  }
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await world.clock.advance(5000)

  // As for the answer controls, only the first item with the id (done or not) draws a Second opinion.
  expect(await ui.find({ key: 'opinion:x' })).toBeUndefined()
  expect(await commentOf(ui)).toEqual([])
  expect((world.store['opinions:/proj'] as Record<string, unknown> | undefined)?.x).toBeUndefined()
  // No press can name the open x, and no run starts for it. (requestOpinion's refusal is the base
  // code's selection, restored; the kit loads a test's own import of hooks/route.ts apart from the
  // mod's, so it is not called directly here.)
  await world.clock.advance(1000)
  expect(spawns.length).toBe(0)
  expect(await commentOf(ui)).toEqual([])
  expect(world.prompts).toEqual([])
  await ui.unmount()
})
