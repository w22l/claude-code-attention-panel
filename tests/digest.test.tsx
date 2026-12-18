import { expect, test } from 'claude-code/testing'

import type { ActionItem } from '../types'
import {
  DELIVER_EVERY_MS,
  DIGEST_HOUR_DEFAULT,
  MAX_LIST_ITEMS,
  STALE_DAYS_DEFAULT,
  activityFor,
  askedDays,
  buildDigest,
  claimDay,
  digestHourOf,
  isStale,
  localDay,
  markNudgeCancelled,
  staleDaysOf,
  staleItems,
} from '../hooks/digest'
import { ageOf } from '../hooks/format'
import { forgetStale, markOverturned, readLog } from '../hooks/log'
import { fakeEngine, fakeStore } from './fake-engine'

const DAY = 86_400_000
const HOUR = 3_600_000
// Local noon on Fri 18 Dec 2026, whatever zone the tests run in.
const NOW = new Date(2026, 11, 18, 12).getTime()
const iso = (ms: number) => new Date(ms).toISOString()
const at = (fake: ReturnType<typeof fakeEngine>, time = NOW) => {
  fake.clock.time = time

  return fake
}
const list = (...items: Array<Record<string, unknown>>) => JSON.stringify(items)
const item = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: 'decision', title: `Title ${id}`, ...extra })
const open = (since: unknown, extra: Partial<ActionItem> = {}): ActionItem => ({ id: 'x', kind: 'decision', title: 'T', ...(since === undefined ? {} : { since: since as string }), ...extra })
// The UTC date of a moment, as `ageOf` reads a date-only `since`.
const utcDate = (ms: number) => iso(ms).slice(0, 10)
const yesterdayLocal = () => {
  const d = new Date(NOW)

  return localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 12).getTime())
}
const log = (entries: Array<Record<string, unknown>>) => entries.map((e, n) => ({ id: `l${n}`, title: `Log ${n}`, route: 'delegate', at: iso(NOW - HOUR), ...e }))
const one = async (fake: ReturnType<typeof fakeEngine>, root = '/a') => {
  const { projects } = await buildDigest(fake.engine, root, NOW)

  return projects.find(p => p.root === root)!
}
const setup = async (fake: ReturnType<typeof fakeEngine>, items: Array<Record<string, unknown>>, entries: Array<Record<string, unknown>> = []) => {
  fake.files['/a/l.json'] = list(...items)
  await fake.store.set('projects', { '/a': { file: '/a/l.json', at: iso(NOW) } })
  if (entries.length > 0) await fake.store.set('log:/a', entries)
}

test('the constants', () => {
  expect([STALE_DAYS_DEFAULT, DIGEST_HOUR_DEFAULT, MAX_LIST_ITEMS, DELIVER_EVERY_MS]).toEqual([2, 9, 500, 600_000])
})

test('stale arithmetic agrees with ageOf', () => {
  for (const days of [0, 1, 2, 3, 20]) {
    for (const since of [utcDate(NOW - days * DAY), `${utcDate(NOW - days * DAY)}T23:59:59.000Z`, iso(NOW - days * DAY)]) {
      const age = ageOf(since, NOW)
      const counted = age === 'today' ? 0 : age?.endsWith('d') ? Number(age.slice(0, -1)) : days
      for (const staleDays of [1, 2, 3]) expect(isStale(open(since), NOW, staleDays)).toBe(counted >= staleDays)
    }
  }
  // the edges by the clock: a date is stale from its UTC midnight plus staleDays days, not a moment before
  const raised = Date.UTC(2026, 11, 10)
  expect(isStale(open('2026-12-10'), raised + 2 * DAY - 1, 2)).toBe(false)
  expect(ageOf('2026-12-10', raised + 2 * DAY - 1)).toBe('1d')
  expect(isStale(open('2026-12-10'), raised + 2 * DAY, 2)).toBe(true)
  expect(ageOf('2026-12-10', raised + 2 * DAY)).toBe('2d')
  // no readable since is never stale; a future date neither; nor a done item
  for (const bad of [undefined, '', 'yesterday', '2026-13-45', 12, '12/10/2026']) expect(isStale(open(bad), NOW, 1)).toBe(false)
  expect(isStale(open(utcDate(NOW + 3 * DAY)), NOW, 1)).toBe(false)
  expect(isStale(open('2020-01-01', { done: true }), NOW, 1)).toBe(false)
})

