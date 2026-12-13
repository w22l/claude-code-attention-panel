import { expect, test } from 'claude-code/testing'

import { INSTRUCTION, POLICY, checkAnswer, runDelegate, sweepRuns } from '../hooks/delegate'
import type { ActionItem, Persona } from '../types'
import { fakeEngine, ran, settle } from './fake-engine'

const CHOICE: ActionItem = {
  id: 'pick-db',
  kind: 'decision',
  title: 'Which database?',
  detail: 'For the cache.',
  answer: { type: 'choice', options: ['A', 'B', 'C'] },
}
const PERSONA: Persona = { name: 'generalist', model: 'ollama/qwen', description: 'd', instructions: 'Prefer the simple option.' }
const SPLIT_OK = ran('OK surface:7 workspace:1\n')

const json = (answer: unknown, reasoning: unknown = 'Fits.') => JSON.stringify({ answer, reasoning })

// The run folder, from the mkdir the runner asked for.
const dirOf = (fake: ReturnType<typeof fakeEngine>): string => {
  const mkdir = fake.runs.find(r => r.argv[0] === 'mkdir')
  if (!mkdir) throw new Error('no mkdir')

  return mkdir.argv[mkdir.argv.length - 1]!
}

const quoteSh = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

// The script the pane runs: what sh -c is given in the split's --command.
const innerOf = (fake: ReturnType<typeof fakeEngine>): string => {
  const command = fake.runs.find(r => r.argv[1] === 'new-split')!.argv[6]!
  const wrapped = /^sh -c '(.*)'$/s.exec(command)![1]!

  return wrapped.replaceAll("'\\''", "'")
}

// A fake whose cmux split succeeds; other commands succeed with no output.
const paneFake = (home?: string) => {
  const fake = fakeEngine(undefined, home === undefined ? {} : { home })
  fake.exec = argv => (argv[0] === 'cmux' && argv[1] === 'new-split' ? SPLIT_OK : ran())

  return fake
}

const finish = (fake: ReturnType<typeof fakeEngine>, answer: string, exit = '0\n', error = '') => {
  const dir = dirOf(fake)
  fake.files[`${dir}/answer.txt`] = answer
  fake.files[`${dir}/error.txt`] = error
  fake.files[`${dir}/exit.txt`] = exit
}

test('a valid answer comes back from the cmux pane', async () => {
  const fake = paneFake()
  const running = runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  await settle()
  finish(fake, json('B'))
  await fake.clock.advance(2000)
  const result = await running
  expect(result.outcome).toBe('answered')
  expect(result.reply).toEqual({ selected: ['B'] })
  expect(result.reasoning).toBe('Fits.')
  expect(result.durationMs).toBe(2000)
  const close = fake.runs.find(r => r.argv[0] === 'cmux' && r.argv[1] === 'close-surface')
  expect(close?.argv).toEqual(['cmux', 'close-surface', '--surface', '7', '--force'])
})

test('the policy file and absolute paths are always handed over', async () => {
  const fake = paneFake()
  const running = runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  await settle()
  const dir = dirOf(fake)
  expect(dir.startsWith('/home/me/.claude/attention-panel/runs/pick-db-')).toBe(true)
  expect(fake.runs[0]?.argv).toEqual(['mkdir', '-p', dir])
  expect(fake.files[`${dir}/opencode.json`]).toBe(POLICY)
  expect(POLICY).toBe('{"policies":[{"action":"tool.use","resource":"*","effect":"deny"}]}')
  expect(fake.files[`${dir}/persona.md`]).toBe('# generalist\n\nPrefer the simple option.')
  expect(JSON.parse(fake.files[`${dir}/item.json`]!)).toEqual({
    title: 'Which database?',
    detail: 'For the cache.',
    answer_type: 'choice',
    options: ['A', 'B', 'C'],
  })
  const sh = innerOf(fake)
  const files = [...sh.matchAll(/--file '([^']*)'/g)].map(m => m[1]!)
  expect(files).toEqual([`${dir}/persona.md`, `${dir}/item.json`])
  for (const path of files) expect(path.startsWith('/home/me/')).toBe(true)
  expect(sh.startsWith(`cd '${dir}' && OPENCODE_CONFIG='${dir}/opencode.json' opencode run --standalone -m 'ollama/qwen' `)).toBe(true)
  expect(sh).toContain(`> '${dir}/answer.txt' 2>'${dir}/error.txt'; echo $? > '${dir}/exit.txt'`)
  expect(sh).toContain(`'${INSTRUCTION}'`)
  const split = fake.runs.find(r => r.argv[1] === 'new-split')
  expect(split?.argv.slice(0, 6)).toEqual(['cmux', 'new-split', 'right', '--focus', 'false', '--command'])
  expect(split?.argv[6]).toBe(`sh -c ${quoteSh(sh)}`)
  expect(fake.files[`${dir}/run.sh`]).toBeUndefined()
  finish(fake, json('A'))
  await fake.clock.advance(2000)
  expect((await running).outcome).toBe('answered')
})

