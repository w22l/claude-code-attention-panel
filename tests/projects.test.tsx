import { expect, test } from 'claude-code/testing'

import {
  KEEP_DAYS,
  MAX_PROJECTS,
  REGISTER_MS,
  VIEW_ITEMS,
  VIEW_PROJECTS,
  awayMinutesOf,
  cleanText,
  countOthers,
  isAway,
  lastActiveShared,
  loadProjects,
  markCancelled,
  noteActive,
  readProjects,
  registerProject,
  takeNotified,
} from '../hooks/projects'
import { fakeEngine, fakeStore } from './fake-engine'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 18, 12)
const iso = (ms: number) => new Date(ms).toISOString()
const stored = (fake: ReturnType<typeof fakeEngine>, key: string) => JSON.parse(fake.store.data.get(key) ?? 'null') as unknown
const at = (fake: ReturnType<typeof fakeEngine>) => {
  fake.clock.time = NOW

  return fake
}
// Wraps fs.read so each path read is recorded, with the options it was given.
const counted = (fake: ReturnType<typeof fakeEngine>) => {
  const reads: string[] = []
  const options: unknown[] = []
  const read = fake.engine.fs.read.bind(fake.engine.fs) as (path: string, opts?: unknown) => Promise<string>
  ;(fake.engine.fs as { read: unknown }).read = async (path: string, opts?: unknown) => {
    reads.push(path)
    options.push(opts)

    return read(path, opts)
  }

  return Object.assign(reads, { options })
}
const list = (...items: Array<Record<string, unknown>>) => JSON.stringify(items)
const item = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: 'decision', title: `Title ${id}`, ...extra })

test('a project is registered once an hour at most', async () => {
  const fake = at(fakeEngine())
  await registerProject(fake.engine, '/a', '/a/.claude/action-items.json')
  expect(stored(fake, 'projects')).toEqual({ '/a': { file: '/a/.claude/action-items.json', at: iso(NOW) } })
  let writes = 0
  const set = fake.store.set
  fake.store.set = async (key: string, value: unknown) => {
    writes += 1
    await set(key, value)
  }
  fake.clock.time = NOW + REGISTER_MS
  await registerProject(fake.engine, '/a', '/a/.claude/action-items.json')
  expect(writes).toBe(0)
  fake.clock.time = NOW + REGISTER_MS + 1
  await registerProject(fake.engine, '/a', '/a/.claude/action-items.json')
  expect(writes).toBe(1)
  // a changed file is written at once
  await registerProject(fake.engine, '/a', '/a/other.json')
  expect(writes).toBe(2)
  expect((await loadProjects(fake.engine)).get('/a')?.file).toBe('/a/other.json')
})

test('a root or file that is not absolute, or too long, is not registered', async () => {
  const fake = at(fakeEngine())
  await registerProject(fake.engine, 'rel', '/x.json')
  await registerProject(fake.engine, '/a', 'rel.json')
  await registerProject(fake.engine, `/${'a'.repeat(500)}`, '/x.json')
  await registerProject(fake.engine, '/a', `/${'a'.repeat(500)}`)
  expect(fake.store.data.has('projects')).toBe(false)
})

test('the registry keeps 50 projects and drops the oldest', async () => {
  const fake = at(fakeEngine())
  for (let n = 0; n < MAX_PROJECTS + 5; n++) {
    fake.clock.time = NOW + n * 1000
    await registerProject(fake.engine, `/p${n}`, `/p${n}/l.json`)
  }
  const all = await loadProjects(fake.engine)
  expect(all.size).toBe(MAX_PROJECTS)
  expect(all.has('/p0')).toBe(false)
  expect(all.has('/p4')).toBe(false)
  expect(all.has('/p5')).toBe(true)
  expect(all.has(`/p${MAX_PROJECTS + 4}`)).toBe(true)
})

test('entries unseen for 90 days are dropped on write', async () => {
  const fake = at(fakeEngine())
  await fake.store.set('projects', {
    '/old': { file: '/old/l.json', at: iso(NOW - (KEEP_DAYS * DAY + 1)) },
    '/edge': { file: '/edge/l.json', at: iso(NOW - KEEP_DAYS * DAY) },
  })
  expect((await loadProjects(fake.engine)).size).toBe(2)
  await registerProject(fake.engine, '/new', '/new/l.json')
  const kept = Object.keys(stored(fake, 'projects') as object).sort()
  expect(kept).toEqual(['/edge', '/new'])
})

