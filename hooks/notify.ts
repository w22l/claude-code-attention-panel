import type { EngineInterface, Register } from 'claude-code'

import type { ActionItem } from '../types'
import { isOpen } from './format'
import { awayMinutesOf, cleanText, clip, isAway, lastActiveShared, loadNotified, markCancelled, nameOf, noteActive, takeNotified } from './projects'

// A native notification when a blocked item appears and the owner is away, taken back
// once the item is answered. Nothing here writes the list or sends Claude a prompt:
// item text goes only to the owner's own notification channel, cleaned and clipped.

const MAX_TEXT = 120
const MAX_NAME = 60
const FIXED = 'An item is blocked and waiting on you.'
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

const keyOf = (root: string, id: string): string => `blocked:${root}:${id}`

// What a pass needs of the mod: the project, the list as the pane last read it, and whether the
// list file is there (a failed read and a missing file look the same on the board).
export type NotifyDeps = {
  root: () => Promise<string>
  board: () => Promise<{ items: ActionItem[]; error?: string }>
  isThere: () => Promise<boolean>
}

let options: NotifyOptions = notifyOptionsOf({})
// This session's last activity, kept here; the shared one is in the store.
let lastActive: number | undefined
let sharedAt: number | undefined
// The ids open at the first list that could be read: never notified by this session.
let atStart: Set<string> | undefined
// The ids this session has tried to claim: each is tried once.
const tried = new Set<string>()
// One pass at a time, so a cancel cannot overtake the notification it takes back, and at most
// one waiting behind it, so a notification that never settles cannot grow the queue.
let pass: Promise<void> = Promise.resolve()
let isPassQueued = false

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
    // A list that is there but could not be read says nothing about what was open at the start;
    // one that does not exist yet starts empty, so its first items can notify.
    if (state.error === 'missing' && (await deps.isThere().catch(() => true))) return
    atStart = new Set(open.map(item => item.id))
    lastActive ??= now
  }
  // Only a list that was read takes notifications back: a failed read shows as a missing list.
  // Every clean read looks, so a notification another session raised, or one left from before
  // this session, is taken back too. A store that fails is looked at again on the next read.
  if (state.error === undefined) await cancelGone($, root, unanswered).catch(() => undefined)
  if (!options.isOn) return
  const fresh = open.filter(item => item.kind === 'blocked' && !item.response && !atStart?.has(item.id) && !tried.has(item.id))
  if (fresh.length === 0) return
  const shared = await lastActiveShared($)
  const last = Math.max(lastActive ?? now, shared ?? -Infinity)
  if (!isAway(last, now, options.awayMinutes)) return
  for (const item of fresh) {
    // The claim is in the store, and read back as this session's, before the notification goes.
    // A claim the store could not take is tried again on the next pass.
    let isMine: boolean
    try {
      isMine = await takeNotified($, root, item.id)
    } catch {
      continue
    }
    tried.add(item.id)
    if (!isMine) continue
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
  if (isPassQueued) return
  isPassQueued = true
  pass = pass.then(async () => {
    isPassQueued = false
    await step($, deps).catch(() => undefined)
  })
}