test('a quote in the id or model cannot break the pane command', async () => {
  const fake = paneFake("/Users/o'neil smith")
  const item = { ...CHOICE, id: "a'b c" }
  const running = runDelegate(fake.engine, { item, persona: { ...PERSONA, model: "x'y" }, timeLimitSec: 300 })
  await settle()
  const dir = dirOf(fake)
  const name = dir.slice(dir.lastIndexOf('/') + 1)
  expect(name.startsWith('a_b_c-')).toBe(true)
  expect(name).toMatch(/^[A-Za-z0-9_-]+$/)
  const sh = innerOf(fake)
  expect(sh).toContain(`-m 'x'\\''y'`)
  const quoted = `'/Users/o'\\''neil smith/.claude/attention-panel/runs/${name}`
  expect(sh.startsWith(`cd ${quoted}' && `)).toBe(true)
  const split = fake.runs.find(r => r.argv[1] === 'new-split')
  expect(split?.argv[6]).toBe(`sh -c ${quoteSh(sh)}`)
  finish(fake, json('C'))
  await fake.clock.advance(2000)
  expect((await running).reply).toEqual({ selected: ['C'] })
})

test('chatter before the JSON is ignored and the last JSON line wins', () => {
  const output = ['Thinking about it...', json('A', 'First.'), '{not json', `  ${json('B', 'Second.')}  `, 'Done.', ''].join('\n')
  expect(checkAnswer(output, CHOICE)).toEqual({ ok: true, reply: { selected: ['B'] }, reasoning: 'Second.' })
  // The last line decides even when an earlier one would have fitted.
  const late = [json('A'), json('b')].join('\n')
  expect(checkAnswer(late, CHOICE).ok).toBe(false)
  // A JSON line without an answer, or not an object, does not count.
  expect(checkAnswer([json('C'), '{"note":"x"}', '[1]', '"B"'].join('\n'), CHOICE)).toEqual({ ok: true, reply: { selected: ['C'] }, reasoning: 'Fits.' })
})

test('answers that fit the item are taken', () => {
  const confirm: ActionItem = { id: 'c', kind: 'decision', title: 'Go?', answer: { type: 'confirm' } }
  expect(checkAnswer(json('yes'), confirm)).toEqual({ ok: true, reply: { response: 'accepted' }, reasoning: 'Fits.' })
  expect(checkAnswer(json('no'), confirm)).toEqual({ ok: true, reply: { response: 'rejected' }, reasoning: 'Fits.' })
  const multi: ActionItem = { id: 'm', kind: 'decision', title: 'Which?', answer: { type: 'multi', options: ['A', 'B', 'C'] } }
  expect(checkAnswer(json(['C', 'A']), multi)).toEqual({ ok: true, reply: { selected: ['A', 'C'] }, reasoning: 'Fits.' })
  const text: ActionItem = { id: 't', kind: 'decision', title: 'Name?', answer: { type: 'text' } }
  expect(checkAnswer(json('cache-v2'), text)).toEqual({ ok: true, reply: { note: 'cache-v2' }, reasoning: 'Fits.' })
})

