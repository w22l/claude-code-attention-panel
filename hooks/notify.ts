import type { EngineInterface, Register } from 'claude-code'

import type { ActionItem } from '../types'
import { notifyKeyOf } from './digest'
import { isOpen } from './format'
import { awayMinutesOf, cleanText, clip, isAway, lastActiveShared, loadNotified, markBatch, markCancelled, nameOf, noteActive, takeNotified, unmarkCancelled } from './projects'

// A native notification when a blocked item appears and the owner is away, taken back
// once the item is answered. Nothing here writes the list or sends Claude a prompt:
// item text goes only to the owner's own notification channel, cleaned and clipped.

const MAX_TEXT = 120
const MAX_NAME = 60
const FIXED = 'An item is blocked and waiting on you.'
// More new blocked items than this in one pass are announced in one notification.
const MAX_SINGLE = 3
// The longest a blocked item waits on the router with delegation on: the delegate's default time
// limit. A classifier that never answers, or a long queue of delegate runs, cannot hold it longer.
const HOLD_MS = 600_000
// A take-back that throws is tried again at most this many times in all, at least RETRY_MS apart;
// then the entry stays marked and nothing more is tried. One that resolves, `isSent` false
// included (no client holds notifications to take back, as in a plain terminal), is done.
const MAX_CANCEL_TRIES = 3
const RETRY_MS = 60_000
// The origins of a prompt or a command that are the owner's own hand: typed at the terminal, or
// sent from their phone or Slack. Only these may change the delegation mode.
export const OWNER_ORIGINS = ['composer', 'bridge', 'slack-ping']
// What counts as the owner being at the keyboard: their own origins, and a follow-up their own
// action in the UI started. The mod's, a plugin's, a peer's or a scheduled prompt does not.
const ACTIVE_ORIGINS = [...OWNER_ORIGINS, 'auto-continuation']
// This session tells the others it was active at most once a minute (the store keeps the newest).
const SHARE_MS = 60_000

export type NotifyOptions = { isOn: boolean; awayMinutes: number; includeTitle: boolean }

export const notifyOptionsOf = (options: Record<string, unknown>): NotifyOptions => ({
  isOn: options.notifyBlocked !== false,
  awayMinutes: awayMinutesOf(options.notifyAwayMinutes),
  includeTitle: options.notifyIncludeTitle !== false,
})

// What the notification says. Both parts are untrusted text: cleaned, then clipped.
export function notifyText(project: string, title: string, includeTitle: boolean): { title: string; text: string } {
  const name = clip(cleanText(project), MAX_NAME)
  const said = includeTitle ? clip(cleanText(title), MAX_TEXT) : ''

  return { title: clip(`Blocked in ${name}`, MAX_TEXT), text: said === '' ? FIXED : said }
}

// Keyed by the list's absolute path, the same for every session and project that reads that list.
// The path and the id are untrusted text (a hand-edited registry, a hand-edited list) and of any
// length: hashed (notifyKeyOf), so the key stays within the host's 64 characters and sending and
// taking back always name the same key. 0.8.0 put them in as text, and the host refused most.
const keyOf = (list: string, id: string): string => notifyKeyOf('blocked', list, id)
const batchKeyOf = (list: string, at: number): string => notifyKeyOf('blocked', list, 'batch', String(at))

// What a pass needs of the mod: the project, the list's absolute path, the list as the pane last
// read it, whether the list file is there (a failed read and a missing file look the same on the
// board), and whether an open item is the owner's to hear of now: with delegation on, only once
// the router has kept it for them.
export type NotifyDeps = {
  root: () => Promise<string>
  file: () => Promise<string>
  board: () => Promise<{ items: ActionItem[]; error?: string }>
  isThere: () => Promise<boolean>
  isOwners: (item: ActionItem) => Promise<boolean>
}

let options: NotifyOptions = notifyOptionsOf({})
// This session's last activity, kept here; the shared one is in the store.
let lastActive: number | undefined
let sharedAt: number | undefined
// The ids open at the first list that could be read: never notified by this session.
let atStart: Set<string> | undefined
// The ids this session has tried to claim: each is tried once.
const tried = new Set<string>()
// When this session first held each item for the router (delegation on), by id.
const heldSince = new Map<string, number>()
// Take-backs that threw, by notification key: how many, and when the last one did.
const cancelFailures = new Map<string, { count: number; at: number }>()
// One pass at a time, so a cancel cannot overtake the notification it takes back, and at most
// one waiting behind it, so a notification that never settles cannot grow the queue.
let pass: Promise<void> = Promise.resolve()
let isPassQueued = false

export function configureNotify(given: Record<string, unknown>): void {
  options = notifyOptionsOf(given)
}

// A session started (again): what it knows of the list, of the owner and of its claims starts
// over, as the routing does. A pass still under way finishes; none waits behind it.
export function startNotify(): void {
  lastActive = undefined
  sharedAt = undefined
  atStart = undefined
  tried.clear()
  heldSince.clear()
  cancelFailures.clear()
  isOwnerTurnNext = false
  // The chain is kept, not replaced: a pass still under way finishes before the next one starts.
  pass = pass.catch(() => undefined)
  isPassQueued = false
}

