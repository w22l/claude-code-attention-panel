import type { ProcessRunResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import type { LogEntry, Settings, StandingRule } from '../types'
import { ADD, PANE, START, saved, session } from './world'
import type { Entry, Tooling } from './world'

const tool = ($: unknown): Tooling => ($ as { tool: Tooling }).tool
type World = ReturnType<typeof session>

const NOW = Date.parse('2026-12-13T10:00:00Z')
const ROOT = '/proj'
const DB = { id: 'pick-db', kind: 'decision', title: 'Which database for the cache layer?', detail: 'Single node, small data.', answer_type: 'choice', options: ['Postgres', 'Redis'] }
// The same item as it stands in the list file.
const FILED = { id: DB.id, kind: DB.kind, title: DB.title, detail: DB.detail, answer: { type: 'choice', options: ['Postgres', 'Redis'] } }
const RULE: StandingRule = { title: DB.title, detail: DB.detail, type: 'choice', options: ['Postgres', 'Redis'], reply: { selected: ['Redis'] } }
const TOLD = 'A standing rule answered action item "pick-db" in the attention panel. Read the item in .claude/action-items.json and act on that answer, then update the list.'

const ran = (stdout = '', exitCode = 0): ProcessRunResult => ({ exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false })

function delegating(on: Parameters<typeof session>[0], settings: Entry = {}) {
  const world = session(on, '[]', NOW)
  world.store[`settings:${ROOT}`] = { mode: 'partial', standingRules: [RULE], ...settings }
  const calls: string[][] = []
  world.exec = argv => {
    calls.push(argv)
    if (argv[0] === 'cmux' && argv[1] === 'new-split') return ran('', 1)
    if (argv[0] === 'opencode') return ran(`${JSON.stringify({ answer: 'Postgres', reasoning: 'Standard.' })}\n`)
    if (argv[0] === 'mkdir' || argv[0] === 'cmux' || argv[0] === 'rm') return ran()

    return ran('', 1)
  }

  return { world, calls }
}

const add = async ($: unknown, world: World, item: Entry) => {
  await tool($).call({ tool: ADD, ...item })
  await world.clock.settle()
}
const logOf = (world: World): LogEntry[] => (world.store[`log:${ROOT}`] as LogEntry[] | undefined) ?? []
const settingsOf = (world: World): Settings => world.store[`settings:${ROOT}`] as Settings
const opencodes = (calls: string[][]) => calls.filter(argv => argv[0] === 'opencode').length

test('an exact repeat is answered by the standing rule', async ($, on) => {
  const { world, calls } = delegating(on)
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)

  const item = saved(world)[0] ?? {}
  expect(item.response).toBe('answered')
  expect(item.selected).toEqual(['Redis'])
  expect(item.answeredBy).toBe('rule')
  expect(world.prompts).toEqual([TOLD])
  for (const word of ['database', 'cache', 'Redis', 'Postgres', 'node']) expect(world.prompts.join('\n')).not.toContain(word)
  expect(opencodes(calls)).toBe(0)
  expect(world.classified.length).toBe(1)
  expect(logOf(world)).toEqual([expect.objectContaining({ id: 'pick-db', route: 'rule', answer: { selected: ['Redis'] } })])
})

test('a rule answer counts against the budget', async ($, on) => {
  const { world } = delegating(on, { budget: 1 })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  await add($, world, { ...DB, id: 'again' })
  await world.clock.advance(5000)

  expect(saved(world)[0]?.answeredBy).toBe('rule')
  expect(saved(world)[1]?.response).toBeUndefined()
})

test('a changed detail is not', async ($, on) => {
  const { world, calls } = delegating(on)
  await $.session.start(START)
  await add($, world, { ...DB, detail: 'Three nodes, large data.' })
  await world.clock.advance(5000)

  const item = saved(world)[0] ?? {}
  expect(item.answeredBy).toBe('delegate:generalist')
  expect(item.selected).toEqual(['Postgres'])
  expect(opencodes(calls)).toBe(1)
})

test('options in a different order or a missing option are not answered by the rule', async ($, on) => {
  const { world, calls } = delegating(on)
  await $.session.start(START)
  await add($, world, { ...DB, options: ['Redis', 'Postgres'] })
  await add($, world, { ...DB, id: 'other', options: ['Postgres', 'Memcached'] })
  await world.clock.advance(10000)

  expect(saved(world).map(item => item.answeredBy)).toEqual(['delegate:generalist', 'delegate:generalist'])
  expect(opencodes(calls)).toBe(2)
})

