import { expect, test } from 'claude-code/testing'

import { notifyKeyOf } from '../hooks/digest'
import { notifyText } from '../hooks/notify'
import type { ProcessRunResult } from 'claude-code'

import { ATTENTION, FILE, PANE, START, list, saved, session } from './world'
import type { Entry } from './world'

const MINUTE = 60_000
// Keyed by the list's absolute path, so projects that share one list share one record; the key is
// a hash of the path and the id, since the host takes at most 64 characters.
const KEY = (id: string) => notifyKeyOf('blocked', FILE, id)
const NOTIFIED = `notified:${FILE}`
const ALWAYS = { options: { notifyAwayMinutes: 0 } }
// Away after two minutes, so a test can walk the clock through several absences quickly.
const SOON = { options: { notifyAwayMinutes: 2 } }
const blocked = (id: string, extra: Entry = {}): Entry => ({ id, kind: 'blocked', title: `Need ${id}`, ...extra })
const DECISION: Entry = { id: 'd', kind: 'decision', title: 'Pick one' }

// The person's ring landing on a control: the event as the engine raises it.
const moveTo = ($: { ui: { focus: (e: never) => Promise<unknown> } }, element: string) =>
  $.ui.focus({ component: 'Pane', requestId: 'attention', plugin: 'attention-panel', element, origin: { kind: 'person' } } as never)
const KEYS = { ...PANE, props: { ...PANE.props, isFocused: true } }

test('a blocked item added while away raises one notification with the project name and the cleaned title', { timeoutMs: 20_000 }, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  await world.clock.advance(10 * MINUTE)
  expect(world.notifies).toEqual([])

  world.text = list(blocked('b', { title: 'Approve\nthe\u001b[31m deploy' }))
  await world.clock.advance(5000)
  expect(world.notifies.map(({ text, title, key }) => ({ text, title, key }))).toEqual([{ text: 'Approve the [31m deploy', title: 'Blocked in proj', key: KEY('b') }])

  // Seen again and again, it is not raised again.
  await world.clock.advance(60_000)
  expect(world.notifies.length).toBe(1)
})

test('none while the owner is active', SOON, async ($, on) => {
  const world = session(on, list(DECISION))
  await $.session.start(START)
  const ui = await $.ui.mount(KEYS)
  const acts: Array<[string, () => Promise<unknown>]> = [
    ['prompt', () => $.prompt.submit({ text: 'go on', origin: { kind: 'composer' } } as never)],
    ['command', () => $.command.run(ATTENTION)],
    ['press', () => ui.press({ key: 'reply:d' })],
    ['focus', () => moveTo($, 'opinion:d')],
  ]
  const ids: string[] = []
  for (const [name, act] of acts) {
    await world.clock.advance(2 * MINUTE)
    await act()
    await world.clock.advance(MINUTE)
    ids.push(name)
    world.text = list(DECISION, ...ids.map(id => blocked(id)))
    await world.clock.advance(5000)
    // A minute after the activity: not away yet.
    expect(world.notifies.map(one => one.key)).toEqual(ids.slice(0, -1).map(KEY))
    await world.clock.advance(MINUTE)
    expect(world.notifies.map(one => one.key)).toEqual(ids.map(KEY))
  }
  await ui.unmount()
})

test('the /attention command still answers with the activity hook beside it', async ($, on) => {
  session(on, list(DECISION))
  await $.session.start(START)
  expect(String((await $.command.run(ATTENTION)).text)).toContain('1 open item')
})

test('a prompt the mod or a plugin sends is not the owner being active', async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  await world.clock.advance(10 * MINUTE)
  await $.prompt.submit({ text: 'from a plugin', origin: { kind: 'plugin', name: 'other' } } as never)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b')])
})

test('none for decision, sign-off or review items', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  world.text = list(DECISION, { id: 's', kind: 'sign-off', title: 'S' }, { id: 'r', kind: 'review', title: 'R' }, { id: 'o', kind: 'other', title: 'O' })
  await world.clock.advance(60_000)
  expect(world.notifies).toEqual([])
})

