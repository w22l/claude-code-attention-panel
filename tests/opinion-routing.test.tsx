import type { ProcessRunResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import type { ActionItem, DelegationView, LogEntry, Opinion, Settings } from '../types'
import { INSTRUCTION, runAgent, runOpinion } from '../hooks/delegate'
import { fingerprint } from '../hooks/gate'
import { markOverturned } from '../hooks/log'
import { formatOf } from '../hooks/format'
import { OPINION_INSTRUCTION, hash, loadOpinions } from '../hooks/opinion'
import { DEFAULT_MODEL, STARTERS } from '../hooks/personas'
import { fakeEngine, ran as fakeRan, streamed } from './fake-engine'
import { ADD, FILE, PANE, RESOLVE, START, list, saved, session } from './world'
import type { Entry, Tooling } from './world'

const tool = ($: unknown): Tooling => ($ as { tool: Tooling }).tool
type World = ReturnType<typeof session>

const NOW = Date.parse('2026-12-13T10:00:00Z')
const ROOT = '/proj'
const LIMIT = 30
const DB = { id: 'pick-db', kind: 'decision', title: 'Which database for the cache layer?', answer: { type: 'choice', options: ['Postgres', 'Redis'] } }
// The same item as Claude raises it through the tool.
const DB_RAISED = { id: DB.id, kind: DB.kind, title: DB.title, answer_type: 'choice', options: ['Postgres', 'Redis'] }
const asked = (id: string, title = `Which name for ${id}?`): Entry => ({ id, kind: 'decision', title, answer: { type: 'choice', options: ['a', 'b'] } })

const ran = (stdout = '', exitCode = 0, stderr = ''): ProcessRunResult => ({ exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false })
const leaning = (lean = 'Postgres', reasons = 'It is the team standard.') => `${JSON.stringify({ leaning: lean, reasons })}\n`
const answerJson = (answer: unknown) => `${JSON.stringify({ answer, reasoning: 'It is the team standard.' })}\n`

const views = new WeakMap<object, DelegationView>()
const view = async ($: unknown): Promise<DelegationView> => views.get($ as object) ?? ({ reasons: {} } as unknown as DelegationView)
const logOf = (world: World): LogEntry[] => (world.store[`log:${ROOT}`] as LogEntry[] | undefined) ?? []
const opinionsOf = (world: World): Record<string, Opinion> => (world.store[`opinions:${ROOT}`] as Record<string, Opinion> | undefined) ?? {}
const settingsOf = (world: World): Settings => world.store[`settings:${ROOT}`] as Settings

type Ending = { output?: string; code?: number }

// A world where every opencode run is held until the test ends it with `finish`
// (by default; `isAuto` answers each at once, as its instruction asks). Every spawn's argv is kept in `spawns`.
function opinions($: unknown, on: Parameters<typeof session>[0], options: { initial?: string; settings?: Entry; isAuto?: boolean } = {}) {
  const initial = options.initial ?? '[]'
  const world = session(on, initial, NOW)
  // Armed, the next write of the delegation view waits until `releaseWrite`.
  let isWriteArmed = false
  let releaseWrite: (() => void) | undefined
  on('state.set', async (_, e, next) => {
    const write = e as { plugin?: string; key?: string; value?: { value?: unknown } }
    const isView = write.plugin === 'attention-panel' && write.key === 'delegation'
    if (isView && isWriteArmed) {
      isWriteArmed = false
      await new Promise<void>(resolve => {
        releaseWrite = resolve
      })
    }
    const out = await next(e)
    // Kept only once it landed: a write that another one beat (its version missed) is not the view.
    const landed = (out as { value?: { isSet?: boolean } } | undefined)?.value?.isSet !== false
    if (isView && landed) views.set($ as object, write.value?.value as DelegationView)

    return out
  })
  world.store[`settings:${ROOT}`] = { mode: 'off', timeLimitSec: LIMIT, ...options.settings }
  world.exec = argv => {
    if (argv[0] === 'mkdir' || argv[0] === 'rm' || argv[0] === 'tee') return ran()
    if (argv[0] === 'cmux') return ran('', 1, 'no cmux')

    return ran('', 1)
  }
  const spawns: string[][] = []
  const held: Array<(ending: Ending) => void> = []
  world.spawn = async function* (request, signal) {
    spawns.push([...request.argv])
    let ending: Ending | undefined
    if (options.isAuto) ending = { output: request.argv.at(-1) === OPINION_INSTRUCTION ? leaning() : answerJson('Postgres') }
    else {
      ending = await new Promise<Ending | undefined>(resolve => {
        held.push(resolve)
        signal.addEventListener('abort', () => resolve(undefined))
      })
    }
    if (ending === undefined) return { code: null, signal: 'SIGTERM' }
    if (ending.output) yield { stream: 'stdout' as const, text: ending.output }

    return { code: ending.code ?? 0, signal: null }
  }
  const finish = async (index: number, ending: Ending = { output: leaning() }) => {
    held[index]?.(ending)
    await world.clock.advance(100)
  }

  const holdWrite = {
    arm: () => {
      isWriteArmed = true
    },
    isHeld: () => releaseWrite !== undefined,
    release: () => releaseWrite?.(),
  }

  return { world, spawns, finish, initial, holdWrite }
}

const add = async ($: unknown, world: World, item: Entry) => {
  await tool($).call({ tool: ADD, ...item })
  await world.clock.settle()
}

// Which item a spawn was for, from the run folder in its argv.
const itemOf = (argv: string[]): string => /runs\/(.+)-\d+\/item\.json$/.exec(argv.find(a => a.endsWith('/item.json')) ?? '')?.[1] ?? ''
// What the pane reads an item as (register.tsx's shownOf), for a comment stored by hand.
const shownOf = (item: ActionItem): string => JSON.stringify([item.kind, item.title, item.detail, item.path, item.recommendation, formatOf(item)])
const storedFor = (item: Entry, extra: Partial<Opinion> = {}): Opinion => ({
  fp: hash(fingerprint(item as ActionItem)),
  seen: hash(shownOf(item as ActionItem)),
  persona: 'generalist',
  leaning: 'Option a',
  reasons: 'It is simpler.',
  at: new Date(NOW - 60_000).toISOString(),
  ...extra,
})
const kindOf = (argv: string[]): string => (argv.at(-1) === OPINION_INSTRUCTION ? 'opinion' : argv.at(-1) === INSTRUCTION ? 'delegate' : 'other')

test('pressing the button runs opencode with the opinion instruction and shows the comment', async ($, on) => {
  const { world, spawns, initial } = opinions($, on, { initial: list(DB), isAuto: true })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  const writes = world.writes.length
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(1000)

  expect(spawns.length).toBe(1)
  expect(spawns[0]?.at(-1)).toBe(OPINION_INSTRUCTION)
  expect(spawns[0]?.slice(0, 5)).toEqual(['opencode', 'run', '--standalone', '-m', DEFAULT_MODEL])
  const stored = opinionsOf(world)['pick-db']
  expect(stored).toMatchObject({ persona: 'generalist', leaning: 'Postgres', reasons: 'It is the team standard.', fp: hash(fingerprint(DB as ActionItem)) })
  expect(stored?.seen).toBe(hash(shownOf(DB as ActionItem)))
  expect(typeof stored?.at).toBe('string')
  expect((await view($)).opinions?.['pick-db']).toMatchObject({ state: 'done', persona: 'generalist', text: 'Postgres. It is the team standard.' })
  // Nothing reaches Claude, the list or the item.
  expect(world.prompts).toEqual([])
  expect(world.text).toBe(initial)
  expect(world.writes.slice(writes).filter(path => path === FILE)).toEqual([])
  expect(saved(world)[0]?.response).toBeUndefined()
  expect(world.toasts.filter(text => text.includes('opinion'))).toEqual([])
  await ui.unmount()
})

test('delegation off still runs an opinion', async ($, on) => {
  const { world, spawns } = opinions($, on, { initial: list(DB), isAuto: true, settings: { mode: 'off' } })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(1000)

  expect(spawns.map(kindOf)).toEqual(['opinion'])
  expect(opinionsOf(world)['pick-db']?.leaning).toBe('Postgres')
  expect(settingsOf(world).mode).toBe('off')
  await ui.unmount()
})

test('a delegate job waits for a running opinion and goes before a waiting one', async ($, on) => {
  // The three asked items were open when delegation started: they stay the owner's and are never delegated.
  const { world, spawns, finish } = opinions($, on, { initial: list(asked('a'), asked('b'), asked('c')), settings: { mode: 'partial' } })
  await $.session.start(START)
  await world.clock.advance(5000)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:a' })
  await world.clock.advance(100)
  expect(spawns.map(kindOf)).toEqual(['opinion'])
  expect((await view($)).opinions?.a).toMatchObject({ state: 'thinking', persona: 'generalist' })

  // A routine item is routed to the delegate while the opinion runs: it waits.
  await add($, world, DB_RAISED)
  await world.clock.advance(5000)
  expect(spawns.length).toBe(1)
  await ui.press({ key: 'opinion:b' })
  await ui.press({ key: 'opinion:c' })
  await world.clock.advance(100)
  expect(spawns.length).toBe(1)
  expect((await view($)).opinions?.b).toMatchObject({ state: 'waiting', persona: 'generalist' })
  expect((await view($)).opinions?.c).toMatchObject({ state: 'waiting' })

  // With two opinions and a delegate job waiting, the delegate goes first.
  await finish(0)
  expect(spawns.map(argv => [kindOf(argv), itemOf(argv)])).toEqual([
    ['opinion', 'a'],
    ['delegate', 'pick-db'],
  ])
  await finish(1, { output: answerJson('Postgres') })
  await finish(2)
  await finish(3)
  expect(spawns.map(argv => [kindOf(argv), itemOf(argv)])).toEqual([
    ['opinion', 'a'],
    ['delegate', 'pick-db'],
    ['opinion', 'b'],
    ['opinion', 'c'],
  ])
  expect(Object.keys(opinionsOf(world)).sort()).toEqual(['a', 'b', 'c'])
  expect(saved(world).find(item => item.id === 'pick-db')?.answeredBy).toBe('delegate:generalist')
  await ui.unmount()
})

test('an item answered while its opinion runs gets nothing stored', async ($, on) => {
  const { world, spawns, finish } = opinions($, on, { initial: list(DB) })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(100)
  expect(spawns.length).toBe(1)

  await ui.press({ key: 'pick:pick-db:1' })
  await world.clock.settle()
  const text = world.text
  await finish(0)
  await world.clock.advance(1000)

  expect(opinionsOf(world)).toEqual({})
  expect((await view($)).opinions?.['pick-db']).toBeUndefined()
  const item = saved(world)[0] ?? {}
  expect(item.selected).toEqual(['Redis'])
  expect(item.answeredBy).toBeUndefined()
  expect(item.reasoning).toBeUndefined()
  expect(world.text).toBe(text)
  expect(world.toasts.filter(t => t.includes('opinion'))).toEqual([])
  await ui.unmount()
})

test('a reworded item drops its waiting request', async ($, on) => {
  const b = { ...asked('b'), answer: { type: 'choice', options: ['a', 'b'] } }
  const { world, spawns, finish } = opinions($, on, { initial: list(asked('a'), b, asked('c')) })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:a' })
  await ui.press({ key: 'opinion:b' })
  await ui.press({ key: 'opinion:c' })
  await world.clock.advance(100)
  expect(spawns.length).toBe(1)

  // b changes only in its recommended option; c is reworded.
  await add($, world, { id: 'b', kind: 'decision', title: 'Which name for b?', answer_type: 'choice', options: ['a', 'b'], recommended: ['b'] })
  await add($, world, { id: 'c', kind: 'decision', title: 'Which name for the other one?', answer_type: 'choice', options: ['a', 'b'] })
  await world.clock.advance(5000)
  await finish(0)
  await world.clock.advance(1000)

  expect(spawns.map(itemOf)).toEqual(['a'])
  expect(Object.keys(opinionsOf(world))).toEqual(['a'])
  expect(logOf(world).filter(entry => entry.route === 'opinion').map(entry => entry.id)).toEqual(['a'])
  expect((await view($)).opinions?.b).toBeUndefined()
  expect((await view($)).opinions?.c).toBeUndefined()
  await ui.unmount()
})

test('a second press while one is waiting does nothing', async ($, on) => {
  const { world, spawns, finish } = opinions($, on, { initial: list(asked('a'), asked('b')) })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:a' })
  await ui.press({ key: 'opinion:b' })
  await world.clock.advance(100)
  // Again on the one running and on the one waiting.
  await ui.press({ key: 'opinion:a' })
  await ui.press({ key: 'opinion:b' })
  await world.clock.advance(100)
  await finish(0)
  await finish(1)
  await finish(2)
  await world.clock.advance(1000)

  expect(spawns.map(itemOf)).toEqual(['a', 'b'])
  expect(world.toasts.filter(t => t.includes('opinion'))).toEqual([])
  await ui.unmount()
})

test('the sixth waiting request is refused with the toast', async ($, on) => {
  const ids = ['r', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6']
  const { world, spawns } = opinions($, on, { initial: list(...ids.map(id => asked(id))) })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  for (const id of ids) {
    await ui.press({ key: `opinion:${id}` })
    await world.clock.advance(10)
  }

  expect(spawns.map(itemOf)).toEqual(['r'])
  expect(world.toasts).toContain('Too many second opinions waiting.')
  expect(world.toasts.filter(t => t === 'Too many second opinions waiting.').length).toBe(1)
  const shown = (await view($)).opinions ?? {}
  expect(Object.keys(shown).sort()).toEqual(['r', 'w1', 'w2', 'w3', 'w4', 'w5'])
  expect(shown.w6).toBeUndefined()
  await ui.unmount()
})

test('a failed, timed-out or invalid run toasts, stores nothing, and leaves delegation alone', async ($, on) => {
  const { world, spawns, finish } = opinions($, on, { initial: list(asked('a'), asked('b'), asked('c')), settings: { mode: 'partial' } })
  await $.session.start(START)
  await world.clock.advance(5000)
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'opinion:a' })
  await world.clock.advance(100)
  await finish(0, { output: 'Error: model not loaded\n', code: 1 })
  await ui.press({ key: 'opinion:b' })
  await world.clock.advance(100)
  await world.clock.advance((LIMIT + 1) * 1000)
  await ui.press({ key: 'opinion:c' })
  await world.clock.advance(100)
  await finish(2, { output: 'I lean to a.\n' })
  await world.clock.advance(1000)

  expect(spawns.map(itemOf)).toEqual(['a', 'b', 'c'])
  expect(world.toasts.filter(t => t.startsWith('Second opinion failed: '))).toEqual([
    'Second opinion failed: opencode stopped with exit code 1',
    `Second opinion failed: no answer within ${LIMIT} s`,
    'Second opinion failed: no JSON line with leaning and reasons',
  ])
  expect(opinionsOf(world)).toEqual({})
  expect((await view($)).opinions).toBeUndefined()
  expect(logOf(world).filter(e => e.route === 'opinion').map(e => [e.id, e.outcome])).toEqual([
    ['a', 'failed'],
    ['b', 'timeout'],
    ['c', 'invalid'],
  ])
  // Three failures in a row would pause delegation if they counted: they do not.
  const state = await view($)
  expect(state.pausedBy).toBeUndefined()
  expect(state.count).toBe(0)
  expect(settingsOf(world).mode).toBe('partial')
  // And the delegate still answers what is routed to it.
  await add($, world, DB_RAISED)
  await world.clock.advance(5000)
  await finish(3, { output: answerJson('Postgres') })
  await world.clock.advance(1000)
  expect(saved(world).find(item => item.id === 'pick-db')?.answeredBy).toBe('delegate:generalist')
  expect((await view($)).count).toBe(1)
  await ui.unmount()
})