test('a hand-edited registry loads safely', async () => {
  const fake = at(fakeEngine())
  const big: Record<string, unknown> = {}
  for (let n = 0; n < 10_000; n++) big[`/big${n}`] = { file: `/big${n}/l.json`, at: iso(NOW - n * 1000) }
  fake.store.data.set(
    'projects',
    JSON.stringify({
      ...big,
      '/ok': { file: '/ok/l.json', at: iso(NOW + 5) },
      rel: { file: '/x.json', at: iso(NOW) },
      '/relfile': { file: 'x.json', at: iso(NOW) },
      '/badat': { file: '/x.json', at: 12 },
      '/nodate': { file: '/x.json', at: 'soon' },
      '/nofile': { at: iso(NOW) },
      '/nul': null,
      '/arr': [],
      '/long': { file: `/${'a'.repeat(600)}`, at: iso(NOW) },
    }).replace('"rel"', '"__proto__"'),
  )
  const all = await loadProjects(fake.engine)
  expect(all.size).toBeLessThanOrEqual(MAX_PROJECTS)
  expect(all.get('/ok')?.file).toBe('/ok/l.json')
  for (const bad of ['__proto__', '/relfile', '/badat', '/nodate', '/nofile', '/nul', '/arr', '/long']) expect(all.has(bad)).toBe(false)
  expect(({} as Record<string, unknown>).file).toBeUndefined()
  // not an object at all
  for (const raw of ['"x"', '[1]', 'null', '7']) {
    fake.store.data.set('projects', raw)
    expect((await loadProjects(fake.engine)).size).toBe(0)
  }
})

test('two projects are read, the current one first, then newest', async () => {
  const fake = at(fakeEngine())
  fake.files['/a/l.json'] = list(item('a1'))
  fake.files['/b/l.json'] = list(item('b1', { kind: 'blocked', since: '2026-12-10' }), item('b2', { done: true }))
  fake.files['/c/l.json'] = list(item('c1'))
  await fake.store.set('projects', {
    '/a': { file: '/a/l.json', at: iso(NOW - 3000) },
    '/b': { file: '/b/l.json', at: iso(NOW - 1000) },
    '/c': { file: '/c/l.json', at: iso(NOW - 2000) },
  })
  const view = await readProjects(fake.engine, '/a')
  expect(view.moreProjects).toBe(0)
  expect(view.projects.map(p => p.root)).toEqual(['/a', '/b', '/c'])
  expect(view.projects.map(p => p.isCurrent)).toEqual([true, false, false])
  expect(view.projects.map(p => p.name)).toEqual(['a', 'b', 'c'])
  expect(view.projects[1]?.open).toEqual([{ kind: 'blocked', title: 'Title b1', age: '8d' }])
  expect(view.projects[0]?.file).toBe('/a/l.json')
})

test('entries that share a file are shown once, and the current file is current', async () => {
  const fake = at(fakeEngine())
  fake.files['/main/l.json'] = list(item('m1'))
  await fake.store.set('projects', {
    '/main': { file: '/main/l.json', at: iso(NOW - 5000) },
    '/wt': { file: '/main/l.json', at: iso(NOW - 1000) },
  })
  const view = await readProjects(fake.engine, '/main')
  expect(view.projects).toHaveLength(1)
  expect(view.projects[0]?.isCurrent).toBe(true)
  const other = await readProjects(fake.engine, '/elsewhere')
  expect(other.projects).toHaveLength(1)
  expect(other.projects[0]?.root).toBe('/wt')
  expect(other.projects[0]?.isCurrent).toBe(false)
  // the session's file may be what is given
  const byFile = await readProjects(fake.engine, '/main/l.json')
  expect(byFile.projects[0]?.isCurrent).toBe(true)
})