test('none for items already open at session start', ALWAYS, async ($, on) => {
  const world = session(on, list(blocked('old')))
  await $.session.start(START)
  await world.clock.advance(60_000)
  expect(world.notifies).toEqual([])
  // Nor recorded: another session may still be the one that raised it.
  expect(world.store[NOTIFIED]).toBeUndefined()

  // Closed and raised again with the same id, it is still the one known at the start.
  world.text = list(blocked('old', { done: true }))
  await world.clock.advance(5000)
  world.text = list(blocked('old'))
  await world.clock.advance(5000)
  expect(world.notifies).toEqual([])
})

test('a list that cannot be read at the start does not make its items new later', ALWAYS, async ($, on) => {
  const world = session(on, 'not json')
  await $.session.start(START)
  await world.clock.advance(10_000)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  // The first list that could be read is the one open at the start.
  expect(world.notifies).toEqual([])
  world.text = list(blocked('b'), blocked('c'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('c')])
})

test('one notification with two sessions on the project', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  // The other session claimed it first.
  world.store[NOTIFIED] = { b: { at: new Date(world.clock.now()).toISOString(), by: 's2' } }
  await $.session.start(START)
  world.text = list(blocked('b'), blocked('c'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('c')])
  expect((world.store[NOTIFIED] as Record<string, { by: string }>).c?.by).toBe('s1')
  expect((world.store[NOTIFIED] as Record<string, { by: string }>).b?.by).toBe('s2')
})

test('activity in another session keeps this one from notifying', SOON, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  await world.clock.advance(3 * MINUTE)
  // Another session saw the owner a moment ago.
  world.store.active = new Date(world.clock.now()).toISOString()
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies).toEqual([])
  await world.clock.advance(2 * MINUTE)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b')])
})

test('activity here is shared with the other sessions, at most once a minute', async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  await world.clock.advance(5 * MINUTE)
  await $.command.run(ATTENTION)
  const first = world.store.active
  expect(first).toBe(new Date(world.clock.now()).toISOString())
  await world.clock.advance(10_000)
  await $.command.run(ATTENTION)
  expect(world.store.active).toBe(first)
  await world.clock.advance(MINUTE)
  await $.command.run(ATTENTION)
  expect(world.store.active).toBe(new Date(world.clock.now()).toISOString())
})

test("any session cancels an answered item's notification, once", ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  world.text = list(blocked('b'), blocked('c'), blocked('e'))
  // Another session raised all three before this one looked.
  const at = new Date(world.clock.now()).toISOString()
  world.store[NOTIFIED] = { b: { at, by: 's2' }, c: { at, by: 's2' }, e: { at, by: 's2' } }
  await world.clock.advance(5000)
  expect(world.notifies).toEqual([])

  // b is answered, c closed, e removed.
  world.text = list(blocked('b', { response: 'answered', note: 'ok' }), blocked('c', { done: true }))
  await world.clock.advance(5000)
  expect([...world.cancels].sort()).toEqual([KEY('b'), KEY('c'), KEY('e')].sort())
  const entries = world.store[NOTIFIED] as Record<string, { cancelled?: boolean }>
  expect([entries.b?.cancelled, entries.c?.cancelled, entries.e?.cancelled]).toEqual([true, true, true])

  await world.clock.advance(30_000)
  expect(world.cancels.length).toBe(3)
})

test('one notification across a restart', ALWAYS, async ($, on) => {
  const world = session(on, list(blocked('b')))
  // The session before the restart raised it.
  world.sessionId = 's1-restarted'
  world.store[NOTIFIED] = { b: { at: new Date(world.clock.now()).toISOString(), by: 's1' } }
  await $.session.start(START)
  await world.clock.advance(30_000)
  expect(world.notifies).toEqual([])
  // It is still taken back when the item is answered.
  world.text = list(blocked('b', { done: true }))
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([KEY('b')])
})

test('an item answered before the next refresh gets none', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  world.text = list(blocked('a', { response: 'accepted' }), blocked('c', { done: true }))
  await world.clock.advance(5000)
  expect(world.notifies).toEqual([])
  expect(world.store[NOTIFIED]).toBeUndefined()
})

test('a reworded or re-added item still raises one', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  world.text = list(blocked('b', { title: 'Reworded' }))
  await world.clock.advance(5000)
  world.text = '[]'
  await world.clock.advance(5000)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies.length).toBe(1)
})

test('answering cancels the notification by its key', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b')])

  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'yes:b' })
  await world.clock.settle()
  expect(world.cancels).toEqual([KEY('b')])
  await ui.unmount()
})