test('a failure reason in the toast is clipped to 80 characters', async ($, on) => {
  const { world } = opinions($, on, { initial: list(DB), settings: { persona: 'long' } })
  world.store.personas = [{ name: 'long', model: 'ollama/x', description: 'd', instructions: 'i' }]
  // A run folder that cannot be made fails with the long stderr in its reason.
  world.exec = argv => (argv[0] === 'mkdir' ? ran('', 1, `denied ${'x'.repeat(200)}\u001b[31m`) : ran('', 1))
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(1000)

  const toast = world.toasts.find(t => t.startsWith('Second opinion failed: ')) ?? ''
  expect(toast.length).toBe('Second opinion failed: '.length + 80)
  expect(toast).not.toContain('\u001b')
  await ui.unmount()
})

test('opencode missing gives its own toast', async ($, on) => {
  const { world } = opinions($, on, { initial: list(DB), settings: { mode: 'partial' } })
  world.spawn = undefined
  world.exec = argv => {
    if (argv[0] === 'opencode') throw new Error('Executable not found in $PATH: "opencode"')

    return argv[0] === 'mkdir' ? ran() : ran('', 1)
  }
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(1000)

  expect(world.toasts).toContain('opencode was not found.')
  expect(world.toasts.filter(t => t.startsWith('Second opinion failed'))).toEqual([])
  expect(opinionsOf(world)).toEqual({})
  expect((await view($)).pausedBy).toBeUndefined()
  expect(settingsOf(world).mode).toBe('partial')
  expect(logOf(world).at(-1)).toMatchObject({ id: 'pick-db', route: 'opinion', outcome: 'failed' })
  await ui.unmount()
})