test('an unreadable, invalid or non-list file shows list unreadable and the others still draw', async () => {
  const fake = at(fakeEngine())
  fake.files['/ok/l.json'] = list(item('ok1'))
  fake.files['/obj/l.json'] = '{"a":1}'
  fake.files['/junk/l.json'] = 'not json {'
  fake.files['/deep/l.json'] = `${'['.repeat(200_000)}${']'.repeat(200_000)}`
  fake.files['/huge/l.json'] = `[${'0,'.repeat(3_000_000)}0]`
  fake.files['/dir/x/y.json'] = '[]'
  fake.files['/allbad/l.json'] = '[1, 2, null]'
  fake.files['/empty/l.json'] = '[]'
  const names = ['ok', 'obj', 'junk', 'deep', 'huge', 'dir', 'missing', 'allbad', 'empty']
  const entries: Record<string, unknown> = {}
  names.forEach((n, i) => {
    entries[`/${n}`] = { file: n === 'dir' ? '/dir/x' : `/${n}/l.json`, at: iso(NOW - i * 1000) }
  })
  await fake.store.set('projects', entries)
  const view = await readProjects(fake.engine, '/ok')
  expect(view.projects.map(p => [p.name, p.error])).toEqual([
    ['ok', undefined],
    ['obj', 'unreadable'],
    ['junk', 'unreadable'],
    ['deep', 'unreadable'],
    ['huge', 'unreadable'],
    ['dir', 'unreadable'],
    ['allbad', 'unreadable'],
    ['empty', undefined],
  ])
  expect(view.projects[0]?.open).toHaveLength(1)
  expect(view.projects[1]?.open).toEqual([])
})

test('at most 20 projects and 5 items each are drawn, with the counts of the rest', async () => {
  const fake = at(fakeEngine())
  const entries: Record<string, unknown> = {}
  for (let n = 0; n < 25; n++) {
    fake.files[`/p${n}/l.json`] = list(...Array.from({ length: 8 }, (_, i) => item(`i${i}`)))
    entries[`/p${n}`] = { file: `/p${n}/l.json`, at: iso(NOW - n * 1000) }
  }
  await fake.store.set('projects', entries)
  const reads = counted(fake)
  const view = await readProjects(fake.engine, '/p24')
  expect(view.projects).toHaveLength(VIEW_PROJECTS)
  expect(view.moreProjects).toBe(5)
  expect(view.projects[0]?.root).toBe('/p24')
  expect(view.projects[0]?.isCurrent).toBe(true)
  expect(view.projects[0]?.open).toHaveLength(VIEW_ITEMS)
  expect(view.projects[0]?.moreItems).toBe(3)
  // only the drawn projects are read
  expect(reads.length).toBe(VIEW_PROJECTS)
  expect(reads).not.toContain('/p19/l.json')
})

test('done items are not counted', async () => {
  const fake = at(fakeEngine())
  fake.files['/a/l.json'] = list(item('1', { done: true }), item('2'), item('3', { done: true }), item('4'))
  await fake.store.set('projects', { '/a': { file: '/a/l.json', at: iso(NOW) } })
  const view = await readProjects(fake.engine, '/a')
  expect(view.projects[0]?.open.map(i => i.title)).toEqual(['Title 2', 'Title 4'])
  expect(view.projects[0]?.moreItems).toBe(0)
})

test('hostile titles and folder names are cleaned', async () => {
  const fake = at(fakeEngine())
  const evil = `Pay\u001b[2J\u202e now\nthis\u2028line\u0007 ${'x'.repeat(100)}`
  fake.files['/x/l.json'] = list(item('1', { title: evil, kind: 'bl\u001bocked' }))
  await fake.store.set('projects', { '/home/\u202eevil\u001b]52;c;x\u0007\nname': { file: '/x/l.json', at: iso(NOW) } })
  const view = await readProjects(fake.engine, '/other')
  const p = view.projects[0]
  expect(p?.name).toBe('evil ]52;c;x name')
  const title = p?.open[0]?.title ?? ''
  expect(title).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e\u2028]/)
  expect(title.startsWith('Pay [2J now this line')).toBe(true)
  expect([...title].length).toBeLessThanOrEqual(60)
  expect(p?.open[0]?.kind).not.toMatch(/\u001b/)
  expect(cleanText('  a\u0000\u0000b \u200b c  ')).toBe('a b c')
})

