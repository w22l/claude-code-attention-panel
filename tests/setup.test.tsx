import type { ProcessRunResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import type { Engine, Mounted } from 'claude-code/testing'

import type { DelegationView, LogEntry, Persona, Settings } from '../types'
import { personaFrom } from '../hooks/personas'
import { ADD, ATTENTION, PANE, START, list, saved, session } from './world'
import type { Entry, Tooling } from './world'

const tool = ($: unknown): Tooling => ($ as { tool: Tooling }).tool
type World = ReturnType<typeof session>
type Ui = Mounted<'terminal', 'Pane'>

const NOW = Date.parse('2026-12-13T10:00:00Z')
const ROOT = '/proj'
const OLD = { id: 'old', kind: 'decision', title: 'Which name for the helper?', answer: { type: 'choice', options: ['a', 'b'] } }
const DB = { id: 'pick-db', kind: 'decision', title: 'Which database for the cache layer?', answer_type: 'choice', options: ['Postgres', 'Redis'] }
const OLLAMA_LIST = [
  'NAME                   ID              SIZE      MODIFIED',
  'qwen4:35b-a3b-nvfp4    a1b2c3d4e5f6    20 GB     2 days ago',
  'gemma4:26b             f6e5d4c3b2a1    15 GB     3 weeks ago',
  '',
].join('\n')

const ran = (stdout = '', exitCode = 0): ProcessRunResult => ({ exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false })
const settingsOf = (world: World): Settings => world.store[`settings:${ROOT}`] as Settings
const personasOf = (world: World): Persona[] => (world.store.personas as Persona[] | undefined) ?? []
const mode = (args: string) => ({ ...ATTENTION, args })

// The delegation view as the mod last wrote it, seen on its way to the store of state.
const views = new WeakMap<object, DelegationView>()

// A session whose commands answer as asked: `ollama list` prints `ollama`, opencode
// answers `reply` at once (cmux opens no pane).
function world0($: unknown, on: Parameters<typeof session>[0], options: { initial?: string; settings?: Entry; ollama?: string; reply?: string } = {}) {
  const world = session(on, options.initial ?? '[]', NOW)
  on('state.set', (_, e, next) => {
    const write = e as { plugin?: string; key?: string; value?: { value?: unknown } }
    if (write.plugin === 'attention-panel' && write.key === 'delegation') views.set($ as object, write.value?.value as DelegationView)

    return next(e)
  })
  if (options.settings) world.store[`settings:${ROOT}`] = options.settings
  world.exec = argv => {
    if (argv[0] === 'ollama' && argv[1] === 'list') return options.ollama === undefined ? ran('', 1) : ran(options.ollama)
    if (argv[0] === 'cmux' && argv[1] === 'new-split') return ran('', 1)
    if (argv[0] === 'opencode') return ran(options.reply ?? `${JSON.stringify({ answer: 'Postgres', reasoning: 'Standard.' })}\n`)
    if (argv[0] === 'mkdir' || argv[0] === 'cmux' || argv[0] === 'rm') return ran()

    return ran('', 1)
  }

  return world
}

const stepOf = async (ui: Ui): Promise<string | undefined> => (await ui.find({ type: 'Text', text: /^Setup, step/ }))?.text

async function openSetup($: Engine, world: World) {
  const said = await $.command.run(mode('setup'))
  await world.clock.settle()
  const ui = await $.ui.mount(PANE)

  return { said, ui }
}

const next = async (ui: Ui, world: World, key = 'setup-next') => {
  await ui.press({ key })
  await world.clock.settle()
}

test('/attention mode partial turns delegation on and keeps the backlog', async ($, on) => {
  const world = world0($, on, { initial: list(OLD) })
  await $.session.start(START)
  await world.clock.settle()
  const said = await $.command.run(mode('mode partial'))
  await world.clock.settle()

  expect(said.text).toBe('Delegation is now partial.')
  expect(settingsOf(world).mode).toBe('partial')
  expect(settingsOf(world).backlog).toEqual(['old'])
  // The status line and the pane's view follow the mode at once.
  expect(world.statuses.at(-1)).toBe('1 waiting on you · delegation partial')
  expect(views.get($ as object)?.mode).toBe('partial')
  // The item open when it turned on stays with the owner; a new one is delegated.
  await tool($).call({ tool: ADD, ...DB })
  await world.clock.advance(5000)
  expect(saved(world)[0]?.response).toBeUndefined()
  expect(saved(world)[1]?.answeredBy).toBe('delegate:generalist')
})

test('an unknown mode lists the three', async ($, on) => {
  const world = world0($, on)
  await $.session.start(START)
  const said = await $.command.run(mode('mode sometimes'))

  expect(said.text).toBe('Use /attention mode off, partial or full.')
  expect(world.store[`settings:${ROOT}`]).toBeUndefined()
})

test('the mode is changed only from your own prompt', async ($, on) => {
  const world = world0($, on)
  await $.session.start(START)
  const said = await $.command.run({ ...mode('mode full'), origin: { kind: 'plugin', name: 'other' } } as unknown as typeof ATTENTION)

  expect(said.text).toContain('Only you can change')
  expect(world.store[`settings:${ROOT}`]).toBeUndefined()
})

test('/attention mode off turns it off and keeps the status line in step', async ($, on) => {
  const world = world0($, on, { settings: { mode: 'full' } })
  await $.session.start(START)
  await world.clock.settle()
  expect(world.statuses.at(-1)).toBe('delegation full')
  const said = await $.command.run(mode('mode off'))
  await world.clock.settle()

  expect(said.text).toBe('Delegation is now off.')
  expect(settingsOf(world).mode).toBe('off')
  expect(world.statuses.at(-1)).toBeUndefined()
  expect(views.get($ as object)?.mode).toBe('off')
})

test('setup walks through and saves mode, persona and limits', async ($, on) => {
  const world = world0($, on, { initial: list(OLD) })
  await $.session.start(START)
  const { said, ui } = await openSetup($, world)
  expect(said.text).toBe('Setup opened in the attention pane.')

  expect(await stepOf(ui)).toBe('Setup, step 1 of 6: mode')
  expect((await ui.find({ key: 'mode:partial' }))?.text).toContain('security and permission')
  await next(ui, world, 'mode:full')
  await next(ui, world)

  expect(await stepOf(ui)).toBe('Setup, step 2 of 6: persona')
  expect(await ui.find({ key: 'persona:ma-banker' })).toBeDefined()
  expect(await ui.find({ key: 'persona:new' })).toBeDefined()
  await next(ui, world, 'persona:aec-expert')
  await next(ui, world)

  // No new persona: step 3 is passed over.
  expect(await stepOf(ui)).toBe('Setup, step 4 of 6: model')
  await ui.input({ key: 'model-typed', text: 'ollama/gemma4:26b', kind: 'change' })
  await next(ui, world)

  expect(await stepOf(ui)).toBe('Setup, step 5 of 6: limits')
  await ui.input({ key: 'budget', text: '5', kind: 'change' })
  await ui.input({ key: 'time-limit', text: '120' })
  await next(ui, world, 'reserve:security')
  expect((await ui.find({ key: 'reserve:security' }))?.text).toBe('[x] security')
  await next(ui, world)

  expect(await stepOf(ui)).toBe('Setup, step 6 of 6: summary')
  expect(await ui.find({ type: 'Text', text: 'Mode: full' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Persona: aec-expert (ollama/gemma4:26b)' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /always told to Claude/ })).toBeDefined()
  expect(await ui.find({ key: 'setup-next' })).toBeUndefined()
  await next(ui, world, 'setup-save')

  const s = settingsOf(world)
  expect(s.mode).toBe('full')
  expect(s.persona).toBe('aec-expert')
  expect(s.budget).toBe(5)
  expect(s.timeLimitSec).toBe(120)
  expect(s.extraReserved).toEqual(['security'])
  // Turned on from off: what is open now stays with the owner.
  expect(s.backlog).toEqual(['old'])
  expect(personasOf(world).find(p => p.name === 'aec-expert')?.model).toBe('ollama/gemma4:26b')
  expect(world.statuses.at(-1)).toBe('1 waiting on you · delegation full')
  // Setup closes, and the list is back.
  expect(await stepOf(ui)).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /helper/ })).toBeDefined()
  await ui.unmount()
})

test('a new persona is made from the four answers', async ($, on) => {
  const world = world0($, on)
  await $.session.start(START)
  const { ui } = await openSetup($, world)
  await next(ui, world, 'mode:partial')
  await next(ui, world)
  await next(ui, world, 'persona:new')
  await next(ui, world)

  expect(await stepOf(ui)).toBe('Setup, step 3 of 6: new persona')
  await ui.input({ key: 'new-name', text: 'tax-advisor', kind: 'change' })
  await ui.input({ key: 'new-field', text: 'corporate tax' })
  await ui.input({ key: 'new-values', text: 'accuracy and audit trails' })
  await ui.input({ key: 'new-escalate', text: 'filing deadlines' })
  await next(ui, world)
  // A blank model keeps the default.
  expect(await stepOf(ui)).toBe('Setup, step 4 of 6: model')
  await next(ui, world)
  await next(ui, world)
  await next(ui, world, 'setup-save')

  const made = personaFrom({ name: 'tax-advisor', field: 'corporate tax', values: 'accuracy and audit trails', escalate: 'filing deadlines', model: undefined })
  expect(personasOf(world).find(p => p.name === 'tax-advisor')).toEqual(made)
  expect(settingsOf(world).persona).toBe('tax-advisor')
  expect(settingsOf(world).mode).toBe('partial')
  await ui.unmount()
})

test('a bad persona name is refused', async ($, on) => {
  const world = world0($, on)
  await $.session.start(START)
  const { ui } = await openSetup($, world)
  await next(ui, world)
  await next(ui, world, 'persona:new')
  await next(ui, world)
  await ui.input({ key: 'new-name', text: 'my "expert"', kind: 'change' })
  await next(ui, world)

  expect(await ui.find({ type: 'Text', text: 'Use letters, digits, - or _ for the name.' })).toBeDefined()
  expect(await stepOf(ui)).toBe('Setup, step 3 of 6: new persona')
  await ui.unmount()
})

test('the model list comes from ollama list', async ($, on) => {
  const world = world0($, on, { ollama: OLLAMA_LIST })
  await $.session.start(START)
  const { ui } = await openSetup($, world)
  await next(ui, world)
  await next(ui, world)

  expect(await stepOf(ui)).toBe('Setup, step 4 of 6: model')
  const select = await ui.find({ key: 'model' })
  expect((select?.props.options as Array<{ value: string }>).map(o => o.value)).toEqual(['ollama/qwen4:35b-a3b-nvfp4', 'ollama/gemma4:26b'])
  await ui.select({ key: 'model', value: 'ollama/gemma4:26b' })
  await world.clock.settle()
  await next(ui, world)
  await next(ui, world)
  await next(ui, world, 'setup-save')
  expect(personasOf(world).find(p => p.name === 'generalist')?.model).toBe('ollama/gemma4:26b')
  await ui.unmount()
})

test('without ollama the typed model still works', async ($, on) => {
  const world = world0($, on)
  await $.session.start(START)
  const { ui } = await openSetup($, world)
  await next(ui, world)
  await next(ui, world)

  expect(await ui.find({ key: 'model' })).toBeUndefined()
  expect(await ui.find({ key: 'model-typed' })).toBeDefined()
  await ui.unmount()
})

test('an invalid typed model is refused with a message', async ($, on) => {
  const world = world0($, on)
  await $.session.start(START)
  const { ui } = await openSetup($, world)
  await next(ui, world)
  await next(ui, world)
  await ui.input({ key: 'model-typed', text: '-rf', kind: 'change' })
  await next(ui, world)

  expect(await ui.find({ type: 'Text', text: /^A model id/ })).toBeDefined()
  expect(await stepOf(ui)).toBe('Setup, step 4 of 6: model')
  await ui.unmount()
})

test('the model test runs the delegate on a dummy item', async ($, on) => {
  const world = world0($, on)
  // cmux opens a pane, and opencode answers when the test lets it.
  const dirs: string[] = []
  world.exec = argv => {
    if (argv[0] === 'mkdir') dirs.push(argv[argv.length - 1] ?? '')
    if (argv[0] === 'cmux' && argv[1] === 'new-split') return ran('OK surface:7 workspace:1\n')
    if (argv[0] === 'ollama') return ran('', 1)

    return ran()
  }
  let answer: (output: string) => void = () => undefined
  world.spawn = async function* () {
    const output = await new Promise<string>(resolve => {
      answer = resolve
    })
    yield { stream: 'stdout' as const, text: output }

    return { code: 0, signal: null }
  }
  await $.session.start(START)
  const { ui } = await openSetup($, world)
  await next(ui, world)
  await next(ui, world)
  await next(ui, world, 'model-test')
  expect(await ui.find({ type: 'Text', text: 'Testing…' })).toBeDefined()
  // Other presses still work while it runs.
  await next(ui, world, 'setup-back')
  expect(await stepOf(ui)).toBe('Setup, step 2 of 6: persona')
  await next(ui, world)
  expect(await ui.find({ type: 'Text', text: 'Testing…' })).toBeDefined()
  const dir = dirs[0] ?? ''
  expect(dir).toMatch(/^\/home\/me\/.+\/setup-test-\d+$/)
  answer(`${JSON.stringify({ answer: 'A', reasoning: 'First.' })}\n`)
  await world.clock.advance(5000)

  expect(await ui.find({ type: 'Text', text: /^Test answer: A in \d+ s$/ })).toBeDefined()
  // A test answers no item and counts nothing.
  expect(saved(world)).toEqual([])
  await ui.unmount()
})

test('a failed model test says so', async ($, on) => {
  const world = world0($, on, { reply: 'no json here\n' })
  await $.session.start(START)
  const { ui } = await openSetup($, world)
  await next(ui, world)
  await next(ui, world)
  await ui.press({ key: 'model-test' })
  await world.clock.advance(5000)

  expect(await ui.find({ type: 'Text', text: 'Test failed: invalid' })).toBeDefined()
  await ui.unmount()
})

test('the floor cannot be unticked', async ($, on) => {
  const world = world0($, on)
  await $.session.start(START)
  const { ui } = await openSetup($, world)
  for (let i = 0; i < 3; i++) await next(ui, world)

  expect(await stepOf(ui)).toBe('Setup, step 5 of 6: limits')
  for (const floor of ['credentials', 'irreversible', 'publish', 'spending', 'outside-project']) {
    expect(await ui.find({ key: `reserve:${floor}` })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: `[x] ${floor} (always yours)` })).toBeDefined()
  }
  expect((await ui.find({ key: 'reserve:permission' }))?.text).toBe('[ ] permission')
  await ui.unmount()
})