test('staleItems is open only, oldest first', () => {
  const items: ActionItem[] = [
    open('2026-12-14', { id: 'b' }),
    open('2026-12-01', { id: 'a' }),
    open('2026-11-01', { id: 'done', done: true }),
    open(undefined, { id: 'none' }),
    open(utcDate(NOW), { id: 'today' }),
    open('2026-12-14', { id: 'c' }),
  ]
  expect(staleItems(items, NOW, 2).map(i => i.id)).toEqual(['a', 'b', 'c'])
  expect(staleItems([], NOW, 2)).toEqual([])
})

test('staleDaysOf and digestHourOf reject junk', () => {
  expect(staleDaysOf(3)).toBe(3)
  expect(staleDaysOf('5')).toBe(5)
  expect(staleDaysOf(1)).toBe(1)
  for (const bad of [0, -1, 0.5, 2.5, NaN, Infinity, '', ' 3', '1e1', '0x3', null, undefined, {}, [3], true]) expect(staleDaysOf(bad)).toBe(2)
  expect(digestHourOf(0)).toBe(0)
  expect(digestHourOf(23)).toBe(23)
  expect(digestHourOf('7')).toBe(7)
  for (const bad of [24, -1, 7.5, NaN, '', '24', ' 7', '7am', null, undefined, {}, false]) expect(digestHourOf(bad)).toBe(9)
})

test('localDay crosses midnight and a time-zone offset correctly', () => {
  expect(localDay(new Date(2026, 11, 18, 23, 59, 59, 999).getTime())).toBe('2026-12-18')
  expect(localDay(new Date(2026, 11, 19, 0, 0, 0, 0).getTime())).toBe('2026-12-19')
  expect(localDay(new Date(2027, 0, 1, 0, 0).getTime())).toBe('2027-01-01')
  expect(localDay(new Date(2026, 0, 5, 3).getTime())).toBe('2026-01-05')
  // a UTC moment is placed in the local day, not the UTC one: shifted by the zone's offset, its UTC date is the local date
  for (const t of [Date.UTC(2026, 11, 18, 23, 30), Date.UTC(2026, 11, 18, 0, 30), Date.UTC(2026, 6, 1, 12)]) {
    expect(localDay(t)).toBe(iso(t - new Date(t).getTimezoneOffset() * 60_000).slice(0, 10))
  }
})

test('asked: since yesterday or today by date string', async () => {
  const fake = at(fakeEngine())
  await setup(fake, [
    item('today', { since: localDay(NOW) }),
    item('yday', { since: yesterdayLocal() }),
    item('closed', { since: localDay(NOW), done: true }),
    item('full', { since: `${localDay(NOW)}T01:00:00.000Z` }),
    // the tool writes the UTC date: one asked a moment ago counts, whatever the zone
    item('utc', { since: utcDate(NOW) }),
    item('old', { since: '2026-12-10' }),
    item('none'),
    item('junk', { since: 'soon' }),
  ])
  const p = await one(fake)
  expect(p.asked).toContain('Title today')
  expect(p.asked).toContain('Title yday')
  expect(p.asked).toContain('Title closed')
  expect(p.asked).toContain('Title full')
  expect(p.asked).toContain('Title utc')
  expect(p.asked).not.toContain('Title old')
  expect(p.asked).not.toContain('Title none')
  expect(p.asked).not.toContain('Title junk')
})

test('asked days in a zone west and east of UTC', () => {
  // 07:30 UTC on the 19th: 23:30 on the 18th in Los Angeles (480 minutes behind), 15:30 on the 19th in Taipei
  const t = Date.UTC(2026, 11, 19, 7, 30)
  expect(askedDays(t, 480)).toEqual(['2026-12-18', '2026-12-17', '2026-12-19'])
  expect(askedDays(t, -480)).toEqual(['2026-12-19', '2026-12-18'])
  // across a month and a year
  expect(askedDays(Date.UTC(2027, 0, 1, 2), 0)).toEqual(['2027-01-01', '2026-12-31'])
  expect(askedDays(Date.UTC(2027, 0, 1, 2), 300)).toEqual(['2026-12-31', '2026-12-30', '2027-01-01'])
  // the default is this process's zone, as localDay
  expect(askedDays(NOW).slice(0, 2)).toEqual([localDay(NOW), yesterdayLocal()])
})

