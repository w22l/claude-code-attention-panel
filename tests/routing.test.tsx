import type { ProcessRunResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import type { ActionItem, DelegationView, LogEntry, Settings } from '../types'
import { fingerprint } from '../hooks/gate'
import { ADD, ATTENTION, PANE, START, list, saved, session } from './world'
import type { Entry, Tooling } from './world'

const tool = ($: unknown): Tooling => ($ as { tool: Tooling }).tool
type World = ReturnType<typeof session>

const NOW = Date.parse('2026-12-13T10:00:00Z')
const ROOT = '/proj'
const DB = { id: 'pick-db', kind: 'decision', title: 'Which database for the cache layer?', answer_type: 'choice', options: ['Postgres', 'Redis'] }
const told = (persona: string, id: string): string =>
  `The ${persona} delegate answered action item "${id}" in the attention panel. Read the item in .claude/action-items.json and act on that answer, then update the list.`

const ran = (stdout = '', exitCode = 0, stderr = ''): ProcessRunResult => ({
  exitCode,
  stdout,
  stderr,
  isStdoutTruncated: false,
  isStderrTruncated: false,
})
const json = (answer: unknown, reasoning = 'It is the team standard.') => `${JSON.stringify({ answer, reasoning })}\n`

// The delegation view as the mod last wrote it, seen on its way to the store of state.
const views = new WeakMap<object, DelegationView>()
const view = async ($: unknown): Promise<DelegationView> => views.get($ as object) ?? ({ reasons: {} } as unknown as DelegationView)
const logOf = (world: World): LogEntry[] => (world.store[`log:${ROOT}`] as LogEntry[] | undefined) ?? []
const settingsOf = (world: World): Settings => world.store[`settings:${ROOT}`] as Settings
const argvs = (calls: string[][], first: string): string[][] => calls.filter(argv => argv[0] === first)

// A world with delegation on. Commands go to `calls`; opencode answers with
// `reply` at once, unless `isPane`, when cmux opens a pane and each run's
// opencode writes nothing until the test finishes it by hand with `finish`.
function delegating($: unknown, on: Parameters<typeof session>[0], options: { initial?: string; settings?: Entry; isPane?: boolean; reply?: () => ProcessRunResult } = {}) {
  const world = session(on, options.initial ?? '[]', NOW)
  on('state.set', (_, e, next) => {
    // A shaped value travels as { shape, value }.
    const write = e as { plugin?: string; key?: string; value?: { value?: unknown } }
    if (write.plugin === 'attention-panel' && write.key === 'delegation') views.set($ as object, write.value?.value as DelegationView)

    return next(e)
  })
  world.store[`settings:${ROOT}`] = { mode: 'partial', ...options.settings }
  const calls: string[][] = []
  const dirs: string[] = []
  world.exec = argv => {
    calls.push(argv)
    if (argv[0] === 'mkdir') {
      dirs.push(argv[argv.length - 1] ?? '')

      return ran()
    }
    if (argv[0] === 'cmux' && argv[1] === 'new-split') return options.isPane ? ran('OK surface:7 workspace:1\n') : ran('', 1, 'no cmux')
    if (argv[0] === 'cmux' || argv[0] === 'rm') return ran()
    if (argv[0] === 'opencode') return (options.reply ?? (() => ran(json('Postgres'))))()

    return ran('', 1)
  }
  // Each held run, in the order they started: what releases its output.
  const held: Array<(output: string) => void> = []
  if (options.isPane) {
    world.spawn = async function* (request) {
      calls.push([...request.argv])
      const output = await new Promise<string>(resolve => held.push(resolve))
      yield { stream: 'stdout' as const, text: output }

      return { code: 0, signal: null }
    }
  }
  const finish = (index: number, output: string) => held[index]?.(output)

  return { world, calls, dirs, finish }
}

const add = async ($: unknown, world: World, item: Entry) => {
  await tool($).call({ tool: ADD, ...item })
  await world.clock.settle()
}

test('a routine item is answered by the delegate and Claude is told in fixed words', async ($, on) => {
  const { world, calls } = delegating($, on)
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)

  const item = saved(world)[0] ?? {}
  expect(item.response).toBe('answered')
  expect(item.selected).toEqual(['Postgres'])
  expect(item.answeredBy).toBe('delegate:generalist')
  expect(item.reasoning).toBe('It is the team standard.')
  expect(world.prompts.at(-1)).toBe(told('generalist', 'pick-db'))
  for (const word of ['database', 'cache', 'Postgres', 'Redis', 'standard']) expect(world.prompts.join('\n')).not.toContain(word)
  expect(argvs(calls, 'opencode').length).toBe(1)
  expect(logOf(world).map(entry => [entry.route, entry.outcome])).toEqual([
    ['delegate', undefined],
    ['delegate', 'answered'],
  ])
  const answered = logOf(world)[1]
  expect(answered?.persona).toBe('generalist')
  expect(answered?.answer).toEqual({ selected: ['Postgres'] })
  expect((await view($)).count).toBe(1)
  // The lock is held, and renewed by the five-second beat.
  expect(world.store[`lock:${ROOT}`]).toEqual({ session: 's1', at: world.clock.now() })
})