test('setup lists standing rules and deletes one', async ($, on) => {
  const rules = [
    { title: 'Keep the lockfile?', type: 'confirm', reply: { response: 'accepted' } },
    { title: 'Delete the build cache?', type: 'confirm', reply: { response: 'rejected' } },
    { title: 'Which font?', type: 'choice', options: ['Inter', 'Lato'], reply: { selected: ['Lato'] } },
  ]
  const world = world0($, on, { settings: { mode: 'partial', standingRules: rules } })
  await $.session.start(START)
  const { ui } = await openSetup($, world)
  for (let i = 0; i < 3; i++) await next(ui, world)

  expect(await ui.find({ type: 'Text', text: 'Keep the lockfile?: Yes' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Delete the build cache?: No (never used: kept for you)' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Which font?: Lato' })).toBeDefined()
  await next(ui, world, 'rule-delete:1')

  expect(settingsOf(world).standingRules.map(r => r.title)).toEqual(['Keep the lockfile?', 'Which font?'])
  expect(await ui.find({ type: 'Text', text: /build cache/ })).toBeUndefined()
  await ui.unmount()
})

test('setup exports the log to the path given', async ($, on) => {
  const log: LogEntry[] = [{ at: '2026-12-13T09:00:00.000Z', id: 'a', title: 'A', route: 'owner', reason: 'kept for you: publish' }]
  const world = world0($, on)
  world.store[`log:${ROOT}`] = log
  await $.session.start(START)
  const { ui } = await openSetup($, world)
  for (let i = 0; i < 3; i++) await next(ui, world)
  await ui.input({ key: 'export-path', text: '/tmp/log.jsonl', kind: 'change' })
  await next(ui, world, 'export-log')

  expect(world.files['/tmp/log.jsonl']).toBe(`${JSON.stringify(log[0])}\n`)
  expect(await ui.find({ type: 'Text', text: 'Exported 1 entry to /tmp/log.jsonl.' })).toBeDefined()
  await ui.unmount()
})

