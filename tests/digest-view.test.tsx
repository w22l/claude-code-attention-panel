import { expect, test } from 'claude-code/testing'

import { listKeyOf } from '../hooks/digest'
import { configureDaily, dailyText, kickDaily, resetDaily } from '../hooks/digest-daily'
import { ageOf } from '../hooks/format'
import { fakeEngine } from './fake-engine'
import { ATTENTION, FILE, PANE, START, list, session } from './world'

type World = ReturnType<typeof session>
type Found = { text?: string; props: Record<string, unknown> }
type Pane = {
  find: (q: Record<string, unknown>) => Promise<Found | undefined>
  findAll: (q: Record<string, unknown>) => Promise<Found[]>
  press: (q: { key: string }) => Promise<unknown>
  unmount: () => Promise<unknown>
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
// Local 10:00 on Fri 18 Dec 2026, whatever zone the tests run in.
const NOW = new Date(2026, 11, 18, 10).getTime()
const TODAY = '2026-12-18'
const iso = (ms: number) => new Date(ms).toISOString()
const run = (args: string) => ({ ...ATTENTION, args })
const item = (id: string, kind: string, title: string, extra: Record<string, unknown> = {}) => ({ id, kind, title, ...extra })
const OTHER = '/code/payments-api'
const OTHER_FILE = `${OTHER}/.claude/action-items.json`
const OLD = '/code/old-site'
const OLD_FILE = `${OLD}/.claude/action-items.json`
const BUSY = '/code/busy'
const BUSY_FILE = `${BUSY}/list.json`
const BROKEN = '/code/broken'
const BROKEN_FILE = `${BROKEN}/list.json`
const READY = 'Daily digest ready: /attention digest'
const BOTTOM = 'Nothing here is sent to Claude.'
const CLAIM = `digest:${FILE}`

// This project in the last 24 hours: one item asked, three answered (by the owner, a delegate,
// a rule), one item waiting since the 14th; one overturn and five delegate entries in the log.
const MINE = list(
  item('cache', 'decision', 'Which database for the cache?', { since: TODAY }),
  item('key', 'decision', 'Rotate the production key', { since: '2026-12-10', done: true, response: 'yes', respondedAt: iso(NOW - 2 * HOUR) }),
  item('region', 'decision', 'Pick a region', { since: '2026-12-10', done: true, response: 'eu', respondedAt: iso(NOW - 3 * HOUR), answeredBy: 'delegate:generalist' }),
  item('tabs', 'decision', 'Tabs or spaces', { since: '2026-12-10', done: true, response: 'tabs', respondedAt: iso(NOW - 4 * HOUR), answeredBy: 'rule' }),
  item('notes', 'sign-off', 'Approve the release notes', { since: '2026-12-14' }),
  // Answered days ago and not yet closed: not waiting on the owner, though it is older.
  item('said', 'decision', 'Answered but not closed', { since: '2026-12-05', response: 'answered', respondedAt: iso(NOW - 72 * HOUR) }),
)
const entry = (id: string, extra: Record<string, unknown>) => ({ id, title: `Title ${id}`, route: 'delegate', at: iso(NOW - HOUR), ...extra })
const LOG = [
  entry('csv', { title: 'Name the CSV row helper', outcome: 'answered', overturned: true, overturnedAt: iso(NOW - HOUR) }),
  entry('r1', { outcome: 'answered' }),
  entry('r2', { outcome: 'escalated' }),
  entry('r3', { outcome: 'timeout' }),
  entry('o1', { route: 'opinion' }),
  entry('o2', { route: 'opinion' }),
]

// This project with activity, one quiet project, one whose list is not there (left out, as the
// all-projects view leaves it out), and one busy one.
function world0(on: Parameters<typeof session>[0], now = NOW, text: string | undefined = MINE): World {
  const world = session(on, text, now)
  world.store.projects = {
    [OTHER]: { file: OTHER_FILE, at: iso(now - MINUTE) },
    [OLD]: { file: OLD_FILE, at: iso(now - 2 * MINUTE) },
    [BUSY]: { file: BUSY_FILE, at: iso(now - 3 * MINUTE) },
  }
  world.store['log:/proj'] = LOG
  world.files[OTHER_FILE] = list(item('old', 'review', 'Something from the start of the month', { since: '2026-12-01' }))
  world.files[BUSY_FILE] = list(...Array.from({ length: 7 }, (_, n) => item(`a${n}`, 'decision', `Asked ${n}`, { since: TODAY })))

  return world
}

// Only this project, with nothing in the window: an item that has waited since the start of the month.
function quietWorld(on: Parameters<typeof session>[0], now: number): World {
  return session(on, list(item('old', 'review', 'Waiting for ages', { since: '2026-12-01' })), now)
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

// Counts the reads of one store key.
function storeReads(world: World, key: string): { reads: number } {
  const box = { reads: 0 }
  world.storeHold = asked => {
    if (asked === key) box.reads += 1

    return undefined
  }

  return box
}

// The store without the keys the command itself keeps (the owner's last activity, the registry).
const mine = (store: Record<string, unknown>) => Object.fromEntries(Object.entries(store).filter(([key]) => key !== 'active' && key !== 'projects'))

const texts = async (ui: Pane): Promise<string[]> => (await ui.findAll({ type: 'Text' })).map(one => one.text ?? '')

async function opened($: { command: { run: (c: ReturnType<typeof run>) => Promise<{ text?: string }> }; ui: { mount: (p: typeof PANE) => Promise<unknown> } }, world: World, pane = PANE) {
  const said = await $.command.run(run('digest'))
  await world.clock.settle()
  const ui = (await $.ui.mount(pane)) as Pane

  return { said, ui }
}

const digestToasts = (world: World) => world.toasts.filter(one => one === READY)
const digestNotifies = (world: World) => world.notifies.filter(one => one.title?.startsWith('Daily digest'))

test('the view shows asked, answered by you / delegate / rule, overturned, delegate counts and waiting longest for every registered project, the current first', async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.settle()
  const { said, ui } = await opened($, world)

  expect(said.text).toBe('Digest opened in the attention pane.')
  const all = await texts(ui)
  const at = (text: string) => all.indexOf(text)
  expect(all[0]).toBe('Daily digest · Fri 18 Dec')
  expect(at('proj (this project)')).toBeGreaterThan(0)
  const mine = at('proj (this project)')
  expect(all.slice(mine + 1, mine + 7)).toEqual([
    'Asked (1): Which database for the cache?',
    'Answered (3): by you 1 · by delegate generalist 1 · by a rule 1',
    'Rotate the production key · Pick a region · Tabs or spaces',
    'Overturned (1): Name the CSV row helper',
    'Delegate: 4 runs · 1 escalated · 0 failed · 1 timed out · 2 comments asked for',
    `Waiting longest: Approve the release notes · ${ageOf('2026-12-14', NOW)}`,
  ])
  // Every registered project with a list, this one first; the others name where they are.
  expect(at('payments-api')).toBeGreaterThan(mine)
  expect(at('old-site')).toBe(-1)
  expect(at('busy')).toBeGreaterThan(at('payments-api'))
  expect(all[at('busy') + 1]).toBe(BUSY)
  // At most 5 titles a section, then + N more; an empty section says none.
  expect(all.slice(at('busy') + 2, at('busy') + 7)).toEqual([
    'Asked (7): Asked 0 · Asked 1 · Asked 2 · Asked 3 · Asked 4 · + 2 more',
    'Answered: none',
    'Overturned: none',
    'Delegate: none',
    // A date ahead of UTC's has no age yet, in a zone far east of UTC.
    ageOf(TODAY, NOW) === undefined ? 'Waiting longest: none' : `Waiting longest: Asked 0 · ${ageOf(TODAY, NOW)}`,
  ])
  // No item has a button: the view is read-only.
  expect((await ui.findAll({ type: 'Button' })).map(one => one.props.label)).toEqual(['Close'])
  expect(await ui.find({ key: 'close-digest' })).toBeDefined()
  await ui.unmount()
})

test('a quiet project is one line; an unreadable list says so, unreadable drawn rather than quiet', async ($, on) => {
  const world = world0(on)
  // A list that is not JSON, whose log holds an overturn and a run: unreadable, and the log still drawn.
  world.store.projects = { ...(world.store.projects as object), [BROKEN]: { file: BROKEN_FILE, at: iso(NOW - 4 * MINUTE) } }
  world.files[BROKEN_FILE] = 'not json {'
  world.store[`log:${BROKEN}`] = [entry('b1', { title: 'Overturned there', outcome: 'answered', overturned: true, overturnedAt: iso(NOW - HOUR) })]
  await $.session.start(START)
  await world.clock.settle()
  const { ui } = await opened($, world)
  const all = await texts(ui)
  const at = (text: string) => all.indexOf(text)

  // Quiet: the name and `quiet` on one line, its path, and (M6) what has waited longest, even on a quiet day.
  expect(all.slice(at('payments-api'), at('payments-api') + 5)).toEqual([
    'payments-api',
    'quiet',
    OTHER,
    `Waiting longest: Something from the start of the month · ${ageOf('2026-12-01', NOW)}`,
    'busy',
  ])
  // Another project whose list is not there is left out, not drawn unreadable.
  expect(at('old-site')).toBe(-1)
  // Unreadable with log activity: says so, and draws only the log sections it has.
  expect(all.slice(at('broken'), at('broken') + 5)).toEqual(['broken', 'list unreadable', BROKEN, 'Overturned (1): Overturned there', 'Delegate: 1 run · 0 escalated · 0 failed · 0 timed out · 0 comments asked for'])
  expect(all.filter(one => one === 'quiet')).toHaveLength(1)
  await ui.unmount()
})

test('read-only: no list write, no prompt, no process, no model', { options: { digestDaily: false } }, async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.settle()
  const before = {
    writes: [...world.writes],
    prompts: [...world.prompts],
    runs: world.runs,
    classified: [...world.classified],
    text: world.text,
    files: JSON.stringify(world.files),
    store: JSON.stringify(mine(world.store)),
  }
  const { ui } = await opened($, world)
  await world.clock.advance(20_000)
  await ui.press({ key: 'close-digest' })
  await world.clock.settle()
  await ui.unmount()

  expect(world.writes).toEqual(before.writes)
  expect(world.prompts).toEqual(before.prompts)
  expect(world.runs).toBe(before.runs)
  expect(world.classified).toEqual(before.classified)
  expect(world.text).toBe(before.text)
  expect(JSON.stringify(world.files)).toBe(before.files)
  // The store holds the same, but for the owner's activity and the registry the command keeps.
  expect(JSON.stringify(mine(world.store))).toBe(before.store)
})