test('a deleted persona falls back and the comment names the persona used', async ($, on) => {
  const { world, spawns, finish } = opinions($, on, { initial: list(asked('a'), asked('b')), settings: { persona: 'aec-expert' } })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:a' })
  await ui.press({ key: 'opinion:b' })
  await world.clock.advance(100)
  expect((await view($)).opinions?.b).toMatchObject({ state: 'waiting', persona: 'aec-expert' })

  // The persona fixed in b's request is deleted, and another made active, before b runs.
  world.store.personas = STARTERS.filter(p => p.name !== 'aec-expert')
  world.store[`settings:${ROOT}`] = { ...settingsOf(world), persona: 'ma-banker' }
  await finish(0)
  await finish(1)
  await world.clock.advance(1000)

  expect(spawns.length).toBe(2)
  expect(opinionsOf(world).a?.persona).toBe('aec-expert')
  expect(opinionsOf(world).b?.persona).toBe('generalist')
  expect((await view($)).opinions?.b).toMatchObject({ state: 'done', persona: 'generalist' })
  expect(logOf(world).filter(e => e.route === 'opinion').map(e => [e.id, e.persona])).toEqual([
    ['a', 'aec-expert'],
    ['b', 'generalist'],
  ])
  await ui.unmount()
})

test('the log entry is written with route opinion and is never marked overturned', async ($, on) => {
  const { world } = opinions($, on, { initial: list(DB), isAuto: true })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(1000)

  const entries = logOf(world).filter(e => e.route === 'opinion')
  expect(entries.length).toBe(1)
  expect(entries[0]).toMatchObject({
    id: 'pick-db',
    title: DB.title,
    route: 'opinion',
    persona: 'generalist',
    model: DEFAULT_MODEL,
    outcome: 'answered',
    reasoning: 'Postgres',
  })
  expect(typeof entries[0]?.durationMs).toBe('number')
  // Overturn marking, run over the same log: the opinion entry is never marked.
  const fake = fakeEngine()
  await fake.store.set(`log:${ROOT}`, logOf(world))
  await markOverturned(fake.engine, ROOT, 'pick-db')
  expect(((await fake.store.get(`log:${ROOT}`)) as LogEntry[]).some(e => e.overturned)).toBe(false)
  await ui.unmount()
})

