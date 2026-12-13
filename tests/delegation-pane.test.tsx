import type { ProcessRunResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import type { LogEntry, Settings } from '../types'
import { ADD, PANE, START, list, saved, session } from './world'
import type { Entry, Tooling } from './world'

const tool = ($: unknown): Tooling => ($ as { tool: Tooling }).tool
type World = ReturnType<typeof session>

const NOW = Date.parse('2026-12-13T10:00:00Z')
const ROOT = '/proj'
const DB = { id: 'pick-db', kind: 'decision', title: 'Which database for the cache layer?', answer_type: 'choice', options: ['Postgres', 'Redis'] }
const REASON = 'It is the team standard.'

const ran = (stdout = '', exitCode = 0): ProcessRunResult => ({ exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false })

// A world with delegation on; opencode answers at once, and cmux opens no pane.
function delegating(on: Parameters<typeof session>[0], options: { initial?: string; settings?: Entry } = {}) {
  const world = session(on, options.initial ?? '[]', NOW)
  world.store[`settings:${ROOT}`] = { mode: 'partial', ...options.settings }
  world.exec = argv => {
    if (argv[0] === 'cmux' && argv[1] === 'new-split') return ran('', 1)
    if (argv[0] === 'opencode') return ran(`${JSON.stringify({ answer: 'Postgres', reasoning: REASON })}\n`)
    if (argv[0] === 'mkdir' || argv[0] === 'cmux' || argv[0] === 'rm') return ran()

    return ran('', 1)
  }

  return world
}

const add = async ($: unknown, world: World, item: Entry) => {
  await tool($).call({ tool: ADD, ...item })
  await world.clock.settle()
}
const logOf = (world: World): LogEntry[] => (world.store[`log:${ROOT}`] as LogEntry[] | undefined) ?? []
const settingsOf = (world: World): Settings => world.store[`settings:${ROOT}`] as Settings

// A session in which the delegate has answered the database question.
async function answered($: { session: { start: (options: typeof START) => Promise<unknown> } }, on: Parameters<typeof session>[0], settings: Entry = {}) {
  const world = delegating(on, { settings })
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  expect(saved(world)[0]?.answeredBy).toBe('delegate:generalist')

  return world
}

test('a delegated answer shows who answered and why', async ($, on) => {
  await answered($, on)
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /^Answered by/ }))?.text).toBe('Answered by generalist')
  expect((await ui.find({ type: 'Text', text: /team standard/ }))?.text).toBe(REASON)
  expect((await ui.find({ key: 'overturn:pick-db' }))?.text).toBe('Overturn')
  expect(await ui.find({ key: 'change:pick-db' })).toBeDefined()
  await ui.unmount()
})

test('a rule answer says so and can be overturned; an owner answer has no overturn', async ($, on) => {
  const rule = { id: 'rule-q', kind: 'decision', title: 'Keep the lockfile?', answer: { type: 'confirm' }, response: 'accepted', answeredBy: 'rule' }
  const mine = { id: 'mine', kind: 'decision', title: 'Pick a colour', answer: { type: 'confirm' }, response: 'accepted' }
  delegating(on, { initial: list(rule, mine) })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /^Answered by/ }))?.text).toBe('Answered by a standing rule')
  expect(await ui.find({ key: 'overturn:rule-q' })).toBeDefined()
  expect(await ui.find({ key: 'change:mine' })).toBeDefined()
  expect(await ui.find({ key: 'overturn:mine' })).toBeUndefined()
  await ui.unmount()
})

test('overturn reopens the item for the owner and tells Claude', async ($, on) => {
  const world = await answered($, on)
  world.prompts.length = 0
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'overturn:pick-db' })

  const item = saved(world)[0] ?? {}
  for (const field of ['response', 'selected', 'note', 'respondedAt', 'answeredBy', 'reasoning']) expect(item[field]).toBeUndefined()
  expect(item.title).toBe(DB.title)
  expect(settingsOf(world).ownerOnly).toEqual(['pick-db'])
  expect(logOf(world).find(entry => entry.outcome === 'answered')?.overturned).toBe(true)
  expect(world.prompts).toEqual([
    'In the attention panel I overturned the delegate\'s answer to action item "pick-db". Read the item in .claude/action-items.json; wait for my answer before acting on it again.',
  ])
  for (const word of ['database', 'cache', 'Postgres', 'Redis', 'standard']) expect(world.prompts.join('\n')).not.toContain(word)

  // The owner has it now: the question is drawn again, and the delegate leaves it alone.
  expect(await ui.find({ key: 'pick:pick-db:0' })).toBeDefined()
  expect(await ui.find({ key: 'overturn:pick-db' })).toBeUndefined()
  await world.clock.advance(10000)
  expect(saved(world)[0]?.response).toBeUndefined()
  await ui.unmount()
})

