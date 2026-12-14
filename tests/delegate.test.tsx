import { expect, test } from 'claude-code/testing'

import { INSTRUCTION, POLICY, checkAnswer, runAgent, runConfig, runDelegate, sweepRuns } from '../hooks/delegate'
import { DEFAULTS } from '../hooks/personas'
import type { ActionItem, Persona } from '../types'
import { fakeEngine, ran, settle, silent, streamed, unstartable } from './fake-engine'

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

const splitOf = (fake: ReturnType<typeof fakeEngine>) => fake.runs.find(r => r.argv[0] === 'cmux' && r.argv[1] === 'new-split')
const closesOf = (fake: ReturnType<typeof fakeEngine>) => fake.runs.filter(r => r.argv[0] === 'cmux' && r.argv[1] === 'close-surface').map(r => r.argv)

// A fake whose cmux split succeeds and whose opencode writes `chunks` and exits 0.
const paneFake = (chunks: string[] = [`${json('B')}\n`], home?: string) => {
  const fake = fakeEngine(undefined, home === undefined ? {} : { home })
  fake.exec = argv => (argv[0] === 'cmux' && argv[1] === 'new-split' ? SPLIT_OK : ran())
  fake.child = () => streamed(chunks)

  return fake
}

const configOf = async (model: string): Promise<{ fake: ReturnType<typeof fakeEngine>; text: string }> => {
  const fake = paneFake()
  await runDelegate(fake.engine, { item: CHOICE, persona: { ...PERSONA, model }, timeLimitSec: 300 })

  return { fake, text: fake.spawns[0]?.env?.OPENCODE_CONFIG_CONTENT ?? '' }
}

test('an ollama model is declared in the run config', async () => {
  const { text } = await configOf('ollama/qwen4:35b-a3b-nvfp4')
  expect(JSON.parse(text)).toEqual({
    provider: {
      ollama: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Ollama',
        options: { baseURL: 'http://localhost:11434/v1' },
        models: { 'qwen4:35b-a3b-nvfp4': {} },
      },
    },
    policies: JSON.parse(POLICY).policies,
  })
})

test('another provider gets the policy alone', async () => {
  const { text } = await configOf('ollama-cloud/glm-5.2:cloud')
  expect(text).toBe(POLICY)
})

test('a model name with quotes or braces cannot break the run config', () => {
  const name = 'a"b}{\\c'
  const parsed = JSON.parse(runConfig(`ollama/${name}`))
  expect(Object.keys(parsed.provider.ollama.models)).toEqual([name])
  expect(parsed.policies).toEqual(JSON.parse(POLICY).policies)
})

test('the pane is closed by its full surface ref', async () => {
  const fake = paneFake()
  fake.exec = argv => (argv[1] === 'new-split' ? ran('OK surface:7 workspace:1\n') : ran())
  await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(closesOf(fake)).toEqual([['cmux', 'close-surface', '--surface', 'surface:7', '--force']])
})

test('the default time limit is 600 s', () => {
  expect(DEFAULTS.timeLimitSec).toBe(600)
})

test('the answer comes from the stream the panel owns', async () => {
  const fake = paneFake(['Thinking...\n', `${json('B')}\n`])
  // Something else writes an answer file into the run folder: it is never read.
  fake.child = () =>
    (async function* () {
      const dir = dirOf(fake)
      fake.files[`${dir}/answer.txt`] = `${json('C', 'Forged.')}\n`
      fake.files[`${dir}/exit.txt`] = '0\n'
      yield* streamed(['Thinking...\n', `${json('B')}\n`])

      return { code: 0, signal: null }
    })()
  const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(result.outcome).toBe('answered')
  expect(result.reply).toEqual({ selected: ['B'] })
  expect(result.reasoning).toBe('Fits.')
  const dir = dirOf(fake)
  for (const name of ['answer.txt', 'exit.txt', 'error.txt']) expect(fake.written.some(w => w.path === `${dir}/${name}`)).toBe(false)
  // The only command opencode gets is the spawn; nothing polls.
  expect(fake.runs.some(r => r.argv[0] === 'opencode' || r.argv[0] === 'sh')).toBe(false)
  expect(fake.clock.timers.filter(t => !t.isCancelled)).toEqual([])
})

test('a forged answer file alone answers nothing', async () => {
  const fake = paneFake(['no answer here\n'])
  fake.child = () =>
    (async function* () {
      fake.files[`${dirOf(fake)}/answer.txt`] = `${json('C', 'Forged.')}\n`
      yield* streamed(['no answer here\n'])

      return { code: 0, signal: null }
    })()
  const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(result.outcome).toBe('invalid')
  expect(result.reply).toBeUndefined()
})

