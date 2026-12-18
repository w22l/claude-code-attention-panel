import { expect, test } from 'claude-code/testing'

import type { EngineInterface } from 'claude-code'

import { listKeyOf, localDay } from '../hooks/digest'
import { configureNotify } from '../hooks/notify'
import { configureStale, kickStale, startStale } from '../hooks/stale'
import { fakeEngine } from './fake-engine'
import { FILE, PANE, START, list, session } from './world'
import type { Entry } from './world'

type World = ReturnType<typeof session>
type Pane = { findAll: (q: Record<string, unknown>) => Promise<Array<{ text?: string }>>; unmount: () => Promise<unknown> }

const NOW = Date.parse('2026-12-18T12:00:00Z')
const MINUTE = 60_000
const KEY = listKeyOf('stale', FILE)
const NUDGED = `nudged:${FILE}`
// The daily digest is off here: these tests count the stale reminder alone. The reminder waits
// for digestHour (local time); 0 lets it go at any hour of the fixed clock, whatever the zone.
const ALWAYS = { options: { notifyAwayMinutes: 0, digestDaily: false, digestHour: 0 } }
const SOON = { options: { notifyAwayMinutes: 2, digestDaily: false, digestHour: 0 } }
const item = (id: string, since: unknown, extra: Entry = {}): Entry => ({ id, kind: 'decision', title: `Item ${id}`, ...(since === undefined ? {} : { since }), ...extra })

const texts = async (ui: Pane): Promise<string[]> => (await ui.findAll({ type: 'Text' })).map(one => one.text ?? '')
const sent = (world: World) => world.notifies.map(({ text, title, key }) => ({ text, title, key }))

async function pane($: { ui: { mount: (p: typeof PANE) => Promise<unknown> } }, world: World): Promise<string[]> {
  await world.clock.settle()
  const ui = (await $.ui.mount(PANE)) as Pane
  const all = await texts(ui)
  await ui.unmount()

  return all
}

test("a stale item's age is drawn with ⚠ and the header counts them", async ($, on) => {
  const world = session(on, list(item('a', '2026-12-15'), item('b', '2026-12-16'), item('c', '2026-12-18')), NOW)
  await $.session.start(START)
  const all = await pane($, world)

  expect(all).toContain('⚠ 3d')
  expect(all).toContain('⚠ 2d')
  expect(all).toContain('today')
  expect(all).not.toContain('⚠ today')
  expect(all).toContain('2 waiting 2 days or more')
  // The header sits above the list.
  expect(all.indexOf('2 waiting 2 days or more')).toBeLessThan(all.findIndex(one => one.startsWith('Decide')))
})

test('a fresh item and an item with no since are not marked', async ($, on) => {
  const world = session(on, list(item('a', '2026-12-18'), item('b', '2026-12-17'), item('c', undefined), item('d', 'soon'), item('e', 20261201), item('f', '2026-12-25')), NOW)
  await $.session.start(START)
  const all = await pane($, world)

  expect(all.filter(one => one.includes('⚠'))).toEqual([])
  expect(all.filter(one => one.includes(' or more'))).toEqual([])
  expect(all).toContain('1d')
})

test('away with a stale item: exactly one reminder, with the project name, count and first stale title', ALWAYS, async ($, on) => {
  const world = session(on, list(item('fresh', '2026-12-18'), item('key', '2026-12-16', { title: 'Rotate the key' }), item('rel', '2026-12-14', { title: 'Approve the release' })), NOW)
  await $.session.start(START)
  await world.clock.advance(5000)

  expect(sent(world)).toEqual([{ title: 'Waiting on you in proj', text: '2 items have waited 2 days or more: Approve the release', key: KEY }])
  // The claim was in the store, naming this session, before the notification was asked for.
  expect(world.notifies[0]?.store[NUDGED]).toEqual({ day: localDay(world.clock.now()), by: 's1' })

  await world.clock.advance(MINUTE)
  expect(world.notifies.length).toBe(1)
})

