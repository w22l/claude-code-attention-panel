import { expect, test } from 'claude-code/testing'

import { LOG_BYTES, LOG_LIMIT, appendLog, exportLog, forgetStale, markOverturned, readLog } from '../hooks/log'
import { fakeEngine } from './fake-engine'

test('entries are stamped and kept in order', async () => {
  const { engine } = fakeEngine()
  await appendLog(engine, '/a', { id: 'one', title: 'One', route: 'owner' })
  await appendLog(engine, '/a', { id: 'two', title: 'Two', route: 'rule' })
  await appendLog(engine, '/b', { id: 'other', title: 'Other', route: 'owner' })
  const log = await readLog(engine, '/a')
  expect(log.map((e) => e.id)).toEqual(['one', 'two'])
  expect(Number.isNaN(Date.parse(log[0]!.at))).toBe(false)
  expect((await readLog(engine, '/b')).map((e) => e.id)).toEqual(['other'])
})

test('the log keeps the newest thousand', async () => {
  const { engine } = fakeEngine()
  for (let i = 1; i <= 1005; i++) await appendLog(engine, '/a', { id: `i${i}`, title: 't', route: 'owner' })
  const log = await readLog(engine, '/a')
  expect(LOG_LIMIT).toBe(1000)
  expect(log).toHaveLength(1000)
  expect(log[0]?.id).toBe('i6')
  expect(log[999]?.id).toBe('i1005')
})

test('an overturn marks the delegated entry, not the owner route', async () => {
  const { engine } = fakeEngine()
  await appendLog(engine, '/a', { id: 'x', title: 't', route: 'delegate' })
  await appendLog(engine, '/a', { id: 'x', title: 't', route: 'owner' })
  await markOverturned(engine, '/a', 'x')
  const log = await readLog(engine, '/a')
  expect(log[0]?.overturned).toBe(true)
  expect(log[1]?.overturned).toBeUndefined()
  // nothing to mark: no change, no error
  await markOverturned(engine, '/a', 'missing')
  expect((await readLog(engine, '/a')).length).toBe(2)
})

test('a hand-edited store is tolerated', async () => {
  const { engine, store } = fakeEngine()
  await store.set('log:/a', { not: 'an array' })
  expect(await readLog(engine, '/a')).toEqual([])
  await store.set('log:/a', [null, 4, 'x', { at: 'a', id: 'ok', route: 'owner', title: 't' }, { at: 1, id: 'b', route: 'owner' }, { at: 'a', id: 'c' }])
  expect((await readLog(engine, '/a')).map((e) => e.id)).toEqual(['ok'])
  await appendLog(engine, '/a', { id: 'new', title: 't', route: 'owner' })
  expect((await readLog(engine, '/a')).map((e) => e.id)).toEqual(['ok', 'new'])
})

test('export writes one JSON object per line', async () => {
  const fake = fakeEngine()
  await appendLog(fake.engine, '/a', { id: 'one', title: 'One', route: 'owner' })
  await appendLog(fake.engine, '/a', { id: 'two', title: 'Two', route: 'delegate' })
  const n = await exportLog(fake.engine, '/a', '/out/log.jsonl')
  expect(n).toBe(2)
  expect(fake.written[0]?.path).toBe('/out/log.jsonl')
  const lines = fake.written[0]!.text.trimEnd().split('\n')
  expect(lines.map((l) => JSON.parse(l).id)).toEqual(['one', 'two'])
  expect(fake.written[0]!.text.endsWith('\n')).toBe(true)
})

test('appends and marks sent at once all land: writers take turns', async () => {
  const { engine } = fakeEngine()
  await appendLog(engine, '/a', { id: 'x', title: 't', route: 'delegate' })
  await Promise.all([
    appendLog(engine, '/a', { id: 'one', title: 't', route: 'owner' }),
    markOverturned(engine, '/a', 'x'),
    appendLog(engine, '/a', { id: 'two', title: 't', route: 'owner' }),
    appendLog(engine, '/a', { id: 'three', title: 't', route: 'owner' }),
  ])
  const log = await readLog(engine, '/a')
  expect(log.map(e => e.id)).toEqual(['x', 'one', 'two', 'three'])
  expect(log[0]?.overturned).toBe(true)
})

test('the log of a project is kept under 256 KB, the newest staying', async () => {
  const { engine, store } = fakeEngine()
  expect(LOG_BYTES).toBe(256 * 1024)
  const long = 'r'.repeat(600)
  for (let i = 1; i <= 600; i++) await appendLog(engine, '/a', { id: `i${i}`, title: 't'.repeat(200), route: 'delegate', reasoning: long })
  const log = await readLog(engine, '/a')
  expect(JSON.stringify(await store.get('log:/a')).length).toBeLessThanOrEqual(LOG_BYTES)
  expect(log.length).toBeLessThan(600)
  expect(log.at(-1)?.id).toBe('i600')
  // Only the oldest went: what is kept runs on without a gap.
  expect(log[0]?.id).toBe(`i${600 - log.length + 1}`)
  // One entry bigger than the cap leaves nothing, and does not loop.
  await appendLog(engine, '/b', { id: 'huge', title: 'h'.repeat(LOG_BYTES), route: 'owner' })
  expect(await readLog(engine, '/b')).toEqual([])
})

test('at the start, logs, verdicts and locks of projects untouched for 30 days go', async () => {
  const fake = fakeEngine()
  const now = await fake.engine.clock.now()
  const day = 24 * 60 * 60 * 1000
  const old = new Date(now - 31 * day).toISOString()
  const recent = new Date(now - 2 * day).toISOString()
  // /old: lock and log both stale. /fresh: an old lock, a recent log. /here: the session's own project, stale.
  await fake.store.set('lock:/old', { session: 's9', at: now - 40 * day })
  await fake.store.set('log:/old', [{ at: old, id: 'a', title: 't', route: 'owner' }])
  await fake.store.set('verdicts:/old', { a: { fp: 'f', verdict: { route: 'owner', reason: 'r', hits: [] } } })
  await fake.store.set('settings:/old', { mode: 'partial' })
  await fake.store.set('lock:/fresh', { session: 's9', at: now - 40 * day })
  await fake.store.set('log:/fresh', [{ at: recent, id: 'b', title: 't', route: 'owner' }])
  await fake.store.set('verdicts:/fresh', {})
  await fake.store.set('verdicts:/orphan', {})
  await fake.store.set('lock:/here', { session: 's1', at: now - 40 * day })
  await fake.store.set('log:/here', [{ at: old, id: 'c', title: 't', route: 'owner' }])
  await fake.store.set('personas', [])

  await forgetStale(fake.engine, '/here', now)
  // A project with no time to go by (only verdicts) is left.
  expect([...fake.store.data.keys()].sort()).toEqual(['lock:/fresh', 'lock:/here', 'log:/fresh', 'log:/here', 'personas', 'settings:/old', 'verdicts:/fresh', 'verdicts:/orphan'])
})