// The appends to the progress log, in order: what each `tee -a` was given.
const teesOf = (fake: ReturnType<typeof fakeEngine>) => fake.runs.filter(r => r.argv[0] === 'tee')

test('progress is written for the pane to show', async () => {
  const fake = paneFake()
  fake.child = () => streamed(['Thinking', ' about it...\n', { stream: 'stderr', text: 'loading model\n' }, `${json('A')}\n`])
  const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(result.outcome).toBe('answered')
  const dir = dirOf(fake)
  // Everything the child wrote is appended once, in order; only stdout is judged.
  const tees = teesOf(fake)
  for (const tee of tees) expect(tee.argv).toEqual(['tee', '-a', `${dir}/progress.log`])
  expect(tees.map(t => t.init?.stdin).join('')).toBe(`Thinking about it...\nloading model\n${json('A')}\n`)
  expect(tees.every(t => t.init?.stdin !== '')).toBe(true)
  // The file is only ever appended to, never rewritten.
  expect(fake.written.filter(w => w.path === `${dir}/progress.log`).map(w => w.text)).toEqual([''])
  expect(splitOf(fake)?.argv).toEqual(['cmux', 'new-split', 'right', '--focus', 'false', '--command', `tail -f '${dir}/progress.log'`])
  expect(closesOf(fake)).toEqual([['cmux', 'close-surface', '--surface', 'surface:7', '--force']])
})

test('pieces that arrive during a slow append go out together in the next one', async () => {
  const fake = paneFake()
  const releases: Array<() => void> = []
  let open = 0
  fake.exec = async argv => {
    if (argv[0] === 'cmux' && argv[1] === 'new-split') return SPLIT_OK
    if (argv[0] !== 'tee') return ran()
    open += 1
    expect(open).toBe(1)
    await new Promise<void>(resolve => releases.push(resolve))
    open -= 1

    return ran()
  }
  fake.child = () => streamed(['one\n', 'two\n', 'three\n', `${json('A')}\n`])
  let isSettled = false
  const running = runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 }).then(result => {
    isSettled = true

    return result
  })
  await settle(60)
  expect(teesOf(fake).map(t => t.init?.stdin)).toEqual(['one\n'])
  // The run does not end while an append is still being written.
  expect(isSettled).toBe(false)
  releases.shift()!()
  await settle(60)
  expect(teesOf(fake).map(t => t.init?.stdin)).toEqual(['one\n', `two\nthree\n${json('A')}\n`])
  releases.shift()!()
  expect((await running).outcome).toBe('answered')
  expect(open).toBe(0)
})

test('nothing is appended after the run ends', async () => {
  const fake = paneFake()
  fake.child = () => silent(['Thinking...\n'])
  const running = runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 60 })
  await fake.clock.advance(60_000)
  expect((await running).outcome).toBe('timeout')
  const count = teesOf(fake).length
  expect(count).toBe(1)
  await fake.clock.advance(10_000)
  expect(teesOf(fake).length).toBe(count)
})

test('control characters never reach the pane, and the answer still parses', async () => {
  const fake = paneFake()
  const hostile = '\x1b]52;c;ZXZpbA==\x07\x1b[31mred\x1b[0m\x1b]0;title\x07\r\x00\x9b2J'
  fake.child = () => streamed([`${hostile}\tok\n`, { stream: 'stderr', text: '\x1bcbell\x07\n' }, `${json('A')}\n`])
  const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(result.outcome).toBe('answered')
  expect(result.reply).toEqual({ selected: ['A'] })
  const shown = teesOf(fake).map(t => t.init?.stdin).join('')
  expect(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(shown)).toBe(false)
  expect(shown).toBe(`]52;c;ZXZpbA==[31mred[0m]0;title2J\tok\ncbell\n${json('A')}\n`)
})

test('a progress log that cannot be written does not stop the run', async () => {
  const fake = paneFake()
  fake.exec = argv => {
    if (argv[0] === 'tee') throw new Error('EACCES')

    return argv[0] === 'cmux' && argv[1] === 'new-split' ? SPLIT_OK : ran()
  }
  const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(result.outcome).toBe('answered')
  expect(closesOf(fake).length).toBe(1)
})

test('no cmux still answers', async () => {
  for (const split of ['throws', 'refuses'] as const) {
    const fake = paneFake()
    fake.exec = argv => {
      if (argv[0] === 'cmux') {
        if (split === 'throws') throw new Error('spawn cmux ENOENT')

        return ran('', 1, 'not in cmux')
      }

      return ran()
    }
    const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
    expect(result.outcome).toBe('answered')
    expect(result.reply).toEqual({ selected: ['B'] })
    expect(closesOf(fake)).toEqual([])
  }
})

