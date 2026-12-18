import { expect, test } from 'claude-code/testing'

import { ATTENTION, FILE, PANE, START, list, session } from './world'

type World = ReturnType<typeof session>
type Found = { text?: string; props: Record<string, unknown> }
type Pane = {
  find: (q: Record<string, unknown>) => Promise<Found | undefined>
  findAll: (q: Record<string, unknown>) => Promise<Found[]>
  press: (q: { key: string }) => Promise<unknown>
  unmount: () => Promise<unknown>
}

const NOW = Date.parse('2026-12-18T12:00:00Z')
const MINUTE = 60_000
const OTHER = '/code/payments-api'
const OTHER_FILE = `${OTHER}/.claude/action-items.json`
const OLD = '/code/old-site'
const OLD_FILE = `${OLD}/.claude/action-items.json`
const iso = (ms: number) => new Date(ms).toISOString()
const run = (args: string) => ({ ...ATTENTION, args })
const item = (id: string, kind: string, title: string, extra: Record<string, unknown> = {}) => ({ id, kind, title, ...extra })
const MINE = list(item('cache', 'decision', 'Which database for the cache?', { since: '2026-12-16' }), item('pw', 'blocked', 'Need the production password'))
const BOTTOM = 'To answer, use the session in that project.'

// This project with two open items, and two others: one with one open item (and one done), one whose list is not there.
function world0(on: Parameters<typeof session>[0]): World {
  const world = session(on, MINE, NOW)
  world.store.projects = {
    [OTHER]: { file: OTHER_FILE, at: iso(NOW - MINUTE) },
    [OLD]: { file: OLD_FILE, at: iso(NOW - 2 * MINUTE) },
  }
  world.files[OTHER_FILE] = list(item('notes', 'sign-off', 'Approve the release notes', { since: '2026-12-17' }), item('old', 'review', 'Done already', { done: true }))

  return world
}

// Counts the reads of one file of `world.files` (the list of another project).
function counting(world: World, path: string): { reads: number; text: string } {
  const box = { reads: 0, text: world.files[path] ?? '[]' }
  Object.defineProperty(world.files, path, {
    enumerable: true,
    configurable: true,
    get() {
      box.reads += 1

      return box.text
    },
  })

  return box
}

const texts = async (ui: Pane): Promise<string[]> => (await ui.findAll({ type: 'Text' })).map(one => one.text ?? '')

async function opened($: { command: { run: (c: ReturnType<typeof run>) => Promise<{ text?: string }> }; ui: { mount: (p: typeof PANE) => Promise<unknown> } }, world: World, pane = PANE) {
  const said = await $.command.run(run('all'))
  await world.clock.settle()
  const ui = (await $.ui.mount(pane)) as Pane

  return { said, ui }
}

test('the session registers its project at start', async ($, on) => {
  const world = session(on, '[]', NOW)
  await $.session.start(START)
  await world.clock.settle()

  expect(world.store.projects).toEqual({ '/proj': { file: FILE, at: iso(NOW) } })
})

test('/attention all lists every registered project with counts, the current one first', async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.settle()
  const { said, ui } = await opened($, world)

  expect(said.text).toBe('All projects opened in the attention pane.')
  const all = await texts(ui)
  expect(all[0]).toBe('All projects')
  const at = (text: string) => all.indexOf(text)
  expect(at('proj (this project)')).toBeGreaterThan(0)
  expect(at('2 waiting')).toBe(at('proj (this project)') + 1)
  // Blocked first, as the pane lists them.
  expect(all).toContain('1. blocked  Need the production password')
  expect(all).toContain('2. decision  Which database for the cache?  2d')
  expect(at('payments-api')).toBeGreaterThan(at('proj (this project)'))
  expect(at('1 waiting')).toBe(at('payments-api') + 1)
  expect(at(OTHER)).toBe(at('payments-api') + 2)
  expect(all).toContain('1. sign-off  Approve the release notes  1d')
  expect(all).not.toContain('Done already')
  // Its list was never made: it is left out, not shown as unreadable.
  expect(all).not.toContain('old-site')
  expect(all).not.toContain('list unreadable')
  // The current project's path is not drawn: only the others name where they are.
  expect(all).not.toContain('/proj')
  // No item has a button: the view is read-only.
  expect((await ui.findAll({ type: 'Button' })).map(one => one.props.label)).toEqual(['Close'])
  expect(await ui.find({ key: 'close-all' })).toBeDefined()
  await ui.unmount()
})