test('answers that do not fit the item are refused', () => {
  const review: ActionItem = { id: 'r', kind: 'review', title: 'Look at this' }
  const multi: ActionItem = { id: 'm', kind: 'decision', title: 'Which?', answer: { type: 'multi', options: ['A', 'B'] } }
  const text: ActionItem = { id: 't', kind: 'decision', title: 'Name?', answer: { type: 'text' } }
  const confirm: ActionItem = { id: 'c', kind: 'decision', title: 'Go?', answer: { type: 'confirm' } }
  const cases: Array<[string, ActionItem]> = [
    [json('no'), review],
    [json(' b '), CHOICE],
    [json('b'), CHOICE],
    [json(' B'), CHOICE],
    [json(['B']), CHOICE],
    [json([]), multi],
    [json(['A', 'Z']), multi],
    [json(['A', 'A']), multi],
    [json('A'), multi],
    [json('x'.repeat(2001)), text],
    [json(''), text],
    [json('B', 'r'.repeat(601)), CHOICE],
    [json('B', 7), CHOICE],
    [JSON.stringify({ answer: 'B' }), CHOICE],
    [json(true), confirm],
    [json('Yes'), confirm],
    ['not JSON at all', CHOICE],
    ['', CHOICE],
  ]
  for (const [output, item] of cases) {
    const checked = checkAnswer(output, item)
    expect(checked.ok).toBe(false)
    if (!checked.ok) {
      expect(checked.outcome).toBe('invalid')
      expect(checked.why.length > 0).toBe(true)
    }
  }
  // Exactly at the limits is fine.
  expect(checkAnswer(json('x'.repeat(2000), 'r'.repeat(600)), text).ok).toBe(true)
})

test('escalate comes back as escalated with its reasoning', async () => {
  expect(checkAnswer(json('escalate', 'Needs the owner.'), CHOICE)).toEqual({
    ok: false,
    outcome: 'escalated',
    reasoning: 'Needs the owner.',
    why: 'the delegate escalated',
  })
  const fake = paneFake()
  const running = runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  await settle()
  finish(fake, `chatter\n${json('escalate', 'Needs the owner.')}\n`)
  await fake.clock.advance(2000)
  const result = await running
  expect(result.outcome).toBe('escalated')
  expect(result.reasoning).toBe('Needs the owner.')
  expect(result.reply).toBeUndefined()
})

test('a pane that never finishes is closed by force at the time limit', async () => {
  const fake = paneFake()
  const running = runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  await settle()
  // exit.txt made by the shell but not yet written counts as still running.
  fake.files[`${dirOf(fake)}/exit.txt`] = ''
  await fake.clock.advance(299_000)
  expect(fake.runs.some(r => r.argv[1] === 'close-surface')).toBe(false)
  await fake.clock.advance(1000)
  const result = await running
  expect(result.outcome).toBe('timeout')
  expect(result.durationMs).toBe(300_000)
  const closes = fake.runs.filter(r => r.argv[1] === 'close-surface')
  expect(closes.map(r => r.argv)).toEqual([['cmux', 'close-surface', '--surface', '7', '--force']])
  // Nothing polls on after the run is settled.
  const before = fake.runs.length
  await fake.clock.advance(10_000)
  expect(fake.runs.length).toBe(before)
})

test('a non-zero exit in the pane fails, and a missing opencode is named', async () => {
  const fake = paneFake()
  const running = runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  await settle()
  finish(fake, '', '127\n', 'sh: opencode: command not found\n')
  await fake.clock.advance(2000)
  const result = await running
  expect(result.outcome).toBe('failed')
  expect(result.isOpencodeMissing).toBe(true)
  expect(fake.runs.some(r => r.argv[1] === 'close-surface')).toBe(true)

  const other = paneFake()
  const second = runDelegate(other.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  await settle()
  finish(other, '', '1\n', 'Error: model not found\n')
  await other.clock.advance(2000)
  const failed = await second
  expect(failed.outcome).toBe('failed')
  expect(failed.isOpencodeMissing).toBeUndefined()
})

test('without cmux the delegate runs headless', async () => {
  for (const split of ['throws', 'refuses'] as const) {
    const fake = fakeEngine()
    fake.exec = (argv, init) => {
      if (argv[0] === 'cmux') {
        if (split === 'throws') throw new Error('spawn cmux ENOENT')

        return ran('', 1, 'not in cmux')
      }
      if (argv[0] === 'opencode') return ran(`thinking\n${json('A', 'Plain.')}\n`)

      return ran()
    }
    const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 120 })
    expect(result.outcome).toBe('answered')
    expect(result.reply).toEqual({ selected: ['A'] })
    const dir = dirOf(fake)
    const call = fake.runs.find(r => r.argv[0] === 'opencode')
    expect(call?.argv).toEqual(['opencode', 'run', '--standalone', '-m', 'ollama/qwen', '--file', `${dir}/persona.md`, '--file', `${dir}/item.json`, INSTRUCTION])
    expect(call?.init?.cwd).toBe(dir)
    expect(call?.init?.env).toEqual({ OPENCODE_CONFIG: `${dir}/opencode.json` })
    expect(call?.init?.stdin).toBe('')
    expect(call?.init?.timeoutMs).toBe(120_000)
    expect(fake.files[`${dir}/opencode.json`]).toBe(POLICY)
  }
})