test('/attention log lists the newest entries', async ($, on) => {
  const world = world0($, on, { initial: list(OLD) })
  const log: LogEntry[] = Array.from({ length: 25 }, (_, i) => ({
    at: `2026-12-13T09:${String(i).padStart(2, '0')}:00.000Z`,
    id: `item-${i}`,
    title: `Item ${i}`,
    route: i % 2 === 0 ? 'delegate' : 'owner',
    ...(i % 2 === 0 ? { outcome: 'answered' as const } : { reason: 'kept for you: publish' }),
  }))
  world.store[`log:${ROOT}`] = log
  await $.session.start(START)
  await $.command.run(mode('log'))
  const ui = await $.ui.mount(PANE)

  const lines = await ui.findAll({ type: 'Text', text: /^\d\d:\d\d:\d\d / })
  expect(lines.length).toBe(20)
  expect(lines[0]?.text).toBe('09:24:00 item-24 delegate answered')
  expect(lines[1]?.text).toBe('09:23:00 item-23 owner kept for you: publish')
  expect(lines[19]?.text).toBe('09:05:00 item-5 owner kept for you: publish')
  expect(await ui.find({ type: 'Text', text: /helper/ })).toBeUndefined()
  await ui.press({ key: 'close-log' })
  await world.clock.settle()
  expect(await ui.find({ type: 'Text', text: /helper/ })).toBeDefined()
  await ui.unmount()
})