test('notifyBlocked off silences it', { options: { notifyBlocked: false, notifyAwayMinutes: 0 } }, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  world.text = list(blocked('b'))
  await world.clock.advance(30_000)
  expect(world.notifies).toEqual([])
  expect(world.store[NOTIFIED]).toBeUndefined()
})

test('notifyIncludeTitle off sends the fixed text', { options: { notifyIncludeTitle: false, notifyAwayMinutes: 0 } }, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  world.text = list(blocked('b', { title: 'The secret plan' }))
  await world.clock.advance(5000)
  expect(world.notifies.map(({ text, title }) => ({ text, title }))).toEqual([{ text: 'An item is blocked and waiting on you.', title: 'Blocked in proj' }])
})

test('the id is recorded before notify, and a throwing notify does not break the pass', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  world.isNotifyFailing = true
  world.text = list(blocked('b'), blocked('c'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b'), KEY('c')])
  // Each claim was in the store before its notification was asked for.
  expect(Object.keys(world.notifies[0]?.store[NOTIFIED] as object)).toEqual(['b'])
  expect(Object.keys(world.notifies[1]?.store[NOTIFIED] as object).sort()).toEqual(['b', 'c'])
  // The ids stay recorded: no second try.
  await world.clock.advance(30_000)
  expect(world.notifies.length).toBe(2)
  // The refresh goes on: the pane still sees the list.
  world.text = list(blocked('b'), blocked('c'), DECISION)
  await world.clock.advance(5000)
  expect(world.statuses.at(-1)).toBe('3 waiting on you')
})

test('hostile titles are cleaned and clipped to 120', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  const hostile = `‮evil\u0007\u001b]0;pwn\u0007\r\n ${'x'.repeat(300)}`
  world.text = list(blocked('b', { title: hostile }))
  await world.clock.advance(5000)
  const text = world.notifies[0]?.text ?? ''
  expect(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)).toBe(false)
  expect([...text].length).toBe(120)
  expect(text.startsWith('evil ]0;pwn x')).toBe(true)
})

test('notifyText cleans and clips the project name and the title', () => {
  const said = notifyText('‮proj\nname\u001b', `a\u0000b ${'y'.repeat(200)}`, true)
  expect(said.title).toBe('Blocked in proj name')
  expect([...said.text].length).toBe(120)
  expect(said.text.startsWith('a b yyy')).toBe(true)
  expect([...notifyText('p'.repeat(200), 't', true).title].length).toBeLessThanOrEqual(120)
  expect(notifyText('p', 'secret', false).text).toBe('An item is blocked and waiting on you.')
  // A title that cleans to nothing says the fixed words.
  expect(notifyText('p', '\u0007​', true).text).toBe('An item is blocked and waiting on you.')
})

test('no prompt, no list write', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  world.text = list(blocked('b', { done: true }))
  await world.clock.advance(5000)
  expect(world.notifies.length).toBe(1)
  expect(world.cancels.length).toBe(1)
  expect(world.prompts).toEqual([])
  expect(world.writes).toEqual([])
})

test("the turn the owner's prompt starts is activity; a subagent's turn is not", SOON, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  await world.clock.advance(2 * MINUTE)
  await $.turn.start({ text: 'look', turnId: 's1', agentId: 'a1' })
  world.text = list(blocked('a'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('a')])

  // Typed, then waited its turn: the turn's start counts again.
  await world.clock.advance(2 * MINUTE)
  await $.prompt.submit({ text: 'go on', origin: { kind: 'composer' } } as never)
  await world.clock.advance(1.5 * MINUTE)
  await $.turn.start({ text: 'go on', turnId: 't2' })
  await world.clock.advance(MINUTE)
  world.text = list(blocked('a'), blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('a')])
  await world.clock.advance(MINUTE)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('a'), KEY('b')])
})

test('the turn a mod prompt starts is not the owner being active', { options: { autoCapture: true, notifyAwayMinutes: 2 } }, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  await world.clock.advance(2 * MINUTE)
  // Claude asks and lists nothing: the mod asks Claude itself, and that prompt starts a turn.
  await $.turn.complete({ answer: 'Should I deploy?', durationMs: 1, isAborted: false, turnId: 't0', reason: 'answer' })
  expect(world.prompts.length).toBe(1)
  await $.prompt.submit({ text: world.prompts[0] ?? '', origin: { kind: 'plugin', name: 'attention-panel' } } as never)
  await $.turn.start({ text: world.prompts[0] ?? '', turnId: 't1' })
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b')])
})

