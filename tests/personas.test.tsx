import { expect, test } from 'claude-code/testing'

import {
  DEFAULTS,
  isModelId,
  DEFAULT_MODEL,
  STARTERS,
  claimLock,
  deletePersona,
  editSettings,
  isPlainName,
  loadPersonas,
  loadSettings,
  personaFrom,
  savePersona,
} from '../hooks/personas'
import { fakeEngine, fakeStore } from './fake-engine'

test('settings start at the defaults', async () => {
  const { engine } = fakeEngine()
  const s = await loadSettings(engine, '/a')
  expect(s.mode).toBe('off')
  expect(s.persona).toBe('generalist')
  expect(s.budget).toBe(20)
  expect(s.timeLimitSec).toBe(600)
  expect(s.extraReserved).toEqual([])
  expect(s.standingRules).toEqual([])
  expect(s).toEqual(DEFAULTS)
})

test('settings are kept per project', async () => {
  const { engine } = fakeEngine()
  await editSettings(engine, '/a', s => ({ ...s, mode: 'partial', budget: 5 }))
  expect((await loadSettings(engine, '/a')).mode).toBe('partial')
  expect((await loadSettings(engine, '/a')).budget).toBe(5)
  expect((await loadSettings(engine, '/b')).mode).toBe('off')
})

test('changes to the settings take turns: none undoes another', async () => {
  const { engine } = fakeEngine()
  await Promise.all([
    editSettings(engine, '/a', s => ({ ...s, ownerOnly: [...s.ownerOnly, 'x'] })),
    editSettings(engine, '/a', s => ({ ...s, mode: 'partial' })),
    editSettings(engine, '/a', s => ({ ...s, ownerOnly: [...s.ownerOnly, 'y'] })),
    editSettings(engine, '/a', () => undefined),
  ])
  const s = await loadSettings(engine, '/a')
  expect(s.mode).toBe('partial')
  expect(s.ownerOnly).toEqual(['x', 'y'])
})

test('a hand-edited store is sanitised, and the floor cannot be removed', async () => {
  const fake = fakeEngine()
  await fake.store.set('settings:/a', {
    mode: 'everything',
    persona: 7,
    budget: -3,
    timeLimitSec: 1.5,
    extraReserved: ['security', 'bogus', 42, 'security'],
    standingRules: 'nope',
    backlog: { a: 1 },
    ownerOnly: ['x', 3],
  })
  const s = await loadSettings(fake.engine, '/a')
  expect(s.mode).toBe('off')
  expect(s.persona).toBe('generalist')
  expect(s.budget).toBe(20)
  expect(s.timeLimitSec).toBe(600)
  expect(s.extraReserved).toEqual(['security'])
  expect(s.standingRules).toEqual([])
  expect(s.backlog).toEqual([])
  expect(s.ownerOnly).toEqual(['x'])
  await fake.store.set('settings:/a', null)
  expect(await loadSettings(fake.engine, '/a')).toEqual(DEFAULTS)
  await fake.store.set('settings:/a', ['x'])
  expect(await loadSettings(fake.engine, '/a')).toEqual(DEFAULTS)
})

test('the three starters are there on first use', async () => {
  const { engine } = fakeEngine()
  const list = await loadPersonas(engine)
  expect(list.map((p) => p.name)).toEqual(['aec-expert', 'ma-banker', 'generalist'])
  expect(list.every((p) => p.model === DEFAULT_MODEL && p.instructions.length > 20)).toBe(true)
  expect(STARTERS.length).toBe(3)
})

test('personas are saved, replaced by name, and deleted', async () => {
  const { engine } = fakeEngine()
  const p = personaFrom({ name: 'mine', field: 'law', values: 'care', escalate: 'filings' })
  await savePersona(engine, p)
  await savePersona(engine, { ...p, description: 'changed' })
  const list = await loadPersonas(engine)
  expect(list.filter((x) => x.name === 'mine')).toEqual([{ ...p, description: 'changed' }])
  expect(list.length).toBe(4)
  await deletePersona(engine, 'mine')
  expect((await loadPersonas(engine)).map((x) => x.name)).toEqual(['aec-expert', 'ma-banker', 'generalist'])
})

test('a persona with a quote or a space in its name is refused', async () => {
  const { engine } = fakeEngine()
  const base = personaFrom({ name: 'ok', field: 'f', values: 'v', escalate: 'e' })
  for (const name of ['a b', 'a"b', "a'b", '', 'x'.repeat(65), 'a/b']) {
    expect(isPlainName(name)).toBe(false)
    await expect(savePersona(engine, { ...base, name })).rejects.toThrow()
  }
  expect(isPlainName('aec-expert')).toBe(true)
  expect((await loadPersonas(engine)).length).toBe(3)
})

test('a malformed stored persona list falls back to the starters', async () => {
  const fake = fakeEngine()
  await fake.store.set('personas', [{ name: 'a b', model: 'm', description: 'd', instructions: 'i' }, 5, null])
  expect((await loadPersonas(fake.engine)).map((p) => p.name)).toEqual(['aec-expert', 'ma-banker', 'generalist'])
  await fake.store.set('personas', 'junk')
  expect((await loadPersonas(fake.engine)).length).toBe(3)
})