test('A1: asked east of UTC early in the local day keeps an item asked within 24 hours', async () => {
  // 02:00 on the 18th in UTC+8 is 18:00 UTC on the 17th: an item asked 22 hours earlier (20:00 UTC on the 16th) carries since 2026-12-16
  const t = Date.UTC(2026, 11, 17, 18)
  expect(utcDate(t - 22 * HOUR)).toBe('2026-12-16')
  expect(askedDays(t, -480)).toContain('2026-12-16')
  expect(askedDays(t, -480)).toEqual(['2026-12-18', '2026-12-17', '2026-12-16'])
  // and through the digest in this process's zone: an item asked 22 hours ago, by the UTC date the tool writes, is asked
  const early = new Date(2026, 11, 18, 2).getTime()
  const fake = at(fakeEngine(), early)
  fake.files['/a/l.json'] = list(item('recent', { since: utcDate(early - 22 * HOUR) }))
  await fake.store.set('projects', { '/a': { file: '/a/l.json', at: iso(early) } })
  expect((await buildDigest(fake.engine, '/a', early)).projects[0]?.asked).toEqual(['Title recent'])
  expect((await activityFor(fake.engine, '/a', '/a/l.json', early)).asked).toBe(1)
})

test('asked: the edges of the day cut', async () => {
  // late in the local evening: the UTC date the tool writes now may already be the local tomorrow (west of UTC)
  const late = new Date(2026, 11, 18, 23, 30).getTime()
  const fake = at(fakeEngine(), late)
  fake.files['/a/l.json'] = list(item('utcnow', { since: utcDate(late) }), item('tomorrow', { since: localDay(late + DAY) }))
  await fake.store.set('projects', { '/a': { file: '/a/l.json', at: iso(late) } })
  const asked = (await buildDigest(fake.engine, '/a', late)).projects[0]?.asked ?? []
  expect(asked).toContain('Title utcnow')
  if (utcDate(late) !== localDay(late + DAY)) expect(asked).not.toContain('Title tomorrow')
  // just after local midnight: three days back is out in every zone (local and UTC dates are both within two), yesterday is in
  const early = new Date(2026, 11, 18, 0, 0, 1).getTime()
  const two = at(fakeEngine(), early)
  two.files['/a/l.json'] = list(item('dby', { since: '2026-12-15' }), item('yday', { since: '2026-12-17' }), item('today', { since: '2026-12-18' }))
  await two.store.set('projects', { '/a': { file: '/a/l.json', at: iso(early) } })
  expect((await buildDigest(two.engine, '/a', early)).projects[0]?.asked).toEqual(['Title yday', 'Title today'])
  expect((await activityFor(two.engine, '/a', '/a/l.json', early)).asked).toBe(2)
})

test('answered by you, a delegate persona and a rule within 24 hours, exactly 24 h old in or out as specified, future respondedAt excluded', async () => {
  const fake = at(fakeEngine())
  await setup(fake, [
    item('you', { done: true, response: 'accepted', respondedAt: iso(NOW - HOUR) }),
    item('del', { done: true, response: 'answered', respondedAt: iso(NOW - 2 * HOUR), answeredBy: 'delegate:generalist' }),
    item('rule', { done: true, response: 'accepted', respondedAt: iso(NOW - 3 * HOUR), answeredBy: 'rule' }),
    item('edge', { response: 'accepted', respondedAt: iso(NOW - DAY) }),
    item('past', { response: 'accepted', respondedAt: iso(NOW - DAY - 1) }),
    item('future', { response: 'accepted', respondedAt: iso(NOW + 1000) }),
    item('junk', { response: 'accepted', respondedAt: 't' }),
    item('num', { response: 'accepted', respondedAt: 12345 }),
  ])
  const p = await one(fake)
  expect(p.answered).toEqual([
    { title: 'Title you', by: 'you' },
    { title: 'Title del', by: 'delegate generalist' },
    { title: 'Title rule', by: 'a rule' },
    // exactly 24 hours old is inside the window
    { title: 'Title edge', by: 'you' },
  ])
  expect(p.moreAnswered).toBe(0)
  const counts = await activityFor(fake.engine, '/a', '/a/l.json', NOW)
  expect(counts.answered).toBe(4)
  expect(counts.byDelegates).toBe(1)
})