test('a floor item is held for the owner with the reason', async ($, on) => {
  const { world, calls } = delegating($, on)
  await $.session.start(START)
  await add($, world, { id: 'ship', kind: 'decision', title: 'Deploy the staging build now?', answer_type: 'confirm' })
  await world.clock.advance(5000)

  expect(argvs(calls, 'opencode').length).toBe(0)
  expect(argvs(calls, 'mkdir').length).toBe(0)
  expect(world.classified.length).toBe(0)
  expect((await view($)).reasons.ship).toBe('kept for you: publish')
  expect(logOf(world)).toEqual([expect.objectContaining({ id: 'ship', route: 'owner', reason: 'kept for you: publish' })])
  expect(saved(world)[0]?.response).toBeUndefined()
  expect(world.prompts.length).toBe(0)
})

test('items open when delegation starts stay with the owner', async ($, on) => {
  const open = { id: 'old', kind: 'decision', title: 'Which name for the helper?', answer: { type: 'choice', options: ['a', 'b'] } }
  const { world, calls } = delegating($, on, { initial: list(open) })
  await $.session.start(START)
  await world.clock.advance(15000)

  expect(settingsOf(world).backlog).toEqual(['old'])
  expect(world.classified.length).toBe(0)
  expect(argvs(calls, 'opencode').length).toBe(0)
  expect(saved(world)[0]?.response).toBeUndefined()
  // A new item is still delegated.
  await add($, world, DB)
  await world.clock.advance(5000)
  expect(saved(world)[1]?.answeredBy).toBe('delegate:generalist')
  expect(saved(world)[0]?.response).toBeUndefined()
})

test('the owner answering first wins over a late delegate', async ($, on) => {
  const { world, calls, finish } = delegating($, on, { isPane: true })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  expect(argvs(calls, 'cmux').filter(argv => argv[1] === 'new-split').length).toBe(1)
  expect((await view($)).running).toBe('pick-db')

  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'pick:pick-db:1' })
  expect(saved(world)[0]?.selected).toEqual(['Redis'])
  const prompts = world.prompts.length

  finish(0, json('Postgres'))
  await world.clock.advance(2000)
  const item = saved(world)[0] ?? {}
  expect(item.selected).toEqual(['Redis'])
  expect(item.answeredBy).toBeUndefined()
  expect(item.reasoning).toBeUndefined()
  expect(world.prompts.length).toBe(prompts)
  expect(logOf(world).at(-1)).toMatchObject({ id: 'pick-db', route: 'delegate', outcome: 'invalid', why: 'question changed' })
  expect((await view($)).count).toBe(0)
  expect((await view($)).running).toBeUndefined()
  await ui.unmount()
})

test('an edited item is judged again and a stale run is refused', async ($, on) => {
  const { world, calls, finish } = delegating($, on, { isPane: true })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  const splits = () => argvs(calls, 'cmux').filter(argv => argv[1] === 'new-split').length
  expect(splits()).toBe(1)

  // Claude rewrites the question while the delegate is answering the old one.
  await add($, world, { ...DB, title: 'Which database for the session store?' })
  await world.clock.advance(5000)
  expect(world.classified.length).toBe(2)
  expect(splits()).toBe(1)

  finish(0, json('Postgres'))
  await world.clock.advance(2000)
  expect(saved(world)[0]?.response).toBeUndefined()
  expect(logOf(world).find(entry => entry.outcome === 'invalid')).toMatchObject({ why: 'question changed' })

  // The new wording gets a run of its own, and that answer is taken.
  await world.clock.advance(5000)
  expect(splits()).toBe(2)
  finish(1, json('Redis'))
  await world.clock.advance(2000)
  expect(saved(world)[0]?.selected).toEqual(['Redis'])
  expect(saved(world)[0]?.title).toBe('Which database for the session store?')
  expect(world.prompts).toEqual([told('generalist', 'pick-db')])
})

