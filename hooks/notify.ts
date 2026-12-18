import type { EngineInterface, Register } from 'claude-code'

import type { ActionItem } from '../types'
import { isOpen } from './format'
import { awayMinutesOf, cleanText, clip, isAway, lastActiveShared, loadNotified, markCancelled, noteActive, takeNotified } from './projects'

// A native notification when a blocked item appears and the owner is away, taken back
// once the item is answered. Nothing here writes the list or sends Claude a prompt:
// item text goes only to the owner's own notification channel, cleaned and clipped.

const MAX_TEXT = 120
const MAX_NAME = 60
const FIXED = 'An item is blocked and waiting on you.'
// The origins of a prompt or a command that are the owner's own hand, as the delegation mode reads them.
const OWNER_ORIGINS = ['composer', 'bridge', 'slack-ping']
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

const keyOf = (root: string, id: string): string => `blocked:${root}:${id}`

const nameOf = (root: string): string => root.split('/').filter(part => part !== '').pop() ?? root

// What a pass needs of the mod: the project, and the list as the pane last read it.
export type NotifyDeps = {
  root: () => Promise<string>
  board: () => Promise<{ items: ActionItem[]; error?: string }>
}

let options: NotifyOptions = notifyOptionsOf({})
// This session's last activity, kept here; the shared one is in the store.
let lastActive: number | undefined
let sharedAt: number | undefined
// The ids open at the first list that could be read: never notified by this session.
let atStart: Set<string> | undefined
// The ids open and unanswered at the last pass that read the list.
let waiting = new Set<string>()
// Whether the announced items have been looked over once against a list that was read.
let isSwept = false
// The ids this session has tried to claim: each is tried once.
const tried = new Set<string>()
// One pass at a time, so a cancel cannot overtake the notification it takes back.
let pass: Promise<void> = Promise.resolve()

export function configureNotify(given: Record<string, unknown>): void {
  options = notifyOptionsOf(given)
}

// The owner did something: kept here, and shared with the other sessions at most once a minute.
async function active($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  lastActive = now
  if (sharedAt !== undefined && now - sharedAt >= 0 && now - sharedAt < SHARE_MS) return
  sharedAt = now
  await noteActive($)
}

// Never throws: recording activity must not hold up what the person did.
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
export async function noteTurn($: EngineInterface): Promise<void> {
  if (!isOwnerTurnNext) return
  isOwnerTurnNext = false
  await noteActivity($)
}

// Activity is a prompt or a command from the owner, a turn their prompt starts, and a press,
// a submitted field or a person's move of the ring in the pane. Typing in a field is not.
// The turn and the ring are heard by register.tsx's own hooks for them (an event is hooked
// once without a matcher), which call noteTurn and noteActivity. Each hook only records and
// passes the event on.
export function watchActivity(on: Parameters<Register>[0], pane: string): void {
  on('prompt.submit', async ($, e, next) => {
    isOwnerTurnNext = OWNER_ORIGINS.includes(e.origin.kind)
    if (isOwnerTurnNext) await noteActivity($)

    return next(e)
  })
  on('command.run', async ($, e, next) => {
    if (OWNER_ORIGINS.includes(e.origin.kind)) await noteActivity($)

    return next(e)
  })
  on('ui.press', { component: 'Pane', requestId: pane }, async ($, e, next) => {
    await noteActivity($)

    return next(e)
  })
  on('ui.input', { component: 'Pane', requestId: pane }, async ($, e, next) => {
    if (e.kind === 'submit') await noteActivity($)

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

// A session start is where the owner's absence is counted from, whatever the list holds: the
// first pass seeds it only once a list can be parsed, and an unseeded clock would read as now.
export async function noteSessionStart($: EngineInterface): Promise<void> {
  lastActive ??= await $.clock.now()
}

// Takes back the notification of every announced item that is no longer open and unanswered,
// once across the sessions: the entry is marked first, and only the session that marked it cancels.
async function cancelGone($: EngineInterface, root: string, open: Set<string>): Promise<void> {
  const notified = await loadNotified($, root)
  for (const [id, entry] of notified) {
    if (entry.cancelled || open.has(id)) continue
    if (!(await markCancelled($, root, id))) continue
    try {
      await $.ui.cancelNotify(keyOf(root, id))
    } catch {
      // A cancel that fails leaves the notification up; the entry stays marked.
    }
  }
}

async function step($: EngineInterface, deps: NotifyDeps): Promise<void> {
  const state = await deps.board()
  // A list that could not be parsed says nothing about what is open.
  if (state.error === 'invalid') return
  const [root, now] = await Promise.all([deps.root(), $.clock.now()])
  const open = state.items.filter(isOpen)
  const unanswered = new Set(open.filter(item => !item.response).map(item => item.id))
  if (atStart === undefined) {
    atStart = new Set(open.map(item => item.id))
    lastActive ??= now
  }
  // Only a list that was read takes notifications back: a failed read shows as a missing list.
  if (state.error === undefined) {
    const isGone = [...waiting].some(id => !unanswered.has(id))
    waiting = unanswered
    // Once at the first clean read (a notification left from before this session), then on each change.
    if (!isSwept || isGone) {
      isSwept = true
      await cancelGone($, root, unanswered)
    }
  }
  if (!options.isOn) return
  const fresh = open.filter(item => item.kind === 'blocked' && !item.response && !atStart?.has(item.id) && !tried.has(item.id))
  if (fresh.length === 0) return
  const shared = await lastActiveShared($)
  const last = Math.max(lastActive ?? now, shared ?? -Infinity)
  if (!isAway(last, now, options.awayMinutes)) return
  for (const item of fresh) {
    tried.add(item.id)
    // The claim is in the store, and read back as this session's, before the notification goes.
    if (!(await takeNotified($, root, item.id))) continue
    const said = notifyText(nameOf(root), item.title, options.includeTitle)
    try {
      await $.ui.notify(said.text, { title: said.title, key: keyOf(root, item.id) })
    } catch {
      // Swallowed: the id stays claimed, so a failing channel is not tried again every pass.
    }
  }
}

// Run after every read of the list; never waited for, and never throws.
export function kickNotify($: EngineInterface, deps: NotifyDeps): void {
  pass = pass.then(() => step($, deps)).catch(() => undefined)
}