test('the view re-reads every 5 seconds while open, not otherwise', async ($, on) => {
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
  other.text = list(item('new', 'decision', 'Rename the bucket?', { since: TODAY }))
  await world.clock.advance(5000)
  expect(other.reads).toBe(start + 2)
  expect(await texts(ui)).toContain('Asked (1): Rename the bucket?')
  await world.clock.advance(5000)
  expect(other.reads).toBe(start + 3)

  await ui.press({ key: 'close-digest' })
  await world.clock.settle()
  await world.clock.advance(20_000)
  // Still within the first minute: nothing read since the view closed.
  expect(other.reads).toBe(start + 3)
  await ui.unmount()
})

test('the bottom line reads Nothing here is sent to Claude.', async ($, on) => {
  const world = world0(on)
  // 22 more projects: 20 are drawn.
  const many: Record<string, unknown> = { ...(world.store.projects as object) }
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
  // This project, two others with a list (old-site has none) and 22 more: 25, of which 20 are drawn.
  expect(all).toContain('+ 5 more projects')
  await ui.unmount()
})

test('the Close button, /attention and the other views close it, and it closes them', async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.settle()
  const { ui } = await opened($, world)
  const isOpen = async () => (await ui.find({ type: 'Text', text: 'Daily digest · Fri 18 Dec' })) !== undefined

  expect(await isOpen()).toBe(true)
  await ui.press({ key: 'close-digest' })
  await world.clock.settle()
  expect(await isOpen()).toBe(false)
  expect(await ui.find({ type: 'Text', text: /Which database for the cache\?/ })).toBeDefined()

  await $.command.run(run('digest'))
  await world.clock.settle()
  expect(await isOpen()).toBe(true)
  await $.command.run(run(''))
  await world.clock.settle()
  expect(await isOpen()).toBe(false)

  // Each of all, log and setup closes it, and it closes each of them.
  for (const [verb, shown] of [
    ['all', 'All projects'],
    ['log', 'Decision log, newest first'],
  ] as const) {
    await $.command.run(run('digest'))
    await $.command.run(run(verb))
    await world.clock.settle()
    expect(await isOpen()).toBe(false)
    expect(await ui.find({ type: 'Text', text: shown })).toBeDefined()
    await $.command.run(run('digest'))
    await world.clock.settle()
    expect(await ui.find({ type: 'Text', text: shown })).toBeUndefined()
    expect(await isOpen()).toBe(true)
  }
  await $.command.run(run('setup'))
  await world.clock.settle()
  expect(await isOpen()).toBe(false)
  await $.command.run(run('digest'))
  await world.clock.settle()
  expect(await isOpen()).toBe(true)
  await ui.unmount()
})