test('not while active', SOON, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10')), NOW)
  await $.session.start(START)
  await world.clock.advance(MINUTE)
  expect(world.notifies).toEqual([])

  await $.prompt.submit({ text: 'go on', origin: { kind: 'composer' } } as never)
  await world.clock.advance(1.5 * MINUTE)
  expect(world.notifies).toEqual([])
  // Nothing claimed while the owner is at the keyboard: a later absence still gets its reminder.
  expect(world.store[NUDGED]).toBeUndefined()

  await world.clock.advance(MINUTE)
  expect(world.notifies.map(one => one.key)).toEqual([KEY])
})

test('once per local day: not again at the next refresh, again the next day', ALWAYS, async ($, on) => {
  // Two minutes before local midnight.
  const d = new Date(NOW)
  const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
  const world = session(on, list(item('a', '2026-12-01')), midnight - 2 * MINUTE)
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(world.notifies.length).toBe(1)
  const first = localDay(world.clock.now())

  await world.clock.advance(MINUTE)
  expect(world.notifies.length).toBe(1)

  await world.clock.advance(2 * MINUTE)
  const second = localDay(world.clock.now())
  expect(second).not.toBe(first)
  expect(world.notifies.map(one => one.key)).toEqual([KEY, KEY])
  expect(world.store[NUDGED]).toEqual({ day: second, by: 's1' })

  await world.clock.advance(MINUTE)
  expect(world.notifies.length).toBe(2)
})

test('two sessions on the project: one reminder', ALWAYS, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10')), NOW)
  // Another session reminded today already.
  world.store[NUDGED] = { day: localDay(NOW), by: 's2' }
  await $.session.start(START)
  await world.clock.advance(30_000)
  expect(world.notifies).toEqual([])

  // Restarted: the claim of the session before is not made again either.
  world.store[NUDGED] = { day: localDay(NOW), by: 's1' }
  world.sessionId = 's1-restarted'
  await world.clock.advance(30_000)
  expect(world.notifies).toEqual([])
})

test('two sessions racing: the one whose claim reads back sends it', ALWAYS, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10')), NOW)
  // Between this session's write and its read-back, the other session writes its own claim.
  let reads = 0
  world.storeHold = key => {
    if (key !== NUDGED) return undefined
    reads += 1
    if (reads === 2) world.store[NUDGED] = { day: localDay(NOW), by: 's2' }

    return undefined
  }
  await $.session.start(START)
  await world.clock.advance(30_000)
  expect(world.notifies).toEqual([])
  expect(world.store[NUDGED]).toEqual({ day: localDay(NOW), by: 's2' })
})

test('an item answered a moment ago gets no reminder', ALWAYS, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10', { response: 'accepted' }), item('b', '2026-12-10', { done: true })), NOW)
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(world.notifies).toEqual([])
  expect(world.store[NUDGED]).toBeUndefined()
  // Nor marked or counted in the pane: it waits on Claude now, not on the owner.
  const before = await pane($, world)
  expect(before.filter(one => one.includes('⚠') || one.includes(' or more'))).toEqual([])

  world.text = list(item('a', '2026-12-10', { response: 'accepted', title: 'Answered one' }), item('c', '2026-12-12', { title: 'Still open' }))
  await world.clock.advance(5000)
  expect(sent(world)).toEqual([{ title: 'Waiting on you in proj', text: '1 item has waited 2 days or more: Still open', key: KEY }])
  expect(await pane($, world)).toContain('1 waiting 2 days or more')
})

test('when nothing is stale any more the reminder is taken back, once', ALWAYS, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10')), NOW)
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(world.notifies.length).toBe(1)

  // A list that is missing may be a failed read: nothing is taken back on it.
  world.text = undefined
  await world.clock.advance(10_000)
  expect(world.cancels).toEqual([])

  world.text = list(item('a', '2026-12-10', { done: true }))
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([KEY])
  expect(world.store[NUDGED]).toEqual({ day: localDay(NOW), by: 's1', cancelled: true })

  await world.clock.advance(30_000)
  expect(world.cancels).toEqual([KEY])
  // Not raised again the same day.
  world.text = list(item('a', '2026-12-10', { done: true }), item('b', '2026-12-11'))
  await world.clock.advance(30_000)
  expect(world.notifies.length).toBe(1)
})