test('a project with an unreadable list shows list unreadable', async ($, on) => {
  const world = world0(on)
  // Not JSON at all, and a list that is an object: both unreadable, the rest still drawn.
  world.store.projects = { ...(world.store.projects as object), '/code/broken': { file: '/code/broken/list.json', at: iso(NOW - 3 * MINUTE) } }
  world.files['/code/broken/list.json'] = 'not json {'
  world.files[OLD_FILE] = '{"a":1}'
  await $.session.start(START)
  await world.clock.settle()
  const { ui } = await opened($, world)
  const all = await texts(ui)

  expect(all[all.indexOf('old-site') + 1]).toBe('list unreadable')
  expect(all[all.indexOf('broken') + 1]).toBe('list unreadable')
  expect(all).toContain('1. sign-off  Approve the release notes  1d')
  await ui.unmount()
})

test('hostile text in a project name, path or item title is cleaned in the view', async ($, on) => {
  const world = world0(on)
  const evil = '/code/ev\u001b[31mil‮name'
  world.store.projects = { ...(world.store.projects as object), [evil]: { file: '/code/evil.json', at: iso(NOW - 30_000) } }
  world.files['/code/evil.json'] = list(item('x', 'block\u0007ed', 'Line one\nline two ​zero'))
  await $.session.start(START)
  await world.clock.settle()
  const { ui } = await opened($, world)
  const all = await texts(ui)

  for (const one of all) {
    expect(one).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
    expect(one).not.toContain(evil)
  }
  expect(all).toContain('1. block ed  Line one line two zero')
  await ui.unmount()
})

test('the view is read-only: no list file is written, no prompt is sent, no model or process runs', async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.settle()
  const before = { writes: [...world.writes], prompts: [...world.prompts], runs: world.runs, classified: [...world.classified], text: world.text, other: world.files[OTHER_FILE] }
  const { ui } = await opened($, world)
  await world.clock.advance(20_000)
  await ui.unmount()

  expect(world.writes).toEqual(before.writes)
  expect(world.prompts).toEqual(before.prompts)
  expect(world.runs).toBe(before.runs)
  expect(world.classified).toEqual(before.classified)
  expect(world.text).toBe(before.text)
  expect(world.files[OTHER_FILE]).toBe(before.other)
})

test('the view refreshes every 5 seconds while open and not otherwise', async ($, on) => {
  const world = world0(on)
  const other = counting(world, OTHER_FILE)
  await $.session.start(START)
  await world.clock.settle()
  // The status count read it once at the start; it is not asked again within the minute.
  const start = other.reads
  await world.clock.advance(15_000)
  expect(other.reads).toBe(start)

  const { ui } = await opened($, world)
  expect(other.reads).toBe(start + 1)
  other.text = list(item('notes', 'sign-off', 'Approve the release notes'), item('more', 'decision', 'Rename the bucket?'))
  await world.clock.advance(5000)
  expect(other.reads).toBe(start + 2)
  expect(await texts(ui)).toContain('2. decision  Rename the bucket?')
  await world.clock.advance(5000)
  expect(other.reads).toBe(start + 3)

  await $.command.run(run(''))
  await world.clock.settle()
  await world.clock.advance(20_000)
  // Still within the first minute: nothing read since the view closed.
  expect(other.reads).toBe(start + 3)
  await ui.unmount()
})