test('mobile setup sends you to a terminal', async ($, on) => {
  const world = world0($, on, { settings: { mode: 'partial', persona: 'aec-expert' } })
  await $.session.start(START)
  await $.command.run(mode('setup'))
  const ui = await $.ui.mount({ ...PANE, surface: 'mobile' })

  expect(await ui.find({ type: 'Text', text: 'Run /attention setup in a terminal to change these.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Mode: partial' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Persona: aec-expert/ })).toBeDefined()
  expect(await ui.find({ type: 'Input' })).toBeUndefined()
  expect(await ui.find({ type: 'Select' })).toBeUndefined()
  expect(await ui.find({ key: 'setup-next' })).toBeUndefined()
  await ui.unmount()
  void world
})

test('only the owner origins change the mode: not the SDK host', async ($, on) => {
  const world = world0($, on)
  await $.session.start(START)
  const run = (kind: string, m: string) => $.command.run({ ...mode(`mode ${m}`), origin: { kind } } as unknown as typeof ATTENTION)

  expect((await run('sdk', 'full')).text).toContain('Only you can change')
  expect(world.store[`settings:${ROOT}`]).toBeUndefined()
  expect((await run('composer', 'partial')).text).toBe('Delegation is now partial.')
  expect((await run('bridge', 'full')).text).toBe('Delegation is now full.')
  expect((await run('slack-ping', 'off')).text).toBe('Delegation is now off.')
  expect(settingsOf(world).mode).toBe('off')
})