test('overturn tells Claude even with tellClaude off, and names an unsafe id as one item', { options: { tellClaude: false } }, async ($, on) => {
  const world = delegating(on, { initial: list({ id: 'x y"z', kind: 'decision', title: 'Secret title text', answer: { type: 'confirm' }, response: 'accepted', answeredBy: 'rule' }) })
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'overturn:x y"z' })

  expect(world.prompts).toEqual([
    "In the attention panel I overturned the delegate's answer to action item one item. Read the item in .claude/action-items.json; wait for my answer before acting on it again.",
  ])
  await ui.unmount()
})

test('overturn still reopens the item when the log cannot be written', async ($, on) => {
  const world = await answered($, on)
  world.store = new Proxy(world.store, {
    set(target, key, value) {
      if (key === `log:${ROOT}`) throw new Error('store unavailable')
      target[key as string] = value

      return true
    },
  })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'overturn:pick-db' })

  expect(saved(world)[0]?.response).toBeUndefined()
  expect(settingsOf(world).ownerOnly).toEqual(['pick-db'])
  await ui.unmount()
})

test('a kept item shows its reason', async ($, on) => {
  const world = delegating(on)
  await $.session.start(START)
  await add($, world, { id: 'ship', kind: 'decision', title: 'Deploy the staging build now?', answer_type: 'confirm' })
  await world.clock.advance(5000)
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /^kept for you/ }))?.text).toBe('kept for you: publish')
  await ui.unmount()
})

test('the header shows mode, persona and count', async ($, on) => {
  const world = await answered($, on)
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /^Delegation:/ }))?.text).toBe('Delegation: partial · generalist · 1/20')
  expect(await ui.find({ type: 'Text', text: /another session/ })).toBeUndefined()
  expect(world.statuses.at(-1)).toBe('1 waiting on you · delegation partial')
  await ui.unmount()
})

test('the header says when another session delegates, and nothing shows with delegation off', async ($, on) => {
  const elsewhere = delegating(on)
  elsewhere.store[`lock:${ROOT}`] = { session: 's2', at: NOW }
  await $.session.start(START)
  await add($, elsewhere, DB)
  await elsewhere.clock.advance(5000)
  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ type: 'Text', text: /another session/ }))?.text).toBe('Delegation runs in another session')
  await ui.unmount()
})

test('with delegation off the pane shows no delegation line', async ($, on) => {
  const world = delegating(on, { settings: { mode: 'off' }, initial: list({ id: 'a', kind: 'decision', title: 'Pick', answer: { type: 'confirm' } }) })
  await $.session.start(START)
  await world.clock.advance(5000)
  const ui = await $.ui.mount(PANE)

  expect(await ui.find({ type: 'Text', text: /Delegation/ })).toBeUndefined()
  expect(world.statuses.at(-1)).toBe('1 waiting on you')
  await ui.unmount()
})

test('the paused band resumes delegation', async ($, on) => {
  const world = await answered($, on, { budget: 1 })
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /^Delegation paused/ }))?.text).toBe('Delegation paused: budget used up')
  expect((await ui.find({ key: 'resume' }))?.text).toBe('Resume')
  expect((await ui.find({ type: 'Text', text: /^Delegation:/ }))?.text).toBe('Delegation: partial · generalist · 1/1')
  await ui.press({ key: 'resume' })

  expect(await ui.find({ key: 'resume' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Delegation paused/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^Delegation:/ }))?.text).toBe('Delegation: partial · generalist · 0/1')

  // Delegation works again: a new item is answered.
  await add($, world, { ...DB, id: 'next', title: 'Which queue library for the jobs?' })
  await world.clock.advance(5000)
  expect(saved(world)[1]?.answeredBy).toBe('delegate:generalist')
  await ui.unmount()
})