test('the status line shows N in other projects, recomputed at most once a minute', async ($, on) => {
  const world = world0(on)
  const other = counting(world, OTHER_FILE)
  await $.session.start(START)
  await world.clock.settle()
  expect(world.statuses.at(-1)).toBe('2 waiting on you · 1 in other projects')

  other.text = list(item('a', 'decision', 'A'), item('b', 'review', 'B'), item('c', 'blocked', 'C'))
  await world.clock.advance(30_000)
  expect(world.statuses.at(-1)).toBe('2 waiting on you · 1 in other projects')
  await world.clock.advance(30_000)
  expect(world.statuses.at(-1)).toBe('2 waiting on you · 3 in other projects')
  // Said once per change, not on every tick.
  expect(world.statuses.filter(one => one === '2 waiting on you · 3 in other projects')).toHaveLength(1)

  // A registry that cannot be read leaves the count as it was.
  other.text = '[]'
  world.storeHold = key => (key === 'projects' ? Promise.reject(new Error('store unavailable')) : undefined)
  await world.clock.advance(MINUTE)
  expect(world.statuses.at(-1)).toBe('2 waiting on you · 3 in other projects')

  // Nothing open here, nothing open there: the line says nothing of other projects.
  world.storeHold = undefined
  world.text = '[]'
  await world.clock.advance(MINUTE)
  expect(world.statuses.at(-1)).toBeUndefined()
})

test('no count is computed with only this project registered', async ($, on) => {
  const world = session(on, MINE, NOW)
  const asked: string[] = []
  world.files = new Proxy({} as Record<string, string>, {
    get(target, key) {
      if (typeof key === 'string') asked.push(key)

      return target[key as string]
    },
  })
  await $.session.start(START)
  await world.clock.settle()
  await world.clock.advance(3 * MINUTE)

  expect(asked).toEqual([])
  expect(world.statuses.some(one => one?.includes('other projects'))).toBe(false)
  expect(world.statuses.at(-1)).toBe('2 waiting on you')
})

test('the Close button and /attention close the view', async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.settle()
  const { ui } = await opened($, world)
  expect(await ui.find({ type: 'Text', text: 'All projects' })).toBeDefined()

  await ui.press({ key: 'close-all' })
  await world.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'All projects' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Need the production password/ })).toBeDefined()

  await $.command.run(run('all'))
  await world.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'All projects' })).toBeDefined()
  await $.command.run(run(''))
  await world.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'All projects' })).toBeUndefined()

  // Opening the log closes it, and opening it closes the log.
  await $.command.run(run('all'))
  await $.command.run(run('log'))
  await world.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'All projects' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Decision log, newest first' })).toBeDefined()
  await $.command.run(run('all'))
  await world.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Decision log, newest first' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'All projects' })).toBeDefined()
  await ui.unmount()
})

test('an unknown verb names /attention all', async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.settle()

  expect((await $.command.run(run('nope'))).text).toContain('/attention all')
})

test('mobile draws the view without Input', async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.settle()
  const { ui } = await opened($, world)
  const terminal = await texts(ui)
  await ui.unmount()
  const phone = (await $.ui.mount({ ...PANE, surface: 'mobile' } as unknown as typeof PANE)) as Pane

  expect(await texts(phone)).toEqual(terminal)
  expect(await phone.findAll({ type: 'Input' })).toHaveLength(0)
  expect(await phone.find({ key: 'close-all' })).toBeDefined()
  await phone.unmount()
})

test('the bottom line names the way to answer', async ($, on) => {
  const world = world0(on)
  // Seven open items in another project, and 22 other projects: 5 items and 20 projects are drawn.
  world.files[OTHER_FILE] = list(...Array.from({ length: 7 }, (_, n) => item(`i${n}`, 'review', `Item ${n}`)))
  const many: Record<string, unknown> = { ...(world.store.projects as object) }
  world.files[OLD_FILE] = '[]'
  for (let n = 0; n < 22; n += 1) {
    many[`/many/p${n}`] = { file: `/many/p${n}.json`, at: iso(NOW - 10 * MINUTE - n * 1000) }
    world.files[`/many/p${n}.json`] = '[]'
  }
  world.store.projects = many
  await $.session.start(START)
  await world.clock.settle()
  const { ui } = await opened($, world)
  const all = await texts(ui)

  expect(all.at(-1)).toBe(BOTTOM)
  expect(all).toContain('5. review  Item 4')
  expect(all).not.toContain('6. review  Item 5')
  expect(all).toContain('+ 2 more')
  expect(all[all.indexOf('payments-api') + 1]).toBe('7 waiting')
  // This project, payments-api, old-site and 22 more: 25, of which 20 are drawn.
  expect(all).toContain('+ 5 more projects')
  await ui.unmount()
})

