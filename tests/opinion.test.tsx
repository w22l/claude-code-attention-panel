import { expect, test } from 'claude-code/testing'

import { forgetStale } from '../hooks/log'
import { MAX_OPINIONS, OPINION_INSTRUCTION, editOpinions, hash, loadOpinions, parseOpinion } from '../hooks/opinion'
import type { Opinion } from '../types'
import { fakeEngine } from './fake-engine'

const one = (n: number, extra: Partial<Opinion> = {}): Opinion => ({
  fp: `fp${n}`,
  seen: `seen${n}`,
  persona: 'generalist',
  leaning: `lean ${n}`,
  reasons: `because ${n}`,
  at: new Date(1_000_000 + n * 1000).toISOString(),
  ...extra,
})

test('the instruction is the one the plan fixes', () => {
  expect(OPINION_INSTRUCTION).toBe(
    'Give your leaning on the question in item.json as the persona in persona.md. Use only what those two files say. Do not answer it for the owner; say which way you lean and why. Reply with one line of JSON and nothing else: {"leaning": "...", "reasons": "..."}. Keep leaning to a few words and reasons to three sentences.',
  )
})

test('the last JSON line with both fields wins', () => {
  const out = ['thinking...', '{"leaning":"first","reasons":"a"}', '{"leaning":"second","reasons":"b"}', '{"leaning":"only"}', 'trailing words'].join('\n')
  expect(parseOpinion(out)).toEqual({ ok: true, leaning: 'second', reasons: 'b' })
})

test('control characters and escape sequences are removed', () => {
  const raw = JSON.stringify({ leaning: 'yes\u001b]52;c;x\u0007now', reasons: 'line one\nline two\ttab `rm -rf x` \u007f\u0085end' })
  const parsed = parseOpinion(raw)
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  expect(parsed.leaning).toBe('yes ]52;c;x now')
  expect(parsed.reasons).toBe('line one line two tab `rm -rf x` end')
  // eslint-disable-next-line no-control-regex
  expect(/[\u0000-\u001f\u007f-\u009f]/.test(parsed.leaning + parsed.reasons)).toBe(false)
})

test('over-long or empty fields are refused', () => {
  const line = (leaning: string, reasons: string) => JSON.stringify({ leaning, reasons })
  expect(parseOpinion(line('x'.repeat(120), 'r'.repeat(600))).ok).toBe(true)
  expect(parseOpinion(line('x'.repeat(121), 'r')).ok).toBe(false)
  expect(parseOpinion(line('x', 'r'.repeat(601))).ok).toBe(false)
  expect(parseOpinion(line('', 'r')).ok).toBe(false)
  expect(parseOpinion(line('x', '')).ok).toBe(false)
  expect(parseOpinion(line('  \n ', 'r')).ok).toBe(false)
})

test('not JSON gives not ok', () => {
  const parsed = parseOpinion('I lean yes, because it is cheap.')
  expect(parsed.ok).toBe(false)
  if (!parsed.ok) expect(parsed.why.length).toBeGreaterThan(0)
  expect(parseOpinion('').ok).toBe(false)
  expect(parseOpinion('[1,2]').ok).toBe(false)
})

test('the store keeps the newest hundred', async () => {
  const { engine } = fakeEngine()
  expect(MAX_OPINIONS).toBe(100)
  await editOpinions(engine, '/a', all => {
    for (let i = 1; i <= 105; i++) all[`item${i}`] = one(i)
  })
  const kept = await loadOpinions(engine, '/a')
  expect(Object.keys(kept)).toHaveLength(100)
  for (let i = 1; i <= 5; i++) expect(kept[`item${i}`]).toBeUndefined()
  expect(kept.item6).toEqual(one(6))
  expect(kept.item105).toEqual(one(105))
  expect(await loadOpinions(engine, '/b')).toEqual({})
})

test('a hand-edited store with junk entries loads what is valid', async () => {
  const fake = fakeEngine()
  await fake.store.set('opinions:/a', {
    good: one(1),
    noFp: { ...one(2), fp: undefined },
    number: { ...one(3), leaning: 7 },
    empty: { ...one(4), reasons: '' },
    long: { ...one(5), leaning: 'x'.repeat(121) },
    nul: null,
    str: 'junk',
    arr: [1],
  })
  const kept = await loadOpinions(fake.engine, '/a')
  expect(Object.keys(kept)).toEqual(['good'])
  await fake.store.set('opinions:/b', ['not', 'a', 'record'])
  expect(await loadOpinions(fake.engine, '/b')).toEqual({})
  await fake.store.set('opinions:/c', 'junk')
  expect(await loadOpinions(fake.engine, '/c')).toEqual({})
})

test('two edits at once both land', async () => {
  const { engine } = fakeEngine()
  await Promise.all([
    editOpinions(engine, '/a', all => void (all.a = one(1))),
    editOpinions(engine, '/a', all => void (all.b = one(2))),
    editOpinions(engine, '/a', all => void (all.c = one(3))),
  ])
  expect(Object.keys(await loadOpinions(engine, '/a')).sort()).toEqual(['a', 'b', 'c'])
})