test("another session's reminder is taken back at the first list that was read", async ($, on) => {
  const world = session(on, list(item('a', '2026-12-18')), NOW)
  world.store[NUDGED] = { day: localDay(NOW), by: 's2' }
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([KEY])
  expect((world.store[NUDGED] as { cancelled?: boolean }).cancelled).toBe(true)
  await world.clock.advance(30_000)
  expect(world.cancels).toEqual([KEY])
})

test('nudgeStale off silences it', { options: { nudgeStale: false, notifyAwayMinutes: 0, digestDaily: false, digestHour: 0 } }, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10')), NOW)
  await $.session.start(START)
  await world.clock.advance(30_000)
  expect(world.notifies).toEqual([])
  expect(world.store[NUDGED]).toBeUndefined()
})

test('staleDays sets the threshold', { options: { staleDays: 3, notifyAwayMinutes: 0, digestDaily: false, digestHour: 0 } }, async ($, on) => {
  const world = session(on, list(item('two', '2026-12-16'), item('three', '2026-12-15', { title: 'Three days' })), NOW)
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(sent(world)).toEqual([{ title: 'Waiting on you in proj', text: '1 item has waited 3 days or more: Three days', key: KEY }])
  const all = await pane($, world)
  expect(all).toContain('⚠ 3d')
  expect(all).toContain('2d')
  expect(all).not.toContain('⚠ 2d')
  expect(all).toContain('1 waiting 3 days or more')
})

test('a staleDays below 1 means 2', { options: { staleDays: 0, notifyAwayMinutes: 0, digestDaily: false, digestHour: 0 } }, async ($, on) => {
  const world = session(on, list(item('two', '2026-12-16')), NOW)
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(world.notifies[0]?.text).toBe('1 item has waited 2 days or more: Item two')
})

test('a throwing notify does not break the pass', ALWAYS, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10')), NOW)
  world.isNotifyFailing = true
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(world.notifies.length).toBe(1)
  // The claim stays: no second try today.
  await world.clock.advance(30_000)
  expect(world.notifies.length).toBe(1)
  expect(world.store[NUDGED]).toEqual({ day: localDay(NOW), by: 's1' })
  // The refresh goes on: the pane still sees the list.
  world.text = list(item('a', '2026-12-10'), item('b', '2026-12-18'))
  await world.clock.advance(5000)
  expect(world.statuses.at(-1)).toBe('2 waiting on you')
})

test('hostile titles are cleaned and clipped to 80', ALWAYS, async ($, on) => {
  const hostile = `‮evil\u0007\u001b]0;pwn\u0007\r\n ${'x'.repeat(300)}`
  const world = session(on, list(item('a', '2026-12-10', { title: hostile })), NOW)
  await $.session.start(START)
  await world.clock.advance(5000)
  const text = world.notifies[0]?.text ?? ''
  const prefix = '1 item has waited 2 days or more: '
  expect(text.startsWith(prefix)).toBe(true)
  const title = text.slice(prefix.length)
  expect(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)).toBe(false)
  expect([...title].length).toBe(80)
  expect(title.startsWith('evil ]0;pwn x')).toBe(true)
  expect(title.endsWith('…')).toBe(true)
})

test('a title that cleans to nothing is sent as (untitled)', ALWAYS, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10', { title: '\u0007​' })), NOW)
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(world.notifies[0]?.text).toBe('1 item has waited 2 days or more: (untitled)')
})

test('no prompt, no list write', ALWAYS, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10')), NOW)
  const text = world.text
  await $.session.start(START)
  await world.clock.advance(5000)
  world.text = list(item('a', '2026-12-10', { done: true }))
  await world.clock.advance(5000)
  expect(world.notifies.length).toBe(1)
  expect(world.cancels).toEqual([KEY])
  expect(world.prompts).toEqual([])
  expect(world.writes).toEqual([])
  expect(text).toContain('Item a')
})