test('overturned uses overturnedAt, falls back to at', async () => {
  const fake = at(fakeEngine())
  await setup(
    fake,
    [],
    log([
      // run long ago, overturned an hour ago: in
      { title: 'Late overturn', overturned: true, at: iso(NOW - 3 * DAY), overturnedAt: iso(NOW - HOUR) },
      // run recently, overturned before the window (cannot really happen, but overturnedAt decides): out
      { title: 'Old overturn', overturned: true, at: iso(NOW - HOUR), overturnedAt: iso(NOW - DAY - 1) },
      // no overturnedAt: at decides
      { title: 'Fallback in', overturned: true, at: iso(NOW - 2 * HOUR) },
      { title: 'Fallback out', overturned: true, at: iso(NOW - 2 * DAY) },
      // a junk overturnedAt falls back to at
      { title: 'Junk time', overturned: true, at: iso(NOW - HOUR), overturnedAt: 42 },
      { title: 'Not overturned', at: iso(NOW - HOUR) },
      { title: 'Future', overturned: true, at: iso(NOW - HOUR), overturnedAt: iso(NOW + HOUR) },
    ]),
  )
  const p = await one(fake)
  expect(p.overturned).toEqual(['Late overturn', 'Fallback in', 'Junk time'])
  expect((await activityFor(fake.engine, '/a', '/a/l.json', NOW)).overturned).toBe(3)
})

test('delegate counts by outcome and comments asked for', async () => {
  const fake = at(fakeEngine())
  await setup(
    fake,
    [],
    log([
      { outcome: 'answered' },
      { outcome: 'answered' },
      { outcome: 'escalated' },
      { outcome: 'failed' },
      { outcome: 'invalid', durationMs: 900 },
      // logged before any run (the question changed while it waited): no duration, not a run
      { outcome: 'invalid', why: 'question changed' },
      { outcome: 'timeout' },
      // the run never began here: another session ran it
      { outcome: 'stopped' },
      // routed to the delegate but no run yet
      { route: 'delegate' },
      { route: 'rule', outcome: 'answered' },
      { route: 'owner' },
      { route: 'opinion' },
      { route: 'opinion' },
      { route: 'opinion', at: iso(NOW - DAY - 1) },
      { outcome: 'answered', at: iso(NOW - DAY - 1) },
      { outcome: 'answered', at: iso(NOW - DAY) },
      { outcome: 'answered', at: 'not a time' },
    ]),
  )
  const p = await one(fake)
  expect(p.delegate).toEqual({ runs: 7, escalated: 1, failed: 2, timedOut: 1, comments: 2 })
  expect((await activityFor(fake.engine, '/a', '/a/l.json', NOW)).runs).toBe(7)
})

test('at most 5 titles per section with the +N counts', async () => {
  const fake = at(fakeEngine())
  const items = Array.from({ length: 8 }, (_, n) => item(`i${n}`, { since: localDay(NOW), respondedAt: iso(NOW - HOUR) }))
  await setup(fake, items, log(Array.from({ length: 7 }, () => ({ overturned: true }))))
  const p = await one(fake)
  expect(p.asked).toHaveLength(5)
  expect(p.moreAsked).toBe(3)
  expect(p.answered).toHaveLength(5)
  expect(p.moreAnswered).toBe(3)
  expect(p.overturned).toHaveLength(5)
  expect(p.moreOverturned).toBe(2)
  const counts = await activityFor(fake.engine, '/a', '/a/l.json', NOW)
  expect([counts.asked, counts.answered, counts.overturned]).toEqual([8, 8, 7])
})

test('waiting longest is the oldest open item, with its age', async () => {
  const fake = at(fakeEngine())
  await setup(fake, [item('new', { since: utcDate(NOW - 2 * DAY) }), item('oldest', { since: utcDate(NOW - 4 * DAY) }), item('closed', { since: '2020-01-01', done: true }), item('undated')])
  const p = await one(fake)
  expect(p.waitingLongest).toEqual({ title: 'Title oldest', age: '4d' })
  // waiting is not activity
  expect(p.isQuiet).toBe(true)
})