test('runOpinion reads the leaning, and an instruction that starts with a dash is refused', async () => {
  const fake = fakeEngine()
  fake.child = () => streamed([leaning('Redis', 'Faster.')])
  const item = DB as ActionItem
  const persona = STARTERS[2]!
  expect(await runOpinion(fake.engine, { item, persona, timeLimitSec: 30 })).toMatchObject({ outcome: 'answered', leaning: 'Redis', reasons: 'Faster.' })
  expect(fake.spawns[0]?.argv.at(-1)).toBe(OPINION_INSTRUCTION)

  fake.child = () => streamed(['{"answer":"Redis"}\n'])
  expect(await runOpinion(fake.engine, { item, persona, timeLimitSec: 30 })).toMatchObject({ outcome: 'invalid' })

  const spawned = fake.spawns.length
  fake.exec = () => fakeRan()
  expect(await runAgent(fake.engine, { item, persona, timeLimitSec: 30, instruction: '--help' })).toMatchObject({ kind: 'failed', why: 'bad instruction' })
  expect(fake.spawns.length).toBe(spawned)
})

test('a run that throws toasts, logs failed, leaves nothing waiting and delegation alone', async ($, on) => {
  const { world, spawns } = opinions($, on, { initial: list(asked('a'), asked('b')), settings: { mode: 'partial' }, isAuto: true })
  let isFailing = true
  // The press reads no personas; the run does, and its first read fails.
  world.store = new Proxy(world.store, {
    get(target, key) {
      if (key === 'personas' && isFailing) {
        isFailing = false
        throw new Error('store unavailable')
      }

      return target[key as string]
    },
  })
  await $.session.start(START)
  await world.clock.advance(5000)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:a' })
  await world.clock.advance(1000)

  expect(spawns.length).toBe(0)
  expect(world.toasts.filter(t => t.startsWith('Second opinion failed: ')).length).toBe(1)
  expect(logOf(world).filter(e => e.route === 'opinion')).toEqual([expect.objectContaining({ id: 'a', route: 'opinion', outcome: 'failed' })])
  const state = await view($)
  expect(state.opinions).toBeUndefined()
  expect(state.pausedBy).toBeUndefined()
  expect(state.count).toBe(0)

  // Nothing is left held: the same item and another can be asked again.
  await ui.press({ key: 'opinion:b' })
  await world.clock.advance(1000)
  await ui.press({ key: 'opinion:a' })
  await world.clock.advance(1000)
  expect(spawns.map(itemOf)).toEqual(['b', 'a'])
  expect(Object.keys(opinionsOf(world)).sort()).toEqual(['a', 'b'])
  await ui.unmount()
})