test('takeNotified is true once per id for two callers sharing a store', async () => {
  const store = fakeStore()
  const one = fakeEngine(undefined, { store, sessionId: 'one' })
  const two = fakeEngine(undefined, { store, sessionId: 'two' })
  expect(await takeNotified(one.engine, '/a', 'x')).toBe(true)
  expect(await takeNotified(two.engine, '/a', 'x')).toBe(false)
  expect(await takeNotified(one.engine, '/a', 'x')).toBe(false)
  expect(await takeNotified(two.engine, '/b', 'x')).toBe(true)
  const both = await Promise.all([takeNotified(one.engine, '/a', 'y'), takeNotified(two.engine, '/a', 'y')])
  expect(both.filter(Boolean)).toHaveLength(1)
  const many = await Promise.all(Array.from({ length: 6 }, (_, n) => takeNotified(n % 2 ? one.engine : two.engine, '/c', 'z')))
  expect(many.filter(Boolean)).toHaveLength(1)
  const claim = (stored(one, 'notified:/a') as Record<string, { by: string; at: string }>).x
  expect(claim?.by).toBe('one')
  expect(typeof claim?.at).toBe('string')
})

test('takeNotified keeps the newest 200 and survives a hand-edited entry', async () => {
  const fake = at(fakeEngine())
  const old: Record<string, unknown> = {}
  // Taken back, so they may be pruned (an entry still waiting never is).
  for (let n = 0; n < 250; n++) old[`id${n}`] = { at: iso(NOW - (n + 1) * 1000), by: 's', cancelled: true }
  await fake.store.set('notified:/a', old)
  expect(await takeNotified(fake.engine, '/a', 'fresh')).toBe(true)
  const kept = stored(fake, 'notified:/a') as Record<string, unknown>
  expect(Object.keys(kept)).toHaveLength(200)
  expect(kept.fresh).toBeDefined()
  expect(kept.id0).toBeDefined()
  expect(kept.id249).toBeUndefined()
  expect(await takeNotified(fake.engine, '/a', '')).toBe(false)
  // a store that holds garbage is replaced by a fresh claim
  await fake.store.set('notified:/z', 'garbage')
  expect(await takeNotified(fake.engine, '/z', 'q')).toBe(true)
})

test('markCancelled is true once', async () => {
  const fake = at(fakeEngine())
  expect(await markCancelled(fake.engine, '/a', 'x')).toBe(false)
  await takeNotified(fake.engine, '/a', 'x')
  expect(await markCancelled(fake.engine, '/a', 'x')).toBe(true)
  expect(await markCancelled(fake.engine, '/a', 'x')).toBe(false)
  const entry = (stored(fake, 'notified:/a') as Record<string, { cancelled?: boolean; by: string }>).x
  expect(entry?.cancelled).toBe(true)
  expect(entry?.by).toBe('s1')
  // the entry stays, so the item is not announced again
  expect(await takeNotified(fake.engine, '/a', 'x')).toBe(false)
  const store = fakeStore()
  const one = fakeEngine(undefined, { store, sessionId: 'one' })
  const two = fakeEngine(undefined, { store, sessionId: 'two' })
  await takeNotified(one.engine, '/b', 'y')
  const both = await Promise.all([markCancelled(one.engine, '/b', 'y'), markCancelled(two.engine, '/b', 'y')])
  expect(both.filter(Boolean)).toHaveLength(1)
})

test('noteActive writes at most once a minute', async () => {
  const fake = at(fakeEngine())
  expect(await lastActiveShared(fake.engine)).toBeUndefined()
  await noteActive(fake.engine)
  expect(await lastActiveShared(fake.engine)).toBe(NOW)
  fake.clock.time = NOW + 60_000
  await noteActive(fake.engine)
  expect(await lastActiveShared(fake.engine)).toBe(NOW)
  fake.clock.time = NOW + 60_001
  await noteActive(fake.engine)
  expect(await lastActiveShared(fake.engine)).toBe(NOW + 60_001)
  // a value that is not a time is replaced
  fake.store.data.set('active', JSON.stringify('yesterday'))
  expect(await lastActiveShared(fake.engine)).toBeUndefined()
  await noteActive(fake.engine)
  expect(await lastActiveShared(fake.engine)).toBe(NOW + 60_001)
})