test('a quiet project is quiet; an unreadable list shows unreadable but still counts log activity', async () => {
  const fake = at(fakeEngine())
  fake.files['/q/l.json'] = list(item('old', { since: '2026-12-01', done: true, respondedAt: iso(NOW - 3 * DAY) }))
  fake.files['/bad/l.json'] = 'not json {'
  await fake.store.set('projects', {
    '/q': { file: '/q/l.json', at: iso(NOW) },
    '/bad': { file: '/bad/l.json', at: iso(NOW - 1000) },
    '/gone': { file: '/gone/l.json', at: iso(NOW - 2000) },
  })
  await fake.store.set('log:/q', log([{ outcome: 'answered', at: iso(NOW - 2 * DAY) }]))
  await fake.store.set('log:/bad', log([{ outcome: 'escalated' }, { overturned: true }]))
  const { projects } = await buildDigest(fake.engine, '/q', NOW)
  const [q, bad, gone] = projects
  expect(q?.isQuiet).toBe(true)
  expect(q?.error).toBeUndefined()
  expect(q?.asked).toEqual([])
  expect(q?.delegate).toEqual({ runs: 0, escalated: 0, failed: 0, timedOut: 0, comments: 0 })
  expect(bad?.error).toBe('unreadable')
  expect(bad?.isQuiet).toBe(false)
  expect(bad?.delegate.runs).toBe(1)
  expect(bad?.overturned).toEqual(['Log 1'])
  // Another project whose list is not there is left out, as the all-projects view leaves it out.
  expect(gone).toBeUndefined()
  expect(projects.map(one => one.root)).toEqual(['/q', '/bad'])
  const counts = await activityFor(fake.engine, '/bad', '/bad/l.json', NOW)
  expect(counts).toEqual({ asked: 0, answered: 0, byDelegates: 0, overturned: 1, runs: 1, listReadable: false })
  // a list that never answers is unreadable after 3 seconds, and its timer is cancelled when another wins
  // (A file of its own: one read is kept in flight per file across the module, so the read that
  // never ends must not be one the later tests would wait on.)
  const slow = at(fakeEngine())
  slow.files['/slow/l.json'] = list(item('a', { since: localDay(NOW) }))
  ;(slow.engine.fs as { read: unknown }).read = () => new Promise<string>(() => undefined)
  const pending = activityFor(slow.engine, '/slow', '/slow/l.json', NOW)
  await slow.clock.advance(3000)
  expect((await pending).listReadable).toBe(false)
})

test('this project with no list yet: first even unregistered, not unreadable, its log still counts', async () => {
  const fake = at(fakeEngine())
  fake.files['/o/l.json'] = list(item('o', { since: '2026-12-01' }))
  await fake.store.set('projects', { '/o': { file: '/o/l.json', at: iso(NOW) } })
  await fake.store.set('log:/n', log([{ outcome: 'answered' }]))
  const { projects } = await buildDigest(fake.engine, '/n', NOW, '/n/l.json')
  expect(projects.map(p => [p.root, p.isCurrent])).toEqual([
    ['/n', true],
    ['/o', false],
  ])
  expect(projects[0]?.error).toBeUndefined()
  expect(projects[0]?.asked).toEqual([])
  expect(projects[0]?.delegate.runs).toBe(1)
  expect(projects[0]?.isQuiet).toBe(false)
})

test('lists are read by range; at most 500 items, the newest kept', async () => {
  const fake = at(fakeEngine())
  const items = Array.from({ length: 600 }, (_, n) => item(`i${n}`, n >= 590 ? { since: localDay(NOW) } : { since: '2020-01-01' }))
  await setup(fake, items)
  const options: unknown[] = []
  const read = fake.engine.fs.read.bind(fake.engine.fs) as (path: string, opts?: unknown) => Promise<string>
  ;(fake.engine.fs as { read: unknown }).read = async (path: string, opts?: unknown) => {
    options.push(opts)

    return read(path, opts)
  }
  const p = await one(fake)
  expect(options).toEqual([{ length: 2_000_001 }])
  expect(p.asked).toHaveLength(5)
  expect(p.moreAsked).toBe(5)
  // the oldest open item among the 500 newest
  expect(p.waitingLongest?.title).toBe('Title i100')
  expect(fake.clock.timers.every(t => t.isCancelled)).toBe(true)
})