test('a stored comment reaches the pane after a restart', async ($, on) => {
  const { world } = opinions($, on, { initial: list(asked('a'), asked('b')) })
  world.store[`opinions:${ROOT}`] = { a: storedFor(asked('a')) }
  await $.session.start(START)
  await world.clock.advance(5000)

  expect((await view($)).opinions?.a).toEqual({ state: 'done', persona: 'generalist', text: 'Option a. It is simpler.', at: new Date(NOW - 60_000).toISOString(), fp: expect.any(String), seen: expect.any(String) })
  expect((await view($)).opinions?.b).toBeUndefined()
})

test('a stored comment is dropped once its item is answered, with delegation off', async ($, on) => {
  const { world } = opinions($, on, { initial: list(DB), isAuto: true, settings: { mode: 'off' } })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(1000)
  expect(opinionsOf(world)['pick-db']).toBeDefined()

  await ui.press({ key: 'pick:pick-db:1' })
  await world.clock.advance(5000)
  expect(opinionsOf(world)['pick-db']).toBeUndefined()
  expect((await view($)).opinions?.['pick-db']).toBeUndefined()
  await ui.unmount()
})

test('a stored comment is dropped once its item is reworded, even only in its recommended option', async ($, on) => {
  const { world } = opinions($, on, { initial: list(asked('a'), asked('b'), asked('c')) })
  world.store[`opinions:${ROOT}`] = { a: storedFor(asked('a')), b: storedFor(asked('b')), c: storedFor(asked('c')) }
  await $.session.start(START)
  await world.clock.advance(5000)
  expect(Object.keys((await view($)).opinions ?? {}).sort()).toEqual(['a', 'b', 'c'])

  await add($, world, { id: 'a', kind: 'decision', title: 'Which name for the helper now?', answer_type: 'choice', options: ['a', 'b'] })
  await add($, world, { id: 'b', kind: 'decision', title: 'Which name for b?', answer_type: 'choice', options: ['a', 'b'], recommended: ['b'] })
  await world.clock.advance(5000)

  expect(Object.keys(opinionsOf(world))).toEqual(['c'])
  expect(Object.keys((await view($)).opinions ?? {})).toEqual(['c'])
})