test('escalate hands the item to the owner for good', async ($, on) => {
  const { world, calls } = delegating($, on, { reply: () => ran(json('escalate', 'Not enough facts.')) })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)

  expect(saved(world)[0]?.response).toBeUndefined()
  expect(settingsOf(world).ownerOnly).toEqual(['pick-db'])
  expect((await view($)).reasons['pick-db']).toBe('kept for you: delegate escalated')
  expect(logOf(world).at(-1)).toMatchObject({ outcome: 'escalated', reasoning: 'Not enough facts.' })

  // Reworded later, it is not routed again.
  await add($, world, { ...DB, title: 'Which database for the cache tier?' })
  await world.clock.advance(10000)
  expect(world.classified.length).toBe(1)
  expect(argvs(calls, 'opencode').length).toBe(1)
  expect(world.prompts.length).toBe(0)
})

test('the twenty-first answer waits for the owner', async ($, on) => {
  const { world, calls } = delegating($, on, { settings: { budget: 20 } })
  await $.session.start(START)
  for (let n = 1; n <= 21; n++) {
    await add($, world, { ...DB, id: `q${n}` })
    await world.clock.advance(1000)
  }
  await world.clock.advance(5000)

  const items = saved(world)
  expect(items.filter(item => item.answeredBy === 'delegate:generalist').length).toBe(20)
  expect(items[20]?.response).toBeUndefined()
  expect(argvs(calls, 'opencode').length).toBe(20)
  const state = await view($)
  expect(state.count).toBe(20)
  expect(state.budget).toBe(20)
  expect(state.pausedBy).toBe('budget')
  expect(state.reasons.q21).toBe('kept for you: delegation paused')
  expect(logOf(world).at(-1)).toMatchObject({ id: 'q21', route: 'owner', reason: 'kept for you: delegation paused' })
})

test('three failures in a row pause delegation', async ($, on) => {
  const { world, calls } = delegating($, on, { reply: () => ran('', 1, 'model crashed') })
  await $.session.start(START)
  for (let n = 1; n <= 4; n++) {
    await add($, world, { ...DB, id: `q${n}` })
    await world.clock.advance(1000)
  }

  expect(argvs(calls, 'opencode').length).toBe(3)
  const state = await view($)
  expect(state.pausedBy).toBe('failures')
  expect(state.reasons.q1).toBe('kept for you: delegate failed')
  expect(state.reasons.q4).toBe('kept for you: delegation paused')
  expect(saved(world).every(item => item.response === undefined)).toBe(true)
  expect(settingsOf(world).mode).toBe('partial')
})

test('a missing opencode turns delegation off', async ($, on) => {
  const { world, calls } = delegating($, on, {
    reply: () => {
      throw new Error('spawn opencode ENOENT')
    },
  })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)

  expect((await view($)).pausedBy).toBe('no-opencode')
  expect((await view($)).reasons['pick-db']).toBe('kept for you: delegate failed')
  expect(settingsOf(world).mode).toBe('off')
  expect(saved(world)[0]?.response).toBeUndefined()

  await add($, world, { ...DB, id: 'next' })
  await world.clock.advance(5000)
  expect(argvs(calls, 'opencode').length).toBe(1)
  expect(world.classified.length).toBe(1)
})

test('a second session on the project does not delegate', async ($, on) => {
  const { world, calls } = delegating($, on)
  world.store[`lock:${ROOT}`] = { session: 's2', at: NOW }
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)

  expect((await view($)).isElsewhere).toBe(true)
  expect(world.classified.length).toBe(0)
  expect(argvs(calls, 'opencode').length).toBe(0)
  expect(argvs(calls, 'mkdir').length).toBe(0)
  expect(world.store[`lock:${ROOT}`]).toEqual({ session: 's2', at: NOW })
  expect(saved(world)[0]?.response).toBeUndefined()
})

test('delegate answers are told even with tellClaude off', { options: { tellClaude: false } }, async ($, on) => {
  const { world } = delegating($, on)
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)

  expect(saved(world)[0]?.answeredBy).toBe('delegate:generalist')
  expect(world.prompts).toEqual([told('generalist', 'pick-db')])
})