test('a rule whose reply no longer fits goes to the delegate', async ($, on) => {
  const { world, calls } = delegating(on, { standingRules: [{ ...RULE, reply: { selected: ['Memcached'] } }] })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)

  expect(saved(world)[0]?.answeredBy).toBe('delegate:generalist')
  expect(opencodes(calls)).toBe(1)
})

test('a floor item is never answered by a rule', async ($, on) => {
  const deploy = { id: 'ship', kind: 'decision', title: 'Deploy the staging build now?', answer_type: 'confirm' }
  const { world, calls } = delegating(on, { standingRules: [{ title: deploy.title, type: 'confirm', reply: { response: 'accepted' } }] })
  await $.session.start(START)
  await add($, world, deploy)
  await world.clock.advance(5000)

  expect(saved(world)[0]?.response).toBeUndefined()
  expect(opencodes(calls)).toBe(0)
  expect(world.prompts.length).toBe(0)
  expect(logOf(world)).toEqual([expect.objectContaining({ id: 'ship', route: 'owner', reason: 'kept for you: publish' })])
})

test('rules do nothing while delegation is off', async ($, on) => {
  const { world, calls } = delegating(on, { mode: 'off' })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)

  expect(saved(world)[0]?.response).toBeUndefined()
  expect(opencodes(calls)).toBe(0)
  expect(world.prompts.length).toBe(0)
  expect(logOf(world)).toEqual([])
})

test('Always answer this way saves the owner\'s answer as a rule, once', async ($, on) => {
  const { world } = delegating(on, { standingRules: [] })
  world.exec = argv => (argv[0] === 'cmux' && argv[1] === 'new-split' ? ran('', 1) : ran())
  await $.session.start(START)
  world.text = JSON.stringify([{ ...FILED, since: '2026-12-13', done: false, response: 'answered', selected: ['Redis'] }])
  const ui = await $.ui.mount(PANE)
  await world.clock.advance(5000)
  expect((await ui.find({ key: 'always:pick-db' }))?.text).toBe('Always answer this way')

  await ui.press({ key: 'always:pick-db' })
  await world.clock.settle()
  await ui.press({ key: 'always:pick-db' })
  await world.clock.settle()
  expect(settingsOf(world).standingRules).toEqual([RULE])
  expect(world.toasts.slice(-2)).toEqual(['Standing rule saved.', 'Standing rule saved.'])
  await ui.unmount()
})

test('no Always button on a delegated answer or while delegation is off', async ($, on) => {
  const { world } = delegating(on, { standingRules: [] })
  await $.session.start(START)
  const answered = { ...FILED, since: '2026-12-13', done: false, response: 'answered', selected: ['Redis'] }
  world.text = JSON.stringify([{ ...answered, answeredBy: 'delegate:generalist' }])
  let ui = await $.ui.mount(PANE)
  expect(await ui.find({ key: 'always:pick-db' })).toBeUndefined()
  await ui.unmount()

  world.store[`settings:${ROOT}`] = { mode: 'off' }
  world.text = JSON.stringify([answered])
  ui = await $.ui.mount(PANE)
  await world.clock.advance(5000)
  expect(await ui.find({ key: 'always:pick-db' })).toBeUndefined()
  await ui.unmount()
})

// Gemini G2: the settings change while the classifier is asked.
const whileClassifying = (world: World, change: (s: Settings) => Entry) => {
  let isChanged = false
  Object.defineProperty(world, 'label', {
    configurable: true,
    get() {
      if (!isChanged) {
        isChanged = true
        world.store[`settings:${ROOT}`] = change(settingsOf(world))
      }

      return 'routine'
    },
  })
}

const CHANGES: Array<[string, (s: Settings) => Entry]> = [
  ['turned off', s => ({ ...s, mode: 'off' })],
  ['switched to another mode', s => ({ ...s, mode: 'full' })],
  ['reserved one category more', s => ({ ...s, extraReserved: ['publish'] })],
  ['took the item', s => ({ ...s, ownerOnly: ['pick-db'] })],
]
for (const [what, change] of CHANGES) {
  test(`G2: a rule does not answer once the owner ${what} while the item was judged`, async ($, on) => {
    const { world } = delegating(on)
    whileClassifying(world, change)
    await $.session.start(START)
    await add($, world, DB)
    await world.clock.advance(5000)

    expect(saved(world)[0]?.answeredBy).not.toBe('rule')
    expect(saved(world)[0]?.response).toBeUndefined()
    expect(world.prompts).toEqual([])
  })
}

test('G2: a rule deleted while the item is judged does not answer it', async ($, on) => {
  const { world } = delegating(on)
  whileClassifying(world, s => ({ ...s, standingRules: [] }))
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)

  expect(saved(world)[0]?.answeredBy).toBe('delegate:generalist')
  expect(saved(world)[0]?.selected).toEqual(['Postgres'])
})