test('a stored comment is kept while the list cannot be read', async ($, on) => {
  const { world } = opinions($, on, { initial: list(asked('a')) })
  world.store[`opinions:${ROOT}`] = { a: storedFor(asked('a')) }
  await $.session.start(START)
  await world.clock.advance(5000)
  world.readFailure = 'EIO: i/o error'
  await world.clock.advance(15000)

  expect(Object.keys(opinionsOf(world))).toEqual(['a'])
  expect((await view($)).opinions?.a?.state).toBe('done')
})

test('a comment on an item with a long detail survives a reload', async ($, on) => {
  const long = { ...asked('long'), detail: 'd'.repeat(5000) }
  const { world } = opinions($, on, { initial: list(long), isAuto: true })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:long' })
  await world.clock.advance(1000)
  await world.clock.advance(10000)

  const stored = opinionsOf(world).long
  expect(stored?.seen.length).toBeLessThanOrEqual(64)
  expect(stored?.fp.length).toBeLessThanOrEqual(64)
  const fake = fakeEngine()
  await fake.store.set(`opinions:${ROOT}`, world.store[`opinions:${ROOT}`])
  expect(Object.keys(await loadOpinions(fake.engine, ROOT))).toEqual(['long'])
  expect((await view($)).opinions?.long?.state).toBe('done')
  await ui.unmount()
})

test('after a failed Ask again the old comment shows again', async ($, on) => {
  const { world, finish } = opinions($, on, { initial: list(asked('a')) })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:a' })
  await world.clock.advance(100)
  await finish(0, { output: leaning('Option a', 'It is simpler.') })
  expect((await view($)).opinions?.a).toMatchObject({ state: 'done', text: 'Option a. It is simpler.' })

  await ui.press({ key: 'opinion:a' })
  await world.clock.advance(100)
  expect((await view($)).opinions?.a?.state).toBe('thinking')
  await finish(1, { output: 'oops\n', code: 1 })
  await world.clock.advance(1000)

  expect((await view($)).opinions?.a).toMatchObject({ state: 'done', text: 'Option a. It is simpler.' })
  expect(opinionsOf(world).a?.leaning).toBe('Option a')
  await ui.unmount()
})