test('awayMinutesOf', () => {
  expect(awayMinutesOf(0)).toBe(0)
  expect(awayMinutesOf(10)).toBe(10)
  expect(awayMinutesOf(-3)).toBe(10)
  expect(awayMinutesOf('x')).toBe(10)
  expect(awayMinutesOf(2.5)).toBe(2.5)
  expect(awayMinutesOf(undefined)).toBe(10)
  expect(awayMinutesOf(Number.NaN)).toBe(10)
  expect(awayMinutesOf(Infinity)).toBe(10)
  expect(awayMinutesOf(null)).toBe(10)
})

test('countOthers counts open items of other projects only', async () => {
  const fake = at(fakeEngine())
  expect(await countOthers(fake.engine, '/a')).toBe(0)
  fake.files['/a/l.json'] = list(item('a1'), item('a2'))
  fake.files['/b/l.json'] = list(item('b1'), item('b2', { done: true }), item('b3'))
  fake.files['/c/l.json'] = 'broken'
  fake.files['/d/l.json'] = list(item('d1'))
  await fake.store.set('projects', {
    '/a': { file: '/a/l.json', at: iso(NOW) },
    '/a2': { file: '/a/l.json', at: iso(NOW) },
    '/b': { file: '/b/l.json', at: iso(NOW) },
    '/c': { file: '/c/l.json', at: iso(NOW) },
    '/d': { file: '/d/l.json', at: iso(NOW) },
  })
  expect(await countOthers(fake.engine, '/a')).toBe(3)
  expect(await countOthers(fake.engine, '/zzz')).toBe(5)
})

test('isAway', () => {
  const m = 60_000
  expect(isAway(0, 10 * m, 10)).toBe(true)
  expect(isAway(1, 10 * m, 10)).toBe(false)
  expect(isAway(0, 10 * m - 1, 10)).toBe(false)
  expect(isAway(5 * m, 5 * m, 0)).toBe(true)
  expect(isAway(9 * m, 5 * m, 0)).toBe(true)
  expect(isAway(9 * m, 5 * m, 10)).toBe(false)
  expect(isAway(0, 90_000, 1.5)).toBe(true)
})

test('I1: a read that never settles is unreadable after 3 seconds; the others still draw', async () => {
  const fake = at(fakeEngine())
  fake.files['/ok/l.json'] = list(item('a'))
  fake.files['/slow/l.json'] = list(item('b'))
  await fake.store.set('projects', { '/ok': { file: '/ok/l.json', at: iso(NOW) }, '/slow': { file: '/slow/l.json', at: iso(NOW - 1000) } })
  const read = fake.engine.fs.read.bind(fake.engine.fs) as (path: string, opts?: unknown) => Promise<string>
  ;(fake.engine.fs as { read: unknown }).read = (path: string, opts?: unknown) => (path === '/slow/l.json' ? new Promise<string>(() => undefined) : read(path, opts))
  const pending = readProjects(fake.engine, '/ok')
  await fake.clock.advance(2999)
  let isDone = false
  void pending.then(() => (isDone = true))
  await fake.clock.advance(0)
  expect(isDone).toBe(false)
  await fake.clock.advance(1)
  const view = await pending
  expect(view.projects.map(p => [p.name, p.error])).toEqual([['ok', undefined], ['slow', 'unreadable']])
  // a read that wins cancels its timer
  expect(fake.clock.timers.every(t => t.isCancelled)).toBe(true)
})

test('I1: lists are read by range, and an over-size file is unreadable', async () => {
  const fake = at(fakeEngine())
  fake.files['/a/l.json'] = list(item('a'))
  fake.files['/big/l.json'] = `[${' '.repeat(2_000_001)}]`
  await fake.store.set('projects', { '/a': { file: '/a/l.json', at: iso(NOW) }, '/big': { file: '/big/l.json', at: iso(NOW - 1) } })
  const reads = counted(fake)
  const view = await readProjects(fake.engine, '/a')
  expect(reads.options).toEqual([{ length: 2_000_001 }, { length: 2_000_001 }])
  expect(view.projects.map(p => p.error)).toEqual([undefined, 'unreadable'])
})