// The owner did something: kept here, and shared with the other sessions at most once a minute.
async function active($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  lastActive = now
  if (sharedAt !== undefined && now - sharedAt >= 0 && now - sharedAt < SHARE_MS) return
  sharedAt = now
  await noteActive($)
}

// Never throws, and is never waited for: recording activity must not hold up what the person did.
export async function noteActivity($: EngineInterface): Promise<void> {
  try {
    await active($)
  } catch {
    // A store that cannot be written leaves this session's own record standing.
  }
}

// Whether the next turn of the main loop is the one the owner's own prompt starts. A turn the
// mod's or another plugin's prompt starts (a delegate's answer, a capture request, a /loop) is
// not the owner at the keyboard, and must not keep them from counting as away.
let isOwnerTurnNext = false

// A turn of the main loop started: activity only when the owner's prompt started it. Called by
// register.tsx's own `turn.start` hook (an event is hooked once without a matcher).
export function noteTurn($: EngineInterface): void {
  if (!isOwnerTurnNext) return
  isOwnerTurnNext = false
  void noteActivity($)
}

// Activity is a prompt or a command from the owner, a turn their prompt starts, and a press,
// a submitted field or a person's move of the ring in the pane. Typing in a field is not.
// The turn and the ring are heard by register.tsx's own hooks for them (an event is hooked
// once without a matcher), which call noteTurn and noteActivity. Each hook only records and
// passes the event on.
export function watchActivity(on: Parameters<Register>[0], pane: string): void {
  on('prompt.submit', async ($, e, next) => {
    isOwnerTurnNext = ACTIVE_ORIGINS.includes(e.origin.kind)
    if (isOwnerTurnNext) void noteActivity($)

    return next(e)
  })
  on('command.run', async ($, e, next) => {
    if (ACTIVE_ORIGINS.includes(e.origin.kind)) void noteActivity($)

    return next(e)
  })
  on('ui.press', { component: 'Pane', requestId: pane }, async ($, e, next) => {
    void noteActivity($)

    return next(e)
  })
  on('ui.input', { component: 'Pane', requestId: pane }, async ($, e, next) => {
    if (e.kind === 'submit') void noteActivity($)

    return next(e)
  })
}

// Whether the owner counts as away now, by this session's activity and the others' (in the store),
// with the same `notifyAwayMinutes`. A session that has seen nothing yet counts from now.
export async function isOwnerAway($: EngineInterface): Promise<boolean> {
  const now = await $.clock.now()
  lastActive ??= now
  const shared = await lastActiveShared($)

  return isAway(Math.max(lastActive, shared ?? -Infinity), now, options.awayMinutes)
}

// Whether this session itself saw the owner recently: its own last activity (or its start) within
// `notifyAwayMinutes`. Another session's activity does not count here: a toast in this session
// would land where the owner is not looking.
export async function isActiveHere($: EngineInterface): Promise<boolean> {
  const now = await $.clock.now()

  return lastActive !== undefined && !isAway(lastActive, now, options.awayMinutes)
}

// A session start is where the owner's absence is counted from, whatever the list holds: the
// first pass seeds it only once a list can be parsed, and an unseeded clock would read as now.
export async function noteSessionStart($: EngineInterface): Promise<void> {
  lastActive ??= await $.clock.now()
}

// Takes back the notification of every announced item that is no longer open and unanswered,
// once across the sessions: the entry is marked first, and only the session that marked it cancels.
// An item announced in a batch takes the batch back only once none of the batch is left waiting.
// Whether a key that failed before may be tried now: not within RETRY_MS of its last failure.
const isResting = (key: string, now: number): boolean => {
  const failed = cancelFailures.get(key)

  return failed !== undefined && now - failed.at < RETRY_MS
}

// A take-back that threw: counted, and true while it may still be tried again (the caller then
// marks the entry as not taken back, for a later pass).
const mayRetry = (key: string, now: number): boolean => {
  const count = (cancelFailures.get(key)?.count ?? 0) + 1
  cancelFailures.set(key, { count, at: now })

  return count < MAX_CANCEL_TRIES
}

async function cancelGone($: EngineInterface, list: string, open: Set<string>, now: number): Promise<void> {
  const notified = await loadNotified($, list)
  // The ids this pass marked, by batch: a batch take-back that fails unmarks them.
  const batches = new Map<string, string[]>()
  for (const [id, entry] of notified) {
    if (entry.cancelled || open.has(id)) continue
    if (isResting(entry.batch ?? keyOf(list, id), now)) continue
    if (!(await markCancelled($, list, id))) continue
    if (entry.batch !== undefined) {
      batches.set(entry.batch, [...(batches.get(entry.batch) ?? []), id])
      continue
    }
    const key = keyOf(list, id)
    if (await cancelKey($, key)) cancelFailures.delete(key)
    else if (mayRetry(key, now)) await unmarkCancelled($, list, id)
  }
  if (batches.size === 0) return
  const after = [...(await loadNotified($, list)).values()]
  for (const [batch, ids] of batches) {
    if (after.some(one => one.batch === batch && !one.cancelled)) continue
    if (await cancelKey($, batch)) cancelFailures.delete(batch)
    else if (mayRetry(batch, now)) for (const id of ids) await unmarkCancelled($, list, id)
  }
}