test('only one delegate runs at a time', async ($, on) => {
  const { world, calls, finish } = delegating($, on, { isPane: true })
  await $.session.start(START)
  await add($, world, DB)
  await add($, world, { ...DB, id: 'pick-queue', title: 'Which queue library for the jobs?' })
  await world.clock.advance(5000)
  const splits = () => argvs(calls, 'cmux').filter(argv => argv[1] === 'new-split').length
  expect(splits()).toBe(1)
  expect((await view($)).running).toBe('pick-db')
  await world.clock.advance(10000)
  expect(splits()).toBe(1)

  finish(0, json('Postgres'))
  await world.clock.advance(2000)
  expect(saved(world)[0]?.answeredBy).toBe('delegate:generalist')
  expect(splits()).toBe(2)
  expect((await view($)).running).toBe('pick-queue')

  finish(1, json('Redis'))
  await world.clock.advance(2000)
  expect(saved(world)[1]?.selected).toEqual(['Redis'])
  expect(world.prompts).toEqual([told('generalist', 'pick-db'), told('generalist', 'pick-queue')])
})

test('the time limit stops the delegate the panel started', async ($, on) => {
  const { world, calls } = delegating($, on, { isPane: true, settings: { timeLimitSec: 60 } })
  const seen: string[] = []
  // opencode says one thing, then nothing more until it is killed.
  world.spawn = async function* (request, signal) {
    calls.push([...request.argv])
    try {
      yield { stream: 'stdout' as const, text: 'Thinking...\n' }
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()))
      seen.push('killed')
    } finally {
      seen.push('ended')
    }

    return { code: null, signal: 'SIGTERM' }
  }
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  expect((await view($)).running).toBe('pick-db')
  expect(seen).toEqual([])

  await world.clock.advance(60_000)
  expect(seen).toEqual(['killed', 'ended'])
  expect(logOf(world).at(-1)).toMatchObject({ id: 'pick-db', outcome: 'timeout' })
  expect(saved(world)[0]?.response).toBeUndefined()
  expect(argvs(calls, 'cmux').filter(argv => argv[1] === 'close-surface')).toEqual([['cmux', 'close-surface', '--surface', 'surface:7', '--force']])
  expect((await view($)).running).toBeUndefined()
})

test('a step only the owner can take is never delegated', async ($, on) => {
  const { world, calls } = delegating($, on)
  await $.session.start(START)
  await add($, world, { id: 'login', kind: 'blocked', title: 'Log in to the staging dashboard' })
  await add($, world, { id: 'read', kind: 'review', title: 'Read the new onboarding page' })
  await world.clock.advance(5000)

  expect(world.classified.length).toBe(0)
  expect(argvs(calls, 'opencode').length).toBe(0)
  const state = await view($)
  expect(state.reasons.login).toBe('kept for you: needs you to act')
  expect(state.reasons.read).toBe('kept for you: needs you to act')
  expect(saved(world).every(item => item.done === false && item.response === undefined)).toBe(true)
})

test('a persona that is gone falls back to the generalist, and the log says so', async ($, on) => {
  const { world } = delegating($, on, { settings: { persona: 'retired' } })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)

  expect(saved(world)[0]?.answeredBy).toBe('delegate:generalist')
  expect(world.prompts).toEqual([told('generalist', 'pick-db')])
  expect(logOf(world).at(-1)).toMatchObject({ persona: 'generalist', reason: 'persona retired not found; generalist used' })
})

test('with delegation off nothing is judged or run', async ($, on) => {
  const { world, calls } = delegating($, on, { settings: { mode: 'off' } })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(10000)

  expect(world.classified.length).toBe(0)
  expect(argvs(calls, 'opencode').length).toBe(0)
  expect(world.store[`lock:${ROOT}`]).toBeUndefined()
  expect(logOf(world)).toEqual([])
})

test('if the backlog cannot be saved at the start, nothing open then is ever delegated', async ($, on) => {
  const open = { id: 'old', kind: 'decision', title: 'Which name for the helper?', answer: { type: 'choice', options: ['a', 'b'] } }
  const { world, calls } = delegating($, on, { initial: list(open) })
  // The store refuses the first write of the settings, then works again.
  let isRefusing = true
  world.store = new Proxy(world.store, {
    set(target, key, value) {
      if (isRefusing && key === `settings:${ROOT}`) {
        isRefusing = false
        throw new Error('store unavailable')
      }
      target[key as string] = value

      return true
    },
  })
  await $.session.start(START)
  await world.clock.advance(15000)

  expect(settingsOf(world).backlog).toEqual(['old'])
  expect(world.classified.length).toBe(0)
  expect(argvs(calls, 'opencode').length).toBe(0)
  expect(saved(world)[0]?.response).toBeUndefined()
})

test('a list that cannot be read at the start holds routing back until it can', async ($, on) => {
  const open = { id: 'old', kind: 'decision', title: 'Which name for the helper?', answer: { type: 'choice', options: ['a', 'b'] } }
  const { world, calls } = delegating($, on, { initial: '[{"id": "old", ' })
  await $.session.start(START)
  await world.clock.advance(5000)
  world.text = list(open)
  await world.clock.advance(10000)

  expect(settingsOf(world).backlog).toEqual(['old'])
  expect(world.classified.length).toBe(0)
  expect(argvs(calls, 'opencode').length).toBe(0)
})