test('a notification left from before is taken back at the first list that was read', ALWAYS, async ($, on) => {
  const world = session(on)
  world.store[NOTIFIED] = { gone: { at: new Date(world.clock.now()).toISOString(), by: 'old' } }
  await $.session.start(START)
  await world.clock.advance(10_000)
  // A missing list may be a failed read: nothing is taken back on it.
  expect(world.cancels).toEqual([])
  world.text = '[]'
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([KEY('gone')])
})

// Fix round 1.

test('a failed first read does not make the items already open new', ALWAYS, async ($, on) => {
  const world = session(on, list(blocked('old')))
  world.readFailure = 'EIO: i/o error'
  await $.session.start(START)
  await world.clock.advance(10_000)
  world.readFailure = undefined
  await world.clock.advance(5000)
  expect(world.notifies).toEqual([])
  world.text = list(blocked('old'), blocked('new'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('new')])
})

test('a list that does not exist yet still notifies its first blocked item', ALWAYS, async ($, on) => {
  const world = session(on)
  await $.session.start(START)
  await world.clock.advance(10_000)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b')])
})

test('a claim the store could not write is tried again', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  world.storeSetFails = key => key === NOTIFIED
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies).toEqual([])
  world.storeSetFails = undefined
  await world.clock.advance(5000)
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b')])
})

test('a cancel the store could not read is tried again', ALWAYS, async ($, on) => {
  const world = session(on, list(blocked('b')))
  world.store[NOTIFIED] = { b: { at: new Date(world.clock.now()).toISOString(), by: 's2' } }
  await $.session.start(START)
  await world.clock.advance(5000)
  world.storeHold = key => (key === NOTIFIED ? Promise.reject(new Error('store read failed')) : undefined)
  world.text = list(blocked('b', { done: true }))
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([])
  world.storeHold = undefined
  await world.clock.advance(5000)
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([KEY('b')])
})

test("an answered item another session announced is taken back though this one never saw it open", ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  await world.clock.advance(5000)
  // Raised and answered between two reads of this session; the session that announced it has exited.
  world.store[NOTIFIED] = { b: { at: new Date(world.clock.now()).toISOString(), by: 'gone' } }
  world.text = list(blocked('b', { response: 'accepted' }))
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([KEY('b')])
})

test('a notification that never settles holds at most one pass waiting behind it', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  let release = () => {}
  world.notifyHold = new Promise<void>(done => {
    release = done
  })
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies.length).toBe(1)
  await world.clock.advance(60_000)
  let reads = 0
  world.storeHold = key => {
    if (key === NOTIFIED) reads += 1

    return undefined
  }
  release()
  await world.clock.settle()
  expect(reads).toBeLessThanOrEqual(1)
})

test('recording activity never holds up the prompt, the command or the press', async ($, on) => {
  const world = session(on, list(DECISION))
  await $.session.start(START)
  const ui = await $.ui.mount(KEYS)
  // A store that never answers.
  world.storeHold = key => (key === 'active' ? new Promise<void>(() => {}) : undefined)
  await world.clock.advance(2 * MINUTE)
  expect(String((await $.command.run(ATTENTION)).text)).toContain('1 open item')
  await $.prompt.submit({ text: 'go on', origin: { kind: 'composer' } } as never)
  expect(world.prompts).toContain('go on')
  await $.turn.start({ text: 'go on', turnId: 't1' })
  await ui.press({ key: 'reply:d' })
  await moveTo($, 'opinion:d')
  await ui.unmount()
})

test('a typed answer sent from the pane is activity', SOON, async ($, on) => {
  const TEXT: Entry = { id: 't', kind: 'decision', title: 'Base URL', answer: { type: 'text' } }
  const world = session(on, list(TEXT))
  await $.session.start(START)
  const ui = await $.ui.mount(PANE)
  await world.clock.advance(2 * MINUTE)
  await ui.input({ key: 'text:t', text: 'https://example.test' })
  await world.clock.advance(MINUTE)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies).toEqual([])
  await world.clock.advance(MINUTE)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b')])
  await ui.unmount()
})