test('a new persona may not take the name of an existing one', async ($, on) => {
  const world = world0($, on)
  await $.session.start(START)
  const { ui } = await openSetup($, world)
  await next(ui, world)
  await next(ui, world, 'persona:new')
  await next(ui, world)
  await ui.input({ key: 'new-name', text: 'aec-expert', kind: 'change' })
  await ui.input({ key: 'new-field', text: 'corporate tax' })
  await ui.input({ key: 'new-values', text: 'accuracy' })
  await ui.input({ key: 'new-escalate', text: 'deadlines' })
  await next(ui, world)

  expect(await ui.find({ type: 'Text', text: 'A persona with that name exists; pick it in the list or use another name.' })).toBeDefined()
  expect(await stepOf(ui)).toBe('Setup, step 3 of 6: new persona')
  expect(world.store.personas).toBeUndefined()
  await ui.unmount()
})

// Gemini G3: the persona is saved first, so a routing pass the settings kick finds it.
test('G3: a save the settings refuse still keeps the new persona', async ($, on) => {
  const world = world0($, on)
  await $.session.start(START)
  const { ui } = await openSetup($, world)
  await next(ui, world, 'mode:partial')
  await next(ui, world)
  await next(ui, world, 'persona:new')
  await next(ui, world)
  await ui.input({ key: 'new-name', text: 'tax-advisor', kind: 'change' })
  await ui.input({ key: 'new-field', text: 'corporate tax' })
  await ui.input({ key: 'new-values', text: 'accuracy' })
  await ui.input({ key: 'new-escalate', text: 'deadlines' })
  for (let i = 0; i < 3; i++) await next(ui, world)
  expect(await stepOf(ui)).toBe('Setup, step 6 of 6: summary')
  // The list cannot be read now: turning on is refused.
  world.text = 'not json'
  await next(ui, world, 'setup-save')

  expect(await ui.find({ type: 'Text', text: /cannot be read now/ })).toBeDefined()
  expect(personasOf(world).map(p => p.name)).toContain('tax-advisor')
  expect(world.store[`settings:${ROOT}`]).toBeUndefined()
  expect(await stepOf(ui)).toBe('Setup, step 6 of 6: summary')
  // Once the list is repaired, Save again works: the persona is not refused as taken.
  world.text = '[]'
  await next(ui, world, 'setup-save')
  expect(settingsOf(world).persona).toBe('tax-advisor')
  expect(personasOf(world).filter(p => p.name === 'tax-advisor').length).toBe(1)
  await ui.unmount()
})