test('an escalation saved while the owner turns delegation off keeps both', async ($, on) => {
  const { world, finish } = delegating($, on, { isPane: true })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  expect((await view($)).running).toBe('pick-db')

  // The escalation's read of the settings answers slowly; the owner turns delegation off meanwhile.
  let release: () => void = () => undefined
  world.settingsHold = new Promise<void>(resolve => (release = resolve))
  finish(0, json('escalate', 'Not enough facts.'))
  await world.clock.settle()
  const said = $.command.run({ ...ATTENTION, args: 'mode off' })
  await world.clock.settle()
  release()
  expect((await said).text).toBe('Delegation is now off.')
  await world.clock.settle()

  expect(settingsOf(world).mode).toBe('off')
  expect(settingsOf(world).ownerOnly).toEqual(['pick-db'])
})

test('the log keeps at most 500 characters of a typed answer and 600 of reasoning', async ($, on) => {
  const typed = 'n'.repeat(1500)
  const { world } = delegating($, on, { reply: () => ran(json(typed, 'r'.repeat(600))) })
  await $.session.start(START)
  await add($, world, { id: 'words', kind: 'decision', title: 'What should the helper be called?', answer_type: 'text' })
  await world.clock.advance(5000)

  expect(saved(world)[0]?.note).toBe(typed)
  const entry = logOf(world).at(-1)
  expect(entry?.outcome).toBe('answered')
  expect(entry?.answer).toEqual({ note: 'n'.repeat(500) })
  expect(entry?.reasoning?.length).toBe(600)
})

test('at the start, the log, verdicts and lock of a project untouched for 30 days go', async ($, on) => {
  const { world } = delegating($, on)
  const old = NOW - 31 * 24 * 60 * 60 * 1000
  world.store['lock:/gone'] = { session: 's9', at: old }
  world.store['log:/gone'] = [{ at: new Date(old).toISOString(), id: 'a', title: 't', route: 'owner' }]
  world.store['verdicts:/gone'] = {}
  world.store['settings:/gone'] = { mode: 'full' }
  await $.session.start(START)
  await world.clock.advance(5000)

  expect(Object.keys(world.store).filter(k => k.endsWith(':/gone'))).toEqual(['settings:/gone'])
})

test('a list that is missing for a while prunes no verdict', async ($, on) => {
  const { world } = delegating($, on)
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  expect(saved(world)[0]?.answeredBy).toBe('delegate:generalist')
  const verdicts = () => Object.keys((world.store[`verdicts:${ROOT}`] as object | undefined) ?? {})
  expect(verdicts()).toEqual(['pick-db'])

  const text = world.text
  world.text = undefined
  await world.clock.advance(10000)
  expect(verdicts()).toEqual(['pick-db'])
  world.text = '[{"id": "pick-db", '
  await world.clock.advance(10000)
  expect(verdicts()).toEqual(['pick-db'])

  // Back, and taken back by the owner: it is not judged again.
  world.text = text
  await world.clock.advance(5000)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'change:pick-db' })
  await world.clock.advance(10000)
  expect(world.classified.length).toBe(1)
  expect(saved(world)[0]?.response).toBeUndefined()
  await ui.unmount()
})

test('a second start of the session starts the counts again and keeps one timer', async ($, on) => {
  const { world } = delegating($, on, { reply: () => ran('', 1, 'model crashed') })
  await $.session.start(START)
  await add($, world, { id: 'ship', kind: 'decision', title: 'Deploy the staging build now?', answer_type: 'confirm' })
  for (let n = 1; n <= 3; n++) {
    await add($, world, { ...DB, id: `q${n}` })
    await world.clock.advance(1000)
  }
  expect((await view($)).pausedBy).toBe('failures')
  expect((await view($)).reasons.ship).toBe('kept for you: publish')

  await $.session.start(START)
  await world.clock.advance(5000)
  const state = await view($)
  expect(state.pausedBy).toBeUndefined()
  expect(state.count).toBe(0)
  expect(state.reasons).toEqual({})

  // One read of the list per five seconds, not one per start.
  world.reads = 0
  await world.clock.advance(5000)
  expect(world.reads).toBe(1)
})