test('notifyIncludeTitle off: the reminder carries no item text', { options: { notifyIncludeTitle: false, notifyAwayMinutes: 0, digestDaily: false, digestHour: 0 } }, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10', { title: 'The secret plan' })), NOW)
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(sent(world)).toEqual([{ title: 'Waiting on you in proj', text: '1 item has waited 2 days or more', key: KEY }])
})

test('one item and one day are said in the singular', { options: { staleDays: 1, notifyAwayMinutes: 0, digestDaily: false, digestHour: 0 } }, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-17', { title: 'Yesterday' })), NOW)
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(world.notifies[0]?.text).toBe('1 item has waited 1 day or more: Yesterday')
  const all = await pane($, world)
  expect(all).toContain('1 waiting 1 day or more')
  expect(all.filter(one => one.includes('1 days'))).toEqual([])
})

test('a take-back the store refuses is tried again at the next pass', ALWAYS, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10')), NOW)
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(world.notifies.length).toBe(1)

  world.storeHold = key => (key === NUDGED ? Promise.reject(new Error('store down')) : undefined)
  world.text = list(item('a', '2026-12-10', { done: true }))
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([])

  world.storeHold = undefined
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([KEY])
  await world.clock.advance(30_000)
  expect(world.cancels).toEqual([KEY])
})

test('a project with no list: nothing stale, no reminder, nothing claimed', ALWAYS, async ($, on) => {
  const world = session(on, undefined, NOW)
  await $.session.start(START)
  await world.clock.advance(MINUTE)

  expect(world.notifies).toEqual([])
  expect(world.cancels).toEqual([])
  expect(world.store[NUDGED]).toBeUndefined()
  expect((await pane($, world)).filter(one => one.includes(' or more'))).toEqual([])
})

// I1: the reminder belongs to the list file, not the project root: another project that shares
// this list (its session claimed today under the same file) means no second reminder, a single
// take-back, and the keys name the list file.
test('two projects sharing one list file: one reminder, one take-back', ALWAYS, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10')), NOW)
  // What a session of the other project, /other, reading this same list wrote today.
  world.store[NUDGED] = { day: localDay(NOW), by: 'other-project' }
  await $.session.start(START)
  await world.clock.advance(30_000)
  expect(world.notifies).toEqual([])
  expect(Object.keys(world.store).filter(key => key.startsWith('nudged:'))).toEqual([NUDGED])

  world.text = list(item('a', '2026-12-10', { done: true }))
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([KEY])
  await world.clock.advance(30_000)
  expect(world.cancels).toEqual([KEY])
})

// I3: not before digestHour, local time, so a session left running overnight does not ping at midnight.
test('the reminder waits for digestHour: nothing at 00:05, one at the hour', { options: { notifyAwayMinutes: 0, digestDaily: false, digestHour: 1 }, timeoutMs: 20_000 }, async ($, on) => {
  const early = new Date(2026, 11, 18, 0, 5).getTime()
  const world = session(on, list(item('a', '2026-12-10')), early)
  await $.session.start(START)
  await world.clock.advance(30 * MINUTE)
  expect(world.notifies).toEqual([])
  expect(world.store[NUDGED]).toBeUndefined()

  await world.clock.advance(new Date(2026, 11, 18, 1).getTime() - world.clock.now() + 5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY])
  await world.clock.advance(30 * MINUTE)
  expect(world.notifies.length).toBe(1)
})

// M3: a claim dated after today (a hand edit, a clock that once ran ahead) is no claim.
test('a claim for a later day, or not a real date, does not stop today\'s reminder', ALWAYS, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10')), NOW)
  world.store[NUDGED] = { day: '9999-12-31', by: 's2' }
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY])
  expect(world.store[NUDGED]).toEqual({ day: localDay(NOW), by: 's1' })
})

test('a claim on a day that does not exist is no claim', ALWAYS, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10')), NOW)
  world.store[NUDGED] = { day: '2026-99-99', by: 's2' }
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY])
})

