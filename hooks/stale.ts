import type { EngineInterface } from 'claude-code'

import type { ActionItem } from '../types'
import { plural } from './format'
import { claimDay, digestHourOf, listKeyOf, localDay, markNudgeCancelled, staleDaysOf, staleItems } from './digest'
import { type NotifyDeps, isOwnerAway, notifyOptionsOf } from './notify'
import { cleanText, clip, displayOf } from './projects'

// Items that have waited too long: marked in the pane, counted above the list, and, when the
// owner is away, one reminder a day per list file through their own notification channel, not
// before `digestHour`, taken back once nothing is stale. Nothing here writes the list, prompts Claude or runs a process;
// the only write is the once-a-day claim in the store.

const MAX_TITLE = 80
const MAX_TEXT = 200
const UNTITLED = '(untitled)'
// Drawn before the age of a stale item.
export const STALE_MARK = '⚠ '

// `includeTitle` is phase 3's `notifyIncludeTitle`, read by its own parser: off, no item text
// goes into any notification. `hour` is the daily digest's `digestHour`: the reminder waits for it
// too, so a session left running overnight does not ping at midnight.
export type StaleOptions = { isOn: boolean; staleDays: number; includeTitle: boolean; hour: number }

export const staleOptionsOf = (options: Record<string, unknown>): StaleOptions => ({
  isOn: options.nudgeStale !== false,
  staleDays: staleDaysOf(options.staleDays),
  includeTitle: notifyOptionsOf(options).includeTitle,
  hour: digestHourOf(options.digestHour),
})

let options: StaleOptions = staleOptionsOf({})

export function configureStale(given: Record<string, unknown>): void {
  options = staleOptionsOf(given)
}

// The items waiting on the owner that have waited too long, the longest first. An item
// answered in the pane and not yet closed waits on Claude, not the owner: neither marked,
// counted nor reminded of. The marker, the header and the reminder all use this.
export const waitingStale = (items: ActionItem[], now: number): ActionItem[] =>
  staleItems(
    items.filter(item => !item.response),
    now,
    options.staleDays,
  )

// The dim line above the list, when anything is stale.
export const staleHeader = (count: number): string | undefined =>
  count > 0 ? `${count} waiting ${plural(options.staleDays, 'day', 'days')} or more` : undefined

// What the reminder says. The project name and the title are untrusted text: cleaned, then clipped.
// With `includeTitle` off the text carries no item text, only the count.
export function nudgeText(root: string, count: number, title: string, staleDays: number, includeTitle: boolean): { title: string; text: string } {
  // `since` is a UTC date and the days are whole UTC days: an item counts from exactly staleDays.
  const counted = `${plural(count, 'item has', 'items have')} waited ${plural(staleDays, 'day', 'days')} or more`
  const said = clip(cleanText(title), MAX_TITLE) || UNTITLED

  return {
    title: clip(`Waiting on you in ${displayOf(root).name}`, MAX_TEXT),
    text: clip(includeTitle ? `${counted}: ${said}` : counted, MAX_TEXT),
  }
}

const keyOf = (list: string): string => listKeyOf('stale', list)

// The local day this session last tried to claim the reminder: tried once a day at most.
let triedDay: string | undefined
// Whether anything was stale at the last pass that read the list; undefined before the first.
let wasStale: boolean | undefined
// One pass at a time, so a take-back cannot overtake the reminder it takes back, and at most one
// waiting behind it, so a reminder that never settles cannot grow the queue.
let pass: Promise<void> = Promise.resolve()
let isPassQueued = false

// What a pass needs of the mod: the project (for its name), the list's absolute path (what the
// claim and the notification are keyed by), and the list as the pane last read it.
export type StaleDeps = Pick<NotifyDeps, 'root' | 'file' | 'board'>

// A session started (again): what it knew of the day and of the list starts over, as the
// notifications' does (startNotify); the claim in the store decides. A pass under way finishes;
// none waits behind it.
export function startStale(): void {
  triedDay = undefined
  wasStale = undefined
  pass = pass.catch(() => undefined)
  isPassQueued = false
}

async function step($: EngineInterface, deps: StaleDeps): Promise<void> {
  const state = await deps.board()
  // A list that could not be parsed says nothing about what is stale. One that is not there
  // holds nothing (the board is empty): nothing is stale and nothing is sent, as phase 3 treats
  // a missing list as nothing waiting; only a clean read takes a reminder back.
  if (state.error === 'invalid') return
  const [root, list, now] = await Promise.all([deps.root(), deps.file(), $.clock.now()])
  const stale = waitingStale(state.items, now)
  const day = localDay(now)
  // Only a list that was read takes the reminder back (a failed read shows as a missing list):
  // at the first such read, for one left from before, and when the last stale item goes.
  if (state.error === undefined) {
    if (stale.length === 0 && wasStale !== false && (await markNudgeCancelled($, list, day))) {
      try {
        await $.ui.cancelNotify(keyOf(list))
      } catch {
        // A cancel that fails leaves the reminder up; the entry stays marked.
      }
    }
    // Kept only once the take-back went through: a store that refused it is asked again next pass.
    wasStale = stale.length > 0
  }
  const first = stale[0]
  if (!options.isOn || first === undefined) return
  if (triedDay === day) return
  // Not before digestHour, local time; the day is not tried until then.
  if (new Date(now).getHours() < options.hour) return
  if (!(await isOwnerAway($))) return
  // The claim is in the store, and read back as this session's, before the reminder goes. A store
  // that fails the claim leaves the day untried: the next pass claims again. Once the claim's
  // outcome is known the day is tried, a notify that throws included: no retry.
  let isMine: boolean
  try {
    isMine = await claimDay($, 'nudged', list, day)
  } catch {
    return
  }
  triedDay = day
  if (!isMine) return
  const said = nudgeText(root, stale.length, first.title, options.staleDays, options.includeTitle)
  try {
    await $.ui.notify(said.text, { title: said.title, key: keyOf(list) })
  } catch {
    // Swallowed: the day stays claimed, so a failing channel is not tried again every pass.
  }
}

// Run after every read of the list; never waited for, and never throws. A kick while a pass is
// already waiting to run adds nothing: that pass will see the same state.
export function kickStale($: EngineInterface, deps: StaleDeps): void {
  if (isPassQueued) return
  isPassQueued = true
  pass = pass
    .then(async () => {
      isPassQueued = false
      await step($, deps)
    })
    .catch(() => undefined)
}