test('a category reserved while a delegate runs keeps its answer off the item', async ($, on) => {
  const { world, finish } = delegating($, on, { isPane: true, settings: { extraReserved: ['permission', 'security'] } })
  await $.session.start(START)
  await add($, world, DB)
  await add($, world, { ...DB, id: 'pick-queue', title: 'Which queue library for the jobs?' })
  await world.clock.advance(5000)
  expect((await view($)).running).toBe('pick-db')

  // The same set in another order is no change; one category more is.
  world.store[`settings:${ROOT}`] = { ...settingsOf(world), extraReserved: ['security', 'permission'] }
  finish(0, json('Postgres'))
  await world.clock.advance(2000)
  expect(saved(world)[0]?.answeredBy).toBe('delegate:generalist')
  expect((await view($)).running).toBe('pick-queue')

  world.store[`settings:${ROOT}`] = { ...settingsOf(world), extraReserved: ['security', 'permission', 'publish'] }
  finish(1, json('Redis'))
  await world.clock.advance(2000)
  expect(saved(world)[1]?.response).toBeUndefined()
  expect((await view($)).reasons['pick-queue']).toBe('kept for you: delegation settings changed')
})

type Drawn = { text?: string; props?: { dimColor?: unknown } }
const dimOf = async (ui: { findAll: (q: { type: 'Text'; text: string }) => Promise<unknown[]> }, text: string) =>
  ((await ui.findAll({ type: 'Text', text })) as Drawn[]).find(one => one.text === text)?.props?.dimColor

test('the item a delegate is answering says so', async ($, on) => {
  const { world, finish } = delegating($, on, { isPane: true })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  const ui = await $.ui.mount(PANE)

  expect(await dimOf(ui, 'delegate answering…')).toBe(true)
  finish(0, json('Postgres'))
  await world.clock.advance(2000)
  expect(await ui.find({ type: 'Text', text: 'delegate answering…' })).toBeUndefined()
  await ui.unmount()
})

test('an escalated item shows the reasoning of the delegate under the reason', async ($, on) => {
  const { world } = delegating($, on, { reply: () => ran(json('escalate', 'Not enough facts to pick a database.')) })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  const ui = await $.ui.mount(PANE)

  expect(await dimOf(ui, 'kept for you: delegate escalated')).toBe(true)
  expect(await dimOf(ui, 'Not enough facts to pick a database.')).toBe(true)
  await ui.unmount()
})

// Gemini review fixes.

test('G5: a second start whose list cannot be read judges nothing open then', async ($, on) => {
  const { world, calls } = delegating($, on)
  await $.session.start(START)
  await world.clock.settle()
  // Raised while delegation was off, so open, unjudged, at the second start.
  world.store[`settings:${ROOT}`] = { ...settingsOf(world), mode: 'off' }
  await add($, world, DB)
  world.store[`settings:${ROOT}`] = { ...settingsOf(world), mode: 'partial' }
  world.readFailure = 'EIO: i/o error'
  await $.session.start(START)
  await world.clock.settle()
  world.readFailure = undefined
  await world.clock.advance(10000)

  expect(saved(world)[0]?.response).toBeUndefined()
  expect(argvs(calls, 'opencode').length).toBe(0)
  expect(world.classified.length).toBe(0)
  expect(settingsOf(world).backlog).toEqual(['pick-db'])
})

test('G9: a budget raised while a delegate runs is the one its answer is counted against', async ($, on) => {
  const { world, finish } = delegating($, on, { isPane: true, settings: { budget: 1 } })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  expect((await view($)).running).toBe('pick-db')

  world.store[`settings:${ROOT}`] = { ...settingsOf(world), budget: 5 }
  finish(0, json('Postgres'))
  await world.clock.advance(2000)
  expect(saved(world)[0]?.answeredBy).toBe('delegate:generalist')
  expect((await view($)).pausedBy).toBeUndefined()

  await add($, world, { ...DB, id: 'pick-queue', title: 'Which queue library for the jobs?' })
  await world.clock.advance(5000)
  expect((await view($)).running).toBe('pick-queue')
})

test('G10: a run that throws is counted and logged as failed', async ($, on) => {
  const { world, calls } = delegating($, on)
  world.store = new Proxy(world.store, {
    get(target, key) {
      if (key === 'personas') throw new Error('store unavailable')

      return target[key as string]
    },
  })
  await $.session.start(START)
  for (let n = 1; n <= 4; n++) {
    await add($, world, { ...DB, id: `q${n}` })
    await world.clock.advance(1000)
  }

  expect(argvs(calls, 'opencode').length).toBe(0)
  const state = await view($)
  expect(state.reasons.q1).toBe('kept for you: delegate failed')
  // The engine names a hook that throws in its own words.
  const failed = logOf(world).find(entry => entry.id === 'q1' && entry.outcome !== undefined)
  expect(failed).toMatchObject({ route: 'delegate', outcome: 'failed' })
  expect(failed?.why).toBeTruthy()
  expect(state.pausedBy).toBe('failures')
  expect(state.reasons.q4).toBe('kept for you: delegation paused')
})