test('a log with thousands of entries is read once and bounded', async () => {
  const fake = at(fakeEngine())
  // 5000 entries, all in the window: only the newest 1000 are looked at
  await setup(fake, [], log(Array.from({ length: 5000 }, () => ({ outcome: 'answered' }))))
  const gets: string[] = []
  const get = fake.store.get
  fake.store.get = async (key: string) => {
    gets.push(key)

    return get(key)
  }
  const p = await one(fake)
  expect(p.delegate.runs).toBe(1000)
  expect(gets.filter(k => k === 'log:/a')).toHaveLength(1)
  gets.length = 0
  expect((await activityFor(fake.engine, '/a', '/a/l.json', NOW)).runs).toBe(1000)
  expect(gets.filter(k => k === 'log:/a')).toHaveLength(1)
})

test('hostile titles and persona names are cleaned', async () => {
  const fake = at(fakeEngine())
  const evil = `Pay\u001b[2J\u202e now\nthis\u2028line\u0007 ${'x'.repeat(100)}`
  fake.files['/x/l.json'] = list(
    item('1', { title: evil, since: localDay(NOW), respondedAt: iso(NOW - HOUR), answeredBy: `delegate:ev\u001b]0;pwn\u0007il\n${'p'.repeat(100)}` }),
  )
  const root = `/home/\u202eevil\u001b]52;c;x\u0007\nname`
  await fake.store.set('projects', { [root]: { file: '/x/l.json', at: iso(NOW) } })
  await fake.store.set(`log:${root}`, log([{ title: evil, overturned: true }, { title: { not: 'text' }, overturned: true }]))
  const p = (await buildDigest(fake.engine, '/other', NOW)).projects[0]!
  const all = [p.display.name, p.display.path, ...p.asked, ...p.answered.flatMap(a => [a.title, a.by]), ...p.overturned, p.waitingLongest?.title ?? '']
  for (const text of all) expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e\u2028]/)
  expect(p.display.name).toBe('evil ]52;c;x name')
  expect(p.asked[0]?.startsWith('Pay [2J now this line')).toBe(true)
  expect([...(p.asked[0] ?? '')].length).toBeLessThanOrEqual(60)
  expect([...(p.overturned[0] ?? '')].length).toBeLessThanOrEqual(60)
  expect(p.answered[0]?.by.startsWith('delegate ev ]0;pwn il p')).toBe(true)
  expect([...(p.answered[0]?.by ?? '')].length).toBeLessThanOrEqual(60)
  // a title that is not text is not drawn as [object Object]
  expect(p.overturned[1]).not.toMatch(/object/)
})

test('the current project first, at most 20 projects', async () => {
  const fake = at(fakeEngine())
  const entries: Record<string, unknown> = {}
  for (let n = 0; n < 25; n++) {
    fake.files[`/p${n}/l.json`] = list(item('x'))
    entries[`/p${n}`] = { file: `/p${n}/l.json`, at: iso(NOW - n * 1000) }
  }
  await fake.store.set('projects', entries)
  const { projects, moreProjects } = await buildDigest(fake.engine, '/p24', NOW)
  expect(projects).toHaveLength(20)
  expect(moreProjects).toBe(5)
  expect(projects[0]?.root).toBe('/p24')
  expect(projects[0]?.isCurrent).toBe(true)
  expect(projects.slice(1).every(p => !p.isCurrent)).toBe(true)
  expect(projects[1]?.root).toBe('/p0')
  // a project with no registry entry at all gives an empty digest, not an error
  expect(await buildDigest(fakeEngine().engine, '/none', NOW)).toEqual({ projects: [], moreProjects: 0 })
})