test('I2: countOthers reads only the projects the view reads', async () => {
  const fake = at(fakeEngine())
  const entries: Record<string, unknown> = {}
  for (let n = 0; n < 25; n++) {
    fake.files[`/p${n}/l.json`] = list(item('x'))
    entries[`/p${n}`] = { file: `/p${n}/l.json`, at: iso(NOW - n * 1000) }
  }
  await fake.store.set('projects', entries)
  const reads = counted(fake)
  expect(await countOthers(fake.engine, '/p0')).toBe(VIEW_PROJECTS - 1)
  expect(reads).toHaveLength(VIEW_PROJECTS - 1)
  expect(reads).not.toContain('/p0/l.json')
  expect(reads).not.toContain('/p24/l.json')
})

test('M3: two concurrent registrations both land, and a failed write does not wedge the next', async () => {
  const fake = at(fakeEngine())
  await Promise.all([registerProject(fake.engine, '/a', '/a/l.json'), registerProject(fake.engine, '/b', '/b/l.json')])
  expect([...(await loadProjects(fake.engine)).keys()].sort()).toEqual(['/a', '/b'])
  const set = fake.store.set
  let isFailing = true
  fake.store.set = async (key: string, value: unknown) => {
    if (isFailing) throw new Error('disk full')
    await set(key, value)
  }
  await expect(registerProject(fake.engine, '/c', '/c/l.json')).rejects.toThrow('disk full')
  isFailing = false
  await registerProject(fake.engine, '/d', '/d/l.json')
  expect((await loadProjects(fake.engine)).has('/d')).toBe(true)
})

test('M3: awayMinutesOf takes plain decimal strings only', () => {
  expect(awayMinutesOf('5')).toBe(5)
  expect(awayMinutesOf('2.5')).toBe(2.5)
  expect(awayMinutesOf('0')).toBe(0)
  for (const bad of ['0x10', '1e3', ' 5 ', '-1', '', '.5', '5.']) expect(awayMinutesOf(bad)).toBe(10)
})

test('M4: a claim another session lands before our read-back is not ours', async () => {
  const store = fakeStore()
  const one = fakeEngine(undefined, { store, sessionId: 'one' })
  const set = store.set
  store.set = async (key: string, value: unknown) => {
    await set(key, value)
    if (key === 'notified:/a') store.data.set(key, JSON.stringify({ x: { at: new Date().toISOString(), by: 'two' } }))
  }
  expect(await takeNotified(one.engine, '/a', 'x')).toBe(false)
})

test('M5: the caller own root survives the 50-entry cut, and a far-future at is invalid', async () => {
  const fake = at(fakeEngine())
  const entries: Record<string, unknown> = {}
  for (let n = 0; n < MAX_PROJECTS; n++) entries[`/f${n}`] = { file: `/f${n}/l.json`, at: iso(NOW + 30 * 60_000 + n) }
  entries['/far'] = { file: '/far/l.json', at: iso(NOW + 2 * 3_600_000) }
  await fake.store.set('projects', entries)
  expect((await loadProjects(fake.engine)).has('/far')).toBe(false)
  await registerProject(fake.engine, '/mine', '/mine/l.json')
  const all = await loadProjects(fake.engine)
  expect(all.size).toBe(MAX_PROJECTS)
  expect(all.has('/mine')).toBe(true)
})

test('M6: a future shared active time is ignored', async () => {
  const fake = at(fakeEngine())
  fake.store.data.set('active', JSON.stringify(iso(NOW + 60_001)))
  expect(await lastActiveShared(fake.engine)).toBeUndefined()
  fake.store.data.set('active', JSON.stringify(iso(NOW + 60_000)))
  expect(await lastActiveShared(fake.engine)).toBe(NOW + 60_000)
  fake.store.data.set('active', JSON.stringify(iso(NOW + 3_600_000)))
  await noteActive(fake.engine)
  expect(await lastActiveShared(fake.engine)).toBe(NOW)
})

test('M7: a missing or non-string kind draws as other, and a long one is clipped to 20', async () => {
  const fake = at(fakeEngine())
  fake.files['/a/l.json'] = list({ id: '1', title: 't1' }, { id: '2', kind: 7, title: 't2' }, { id: '3', kind: 'k'.repeat(40), title: 't3' }, { id: '4', kind: ' \u001b ', title: 't4' })
  await fake.store.set('projects', { '/a': { file: '/a/l.json', at: iso(NOW) } })
  const kinds = (await readProjects(fake.engine, '/a')).projects[0]?.open.map(i => i.kind)
  expect(kinds).toEqual(['other', 'other', `${'k'.repeat(19)}…`, 'other'])
})