test('personaFrom fills the template', () => {
  const p = personaFrom({ name: 'eng', field: 'structural engineering', values: 'safety', escalate: 'stamped drawings' })
  expect(p).toEqual({
    name: 'eng',
    model: DEFAULT_MODEL,
    description: 'structural engineering expert',
    instructions:
      'You are an expert in structural engineering. You care most about safety. Always answer "escalate" when the question involves stamped drawings, or when the item lacks the facts to decide.',
  })
  expect(personaFrom({ name: 'eng', field: 'f', values: 'v', escalate: 'e', model: 'x/y' }).model).toBe('x/y')
})

test('one session holds the lock, a stale one is taken over', async () => {
  const store = fakeStore()
  const s1 = fakeEngine(undefined, { store, sessionId: 's1' }).engine
  const s2 = fakeEngine(undefined, { store, sessionId: 's2' }).engine
  expect(await claimLock(s1, '/a', 0)).toBe(true)
  expect(await claimLock(s1, '/a', 5000)).toBe(true)
  expect(await claimLock(s2, '/a', 10000)).toBe(false)
  expect(await claimLock(s2, '/a', 31000)).toBe(false) // s1 renewed at 5000
  expect(await claimLock(s2, '/b', 10000)).toBe(true) // another project
})

test('a stale lock is taken over and the old holder is refused', async () => {
  const store = fakeStore()
  const s1 = fakeEngine(undefined, { store, sessionId: 's1' }).engine
  const s2 = fakeEngine(undefined, { store, sessionId: 's2' }).engine
  expect(await claimLock(s1, '/a', 0)).toBe(true)
  expect(await claimLock(s2, '/a', 10000)).toBe(false)
  expect(await claimLock(s2, '/a', 31000)).toBe(true)
  expect(await claimLock(s1, '/a', 32000)).toBe(false)
  expect(await store.get('lock:/a')).toEqual({ session: 's2', at: 31000 })
})

test('a damaged lock record is treated as absent', async () => {
  const store = fakeStore()
  const s1 = fakeEngine(undefined, { store, sessionId: 's1' }).engine
  await store.set('lock:/a', 'junk')
  expect(await claimLock(s1, '/a', 100)).toBe(true)
})

test('a persona with an unsafe model is dropped on load and refused on save', async () => {
  const fake = fakeEngine()
  const good = personaFrom({ name: 'good', field: 'f', values: 'v', escalate: 'e', model: 'ollama/qwen4:35b-a3b-nvfp4' })
  for (const model of ['x" ; rm -rf ~ #', 'has space', '', "a'b", 'm'.repeat(101), 'a$(b)', '--auto', '-m']) {
    await fake.store.set('personas', [{ ...good, name: 'bad', model }, good])
    expect((await loadPersonas(fake.engine)).map((p) => p.name)).toEqual(['good'])
    await expect(savePersona(fake.engine, { ...good, model })).rejects.toThrow()
    expect(() => personaFrom({ name: 'n', field: 'f', values: 'v', escalate: 'e', model: model || 'x y' })).toThrow()
  }
})

test('standing rules are validated deeply, bad ones dropped', async () => {
  const fake = fakeEngine()
  const ok = { title: 'ok', type: 'confirm', reply: { response: 'accepted' } }
  const good2 = { title: 'g2', detail: 'd', type: 'choice', options: ['a', 'b'], reply: { selected: ['a'] } }
  const good3 = { title: 'g3', type: 'text', reply: { note: 'fine' } }
  const bad = [
    { title: 'a', type: 'bogus', reply: { response: 'accepted' } },
    { title: 'b', type: 'confirm', reply: { response: 'maybe' } },
    { title: 'c', type: 'choice', reply: { selected: [] } },
    { title: 'd', type: 'choice', reply: { selected: [1] } },
    { title: 'e', type: 'text', reply: { note: '' } },
    { title: 'f', type: 'text', reply: { note: 'x', response: 'accepted' } },
    { title: 'g', type: 'text', reply: {} },
    { title: 'h', type: 'text', detail: 5, reply: { note: 'x' } },
    { title: 'i', type: 'choice', options: ['a', 3], reply: { selected: ['a'] } },
    { title: 'j', type: 'choice', options: 'a', reply: { selected: ['a'] } },
    { title: 7, type: 'text', reply: { note: 'x' } },
    null,
    'str',
  ]
  await fake.store.set('settings:/a', { standingRules: [bad[0], ok, ...bad.slice(1), good2, good3] })
  expect((await loadSettings(fake.engine, '/a')).standingRules).toEqual([ok, good2, good3])
})

test('a model id may not start with a dash, so opencode never reads it as a flag', () => {
  expect(isModelId('--auto')).toBe(false)
  expect(isModelId('-x')).toBe(false)
  expect(isModelId('ollama/qwen4:35b-a3b-nvfp4')).toBe(true)
  expect(isModelId('a-b')).toBe(true)
})