test('a follow-up the person started is activity', SOON, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  await world.clock.advance(2 * MINUTE)
  await $.prompt.submit({ text: 'continue', origin: { kind: 'auto-continuation' } } as never)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies).toEqual([])
})

test("the notification is headed with the project's name as the view shows it", ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies[0]?.title).toBe('Blocked in proj')
})

// Final review wave.

const ran = (stdout = '', exitCode = 0): ProcessRunResult => ({ exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false })
const QUESTION: Entry = { id: 'q', kind: 'blocked', title: 'Which database for the cache layer?', answer: { type: 'choice', options: ['Postgres', 'Redis'] } }

// A world with delegation partial: the classifier waits until released, and opencode answers at once.
function delegating(on: Parameters<typeof session>[0], mode = 'partial') {
  const world = session(on, '[]')
  world.store['settings:/proj'] = { mode }
  world.exec = argv => {
    if (argv[0] === 'cmux' && argv[1] === 'new-split') return ran('', 1)
    if (argv[0] === 'opencode') return ran(`${JSON.stringify({ answer: 'Postgres', reasoning: 'Team standard.' })}\n`)
    if (argv[0] === 'mkdir' || argv[0] === 'cmux' || argv[0] === 'rm') return ran()

    return ran('', 1)
  }
  let release = () => {}
  world.classifyHold = new Promise<void>(done => {
    release = done
  })

  return Object.assign(world, { release: () => release() })
}

test('I2: two projects sharing one list file share one notification and one cancel', { options: { notifyAwayMinutes: 0, file: '/shared/items.json' } }, async ($, on) => {
  const world = session(on)
  world.files['/shared/items.json'] = '[]'
  // The session of another project on the same list claimed it first.
  world.store['notified:/shared/items.json'] = { b: { at: new Date(world.clock.now()).toISOString(), by: 'other-project' } }
  await $.session.start(START)
  await world.clock.advance(5000)
  world.files['/shared/items.json'] = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies).toEqual([])
  world.files['/shared/items.json'] = list(blocked('b', { done: true }))
  await world.clock.advance(10_000)
  expect(world.cancels).toEqual([notifyKeyOf('blocked', '/shared/items.json', 'b')])
})

test('I3: a blocked item the delegate answers never pings the owner', ALWAYS, async ($, on) => {
  const world = delegating(on)
  await $.session.start(START)
  await world.clock.advance(5000)
  world.text = list(QUESTION)
  // The classifier is slow: the router has not judged the item yet.
  await world.clock.advance(5000)
  await world.clock.advance(5000)
  expect(world.notifies).toEqual([])
  world.release()
  await world.clock.settle()
  await world.clock.advance(5000)
  await world.clock.advance(5000)
  expect(saved(world)[0]?.answeredBy).toBe('delegate:generalist')
  await world.clock.advance(30_000)
  expect(world.notifies).toEqual([])
})

test('I3: a blocked item the router keeps for the owner pings once', ALWAYS, async ($, on) => {
  const world = delegating(on)
  world.label = 'unsure'
  await $.session.start(START)
  await world.clock.advance(5000)
  world.text = list(QUESTION)
  await world.clock.advance(5000)
  expect(world.notifies).toEqual([])
  world.release()
  await world.clock.settle()
  await world.clock.advance(5000)
  await world.clock.advance(30_000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('q')])
})

test('I3: with delegation off the notification goes at once, as before', ALWAYS, async ($, on) => {
  const world = delegating(on, 'off')
  await $.session.start(START)
  await world.clock.advance(5000)
  world.text = list(QUESTION)
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('q')])
})

test('M1: more than 3 new blocked items in one pass raise one notification, taken back when all are answered', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  await world.clock.advance(5000)
  const ids = ['a', 'b', 'c', 'd', 'e']
  world.text = list(...ids.map(id => blocked(id)))
  await world.clock.advance(5000)
  expect(world.notifies).toHaveLength(1)
  const batch = world.notifies[0]?.key ?? ''
  expect(batch.startsWith('blocked:')).toBe(true)
  expect(batch.length).toBeLessThanOrEqual(64)
  expect(ids.map(KEY)).not.toContain(batch)
  expect(world.notifies[0]?.text).toBe('5 items are blocked in proj')
  expect(world.notifies[0]?.title).toBe('Blocked in proj')
  // Each id is recorded on its own.
  expect(Object.keys(world.store[NOTIFIED] as object).sort()).toEqual(ids)

  world.text = list(blocked('a', { done: true }), blocked('b', { done: true }), blocked('c', { done: true }), blocked('d', { done: true }), blocked('e'))
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([])
  world.text = list(blocked('e', { done: true }))
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([batch])
  await world.clock.advance(30_000)
  expect(world.cancels).toEqual([batch])

  // Three at once are still notified one by one.
  world.text = list(blocked('x'), blocked('y'), blocked('z'))
  await world.clock.advance(5000)
  expect(world.notifies.slice(1).map(one => one.key)).toEqual([KEY('x'), KEY('y'), KEY('z')])
})