test('G7: an escalation of wording since changed does not make the item the owner\'s', async ($, on) => {
  const { world, calls, finish } = delegating($, on, { isPane: true })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  const splits = () => argvs(calls, 'cmux').filter(argv => argv[1] === 'new-split').length
  expect(splits()).toBe(1)

  await add($, world, { ...DB, title: 'Which database for the session store?' })
  await world.clock.advance(5000)
  finish(0, json('escalate', 'Not enough facts.'))
  await world.clock.advance(2000)
  expect(settingsOf(world).ownerOnly).toEqual([])
  expect((await view($)).escalations).toBeUndefined()

  // The new wording gets a run of its own.
  await world.clock.advance(5000)
  expect(splits()).toBe(2)
  finish(1, json('Redis'))
  await world.clock.advance(2000)
  expect(saved(world)[0]?.selected).toEqual(['Redis'])
})

test('G1: a delegate verdict left pending by another session is routed when the lock is taken over', async ($, on) => {
  const { world } = delegating($, on)
  world.store[`lock:${ROOT}`] = { session: 's2', at: NOW }
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  expect(world.classified.length).toBe(0)

  // s2 judged the item for the delegate, then went away before its run ended.
  const filed = saved(world)[0] as unknown as ActionItem
  const verdict = { route: 'delegate', reason: 'routine', hits: [], label: 'routine' }
  world.store[`verdicts:${ROOT}`] = { 'pick-db': { fp: fingerprint(filed), verdict, isPending: true } }
  await world.clock.advance(35000)

  expect((await view($)).isElsewhere).toBeUndefined()
  expect(saved(world)[0]?.answeredBy).toBe('delegate:generalist')
  // Once answered, the verdict is no longer pending: Change does not route it again.
  expect((world.store[`verdicts:${ROOT}`] as Record<string, { isPending?: boolean }>)['pick-db']?.isPending).toBeUndefined()
})

test('G1: an error later in a pass does not strand the items queued before it', async ($, on) => {
  const { world } = delegating($, on)
  await $.session.start(START)
  await world.clock.settle()
  // The store refuses every write of a verdict for the second item.
  world.store = new Proxy(world.store, {
    set(target, key, value) {
      if (key === `verdicts:${ROOT}` && typeof value === 'object' && value !== null && 'q2' in value) throw new Error('store unavailable')
      target[key as string] = value

      return true
    },
  })
  const item = (id: string, title: string) => ({ id, kind: 'decision', title, answer: { type: 'choice', options: ['Postgres', 'Redis'] } })
  world.text = list(item('q1', 'Which database for the cache layer?'), item('q2', 'Which database for the session store?'))
  await world.clock.advance(10000)

  expect(saved(world)[0]?.answeredBy).toBe('delegate:generalist')
  expect(saved(world)[1]?.response).toBeUndefined()
})

test('G1: an item the owner answered after its run was lost is not routed again on Change', async ($, on) => {
  const { world } = delegating($, on)
  world.store[`lock:${ROOT}`] = { session: 's2', at: NOW }
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  const filed = saved(world)[0] as unknown as ActionItem
  const verdict = { route: 'delegate', reason: 'routine', hits: [], label: 'routine' }
  world.store[`verdicts:${ROOT}`] = { 'pick-db': { fp: fingerprint(filed), verdict, isPending: true } }
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'pick:pick-db:1' })
  await world.clock.advance(35000)
  expect((world.store[`verdicts:${ROOT}`] as Record<string, { isPending?: boolean }>)['pick-db']?.isPending).toBeUndefined()

  await ui.press({ key: 'change:pick-db' })
  await world.clock.advance(10000)
  expect(world.classified.length).toBe(0)
  expect(saved(world)[0]?.response).toBeUndefined()
  await ui.unmount()
})