test('an unknown verb names /attention digest', async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.settle()

  expect((await $.command.run(run('nope'))).text).toBe('Use /attention, /attention all, /attention digest, /attention mode off|partial|full, /attention log or /attention setup.')
})

test('mobile draws it', async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.settle()
  const { ui } = await opened($, world)
  const terminal = await texts(ui)
  await ui.unmount()
  const phone = (await $.ui.mount({ ...PANE, surface: 'mobile' } as unknown as typeof PANE)) as Pane

  expect(await texts(phone)).toEqual(terminal)
  expect(terminal).toContain('Asked (1): Which database for the cache?')
  expect(await phone.findAll({ type: 'Input' })).toHaveLength(0)
  expect(await phone.find({ key: 'close-digest' })).toBeDefined()
  await phone.unmount()
})

test('before digestHour nothing is delivered', { options: { notifyAwayMinutes: 0 } }, async ($, on) => {
  const world = world0(on, new Date(2026, 11, 18, 8, 30).getTime())
  await $.session.start(START)
  await world.clock.advance(29 * MINUTE)
  expect(digestToasts(world)).toEqual([])
  expect(digestNotifies(world)).toEqual([])
  expect(world.store[CLAIM]).toBeUndefined()

  // From the hour on, it is.
  await world.clock.advance(2 * MINUTE)
  expect(digestNotifies(world)).toHaveLength(1)
})