// Whether the take-back is done: it resolved, whether or not a client was there to hand it to
// (`isSent` false is nothing to take back, not a failure). Only a throw (a hook's deny, a failed
// write) is a failure, and the caller bounds its retries.
async function cancelKey($: EngineInterface, key: string): Promise<boolean> {
  try {
    await $.ui.cancelNotify(key)

    return true
  } catch {
    return false
  }
}

async function send($: EngineInterface, said: { title: string; text: string }, key: string): Promise<void> {
  try {
    await $.ui.notify(said.text, { title: said.title, key })
  } catch {
    // Swallowed: the ids stay claimed, so a failing channel is not tried again every pass.
  }
}

// The claim is in the store, and read back as this session's, before any notification goes.
// A claim the store could not take is tried again on the next pass; any other is tried once.
async function claim($: EngineInterface, list: string, item: ActionItem): Promise<boolean> {
  let isMine: boolean
  try {
    isMine = await takeNotified($, list, item.id)
  } catch {
    return false
  }
  tried.add(item.id)

  return isMine
}

async function step($: EngineInterface, deps: NotifyDeps): Promise<void> {
  const state = await deps.board()
  // A list that could not be parsed says nothing about what is open.
  if (state.error === 'invalid') return
  const [root, list, now] = await Promise.all([deps.root(), deps.file(), $.clock.now()])
  const open = state.items.filter(isOpen)
  const unanswered = new Set(open.filter(item => !item.response).map(item => item.id))
  // An id no longer waiting may come back as a new item: it is tried again then (the record decides).
  if (state.error === undefined) {
    for (const id of tried) if (!unanswered.has(id)) tried.delete(id)
    for (const id of heldSince.keys()) if (!unanswered.has(id)) heldSince.delete(id)
  }
  if (atStart === undefined) {
    // A list that is there but could not be read says nothing about what was open at the start;
    // one that does not exist yet starts empty, so its first items can notify.
    if (state.error === 'missing' && (await deps.isThere().catch(() => true))) return
    atStart = new Set(open.map(item => item.id))
    lastActive ??= now
  }
  // Only a list that was read takes notifications back: a failed read shows as a missing list.
  // Every clean read looks, so a notification another session raised, or one left from before
  // this session, is taken back too. A store that fails is looked at again on the next read.
  if (state.error === undefined) await cancelGone($, list, unanswered, now).catch(() => undefined)
  if (!options.isOn) return
  const candidates = open.filter(item => item.kind === 'blocked' && !item.response && !atStart?.has(item.id) && !tried.has(item.id))
  if (candidates.length === 0) return
  const shared = await lastActiveShared($)
  const last = Math.max(lastActive ?? now, shared ?? -Infinity)
  if (!isAway(last, now, options.awayMinutes)) return
  // An item the router may still give the delegate waits; it is looked at again on the next pass.
  // Not past HOLD_MS, though: from the first pass that held it, it is the owner's all the same, and
  // announced then (taken back as usual if the delegate answers it later).
  const fresh: ActionItem[] = []
  for (const item of candidates) {
    if (await deps.isOwners(item).catch(() => false)) {
      heldSince.delete(item.id)
      fresh.push(item)
      continue
    }
    const since = heldSince.get(item.id)
    if (since === undefined) heldSince.set(item.id, now)
    else if (now - since >= HOLD_MS) fresh.push(item)
  }
  const name = nameOf(root)
  // A few are claimed and announced one at a time, each claim landing before its notification.
  if (fresh.length <= MAX_SINGLE) {
    for (const item of fresh) if (await claim($, list, item)) await send($, notifyText(name, item.title, options.includeTitle), keyOf(list, item.id))

    return
  }
  const mine: ActionItem[] = []
  for (const item of fresh) if (await claim($, list, item)) mine.push(item)
  if (mine.length > MAX_SINGLE) {
    const batch = batchKeyOf(list, now)
    const isNoted = await markBatch($, list, mine.map(item => item.id), batch).then(
      () => true,
      () => false,
    )
    if (isNoted) {
      const said = notifyText(name, '', false)

      return send($, { title: said.title, text: `${mine.length} items are blocked in ${clip(cleanText(name), MAX_NAME)}` }, batch)
    }
    // Not noted on the items, a batch could never be taken back: each is announced on its own.
  }
  for (const item of mine) await send($, notifyText(name, item.title, options.includeTitle), keyOf(list, item.id))
}

// Run after every read of the list; never waited for, and never throws.
export function kickNotify($: EngineInterface, deps: NotifyDeps): void {
  if (isPassQueued) return
  isPassQueued = true
  pass = pass.then(async () => {
    isPassQueued = false
    await step($, deps).catch(() => undefined)
  })
}