test('claimDay is true once per day for two sessions sharing a store and false the next call', async () => {
  const store = fakeStore()
  const one = fakeEngine(undefined, { store, sessionId: 'one' })
  const two = fakeEngine(undefined, { store, sessionId: 'two' })
  expect(await claimDay(one.engine, 'nudged', '/a', '2026-12-18')).toBe(true)
  expect(await claimDay(two.engine, 'nudged', '/a', '2026-12-18')).toBe(false)
  expect(await claimDay(one.engine, 'nudged', '/a', '2026-12-18')).toBe(false)
  // the digest claim and another project are separate
  expect(await claimDay(two.engine, 'digest', '/a', '2026-12-18')).toBe(true)
  expect(await claimDay(two.engine, 'nudged', '/b', '2026-12-18')).toBe(true)
  expect(JSON.parse(store.data.get('nudged:/a') as string)).toEqual({ day: '2026-12-18', by: 'one' })
  expect(JSON.parse(store.data.get('digest:/a') as string)).toEqual({ day: '2026-12-18', by: 'two' })
  // racing claims: one winner. These engines share one process, so the in-process serial chain decides;
  // across processes the claim is written and read back, which is best effort (no lock spans the store).
  const both = await Promise.all([claimDay(one.engine, 'digest', '/c', '2026-12-18'), claimDay(two.engine, 'digest', '/c', '2026-12-18')])
  expect(both.filter(Boolean)).toHaveLength(1)
  const many = await Promise.all(Array.from({ length: 6 }, (_, n) => claimDay(n % 2 ? one.engine : two.engine, 'nudged', '/d', '2026-12-18')))
  expect(many.filter(Boolean)).toHaveLength(1)
  // a new day can be claimed again, and clears the cancelled mark
  expect(await markNudgeCancelled(one.engine, '/a')).toBe(true)
  expect(await claimDay(one.engine, 'nudged', '/a', '2026-12-18')).toBe(false)
  expect(await claimDay(two.engine, 'nudged', '/a', '2026-12-19')).toBe(true)
  expect(JSON.parse(store.data.get('nudged:/a') as string)).toEqual({ day: '2026-12-19', by: 'two' })
  // a restart (a new engine, same session id) does not repeat the day
  const again = fakeEngine(undefined, { store, sessionId: 'two' })
  expect(await claimDay(again.engine, 'nudged', '/a', '2026-12-19')).toBe(false)
  // a garbage entry counts as unclaimed; bad input claims nothing
  store.data.set('nudged:/g', JSON.stringify('garbage'))
  expect(await claimDay(one.engine, 'nudged', '/g', '2026-12-18')).toBe(true)
  store.data.set('nudged:/h', JSON.stringify({ day: 5, by: 'x' }))
  expect(await claimDay(one.engine, 'nudged', '/h', '2026-12-18')).toBe(true)
  expect(await claimDay(one.engine, 'nudged', 'relative', '2026-12-18')).toBe(false)
  expect(await claimDay(one.engine, 'nudged', '/z', 'today')).toBe(false)
  expect(await claimDay(one.engine, 'bogus' as 'nudged', '/z', '2026-12-18')).toBe(false)
  expect(store.data.has('nudged:/z')).toBe(false)
  // a claim another session lands before our read-back is not ours
  const set = store.set
  store.set = async (key: string, value: unknown) => {
    await set(key, value)
    if (key === 'digest:/race') store.data.set(key, JSON.stringify({ day: '2026-12-18', by: 'two' }))
  }
  expect(await claimDay(one.engine, 'digest', '/race', '2026-12-18')).toBe(false)
  store.set = set
  // a failed write rejects to its caller and does not wedge the next claim
  store.set = async () => {
    throw new Error('disk full')
  }
  await expect(claimDay(one.engine, 'digest', '/w', '2026-12-18')).rejects.toThrow('disk full')
  store.set = set
  expect(await claimDay(one.engine, 'digest', '/w', '2026-12-18')).toBe(true)
})

test('markNudgeCancelled is true once', async () => {
  const store = fakeStore()
  const one = fakeEngine(undefined, { store, sessionId: 'one' })
  const two = fakeEngine(undefined, { store, sessionId: 'two' })
  expect(await markNudgeCancelled(one.engine, '/a')).toBe(false)
  await claimDay(one.engine, 'nudged', '/a', '2026-12-18')
  // one winner by the in-process serial chain; across processes, best effort
  const both = await Promise.all([markNudgeCancelled(one.engine, '/a'), markNudgeCancelled(two.engine, '/a')])
  expect(both.filter(Boolean)).toHaveLength(1)
  expect(await markNudgeCancelled(two.engine, '/a')).toBe(false)
  expect(JSON.parse(store.data.get('nudged:/a') as string)).toEqual({ day: '2026-12-18', by: 'one', cancelled: true })
  expect(await markNudgeCancelled(one.engine, 'relative')).toBe(false)
  store.data.set('nudged:/g', JSON.stringify(['junk']))
  expect(await markNudgeCancelled(one.engine, '/g')).toBe(false)
})

test('markOverturned stores overturnedAt', async () => {
  const fake = at(fakeEngine())
  await fake.store.set('log:/a', [{ at: iso(NOW - 3 * DAY), id: 'x', title: 't', route: 'delegate', outcome: 'answered' }])
  await markOverturned(fake.engine, '/a', 'x')
  const entry = (await readLog(fake.engine, '/a'))[0]
  expect(entry?.overturned).toBe(true)
  expect(entry?.overturnedAt).toBe(iso(NOW))
  expect(entry?.at).toBe(iso(NOW - 3 * DAY))
})