test('a waiting request whose item was answered is dropped and frees its slot', async ($, on) => {
  const ids = ['r', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6']
  const { world, spawns, finish } = opinions($, on, { initial: list(...ids.map(id => asked(id))) })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  for (const id of ids.slice(0, 6)) {
    await ui.press({ key: `opinion:${id}` })
    await world.clock.advance(10)
  }
  await ui.press({ key: 'pick:w1:0' })
  await world.clock.advance(5000)
  expect((await view($)).opinions?.w1).toBeUndefined()

  await ui.press({ key: 'opinion:w6' })
  await world.clock.advance(10)
  expect(world.toasts).not.toContain('Too many second opinions waiting.')
  expect((await view($)).opinions?.w6?.state).toBe('waiting')
  await finish(0)
  expect(spawns.map(itemOf)).toEqual(['r', 'w2'])
  await ui.unmount()
})

test('Gemini G1: a mirror that resumes late does not put back a view a later mirror replaced', async ($, on) => {
  const { world, spawns } = opinions($, on, { initial: list(DB), isAuto: true })
  // Armed, the next read of the delegation view waits until the test lets it go.
  let isArmed = false
  let release: (() => void) | undefined
  on('state.get', async (_, e, next) => {
    const at = e as { plugin?: string; key?: string }
    if (isArmed && at.plugin === 'attention-panel' && at.key === 'delegation') {
      isArmed = false
      await new Promise<void>(resolve => {
        release = resolve
      })
    }

    return next(e)
  })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await world.clock.advance(100)
  // The press's own mirror (it shows `waiting…`) is held; the run starts, ends and shows its comment meanwhile.
  isArmed = true
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(1000)
  expect(release).toBeDefined()
  expect(spawns.length).toBe(1)
  expect((await view($)).opinions?.['pick-db']?.state).toBe('done')

  release?.()
  await world.clock.advance(100)
  // The held mirror wrote the view as it is now, not the `waiting…` it began with.
  expect((await view($)).opinions?.['pick-db']).toMatchObject({ state: 'done', text: 'Postgres. It is the team standard.' })
  await ui.unmount()
})

// Once armed, the `nth` read of the stored comments from then on waits until the test lets it go.
function opinionReads(world: World) {
  let left = 0
  let release: (() => void) | undefined
  world.storeHold = key => {
    if (key !== `opinions:${ROOT}` || left === 0) return undefined
    left -= 1
    if (left > 0) return undefined

    return new Promise<void>(resolve => {
      release = resolve
    })
  }

  return {
    arm: (nth: number) => {
      left = nth
    },
    isHeld: () => release !== undefined,
    release: () => release?.(),
  }
}

test('Gemini G2: a comment written for a reworded item between a pass\'s check and its edit is kept', async ($, on) => {
  const A = asked('a')
  const { world } = opinions($, on, { initial: list(A) })
  const hold = opinionReads(world)
  await $.session.start(START)
  await world.clock.advance(5000)
  // A comment whose item is gone: the next pass prunes it. Its edit (the second read) waits.
  world.store[`opinions:${ROOT}`] = { gone: storedFor(asked('gone')) }
  hold.arm(2)
  await world.clock.advance(5000)
  expect(hold.isHeld()).toBe(true)

  // Meanwhile `a` is reworded and a comment for its new wording is written (another session's, say).
  const A2 = { ...A, title: 'Which name for a, now?' }
  await add($, world, { id: 'a', kind: 'decision', title: A2.title, answer_type: 'choice', options: ['a', 'b'] })
  world.store[`opinions:${ROOT}`] = { ...opinionsOf(world), a: storedFor(A2) }
  hold.release()
  await world.clock.advance(100)

  expect(Object.keys(opinionsOf(world))).toEqual(['a'])
  expect(opinionsOf(world).a?.fp).toBe(hash(fingerprint(A2 as ActionItem)))
})

test('Gemini G5: a pass that prunes while a comment is written still takes the pruned one off the pane', async ($, on) => {
  const { world, finish } = opinions($, on, { initial: list(asked('a'), asked('b')) })
  world.store[`opinions:${ROOT}`] = { a: storedFor(asked('a')) }
  const hold = opinionReads(world)
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await world.clock.advance(5000)
  expect((await view($)).opinions?.a?.state).toBe('done')
  await ui.press({ key: 'opinion:b' })
  await world.clock.advance(100)

  // `a` is closed; the pass that prunes its comment waits on its first read while b's comment is written.
  hold.arm(1)
  await tool($).call({ tool: RESOLVE, id: 'a' })
  await world.clock.advance(100)
  expect(hold.isHeld()).toBe(true)
  await finish(0)
  expect(Object.keys(opinionsOf(world)).sort()).toEqual(['a', 'b'])
  hold.release()
  await world.clock.advance(100)

  expect(Object.keys(opinionsOf(world))).toEqual(['b'])
  expect(Object.keys((await view($)).opinions ?? {})).toEqual(['b'])
  await ui.unmount()
})

test('Gemini G3: a second start drops the comments it held, until a read of the store brings them back', async ($, on) => {
  const { world } = opinions($, on, { initial: list(asked('a')) })
  world.store[`opinions:${ROOT}`] = { a: storedFor(asked('a')) }
  await $.session.start(START)
  await world.clock.advance(5000)
  expect((await view($)).opinions?.a?.state).toBe('done')

  // From now on the store cannot be read for comments: what the pane shows can only be what the module held.
  world.storeHold = key => (key === `opinions:${ROOT}` ? Promise.reject(new Error('store down')) : undefined)
  await $.session.start(START)
  await world.clock.advance(5000)
  expect((await view($)).opinions).toBeUndefined()

  world.storeHold = undefined
  await world.clock.advance(5000)
  expect((await view($)).opinions?.a?.state).toBe('done')
})

test('Gemini G3: an opinion that ends after a second start stores nothing, shows nothing and logs why', async ($, on) => {
  const { world, finish } = opinions($, on, { initial: list(asked('a')) })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'opinion:a' })
  await world.clock.advance(100)
  expect((await view($)).opinions?.a?.state).toBe('thinking')

  await $.session.start(START)
  await world.clock.advance(100)
  expect((await view($)).opinions?.a).toBeUndefined()
  await finish(0)
  await world.clock.advance(5000)

  expect(opinionsOf(world).a).toBeUndefined()
  expect((await view($)).opinions?.a).toBeUndefined()
  expect(logOf(world).filter(entry => entry.route === 'opinion').map(entry => [entry.outcome, entry.why])).toEqual([['stopped', 'session restarted']])
  expect(world.toasts.filter(text => text.includes('opinion'))).toEqual([])
  expect(world.prompts).toEqual([])
  await ui.unmount()
})