test('M8: ids named __proto__ are ordinary keys', async () => {
  const fake = at(fakeEngine())
  fake.store.data.set('notified:/a', '{"__proto__":{"at":"2026-01-01T00:00:00.000Z","by":"s"},"other":{"at":"2026-01-02T00:00:00.000Z","by":"s"}}')
  expect(await takeNotified(fake.engine, '/a', '__proto__')).toBe(false)
  expect(await takeNotified(fake.engine, '/a', 'fresh')).toBe(true)
  expect(Object.keys(JSON.parse(fake.store.data.get('notified:/a') as string) as object).sort()).toEqual(['__proto__', 'fresh', 'other'])
  expect(({} as Record<string, unknown>).by).toBeUndefined()
  expect(await takeNotified(fake.engine, '/b', '__proto__')).toBe(true)
  expect(await markCancelled(fake.engine, '/b', '__proto__')).toBe(true)
  expect(({} as Record<string, unknown>).cancelled).toBeUndefined()
})

test('M11: the view carries cleaned, clipped display fields', async () => {
  const fake = at(fakeEngine())
  const root = `/home/\u202e${'d'.repeat(200)}/\u001b[2Jproj`
  fake.files['/a/l.json'] = list(item('1'))
  await fake.store.set('projects', { [root]: { file: '/a/l.json', at: iso(NOW) } })
  const p = (await readProjects(fake.engine, '/x')).projects[0]
  expect(p?.display.name).toBe('[2Jproj')
  expect(p?.display.path).not.toMatch(/[\u0000-\u001f\u202e]/)
  expect([...(p?.display.path ?? '')].length).toBeLessThanOrEqual(120)
  expect(p?.root).toBe(root)
})

// Final review wave.

test('I1: a list never created is left out for another project and named nothing waiting for this one', async () => {
  const fake = at(fakeEngine())
  const entries: Record<string, unknown> = {}
  // 25 other projects that never made a list, the newest, and 20 that did.
  for (let n = 0; n < 25; n++) entries[`/gone${n}`] = { file: `/gone${n}/l.json`, at: iso(NOW - n * 10) }
  for (let n = 0; n < 20; n++) {
    fake.files[`/p${n}/l.json`] = list(item('x'))
    entries[`/p${n}`] = { file: `/p${n}/l.json`, at: iso(NOW - 1000 - n * 10) }
  }
  await fake.store.set('projects', entries)
  const reads = counted(fake)
  // This session's own list was never made, and it is not registered yet.
  const view = await readProjects(fake.engine, '/here', '/here/l.json')
  expect(view.projects[0]).toMatchObject({ root: '/here', isCurrent: true, open: [], moreItems: 0, isMissing: true })
  expect(view.projects[0]?.error).toBeUndefined()
  // The missing lists take no slot: 19 of the 20 real ones are drawn after this project.
  expect(view.projects.slice(1).map(p => p.root)).toEqual(Array.from({ length: 19 }, (_, n) => `/p${n}`))
  expect(view.moreProjects).toBe(1)
  expect(reads.some(path => path.startsWith('/gone'))).toBe(false)
  // Nor are they counted, nor read for the count.
  reads.length = 0
  expect(await countOthers(fake.engine, '/here')).toBe(VIEW_PROJECTS)
  expect(reads.some(path => path.startsWith('/gone'))).toBe(false)
})

test('M9: blocked items come first in a project, then the order of the file', async () => {
  const fake = at(fakeEngine())
  fake.files['/a/l.json'] = list(item('d1'), item('r1', { kind: 'review' }), item('b1', { kind: 'blocked' }), item('d2'), item('d3'), item('d4'), item('b2', { kind: 'blocked' }))
  await fake.store.set('projects', { '/a': { file: '/a/l.json', at: iso(NOW) } })
  const view = await readProjects(fake.engine, '/a')
  expect(view.projects[0]?.open.map(one => one.title)).toEqual(['Title b1', 'Title b2', 'Title d1', 'Title r1', 'Title d2'])
  expect(view.projects[0]?.moreItems).toBe(2)
})