test('a failing edit does not stop the next one', async () => {
  const { engine } = fakeEngine()
  const bad = editOpinions(engine, '/a', () => {
    throw new Error('boom')
  })
  const good = editOpinions(engine, '/a', all => void (all.a = one(1)))
  await expect(bad).rejects.toThrow('boom')
  await good
  expect(Object.keys(await loadOpinions(engine, '/a'))).toEqual(['a'])
})

test('the stale-project sweep removes opinions: keys', async () => {
  const fake = fakeEngine()
  const now = Date.parse('2026-12-01T00:00:00Z')
  const old = new Date(now - 40 * 24 * 60 * 60 * 1000).toISOString()
  await fake.store.set('log:/old', [{ at: old, id: 'a', title: 't', route: 'owner' }])
  await fake.store.set('opinions:/old', { a: one(1) })
  await fake.store.set('log:/here', [{ at: old, id: 'c', title: 't', route: 'owner' }])
  await fake.store.set('opinions:/here', { a: one(1) })

  await forgetStale(fake.engine, '/here', now)
  expect([...fake.store.data.keys()].sort()).toEqual(['log:/here', 'opinions:/here'])
})

test('spoofing, separator and invisible characters are removed, letters and emoji stay', async () => {
  const bad = '\u202e\u2066\u061c\u2028\u2029\u200b\u200f\u2060\ufeff\u00ad'
  const parsed = parseOpinion(JSON.stringify({ leaning: `caf\u00e9${bad}yes \u{1f600}`, reasons: `a${bad}b` }))
  expect(parsed).toEqual({ ok: true, leaning: 'caf\u00e9 yes \u{1f600}', reasons: 'a b' })

  const fake = fakeEngine()
  await fake.store.set('opinions:/a', { x: { ...one(1), persona: `gen\u202e\u200b\ufeff\u2028eralist \u00e9\u{1f600}` } })
  expect((await loadOpinions(fake.engine, '/a')).x?.persona).toBe('gen eralist \u00e9\u{1f600}')
})

test('ids like constructor, toString and __proto__ are ordinary ids', async () => {
  const fake = fakeEngine()
  await fake.store.set('opinions:/a', JSON.parse('{"__proto__": ' + JSON.stringify(one(1)) + '}'))
  const loaded = await loadOpinions(fake.engine, '/a')
  expect(Object.keys(loaded)).toEqual(['__proto__'])
  expect(Object.getPrototypeOf(loaded)).toBe(null)
  await editOpinions(fake.engine, '/a', all => {
    all['constructor' as string] = one(2)
    all['toString' as string] = one(3)
  })
  const kept = await loadOpinions(fake.engine, '/a')
  expect(Object.keys(kept).sort()).toEqual(['__proto__', 'constructor', 'toString'])
  expect(kept['constructor' as string]?.fp).toBe('fp2')
  expect(kept['toString' as string]?.fp).toBe('fp3')
  expect(Object.keys(await loadOpinions(fake.engine, '/b'))).toEqual([])
})

test('a stored persona, fp or seen over 64 characters drops the entry', async () => {
  const fake = fakeEngine()
  await fake.store.set('opinions:/a', {
    ok: { ...one(1), persona: 'p'.repeat(64), fp: 'f'.repeat(64), seen: 's'.repeat(64) },
    persona: { ...one(2), persona: 'p'.repeat(65) },
    seen: { ...one(3), seen: 's'.repeat(65) },
    fp: { ...one(4), fp: 'f'.repeat(65) },
  })
  expect(Object.keys(await loadOpinions(fake.engine, '/a'))).toEqual(['ok'])
})

test('hash is short, fixed and tells texts apart', () => {
  const long = 'x'.repeat(5000)
  expect(hash(long)).toBe(hash(long))
  expect(hash(long).length).toBeLessThanOrEqual(64)
  expect(hash(long)).toMatch(/^[0-9a-f]+$/)
  expect(hash(long)).not.toBe(hash(`${long}y`))
  expect(hash('a')).not.toBe(hash('b'))
  expect(hash('')).not.toBe(hash(' '))
})

test('Gemini G6: a stored entry with an empty persona, or an at that is too long or not a date, is dropped', async () => {
  const fake = fakeEngine()
  await fake.store.set('opinions:/g6', {
    good: one(1),
    blank: { ...one(2), persona: '' },
    format: { ...one(3), persona: '​\u0007  ' },
    // A date that parses, padded past 64 characters: only the length refuses it.
    long: { ...one(4), at: `January 1, 1970 00:00:00 UTC${' '.repeat(60)}` },
    huge: { ...one(5), at: 'x'.repeat(100_000) },
    notDate: { ...one(6), at: 'yesterday-ish' },
  })

  expect(Object.keys(await loadOpinions(fake.engine, '/g6'))).toEqual(['good'])
})