test('a store that fails is named to the owner, from the command and from Save', async ($, on) => {
  const world = world0($, on, { settings: { mode: 'partial' } })
  await $.session.start(START)
  await world.clock.settle()
  world.store = new Proxy(world.store, {
    set(target, key, value) {
      if (key === `settings:${ROOT}`) throw new Error('store unavailable')
      target[key as string] = value

      return true
    },
  })
  const said = await $.command.run(mode('mode off'))
  expect(said.text).toBe('Delegation settings could not be saved.')
  expect(settingsOf(world).mode).toBe('partial')

  const { ui } = await openSetup($, world)
  for (let i = 0; i < 4; i++) await next(ui, world)
  expect(await stepOf(ui)).toBe('Setup, step 6 of 6: summary')
  await next(ui, world, 'setup-save')
  expect(await ui.find({ type: 'Text', text: 'Delegation settings could not be saved.' })).toBeDefined()
  await ui.unmount()
})

test('a list that fails to read for a reason other than being missing keeps delegation off', async ($, on) => {
  const world = world0($, on, { initial: list(OLD) })
  await $.session.start(START)
  await world.clock.settle()
  world.readFailure = 'EACCES: permission denied'
  const said = await $.command.run(mode('mode partial'))

  expect(said.text).toBe('The action list cannot be read now, so delegation stays off. Repair the file, then try again.')
  expect(world.store[`settings:${ROOT}`]).toBeUndefined()

  // A list that is not there at all is an empty one: delegation turns on with no backlog.
  world.readFailure = undefined
  world.text = undefined
  expect((await $.command.run(mode('mode partial'))).text).toBe('Delegation is now partial.')
  expect(settingsOf(world).backlog).toEqual([])
})

test('G3: Save writes the new persona before the settings that name it', async ($, on) => {
  const world = world0($, on)
  await $.session.start(START)
  await world.clock.settle()
  const order: string[] = []
  world.store = new Proxy(world.store, {
    set(target, key, value) {
      if (key === 'personas' || key === `settings:${ROOT}`) order.push(key)
      target[key as string] = value

      return true
    },
  })
  const { ui } = await openSetup($, world)
  await next(ui, world, 'mode:partial')
  await next(ui, world)
  await next(ui, world, 'persona:new')
  await next(ui, world)
  await ui.input({ key: 'new-name', text: 'tax-advisor', kind: 'change' })
  await ui.input({ key: 'new-field', text: 'corporate tax' })
  await ui.input({ key: 'new-values', text: 'accuracy' })
  await ui.input({ key: 'new-escalate', text: 'deadlines' })
  for (let i = 0; i < 3; i++) await next(ui, world)
  await next(ui, world, 'setup-save')

  expect(settingsOf(world).persona).toBe('tax-advisor')
  expect(order[0]).toBe('personas')
  expect(order).toContain(`settings:${ROOT}`)
  await ui.unmount()
})