test('M10: a read that never settles is reused, not started again, by later passes', async () => {
  const fake = at(fakeEngine())
  fake.files['/ok/l.json'] = list(item('a'))
  fake.files['/hang/l.json'] = list(item('b'))
  await fake.store.set('projects', { '/ok': { file: '/ok/l.json', at: iso(NOW) }, '/hang': { file: '/hang/l.json', at: iso(NOW - 1000) } })
  const read = fake.engine.fs.read.bind(fake.engine.fs) as (path: string, opts?: unknown) => Promise<string>
  let hung = 0
  ;(fake.engine.fs as { read: unknown }).read = (path: string, opts?: unknown) => {
    if (path !== '/hang/l.json') return read(path, opts)
    hung += 1

    return new Promise<string>(() => undefined)
  }
  for (let pass = 0; pass < 4; pass++) {
    const pending = readProjects(fake.engine, '/ok')
    await fake.clock.advance(3000)
    expect((await pending).projects.map(p => [p.name, p.error])).toEqual([['ok', undefined], ['hang', 'unreadable']])
    await fake.clock.advance(2000)
  }
  expect(hung).toBe(1)
})

test('H3: a read stuck for over a minute is let go, and a later pass reads afresh', async () => {
  const fake = at(fakeEngine())
  fake.files['/stuck/l.json'] = list(item('s'))
  await fake.store.set('projects', { '/stuck': { file: '/stuck/l.json', at: iso(NOW) } })
  const read = fake.engine.fs.read.bind(fake.engine.fs) as (path: string, opts?: unknown) => Promise<string>
  let isStuck = true
  let calls = 0
  ;(fake.engine.fs as { read: unknown }).read = (path: string, opts?: unknown) => {
    if (path === '/stuck/l.json') calls += 1
    if (path === '/stuck/l.json' && isStuck) return new Promise<string>(() => undefined)

    return read(path, opts)
  }
  const pass = async () => {
    const pending = readProjects(fake.engine, '/stuck')
    await fake.clock.advance(3000)

    return (await pending).projects[0]
  }
  expect((await pass())?.error).toBe('unreadable')
  await fake.clock.advance(30_000)
  isStuck = false
  // Within the minute the stuck read is still the one waited on.
  expect((await pass())?.error).toBe('unreadable')
  expect(calls).toBe(1)
  await fake.clock.advance(30_000)
  const fresh = await pass()
  expect(calls).toBe(2)
  expect(fresh?.error).toBeUndefined()
  expect(fresh?.open.map(one => one.title)).toEqual(['Title s'])
})

// PR #4 review wave.

test('G2: a claim still waiting is never pruned, however many come after it', async () => {
  const fake = at(fakeEngine())
  expect(await takeNotified(fake.engine, '/a', 'first')).toBe(true)
  for (let n = 0; n < 250; n++) {
    fake.clock.time += 1000
    expect(await takeNotified(fake.engine, '/a', `id${n}`)).toBe(true)
  }
  const kept = stored(fake, 'notified:/a') as Record<string, unknown>
  expect(kept.first).toBeDefined()
  // Not notified again, and still taken back.
  expect(await takeNotified(fake.engine, '/a', 'first')).toBe(false)
  expect(await markCancelled(fake.engine, '/a', 'first')).toBe(true)
  // Cancelled entries are what is pruned: down to 200 once they are.
  for (let n = 0; n < 250; n++) await markCancelled(fake.engine, '/a', `id${n}`)
  expect(Object.keys(stored(fake, 'notified:/a') as object).length).toBeLessThanOrEqual(200)
})

test('G2: a hand-edited record cannot grow past 1000 entries', async () => {
  const fake = at(fakeEngine())
  const many: Record<string, unknown> = {}
  for (let n = 0; n < 1500; n++) many[`w${n}`] = { at: iso(NOW - (n + 1) * 1000), by: 's' }
  await fake.store.set('notified:/a', many)
  expect(await takeNotified(fake.engine, '/a', 'fresh')).toBe(true)
  const kept = stored(fake, 'notified:/a') as Record<string, unknown>
  expect(Object.keys(kept)).toHaveLength(1000)
  expect(kept.fresh).toBeDefined()
})