test('a missing opencode is reported', async () => {
  const fake = fakeEngine()
  fake.exec = argv => {
    if (argv[0] === 'cmux') throw new Error('spawn cmux ENOENT')
    if (argv[0] === 'opencode') throw new Error('spawn opencode ENOENT')

    return ran()
  }
  const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(result.outcome).toBe('failed')
  expect(result.isOpencodeMissing).toBe(true)
})

test('a run that cannot start fails instead of throwing', async () => {
  const noHome = fakeEngine(undefined, { home: '' })
  expect((await runDelegate(noHome.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })).outcome).toBe('failed')
  expect(noHome.runs).toEqual([])
  const relative = fakeEngine(undefined, { home: 'home/me' })
  expect((await runDelegate(relative.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })).outcome).toBe('failed')
  const noMkdir = fakeEngine()
  noMkdir.exec = argv => {
    if (argv[0] === 'mkdir') throw new Error('EACCES')

    return ran()
  }
  const result = await runDelegate(noMkdir.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(result.outcome).toBe('failed')
  expect(noMkdir.runs.some(r => r.argv[0] === 'cmux' || r.argv[0] === 'opencode')).toBe(false)
})

test('run folders older than seven days are removed', async () => {
  const fake = fakeEngine()
  const runs = '/home/me/.claude/attention-panel/runs'
  fake.clock.time = Date.parse('2026-12-13T00:00:00Z')
  const now = await fake.engine.clock.now()
  const day = 24 * 60 * 60 * 1000
  fake.files[`${runs}/old-${now - 8 * day}/answer.txt`] = 'x'
  fake.files[`${runs}/fresh-${now - 1 * day}/answer.txt`] = 'x'
  fake.files[`${runs}/notours/answer.txt`] = 'x'
  fake.files[`${runs}/loose-${now - 9 * day}`] = 'a file, not a folder'
  await sweepRuns(fake.engine)
  expect(fake.runs.map(r => r.argv)).toEqual([['rm', '-rf', `${runs}/old-${now - 8 * day}`]])
  // No runs folder yet: nothing to do, nothing thrown.
  const empty = fakeEngine()
  await sweepRuns(empty.engine)
  expect(empty.runs).toEqual([])
})

test('the policy is loaded standalone from the run folder, whatever the service ignores', async () => {
  const fake = paneFake("/Users/o'neil smith")
  const running = runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  await settle()
  const dir = dirOf(fake)
  const quotedDir = `'${dir.replaceAll("'", `'\\''`)}`
  const sh = innerOf(fake)
  expect(sh).toContain(` && OPENCODE_CONFIG=${quotedDir}/opencode.json' opencode run --standalone -m `)
  finish(fake, json('A'))
  await fake.clock.advance(2000)
  expect((await running).outcome).toBe('answered')
})

test('a model that starts with a dash is refused before anything runs', async () => {
  for (const model of ['--auto', '-x']) {
    const fake = paneFake()
    const result = await runDelegate(fake.engine, { item: CHOICE, persona: { ...PERSONA, model }, timeLimitSec: 300 })
    expect(result.outcome).toBe('failed')
    expect(result.why).toBe('bad model')
    expect(fake.runs).toEqual([])
  }
})