// I2: a reminder that does not settle holds at most one pass waiting behind it.
test('a never-settling notify does not grow the chain', async () => {
  const fake = fakeEngine()
  fake.clock.time = NOW
  let sends = 0
  let release = () => {}
  const hold = new Promise<void>(done => {
    release = done
  })
  const notify = () => {
    sends += 1

    return hold
  }
  const engine = { ...fake.engine, ui: { notify, cancelNotify: async () => undefined } } as unknown as EngineInterface
  configureNotify({ notifyAwayMinutes: 0 })
  configureStale({ digestHour: 0 })
  startStale()
  let boards = 0
  const deps = {
    root: async () => '/proj',
    file: async () => FILE,
    board: async () => {
      boards += 1

      return { items: [{ id: 'a', kind: 'decision' as const, title: 'Item a', since: '2026-12-10' }] }
    },
  }
  const flush = async () => {
    for (let n = 0; n < 100; n += 1) await Promise.resolve()
  }
  kickStale(engine, deps)
  await flush()
  expect(sends).toBe(1)
  const before = boards
  for (let n = 0; n < 20; n += 1) kickStale(engine, deps)
  await flush()
  expect(boards).toBe(before)
  release()
  await flush()
  // Twenty kicks while the reminder hung: one pass ran after it, not twenty.
  expect(boards - before).toBe(1)
  startStale()
})

// P1: a list that is not there and a list whose read failed both reach the board as `missing`
// (register.tsx reload: a failed read is `{ items: [], error: 'missing' }`): neither takes the reminder back.
test('a deleted list and a failed read take nothing back; a clean read does', ALWAYS, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10')), NOW)
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY])

  world.readFailure = 'EIO: i/o error'
  await world.clock.advance(15_000)
  expect(world.cancels).toEqual([])
  world.readFailure = undefined
  world.text = undefined
  await world.clock.advance(15_000)
  expect(world.cancels).toEqual([])
  expect((world.store[NUDGED] as { cancelled?: boolean }).cancelled).toBeUndefined()

  world.text = '[]'
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([KEY])
})

// P2: the notification key keeps the whole path in a hash, so long paths that share a prefix do not collide.
test('notification keys of two long list paths that share a long prefix differ, and stay short', () => {
  const base = `/${'a'.repeat(700)}`
  const one = `${base}/one.json`
  const two = `${base}/two.json`
  for (const prefix of ['stale', 'digest'] as const) {
    const a = listKeyOf(prefix, one)
    const b = listKeyOf(prefix, two)
    expect(a).not.toBe(b)
    // The host takes a key of 1 to 64 characters, with no hidden characters or spaces.
    expect(a).toMatch(new RegExp(`^${prefix}:[0-9a-z]+$`))
    expect(a.length).toBeLessThanOrEqual(64)
    expect(listKeyOf(prefix, one)).toBe(a)
  }
  // Cleaned: no control or invisible character reaches the key.
  expect(/[\p{Cc}\p{Cf}]/u.test(listKeyOf('stale', '/x\u0007\u202e/l.json'))).toBe(false)
})

// P3: a store that fails the claim loses nothing: the reminder is tried again at the next pass.
test('a claim the store refuses is tried again; a throwing notify is not', ALWAYS, async ($, on) => {
  const world = session(on, list(item('a', '2026-12-10')), NOW)
  world.storeSetFails = key => key === NUDGED
  await $.session.start(START)
  await world.clock.advance(15_000)
  expect(world.notifies).toEqual([])

  world.storeSetFails = undefined
  world.isNotifyFailing = true
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY])
  await world.clock.advance(30_000)
  expect(world.notifies.length).toBe(1)
})

// P2: a list path of a real length still gets its reminder (the host refuses a key over 64 characters).
const LONG = `/Users/someone/code/${'deeply-nested-folder/'.repeat(5)}project/.claude/action-items.json`
test('a long list path: the reminder goes, under a key the host accepts, and is taken back', { options: { ...ALWAYS.options, file: LONG } }, async ($, on) => {
  const world = session(on, undefined, NOW)
  world.files[LONG] = list(item('a', '2026-12-10'))
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([listKeyOf('stale', LONG)])
  world.files[LONG] = list(item('a', '2026-12-10', { done: true }))
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([listKeyOf('stale', LONG)])
})