// Final review wave.

test('I1: a list never created: this project says nothing waiting, others are left out and uncounted', async ($, on) => {
  const world = session(on, undefined, NOW)
  world.store.projects = {
    [OTHER]: { file: OTHER_FILE, at: iso(NOW - MINUTE) },
    [OLD]: { file: OLD_FILE, at: iso(NOW - 2 * MINUTE) },
  }
  world.files[OTHER_FILE] = list(item('notes', 'sign-off', 'Approve the release notes'))
  await $.session.start(START)
  await world.clock.settle()
  // Not registered while its list does not exist.
  expect(Object.keys(world.store.projects as object).sort()).toEqual([OLD, OTHER].sort())
  expect(world.statuses.at(-1)).toBe('1 in other projects')
  const { ui } = await opened($, world)
  const all = await texts(ui)

  expect(all[all.indexOf('proj (this project)') + 1]).toBe('nothing waiting')
  expect(all).toContain('payments-api')
  expect(all).not.toContain('old-site')
  expect(all).not.toContain('list unreadable')
  await ui.unmount()

  // The first item makes the list: the next refresh registers the project.
  world.text = list(item('b', 'blocked', 'Need it'))
  await world.clock.advance(5000)
  expect((world.store.projects as Record<string, { file: string }>)['/proj']?.file).toBe(FILE)
})

test('H2: /attention all answers though checking that the list exists never does', async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.settle()
  world.existsHold = new Promise<void>(() => undefined)
  let said: { text?: string } | undefined
  void $.command.run(run('all')).then(one => {
    said = one
  })
  for (let n = 0; n < 4 && said === undefined; n++) await world.clock.advance(3000)
  expect(said?.text).toBe('All projects opened in the attention pane.')
})

// PR #4 review wave.

test('G5: a count that fails is tried again on the next refresh', async ($, on) => {
  const world = world0(on)
  let isFailing = true
  world.storeHold = key => (isFailing && key === 'projects' ? Promise.reject(new Error('store unavailable')) : undefined)
  await $.session.start(START)
  await world.clock.settle()
  expect(world.statuses.at(-1)).toBe('2 waiting on you')
  isFailing = false
  await world.clock.advance(5000)
  expect(world.statuses.at(-1)).toBe('2 waiting on you · 1 in other projects')
})

test('G7: a project list that cannot be read says so, and the next refresh recovers', async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.settle()
  let isFailing = true
  world.storeHold = key => (isFailing && key === 'projects' ? Promise.reject(new Error('store unavailable')) : undefined)
  const { ui } = await opened($, world)
  expect(await texts(ui)).toContain('Could not read the project list.')
  expect(await texts(ui)).not.toContain('No project is registered yet.')
  isFailing = false
  await world.clock.advance(5000)
  expect(await texts(ui)).not.toContain('Could not read the project list.')
  expect(await texts(ui)).toContain('payments-api')
  await ui.unmount()
})

test('G8: a list path that changed is drawn from the new path at the first refresh', async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.settle()
  const { ui } = await opened($, world)
  // Another session wrote an older path for this project.
  world.store.projects = { ...(world.store.projects as object), '/proj': { file: '/old/list.json', at: iso(NOW - 2 * 60 * MINUTE) } }
  await world.clock.advance(5000)
  const all = await texts(ui)
  expect(all[all.indexOf('proj (this project)') + 1]).toBe('2 waiting')
  expect((world.store.projects as Record<string, { file: string }>)['/proj']?.file).toBe(FILE)
  await ui.unmount()
})