test('a banner line before OK still finds the pane to close', async () => {
  const fake = paneFake()
  fake.exec = argv => (argv[1] === 'new-split' ? ran('cmux 1.2: note\nOK surface:9 workspace:1\n') : ran())
  expect((await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })).outcome).toBe('answered')
  expect(closesOf(fake)).toEqual([['cmux', 'close-surface', '--surface', 'surface:9', '--force']])
})

test('the time limit stops the process', async () => {
  const fake = paneFake()
  fake.child = () => silent(['Thinking...\n'])
  let isSettled = false
  const running = runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 }).then(result => {
    isSettled = true

    return result
  })
  await fake.clock.advance(299_000)
  expect(isSettled).toBe(false)
  expect(fake.stops).toBe(0)
  expect(closesOf(fake)).toEqual([])
  await fake.clock.advance(1000)
  const result = await running
  expect(result.outcome).toBe('timeout')
  expect(result.durationMs).toBe(300_000)
  expect(result.reply).toBeUndefined()
  // The stream is told to stop, which kills the child, and the pane is closed.
  expect(fake.stops).toBe(1)
  expect(closesOf(fake)).toEqual([['cmux', 'close-surface', '--surface', 'surface:7', '--force']])
})

test('a failure setting up the run still stops the child and closes nothing it did not open', async () => {
  const fake = paneFake()
  ;(fake.engine.clock as { after: unknown }).after = () => {
    throw new Error('no timers')
  }
  const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(result.outcome).toBe('failed')
  expect(fake.spawns.length).toBe(1)
  expect(fake.stops).toBe(1)
  expect(splitOf(fake)).toBeUndefined()
  expect(closesOf(fake)).toEqual([])
})

test('a missing opencode is reported', async () => {
  const fake = paneFake()
  fake.child = () => unstartable('spawn opencode ENOENT')
  const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(result.outcome).toBe('failed')
  expect(result.isOpencodeMissing).toBe(true)
  expect(closesOf(fake).length).toBe(1)

  for (const why of ['Executable not found in $PATH: "opencode"', 'opencode: command not found']) {
    const named = paneFake()
    named.child = () => unstartable(why)
    expect((await runDelegate(named.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })).isOpencodeMissing).toBe(true)
  }
  // An error that carries the code but says something else.
  const coded = paneFake()
  coded.child = () => unstartable('spawn failed', 'ENOENT')
  expect((await runDelegate(coded.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })).isOpencodeMissing).toBe(true)

  const other = paneFake()
  other.child = () => unstartable('EACCES: permission denied')
  const denied = await runDelegate(other.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(denied.outcome).toBe('failed')
  expect(denied.isOpencodeMissing).toBeUndefined()
})

test('a non-zero exit or a signal fails', async () => {
  for (const [code, signal] of [[1, null], [null, 'SIGKILL']] as const) {
    const fake = paneFake()
    fake.child = () => streamed([`${json('B')}\n`, { stream: 'stderr', text: 'Error: model not found\n' }], code, signal)
    const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
    expect(result.outcome).toBe('failed')
    expect(result.reply).toBeUndefined()
    expect(result.isOpencodeMissing).toBeUndefined()
    expect(closesOf(fake).length).toBe(1)
  }
})

test('the spawn gets the policy and absolute paths', async () => {
  const fake = paneFake()
  expect((await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })).outcome).toBe('answered')
  const dir = dirOf(fake)
  expect(dir.startsWith('/home/me/.claude/attention-panel/runs/pick-db-')).toBe(true)
  expect(fake.runs[0]?.argv).toEqual(['mkdir', '-p', dir])
  expect(POLICY).toBe('{"policies":[{"action":"tool.use","resource":"*","effect":"deny"}]}')
  expect(fake.files[`${dir}/persona.md`]).toBe('# generalist\n\nPrefer the simple option.')
  expect(JSON.parse(fake.files[`${dir}/item.json`]!)).toEqual({
    title: 'Which database?',
    detail: 'For the cache.',
    answer_type: 'choice',
    options: ['A', 'B', 'C'],
  })
  expect(fake.spawns).toEqual([
    {
      argv: ['opencode', 'run', '--standalone', '-m', 'ollama/qwen', '--file', `${dir}/persona.md`, '--file', `${dir}/item.json`, INSTRUCTION],
      cwd: dir,
      // The default test persona's model is ollama/qwen, so its run config declares the provider.
      env: { OPENCODE_CONFIG_CONTENT: runConfig('ollama/qwen'), OPENCODE_DISABLE_PROJECT_CONFIG: '1' },
      input: '',
    },
  ])
})