test('after it, with activity and the owner active: one toast, no notification', { timeoutMs: 20_000 }, async ($, on) => {
  const world = world0(on)
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(digestToasts(world)).toEqual([READY])
  expect(world.notifies).toEqual([])
  expect(world.store[CLAIM]).toEqual({ day: TODAY, by: 's1' })

  // Active, then gone for hours: still the one toast, and no notification once they leave.
  await world.clock.advance(2 * HOUR)
  expect(digestToasts(world)).toEqual([READY])
  expect(digestNotifies(world)).toEqual([])
})

test('away: one native notification with the counts', { timeoutMs: 20_000 }, async ($, on) => {
  // The session started at 08:00 and nobody touched it: at 09:00 the owner is away.
  const world = world0(on, new Date(2026, 11, 18, 8).getTime())
  await $.session.start(START)
  await world.clock.advance(HOUR + 5000)

  expect(digestToasts(world)).toEqual([])
  const sent = digestNotifies(world)
  expect(sent.map(({ text, title, key }) => ({ text, title, key }))).toEqual([
    { title: 'Daily digest · proj', text: '1 asked, 3 answered (1 by delegates), 1 overturned', key: listKeyOf('digest', FILE) },
  ])
  // Claimed and read back before it went.
  expect(sent[0]?.store[CLAIM]).toEqual({ day: TODAY, by: 's1' })

  // Away for hours more: still the one.
  await world.clock.advance(2 * HOUR)
  expect(digestNotifies(world)).toHaveLength(1)
})