test('forgetStale removes nudged: and digest: keys of stale projects only', async () => {
  const fake = at(fakeEngine())
  const old = iso(NOW - 31 * DAY)
  const recent = iso(NOW - 2 * DAY)
  const oldDay = utcDate(NOW - 40 * DAY)
  await fake.store.set('log:/old', [{ at: old, id: 'a', title: 't', route: 'owner' }])
  await fake.store.set('nudged:/old', { day: oldDay, by: 's' })
  await fake.store.set('digest:/old', { day: oldDay, by: 's' })
  await fake.store.set('log:/fresh', [{ at: recent, id: 'b', title: 't', route: 'owner' }])
  await fake.store.set('nudged:/fresh', { day: oldDay, by: 's' })
  await fake.store.set('digest:/fresh', { day: oldDay, by: 's' })
  await fake.store.set('log:/here', [{ at: old, id: 'c', title: 't', route: 'owner' }])
  await fake.store.set('digest:/here', { day: oldDay, by: 's' })
  await forgetStale(fake.engine, '/here', NOW)
  expect([...fake.store.data.keys()].sort()).toEqual(['digest:/fresh', 'digest:/here', 'log:/fresh', 'log:/here', 'nudged:/fresh'])
})

test('A2: forgetStale sweeps the claims of a delegation-off project once they are old and it left the registry', async () => {
  const fake = at(fakeEngine())
  const oldDay = utcDate(NOW - 40 * DAY)
  const newDay = utcDate(NOW - DAY)
  // delegation off: claims only, no log, lock, verdicts or opinions
  await fake.store.set('nudged:/gone', { day: oldDay, by: 's' })
  await fake.store.set('digest:/gone', { day: oldDay, by: 's' })
  await fake.store.set('nudged:/recent', { day: newDay, by: 's' })
  await fake.store.set('digest:/recent', { day: oldDay, by: 's' })
  await fake.store.set('digest:/here', { day: oldDay, by: 's' })
  // still in the registry (seen within its 90 days): its claims stay, however old
  await fake.store.set('nudged:/listed', { day: oldDay, by: 's' })
  await fake.store.set('projects', { '/listed': { file: '/listed/l.json', at: iso(NOW - 60 * DAY) } })
  // old claims, but a newer log: the claims stay
  await fake.store.set('nudged:/logged', { day: oldDay, by: 's' })
  await fake.store.set('log:/logged', [{ at: iso(NOW - 2 * DAY), id: 'b', title: 't', route: 'owner' }])
  // a junk claim gives no time to go by
  await fake.store.set('nudged:/junk', 'garbage')
  await forgetStale(fake.engine, '/here', NOW)
  expect([...fake.store.data.keys()].sort()).toEqual([
    'digest:/here',
    'digest:/recent',
    'log:/logged',
    'nudged:/junk',
    'nudged:/listed',
    'nudged:/logged',
    'nudged:/recent',
    'projects',
  ])
})

test('no prompt, no list write', async () => {
  const fake = at(fakeEngine())
  const prompts: unknown[] = []
  const notes: unknown[] = []
  Object.assign(fake.engine, {
    prompt: (...args: unknown[]) => prompts.push(args),
    ui: { notify: (...args: unknown[]) => notes.push(args), cancelNotify: (...args: unknown[]) => notes.push(args) },
  })
  await setup(fake, [item('a', { since: localDay(NOW), respondedAt: iso(NOW - HOUR) })], log([{ outcome: 'answered', overturned: true }]))
  const before = fake.files['/a/l.json']
  await buildDigest(fake.engine, '/a', NOW)
  await activityFor(fake.engine, '/a', '/a/l.json', NOW)
  await claimDay(fake.engine, 'digest', '/a', localDay(NOW))
  await markNudgeCancelled(fake.engine, '/a')
  expect(prompts).toEqual([])
  expect(notes).toEqual([])
  expect(fake.written).toEqual([])
  expect(fake.files['/a/l.json']).toBe(before)
  expect(fake.runs).toEqual([])
  expect(fake.spawns).toEqual([])
  expect(fake.calls).toEqual([])
})
