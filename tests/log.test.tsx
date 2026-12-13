import { expect, test } from 'claude-code/testing'

import { LOG_LIMIT, appendLog, exportLog, markOverturned, readLog } from '../hooks/log'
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