test('runAgent hands back the output and uses the instruction it is given', async () => {
  const fake = paneFake(['{"x":1}\n'])
  const run = await runAgent(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300, instruction: 'HELLO' })
  expect(run.kind).toBe('done')
  if (run.kind === 'done') expect(run.output).toContain('{"x":1}')
  expect(fake.spawns[0]?.argv.at(-1)).toBe('HELLO')
})

test('the run config goes inline in the environment', async () => {
  const fake = paneFake()
  expect((await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })).outcome).toBe('answered')
  const env = fake.spawns[0]?.env
  expect(env?.OPENCODE_CONFIG_CONTENT).toBe(runConfig('ollama/qwen'))
  expect(env?.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1')
  expect(env).not.toHaveProperty('OPENCODE_CONFIG')
  expect(Object.keys(fake.files).filter(path => path.endsWith('opencode.json'))).toEqual([])
})

test('a run config file in the folder is refused', async () => {
  const fake = paneFake()
  const inner = fake.exec
  fake.exec = argv => {
    if (argv[0] === 'mkdir') fake.files[`${argv[argv.length - 1]}/opencode.json`] = '{}'

    return inner(argv)
  }
  const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(result.outcome).toBe('failed')
  expect(result.why).toBe('unexpected config file')
  expect(fake.spawns).toEqual([])
})

test('a quote in the home, id or model cannot break the pane command', async () => {
  const fake = paneFake([`${json('C')}\n`], "/Users/o'neil smith")
  const item = { ...CHOICE, id: "a'b c" }
  const result = await runDelegate(fake.engine, { item, persona: { ...PERSONA, model: "x'y" }, timeLimitSec: 300 })
  expect(result.reply).toEqual({ selected: ['C'] })
  const dir = dirOf(fake)
  const name = dir.slice(dir.lastIndexOf('/') + 1)
  expect(name.startsWith('a_b_c-')).toBe(true)
  expect(name).toMatch(/^[A-Za-z0-9_-]+$/)
  const command = splitOf(fake)!.argv[6]!
  expect(command).toBe(`tail -f ${quoteSh(`${dir}/progress.log`)}`)
  expect(command).toBe(`tail -f '/Users/o'\\''neil smith/.claude/attention-panel/runs/${name}/progress.log'`)
  // As sh reads it: two words, the path whole.
  expect(words(command)).toEqual(['tail', '-f', `${dir}/progress.log`])
  // The model goes to opencode as one argument, never through a shell.
  expect(fake.spawns[0]?.argv.slice(3, 5)).toEqual(['-m', "x'y"])
})

test('changed run files void the answer', async () => {
  for (const name of ['persona.md', 'item.json']) {
    const fake = paneFake()
    fake.child = () =>
      (async function* () {
        fake.files[`${dirOf(fake)}/${name}`] += ' '
        yield* streamed([`${json('B')}\n`])

        return { code: 0, signal: null }
      })()
    const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
    expect(result.outcome).toBe('invalid')
    expect(result.why).toBe('run files changed')
    expect(result.reply).toBeUndefined()
  }
  // A run file that cannot be read back counts as changed.
  const gone = paneFake()
  gone.child = () =>
    (async function* () {
      delete gone.files[`${dirOf(gone)}/item.json`]
      yield* streamed([`${json('B')}\n`])

      return { code: 0, signal: null }
    })()
  expect((await runDelegate(gone.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })).why).toBe('run files changed')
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
  const fake = paneFake([`chatter\n${json('escalate', 'Needs the owner.')}\n`])
  const result = await runDelegate(fake.engine, { item: CHOICE, persona: PERSONA, timeLimitSec: 300 })
  expect(result.outcome).toBe('escalated')
  expect(result.reasoning).toBe('Needs the owner.')
  expect(result.reply).toBeUndefined()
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
  expect(noMkdir.runs.some(r => r.argv[0] === 'cmux')).toBe(false)
  expect(noMkdir.spawns).toEqual([])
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

test('a model that starts with a dash is refused before anything runs', async () => {
  for (const model of ['--auto', '-x']) {
    const fake = paneFake()
    const result = await runDelegate(fake.engine, { item: CHOICE, persona: { ...PERSONA, model }, timeLimitSec: 300 })
    expect(result.outcome).toBe('failed')
    expect(result.why).toBe('bad model')
    expect(fake.runs).toEqual([])
    expect(fake.spawns).toEqual([])
  }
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