test('M2: an id reused a day after its notification was taken back notifies again', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  const old = new Date(world.clock.now() - 25 * 60 * MINUTE).toISOString()
  const recent = new Date(world.clock.now() - 60 * MINUTE).toISOString()
  world.store[NOTIFIED] = { b: { at: old, by: 'gone', cancelled: true }, c: { at: recent, by: 'gone', cancelled: true } }
  await $.session.start(START)
  await world.clock.advance(5000)
  world.text = list(blocked('b'), blocked('c'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b')])
  const entries = world.store[NOTIFIED] as Record<string, { by: string; cancelled?: boolean }>
  expect(entries.b?.by).toBe('s1')
  expect(entries.b?.cancelled).toBeUndefined()
  expect(entries.c?.by).toBe('gone')
})

test('M12: a second session start takes what is open then as known', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  await world.clock.advance(5000)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b')])
  // Restarted with c open: c was there at this start, and is never notified by it.
  world.text = list(blocked('b'), blocked('c'))
  await $.session.start(START)
  await world.clock.advance(5000)
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b')])
  world.text = list(blocked('b'), blocked('c'), blocked('d'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b'), KEY('d')])
})

// Final wave, round 2.

test('H1: a held item is announced once the hold has lasted 10 minutes, even if the router never answers', ALWAYS, async ($, on) => {
  const world = delegating(on)
  await $.session.start(START)
  await world.clock.advance(5000)
  world.text = list(QUESTION)
  // The classifier never answers: the router never judges the item.
  await world.clock.advance(5000)
  await world.clock.advance(590_000)
  expect(world.notifies).toEqual([])
  await world.clock.advance(15_000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('q')])
  await world.clock.advance(60_000)
  expect(world.notifies).toHaveLength(1)
})

// PR #4 review wave.

test('G1: a restart while a pass is under way does not start a second pass beside it', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  await world.clock.advance(5000)
  let release = () => {}
  world.notifyHold = new Promise<void>(done => {
    release = done
  })
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies).toHaveLength(1)
  await $.session.start(START)
  world.text = list(blocked('b'), blocked('c'))
  await world.clock.advance(5000)
  await world.clock.advance(5000)
  // The pass that is sending b still runs: nothing else runs beside it.
  expect(world.notifies).toHaveLength(1)
  world.notifyHold = undefined
  release()
  await world.clock.settle()
  await world.clock.advance(5000)
})

test('G3: a hostile id or list path never reaches the key as text (it is hashed), the same for sending and taking back', { options: { notifyAwayMinutes: 0, file: '/shared/it\u200bems\u0007.json' } }, async ($, on) => {
  const world = session(on)
  const path = '/shared/it\u200bems\u0007.json'
  world.files[path] = '[]'
  await $.session.start(START)
  await world.clock.advance(5000)
  world.files[path] = list(blocked('b\u202e\u0007x'))
  await world.clock.advance(5000)
  const key = world.notifies[0]?.key ?? ''
  expect(key).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
  expect(key).toBe(notifyKeyOf('blocked', path, 'b\u202e\u0007x'))
  expect(key).toMatch(/^blocked:[0-9a-z]+$/)
  world.files[path] = list(blocked('b\u202e\u0007x', { done: true }))
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([key])
})

test('G6: a take-back that fails is tried again on a later pass, and made once', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b')])
  world.isCancelFailing = true
  world.text = list(blocked('b', { done: true }))
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([])
  expect((world.store[NOTIFIED] as Record<string, { cancelled?: boolean }>).b?.cancelled).toBeUndefined()
  world.isCancelFailing = false
  // Tried again no sooner than a minute after the failure.
  await world.clock.advance(60_000)
  expect(world.cancels).toEqual([KEY('b')])
  await world.clock.advance(30_000)
  expect(world.cancels).toEqual([KEY('b')])
})