test('a missing opencode is shown with no Resume', async ($, on) => {
  const world = delegating(on)
  world.exec = argv => {
    if (argv[0] === 'opencode') throw new Error('spawn opencode ENOENT')

    return argv[0] === 'cmux' && argv[1] === 'new-split' ? ran('', 1) : ran()
  }
  await $.session.start(START)
  await add($, world, DB)
  await world.clock.advance(5000)
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /^Delegation paused/ }))?.text).toBe('Delegation paused: opencode was not found')
  expect(await ui.find({ key: 'resume' })).toBeUndefined()
  await ui.unmount()
})

test('three failed runs are named in the band, with Resume', async ($, on) => {
  const world = delegating(on)
  world.exec = argv => (argv[0] === 'opencode' ? { ...ran('', 1), stderr: 'model crashed' } : argv[0] === 'cmux' && argv[1] === 'new-split' ? ran('', 1) : ran())
  await $.session.start(START)
  for (let n = 1; n <= 3; n++) {
    await add($, world, { ...DB, id: `q${n}` })
    await world.clock.advance(1000)
  }
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /^Delegation paused/ }))?.text).toBe('Delegation paused: 3 delegate runs failed in a row')
  expect(await ui.find({ key: 'resume' })).toBeDefined()
  await ui.unmount()
})

test('mobile shows the marks but draws no Input', async ($, on) => {
  const text = { id: 'free', kind: 'decision', title: 'What is the password for the demo account?', answer_type: 'text' }
  const world = await answered($, on)
  await add($, world, text)
  const ui = await $.ui.mount({ ...PANE, surface: 'mobile' })

  expect((await ui.find({ type: 'Text', text: /^Answered by/ }))?.text).toBe('Answered by generalist')
  expect(await ui.find({ key: 'overturn:pick-db' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^Delegation:/ }))?.text).toBe('Delegation: partial · generalist · 1/20')
  expect(await ui.find({ key: 'text:free' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /in the chat/ })).toBeDefined()
  await ui.unmount()
})

test('overturn keeps the item for the owner before it reopens it', async ($, on) => {
  const world = await answered($, on)
  // What the list said when the owner-only id was written.
  const seen: unknown[] = []
  world.store = new Proxy(world.store, {
    set(target, key, value) {
      if (key === `settings:${ROOT}`) seen.push(saved(world)[0]?.answeredBy)
      target[key as string] = value

      return true
    },
  })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'overturn:pick-db' })

  expect(seen).toEqual(['delegate:generalist'])
  expect(settingsOf(world).ownerOnly).toEqual(['pick-db'])
  expect(saved(world)[0]?.answeredBy).toBeUndefined()
  await ui.unmount()
})

test('overturn still reopens the item when it cannot be kept for the owner, and says so', async ($, on) => {
  const world = await answered($, on)
  world.store = new Proxy(world.store, {
    set(target, key, value) {
      if (key === `settings:${ROOT}`) throw new Error('store unavailable')
      target[key as string] = value

      return true
    },
  })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'overturn:pick-db' })

  expect(world.toasts.at(-1)).toBe('Could not keep this item for you; delegation may answer it again.')
  expect(saved(world)[0]?.response).toBeUndefined()
  expect(saved(world)[0]?.answeredBy).toBeUndefined()
  expect(world.prompts.at(-1)).toContain('overturned')
  await ui.unmount()
})

test('with delegation on, the owner answers are logged too', async ($, on) => {
  const world = delegating(on)
  await $.session.start(START)
  await add($, world, { id: 'ship', kind: 'decision', title: 'Deploy the staging build now?', answer_type: 'confirm' })
  await world.clock.advance(5000)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'yes:ship' })

  expect(saved(world)[0]?.response).toBe('accepted')
  expect(logOf(world).at(-1)).toMatchObject({ id: 'ship', title: 'Deploy the staging build now?', route: 'answered-by-owner', answer: { response: 'accepted' } })
  await ui.unmount()
})

test('with delegation off, an owner answer writes no log', async ($, on) => {
  const world = delegating(on, { settings: { mode: 'off' }, initial: list({ id: 'a', kind: 'decision', title: 'Pick', answer: { type: 'confirm' } }) })
  await $.session.start(START)
  await world.clock.advance(5000)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'yes:a' })

  expect(saved(world)[0]?.response).toBe('accepted')
  expect(world.store[`log:${ROOT}`]).toBeUndefined()
  await ui.unmount()
})