test('no activity: nothing and the day is not claimed', { options: { notifyAwayMinutes: 0 } }, async ($, on) => {
  const world = quietWorld(on, NOW)
  await $.session.start(START)
  await world.clock.advance(30 * MINUTE)
  expect(digestToasts(world)).toEqual([])
  expect(digestNotifies(world)).toEqual([])
  expect(world.store[CLAIM]).toBeUndefined()

  // Activity later in the day: delivered at the next check.
  const later = await world.clock.now()
  world.text = list(item('old', 'review', 'Waiting for ages', { since: '2026-12-01', done: true, response: 'ok', respondedAt: iso(later) }))
  await world.clock.advance(10 * MINUTE)
  expect(digestNotifies(world).map(one => one.text)).toEqual(['0 asked, 1 answered (0 by delegates), 0 overturned'])
})

test('once per day with two sessions and across a restart', { options: { notifyAwayMinutes: 0 }, timeoutMs: 20_000 }, async ($, on) => {
  const world = world0(on)
  // Another session delivered today's already.
  world.store[CLAIM] = { day: TODAY, by: 's2' }
  await $.session.start(START)
  await world.clock.advance(HOUR)
  expect(digestNotifies(world)).toEqual([])
  expect(world.store[CLAIM]).toEqual({ day: TODAY, by: 's2' })

  // Its claim was yesterday's: this session delivers today's, once.
  world.store[CLAIM] = { day: '2026-12-17', by: 's2' }
  await $.session.start(START)
  await world.clock.advance(HOUR)
  expect(digestNotifies(world)).toHaveLength(1)
  expect(world.store[CLAIM]).toEqual({ day: TODAY, by: 's1' })

  // A restart of this session the same day does not repeat it.
  await $.session.start(START)
  await world.clock.advance(HOUR)
  expect(digestNotifies(world)).toHaveLength(1)
})

test('the check runs at most every 10 minutes', async ($, on) => {
  const world = quietWorld(on, NOW)
  const claims = storeReads(world, CLAIM)
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(claims.reads).toBe(1)
  await world.clock.advance(9 * MINUTE)
  expect(claims.reads).toBe(1)
  await world.clock.advance(MINUTE)
  expect(claims.reads).toBe(2)
})

test('digestDaily off silences it', { options: { digestDaily: false, notifyAwayMinutes: 0 } }, async ($, on) => {
  const world = world0(on)
  const claims = storeReads(world, CLAIM)
  await $.session.start(START)
  await world.clock.advance(11 * MINUTE)

  expect(digestToasts(world)).toEqual([])
  expect(digestNotifies(world)).toEqual([])
  expect(world.store[CLAIM]).toBeUndefined()
  expect(claims.reads).toBe(0)
})

test('a throwing notify leaves the day claimed and breaks nothing', { options: { notifyAwayMinutes: 0 } }, async ($, on) => {
  const world = world0(on)
  world.isNotifyFailing = true
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(digestNotifies(world)).toHaveLength(1)
  expect(world.store[CLAIM]).toEqual({ day: TODAY, by: 's1' })

  // Not tried again past the next check, and the pane still follows the list.
  await world.clock.advance(10 * MINUTE + 5000)
  expect(digestNotifies(world)).toHaveLength(1)
  world.text = list(item('fresh', 'decision', 'A new question'))
  await world.clock.advance(5000)
  const ui = (await $.ui.mount(PANE)) as Pane
  expect(await ui.find({ type: 'Text', text: /A new question/ })).toBeDefined()
  await ui.unmount()
})