// Live check: no retry storm.

test('a take-back that always fails is tried at most 3 times, then left', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  await $.session.start(START)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  expect(world.notifies.map(one => one.key)).toEqual([KEY('b')])
  world.isCancelFailing = true
  world.text = list(blocked('b', { done: true }))
  for (let n = 0; n < 120; n++) await world.clock.advance(5000)
  expect(world.cancelCalls).toBe(3)
  expect((world.store[NOTIFIED] as Record<string, { cancelled?: boolean }>).b?.cancelled).toBe(true)
})

test('a take-back with no client to hand it to is done, not retried', ALWAYS, async ($, on) => {
  const world = session(on, '[]')
  world.cancelSent = false
  await $.session.start(START)
  world.text = list(blocked('b'))
  await world.clock.advance(5000)
  world.text = list(blocked('b', { done: true }))
  for (let n = 0; n < 120; n++) await world.clock.advance(5000)
  expect(world.cancelCalls).toBe(1)
  expect((world.store[NOTIFIED] as Record<string, { cancelled?: boolean }>).b?.cancelled).toBe(true)
})

// 0.8.0 keyed a notification `blocked:<list>:<id>`: over 64 characters for most real paths, so the
// host refused it and nothing was ever sent. The key is now a hash, at most 64 characters.
const LONG = `/Users/someone/code/${'deeply-nested-folder/'.repeat(5)}project/.claude/action-items.json`
const LONG_ID = `item-${'x'.repeat(150)}`

test('a long list path and a long id: the notification goes, under a key of at most 64, and is taken back by the same key', { options: { notifyAwayMinutes: 0, file: LONG } }, async ($, on) => {
  expect(LONG.length).toBeGreaterThan(80)
  const world = session(on, undefined)
  world.files[LONG] = '[]'
  await $.session.start(START)
  await world.clock.advance(5000)
  world.files[LONG] = list(blocked(LONG_ID))
  await world.clock.advance(5000)
  const key = notifyKeyOf('blocked', LONG, LONG_ID)
  expect(key.length).toBeLessThanOrEqual(64)
  expect(world.notifies.map(one => one.key)).toEqual([key])

  world.files[LONG] = list(blocked(LONG_ID, { done: true }))
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([key])
})

test('a batch on a long path stays within 64 and is taken back by its own key', { options: { notifyAwayMinutes: 0, file: LONG } }, async ($, on) => {
  const world = session(on, undefined)
  world.files[LONG] = '[]'
  await $.session.start(START)
  await world.clock.advance(5000)
  const ids = ['a', 'b', 'c', 'd', LONG_ID]
  world.files[LONG] = list(...ids.map(id => blocked(id)))
  await world.clock.advance(5000)
  expect(world.notifies).toHaveLength(1)
  const batch = world.notifies[0]?.key ?? ''
  expect(batch.length).toBeLessThanOrEqual(64)
  world.files[LONG] = list(...ids.map(id => blocked(id, { done: true })))
  await world.clock.advance(5000)
  expect(world.cancels).toEqual([batch])
})

test('notification keys: deterministic, distinct, at most 64 whatever the input', () => {
  const a = notifyKeyOf('blocked', LONG, LONG_ID)
  expect(notifyKeyOf('blocked', LONG, LONG_ID)).toBe(a)
  expect(notifyKeyOf('blocked', LONG, `${LONG_ID}y`)).not.toBe(a)
  expect(notifyKeyOf('blocked', `${LONG}x`, LONG_ID)).not.toBe(a)
  // No ambiguity between the parts: (list "a:b", id "c") is not (list "a", id "b:c").
  expect(notifyKeyOf('blocked', '/a:b', 'c')).not.toBe(notifyKeyOf('blocked', '/a', 'b:c'))
  for (const one of [a, notifyKeyOf('blocked', `/${'z'.repeat(5000)}`, '\u202e\u0007'), notifyKeyOf('stale', LONG), notifyKeyOf('digest', LONG)]) {
    expect(one.length).toBeLessThanOrEqual(64)
    expect(one).toMatch(/^[a-z]+:[0-9a-z]+$/)
  }
})