test('G1: a job a session cannot run because another took the lock stays routable', async ($, on) => {
  const { world, finish } = delegating($, on, { isPane: true })
  await $.session.start(START)
  await add($, world, DB)
  await add($, world, { ...DB, id: 'pick-queue', title: 'Which queue library for the jobs?' })
  await world.clock.advance(5000)
  expect((await view($)).running).toBe('pick-db')

  // Another session takes the lock while pick-queue waits.
  world.store[`lock:${ROOT}`] = { session: 's2', at: world.clock.now() }
  await world.clock.advance(5000)
  finish(0, json('Postgres'))
  await world.clock.advance(2000)
  expect((await view($)).reasons['pick-queue']).toBe('kept for you: delegation runs in another session')
  expect((world.store[`verdicts:${ROOT}`] as Record<string, { isPending?: boolean }>)['pick-queue']?.isPending).toBe(true)
  // Round 2, M4: the log says the run stopped because the lock moved, not that the item went to the owner.
  const stopped = logOf(world).filter(entry => entry.id === 'pick-queue').at(-1)
  expect(stopped).toMatchObject({ route: 'delegate', outcome: 'stopped', why: 'lock moved' })

  // That session goes away: this one takes the lock back and routes the item.
  await world.clock.advance(35000)
  finish(1, json('Redis'))
  await world.clock.advance(2000)
  expect(saved(world)[1]?.selected).toEqual(['Redis'])
})

// Round 2.

test('C1: a run that ends while the pass waits on the classifier is not run again', async ($, on) => {
  const { world, calls, finish } = delegating($, on, { isPane: true })
  let release: () => void = () => undefined
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  const splits = () => argvs(calls, 'cmux').filter(argv => argv[1] === 'new-split').length
  expect((await view($)).running).toBe('pick-db')

  // A new item ahead of it in the list: the pass waits on its classifier while the run ends.
  world.classifyHold = new Promise<void>(resolve => (release = resolve))
  const fresh = { id: 'name', kind: 'decision', title: 'Which name for the helper?', answer: { type: 'choice', options: ['a', 'b'] } }
  world.text = list(fresh, ...saved(world))
  await world.clock.advance(5000)
  finish(0, json('escalate', 'Not enough facts.'))
  await world.clock.advance(2000)
  release()
  await world.clock.advance(10000)

  // One run for pick-db, one for the new item: pick-db is not run again.
  expect(splits()).toBe(2)
  expect((await view($)).reasons['pick-db']).toBe('kept for you: delegate escalated')
  expect((await view($)).escalations?.['pick-db']).toBe('Not enough facts.')
  const stored = (world.store[`verdicts:${ROOT}`] as Record<string, { verdict: { route: string; reason: string } }>)['pick-db']
  expect(stored?.verdict).toMatchObject({ route: 'owner', reason: 'kept for you: delegate escalated' })
})

test('I2: an item pending under a session still alive is not run again here, until that session goes quiet', async ($, on) => {
  const { world, calls } = delegating($, on)
  world.store[`lock:${ROOT}`] = { session: 's2', at: NOW }
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  expect(world.classified.length).toBe(0)

  // s2 judged it and is running it; its lock has just moved to this session.
  const filed = saved(world)[0] as unknown as ActionItem
  const verdict = { route: 'delegate', reason: 'routine', hits: [], label: 'routine' }
  world.store[`verdicts:${ROOT}`] = { 'pick-db': { fp: fingerprint(filed), verdict, isPending: true, holder: 's2', at: world.clock.now() } }
  delete world.store[`lock:${ROOT}`]
  await world.clock.advance(10000)
  expect(world.classified.length).toBe(0)
  expect(argvs(calls, 'opencode').length).toBe(0)

  // s2 stops renewing its claim: past 30 s the item is routed here.
  await world.clock.advance(30000)
  expect(saved(world)[0]?.answeredBy).toBe('delegate:generalist')
  expect(argvs(calls, 'opencode').length).toBe(1)
})

test('I2: a job stopped because the lock moved does not drop the hold of the session that took the item', async ($, on) => {
  const { world, finish } = delegating($, on, { isPane: true })
  await $.session.start(START)
  await add($, world, DB)
  await add($, world, { ...DB, id: 'pick-queue', title: 'Which queue library for the jobs?' })
  await world.clock.advance(5000)
  expect((await view($)).running).toBe('pick-db')

  // s2 takes the lock and judges pick-queue again for itself.
  type Stored = Record<string, { holder?: string; at?: number }>
  const verdicts = world.store[`verdicts:${ROOT}`] as Stored
  world.store[`verdicts:${ROOT}`] = { ...verdicts, 'pick-queue': { ...verdicts['pick-queue'], holder: 's2', at: world.clock.now() } }
  world.store[`lock:${ROOT}`] = { session: 's2', at: world.clock.now() }
  await world.clock.advance(5000)
  finish(0, json('Postgres'))
  await world.clock.advance(2000)

  expect((world.store[`verdicts:${ROOT}`] as Stored)['pick-queue']?.holder).toBe('s2')
})