test('hostile text is cleaned', async ($, on) => {
  const world = world0(on)
  const evil = '/code/ev\u001b[31mil‮name'
  world.store.projects = { ...(world.store.projects as object), [evil]: { file: '/code/evil.json', at: iso(NOW - 30_000) } }
  world.files['/code/evil.json'] = list(
    item('x', 'decision', 'Line one\nline two ​zero', { since: TODAY }),
    item('y', 'decision', 'Bell\u0007here', { since: '2026-12-01', done: true, response: 'ok', respondedAt: iso(NOW - HOUR), answeredBy: 'delegate:gen eral\u001b[0m' }),
  )
  await $.session.start(START)
  await world.clock.settle()
  const { ui } = await opened($, world)
  const all = await texts(ui)

  for (const one of all) {
    expect(one).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
    expect(one).not.toContain(evil)
  }
  expect(all).toContain('Asked (1): Line one line two zero')
  expect(all).toContain('Answered (1): by you 0 · by delegate gen eral [0m 1 · by a rule 0')
  expect(all).toContain('Bell here')
  await ui.unmount()
})

test('the next day after midnight delivers again', { options: { digestHour: 0, notifyAwayMinutes: 0 } }, async ($, on) => {
  const world = world0(on, new Date(2026, 11, 18, 23, 50).getTime())
  // Today's was delivered earlier in the day.
  world.store[CLAIM] = { day: TODAY, by: 's1' }
  await $.session.start(START)
  await world.clock.advance(9 * MINUTE)
  expect(digestNotifies(world)).toEqual([])

  await world.clock.advance(2 * MINUTE)
  expect(digestNotifies(world)).toHaveLength(1)
  expect(world.store[CLAIM]).toEqual({ day: '2026-12-19', by: 's1' })
})

test('away with a list that cannot be parsed: one notification, no toast', async ($, on) => {
  // Started at 08:00, untouched: at 09:00 the owner is away. The list is not JSON; the log has an overturn.
  const world = world0(on, new Date(2026, 11, 18, 8).getTime(), 'not json {')
  await $.session.start(START)
  await world.clock.advance(HOUR + 5000)

  expect(digestToasts(world)).toEqual([])
  expect(digestNotifies(world).map(one => one.text)).toEqual(['0 asked, 0 answered (0 by delegates), 1 overturned'])
})

test('answered counts each answerer over every answer in the window, the top three delegates then the others', async ($, on) => {
  const world = world0(on)
  const answer = (id: string, by?: string) =>
    item(id, 'decision', `Answer ${id}`, { since: '2026-12-01', done: true, response: 'ok', respondedAt: iso(NOW - HOUR), ...(by === undefined ? {} : { answeredBy: by }) })
  world.files[BUSY_FILE] = list(
    answer('1'),
    answer('2', 'delegate:alpha'),
    answer('3', 'delegate:beta'),
    answer('4', 'rule'),
    answer('5', 'delegate:alpha'),
    answer('6', 'delegate:gen\u2028eral\u001b'),
    answer('7', 'delegate:delta'),
    answer('8'),
  )
  await $.session.start(START)
  await world.clock.settle()
  const { ui } = await opened($, world)
  const all = await texts(ui)
  const at = all.indexOf('busy')

  expect(all.slice(at + 3, at + 5)).toEqual([
    'Answered (8): by you 2 · by delegate alpha 2 · by delegate beta 1 · by delegate gen eral 1 · + 1 by other delegates · by a rule 1',
    'Answer 1 · Answer 2 · Answer 3 · Answer 4 · Answer 5 · + 3 more',
  ])
  await ui.unmount()
})

test('the notification title cleans and clips a hostile project name', () => {
  const said = dailyText(`/code/ev\u001b[31mil\u202e${'x'.repeat(200)}`, { asked: 1, answered: 2, byDelegates: 1, overturned: 0 })

  expect(said.title).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
  expect(said.title.startsWith('Daily digest · ev [31mil')).toBe(true)
  expect(said.title.length).toBeLessThanOrEqual('Daily digest · '.length + 60)
  expect(said.text).toBe('1 asked, 2 answered (1 by delegates), 0 overturned')
})

test('this project with no list yet is drawn first, quiet rather than unreadable', { options: { digestDaily: false } }, async ($, on) => {
  const world = session(on, undefined, NOW)
  await $.session.start(START)
  await world.clock.settle()
  const { ui } = await opened($, world)
  const all = await texts(ui)

  expect(all.slice(0, 3)).toEqual(['Daily digest · Fri 18 Dec', 'proj (this project)', 'quiet'])
  expect(all).not.toContain('list unreadable')
  await ui.unmount()
})