test('a banner line before OK still finds the pane', async () => {
  const fake = fakeEngine()
  fake.exec = argv => (argv[1] === 'new-split' ? ran('cmux 1.2: note\nOK surface:9 workspace:1\n') : ran())
  const running = runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  await settle()
  finish(fake, json('B'))
  await fake.clock.advance(2000)
  expect((await running).outcome).toBe('answered')
  expect(fake.runs.some(r => r.argv[0] === 'opencode')).toBe(false)
  expect(fake.runs.find(r => r.argv[1] === 'close-surface')?.argv).toEqual(['cmux', 'close-surface', '--surface', '9', '--force'])
})

test('a split that exits 0 without OK fails rather than running twice', async () => {
  const fake = fakeEngine()
  fake.exec = argv => (argv[1] === 'new-split' ? ran('something else\n') : ran())
  const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(result.outcome).toBe('failed')
  expect(fake.runs.some(r => r.argv[0] === 'opencode')).toBe(false)
})

test('tampering with a run file during the run is caught and no reply comes back', async () => {
  for (const name of ['persona.md', 'item.json', 'opencode.json']) {
    const fake = paneFake()
    const running = runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
    await settle()
    const dir = dirOf(fake)
    fake.files[`${dir}/${name}`] += ' '
    finish(fake, json('B'))
    await fake.clock.advance(2000)
    const result = await running
    expect(result.outcome).toBe('invalid')
    expect(result.why).toBe('run files changed')
    expect(result.reply).toBeUndefined()
  }
  // A run file that cannot be read back counts as changed.
  const gone = paneFake()
  const running = runDelegate(gone.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  await settle()
  delete gone.files[`${dirOf(gone)}/item.json`]
  finish(gone, json('B'))
  await gone.clock.advance(2000)
  expect((await running).why).toBe('run files changed')
})

// The words of a shell line made only of single-quoted values and bare words
// (`'a'\\''b'` is one word a'b), as sh reads it. Any other quoting or
// expansion character in a bare word is an error: every value must be quoted.
function words(line: string): string[] {
  const out: string[] = []
  let word: string | undefined
  for (let i = 0; i < line.length; ) {
    const c = line[i]!
    if (c === "'") {
      const end = line.indexOf("'", i + 1)
      if (end < 0) throw new Error('unterminated quote')
      word = (word ?? '') + line.slice(i + 1, end)
      i = end + 1
    } else if (c === '\\' && line[i + 1] === "'") {
      word = (word ?? '') + "'"
      i += 2
    } else if (c === ' ') {
      if (word !== undefined) out.push(word)
      word = undefined
      i++
    } else if (/[A-Za-z0-9_=\-/.&;>$?]/.test(c)) {
      word = (word ?? '') + c
      i++
    } else throw new Error(`bare ${c} at ${i}`)
  }
  if (word !== undefined) out.push(word)

  return out
}

test('the pane command is one sh -c line with every value single-quoted', async () => {
  const fake = paneFake("/Users/o'neil smith")
  const running = runDelegate(fake.engine, { item: { ...CHOICE, id: "a'b" }, persona: { ...PERSONA, model: "x'y" }, timeLimitSec: 300 })
  await settle()
  const dir = dirOf(fake)
  const command = fake.runs.find(r => r.argv[1] === 'new-split')!.argv[6]!
  expect(fake.files[`${dir}/run.sh`]).toBeUndefined()
  const outer = words(command)
  expect(outer).toHaveLength(3)
  expect(outer.slice(0, 2)).toEqual(['sh', '-c'])
  // Inside, the paths, model and instruction are each one word; the redirections are bare.
  expect(words(outer[2]!)).toEqual([
    'cd', dir, '&&', `OPENCODE_CONFIG=${dir}/opencode.json`, 'opencode', 'run', '--standalone', '-m', "x'y",
    '--file', `${dir}/persona.md`, '--file', `${dir}/item.json`, INSTRUCTION,
    '>', `${dir}/answer.txt`, `2>${dir}/error.txt;`, 'echo', '$?', '>', `${dir}/exit.txt`,
  ])
  finish(fake, json('A'))
  await fake.clock.advance(2000)
  await running
})