test('Gemini G6: a stored comment with a blank persona or a bad date never reaches the pane', async ($, on) => {
  const { world } = opinions($, on, { initial: list(asked('a'), asked('b'), asked('c')) })
  world.store[`opinions:${ROOT}`] = { a: storedFor(asked('a'), { persona: '​' }), b: storedFor(asked('b'), { at: 'not a date' }), c: storedFor(asked('c')) }
  await $.session.start(START)
  await world.clock.advance(5000)

  expect(Object.keys((await view($)).opinions ?? {})).toEqual(['c'])
})

test('Gemini G1 (write held): a mirror whose write lands after a later one writes the latest state', async ($, on) => {
  const { world, spawns, holdWrite } = opinions($, on, { initial: list(DB), isAuto: true })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await world.clock.advance(100)
  // The press's mirror reaches its write and waits there; the run starts, ends and writes its comment meanwhile.
  holdWrite.arm()
  await ui.press({ key: 'opinion:pick-db' })
  await world.clock.advance(1000)
  expect(holdWrite.isHeld()).toBe(true)
  expect(spawns.length).toBe(1)
  expect((await view($)).opinions?.['pick-db']?.state).toBe('done')

  holdWrite.release()
  await world.clock.advance(100)
  expect((await view($)).opinions?.['pick-db']).toMatchObject({ state: 'done', text: 'Postgres. It is the team standard.' })
  await ui.unmount()
})

test('Gemini G2 (same id): a fresh comment that replaced the stale one before the edit turn survives it', async ($, on) => {
  const A1 = asked('a')
  const A2 = { ...A1, title: 'Which name for a, now?' }
  // The list already reads the reworded a.
  const { world } = opinions($, on, { initial: list(A2) })
  const hold = opinionReads(world)
  await $.session.start(START)
  await world.clock.advance(5000)
  // A comment for a's old wording: stale when the next pass checks. That pass's edit (its second read) waits.
  world.store[`opinions:${ROOT}`] = { a: storedFor(A1) }
  hold.arm(2)
  await world.clock.advance(5000)
  expect(hold.isHeld()).toBe(true)

  // Before the edit runs, a fresh comment for the item as it reads now replaces the stale one.
  const fresh = storedFor(A2, { leaning: 'Option b', reasons: 'It reads better now.' })
  world.store[`opinions:${ROOT}`] = { a: fresh }
  hold.release()
  await world.clock.advance(100)

  expect(opinionsOf(world).a).toEqual(fresh)
})

test('Gemini G5 (same id): a comment written for an id after the pass pruned that id\'s stale one stays on the pane', async ($, on) => {
  const A1 = asked('a')
  const A2 = { ...A1, title: 'Which name for a, now?' }
  const { world, finish } = opinions($, on, { initial: list(A2) })
  const hold = opinionReads(world)
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await world.clock.advance(5000)
  // A run for the reworded a is under way.
  await ui.press({ key: 'opinion:a' })
  await world.clock.advance(100)
  // The next pass finds a's old comment stale and deletes it; its read after the edit (the third) waits.
  world.store[`opinions:${ROOT}`] = { a: storedFor(A1) }
  hold.arm(3)
  await world.clock.advance(5000)
  expect(hold.isHeld()).toBe(true)
  expect(opinionsOf(world).a).toBeUndefined()

  // Meanwhile the run ends and writes a's fresh comment.
  await finish(0, { output: leaning('Option b', 'It reads better now.') })
  expect(opinionsOf(world).a?.leaning).toBe('Option b')
  hold.release()
  await world.clock.advance(100)

  expect((await view($)).opinions?.a).toMatchObject({ state: 'done', text: 'Option b. It reads better now.' })
  await ui.unmount()
})