test('daily: this project with no list and nothing logged sends nothing and claims nothing', { options: { notifyAwayMinutes: 0 } }, async ($, on) => {
  const world = session(on, undefined, NOW)
  await $.session.start(START)
  await world.clock.advance(30 * MINUTE)

  expect(digestToasts(world)).toEqual([])
  expect(digestNotifies(world)).toEqual([])
  expect(world.store[CLAIM]).toBeUndefined()

  // Its log still counts: a delegate run in the window is delivered at the next check.
  world.store['log:/proj'] = LOG
  await world.clock.advance(10 * MINUTE)
  expect(digestNotifies(world).map(one => one.text)).toEqual(['0 asked, 0 answered (0 by delegates), 1 overturned'])
})

// M5: another session's activity alone does not let this one toast: it neither delivers nor claims,
// and delivers as a notification once the owner is away (or a toast when they come back to it).
test('active only in another session: nothing and no claim; a notification once away', { timeoutMs: 20_000 }, async ($, on) => {
  // Started at 08:00 and untouched here; at 09:00 another session says the owner is at its keyboard.
  const world = world0(on, new Date(2026, 11, 18, 8).getTime())
  await $.session.start(START)
  await world.clock.advance(HOUR - MINUTE)
  world.store.active = iso(world.clock.now())
  await world.clock.advance(MINUTE + 5000)
  expect(digestToasts(world)).toEqual([])
  expect(digestNotifies(world)).toEqual([])
  expect(world.store[CLAIM]).toBeUndefined()

  // The other session falls silent: away after 10 minutes, delivered at the next check.
  await world.clock.advance(20 * MINUTE)
  expect(digestToasts(world)).toEqual([])
  expect(digestNotifies(world)).toHaveLength(1)
  expect(world.store[CLAIM]).toEqual({ day: TODAY, by: 's1' })
})

// I1: a project that shares this list file already had today's digest: none here.
test('two projects sharing one list file: one digest a day', { options: { notifyAwayMinutes: 0 } }, async ($, on) => {
  const world = world0(on)
  world.store[CLAIM] = { day: TODAY, by: 'other-project' }
  await $.session.start(START)
  await world.clock.advance(HOUR)
  expect(digestNotifies(world)).toEqual([])
  expect(Object.keys(world.store).filter(key => key.startsWith('digest:'))).toEqual([CLAIM])
})

// M3: a digest claim for a later day is no claim.
test('a digest claim for a later day does not stop today\'s', { options: { notifyAwayMinutes: 0 } }, async ($, on) => {
  const world = world0(on)
  world.store[CLAIM] = { day: '9999-12-31', by: 's2' }
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(digestNotifies(world)).toHaveLength(1)
  expect(world.store[CLAIM]).toEqual({ day: TODAY, by: 's1' })
})

// P7: a clock that goes backwards allows one check, then the 10-minute throttle holds again.
test('the daily check after the clock went back: one check, then throttled', async () => {
  const fake = fakeEngine()
  configureDaily({ digestHour: 0 })
  resetDaily()
  let checks = 0
  const deps = {
    root: async () => {
      checks += 1

      return '/q'
    },
    file: async () => '/q/l.json',
  }
  const flush = async () => {
    for (let n = 0; n < 100; n += 1) await Promise.resolve()
  }
  const at = async (time: number) => {
    fake.clock.time = time
    kickDaily(fake.engine, deps)
    await flush()
  }
  await at(NOW)
  expect(checks).toBe(1)
  await at(NOW + 5000)
  expect(checks).toBe(1)
  // An hour back: one check now, none again for ten minutes from there.
  await at(NOW - HOUR)
  expect(checks).toBe(2)
  for (const later of [5000, 60_000, 9 * MINUTE]) await at(NOW - HOUR + later)
  expect(checks).toBe(2)
  await at(NOW - HOUR + 10 * MINUTE)
  expect(checks).toBe(3)
  resetDaily()
})
