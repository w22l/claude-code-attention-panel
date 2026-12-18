import type { EngineInterface } from 'claude-code'

import { DELIVER_EVERY_MS, activityFor, claimDay, digestHourOf, localDay } from './digest'
import { isOwnerAway } from './notify'
import { cleanText, clip, displayOf } from './projects'

// Once a day, from `digestHour` (local time), the owner is told this project's digest is ready:
// a toast when they are active, a native notification when away. Only a day with activity in
// the last 24 hours is delivered, and claimed; quiet days send nothing and claim nothing.
// Nothing here writes a list, prompts Claude or runs a process; the only write is the claim.

export const READY = 'Daily digest ready: /attention digest'
const MAX_NAME = 60
const DATE = /^\d{4}-\d{2}-\d{2}$/

export type DailyOptions = { isOn: boolean; hour: number }

export const dailyOptionsOf = (given: Record<string, unknown>): DailyOptions => ({ isOn: given.digestDaily !== false, hour: digestHourOf(given.digestHour) })

// What a pass needs of the mod: the project, and the absolute path of its list.
export type DailyDeps = { root: () => Promise<string>; file: () => Promise<string> }

let options: DailyOptions = dailyOptionsOf({})
// When this session last checked, and the day it knows is settled (claimed, here or elsewhere).
let checkedAt: number | undefined
let doneDay: string | undefined
// One pass at a time.
let pass: Promise<void> = Promise.resolve()

export function configureDaily(given: Record<string, unknown>): void {
  options = dailyOptionsOf(given)
}

// A session start forgets what this process knew: the claim in the store decides after a restart.
export function resetDaily(): void {
  checkedAt = undefined
  doneDay = undefined
}

// Whether the store already holds a claim for this day (or a later one), by any session.
async function isClaimed($: EngineInterface, root: string, day: string): Promise<boolean> {
  const raw: unknown = await $.store.get(`digest:${root}`)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false
  const was = (raw as Record<string, unknown>).day

  return typeof was === 'string' && DATE.test(was) && was >= day
}

export const dailyText = (root: string, seen: { asked: number; answered: number; byDelegates: number; overturned: number }) => ({
  title: clip(`Daily digest · ${clip(cleanText(displayOf(root).name), MAX_NAME)}`, MAX_NAME + 20),
  text: `${seen.asked} asked, ${seen.answered} answered (${seen.byDelegates} by delegates), ${seen.overturned} overturned`,
})

async function step($: EngineInterface, deps: DailyDeps): Promise<void> {
  if (!options.isOn) return
  const now = await $.clock.now()
  if (new Date(now).getHours() < options.hour) return
  const day = localDay(now)
  if (doneDay === day) return
  if (checkedAt !== undefined && now - checkedAt >= 0 && now - checkedAt < DELIVER_EVERY_MS) return
  checkedAt = now
  const root = await deps.root()
  if (await isClaimed($, root, day)) {
    doneDay = day
    return
  }
  const seen = await activityFor($, root, await deps.file(), now)
  // A quiet window: nothing sent, nothing claimed; checked again in ten minutes.
  if (seen.asked + seen.answered + seen.overturned + seen.runs === 0) return
  const isMine = await claimDay($, 'digest', root, day)
  doneDay = day
  if (!isMine) return
  try {
    if (await isOwnerAway($)) {
      const said = dailyText(root, seen)
      await $.ui.notify(said.text, { title: said.title, key: `digest:${root}` })
    } else await $.ui.toast(READY)
  } catch {
    // The day stays claimed: a failing channel is not tried again every pass.
  }
}

// Run on the routine refresh; never waited for, and never throws.
export function kickDaily($: EngineInterface, deps: DailyDeps): void {
  pass = pass.then(() => step($, deps)).catch(() => undefined)
}
