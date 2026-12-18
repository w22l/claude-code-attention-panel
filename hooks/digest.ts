import type { EngineInterface } from 'claude-code'

import type { ActionItem, LogEntry } from '../types'
import { ageOf, daysOf, isOpen } from './format'
import { LOG_LIMIT, readLog } from './log'
import { hash } from './opinion'
import { VIEW_PROJECTS, allItems, cleanText, clip, displayOf, isPath, isTime, shownProjects } from './projects'

// Items that have waited too long, and the last day's digest: all read from the list files
// (by the bounded read) and the decision logs in the store. Nothing here writes a list,
// prompts Claude or runs a process; the only writes are the once-a-day claims in the store.

export const STALE_DAYS_DEFAULT = 2
export const DIGEST_HOUR_DEFAULT = 9
export const MAX_LIST_ITEMS = 500
export const DELIVER_EVERY_MS = 600_000

const DAY = 86_400_000
const MAX_TITLE = 60
const MAX_SHOWN = 5
const MAX_PERSONAS = 3
const MAX_BY = 200
const DATE = /^\d{4}-\d{2}-\d{2}$/
const UNTITLED = '(untitled)'

// A whole number from an option: the number itself, or a string of digits only.
const wholeOf = (raw: unknown): number | undefined => {
  const value = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw

  return typeof value === 'number' && Number.isInteger(value) ? value : undefined
}

// Days before an open item counts as stale: a whole number of at least 1, else 2.
export const staleDaysOf = (raw: unknown): number => {
  const days = wholeOf(raw)

  return days !== undefined && days >= 1 ? days : STALE_DAYS_DEFAULT
}

// The local hour the daily digest is due from: a whole number from 0 to 23, else 9.
export const digestHourOf = (raw: unknown): number => {
  const hour = wholeOf(raw)

  return hour !== undefined && hour >= 0 && hour <= 23 ? hour : DIGEST_HOUR_DEFAULT
}

// The calendar date of a moment in a zone `offset` minutes behind UTC (as getTimezoneOffset gives it).
const dayIn = (now: number, offset: number): string => new Date(now - offset * 60_000).toISOString().slice(0, 10)

// The local calendar date of a moment, `YYYY-MM-DD`: what the once-a-day claims are keyed by.
export const localDay = (now: number): string => dayIn(now, new Date(now).getTimezoneOffset())

// The dates a date-only `since` may carry to count as asked, each once: today's and yesterday's
// local date (yesterday by the calendar, so a day of 23 or 25 hours is still one day), and today's
// and yesterday's UTC date, which is what the tool writes: west of UTC late in the day today's UTC
// date is the local tomorrow, and east of UTC early in the day an item asked within 24 hours may
// carry the UTC date before the local yesterday.
export function askedDays(now: number, offset: number = new Date(now).getTimezoneOffset()): string[] {
  const today = dayIn(now, offset)
  const before = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) - DAY).toISOString().slice(0, 10)
  const utcToday = dayIn(now, 0)

  return [...new Set([today, before(today), utcToday, before(utcToday)])]
}

// Stale: open, and waited at least `staleDays` whole days by the arithmetic of the age the
// pane draws (`ageOf`), so the marker, the count and the reminder agree. No readable date, never.
export function isStale(item: ActionItem, now: number, staleDays: number): boolean {
  if (!isOpen(item)) return false
  const days = daysOf(item.since, now)

  return days !== undefined && days >= staleDays
}

// The stale items, the longest waiting first (the list's order among equals).
export function staleItems(items: ActionItem[], now: number, staleDays: number): ActionItem[] {
  return items
    .filter(one => isStale(one, now, staleDays))
    .map((one, n) => ({ one, n, days: daysOf(one.since, now) as number }))
    .sort((a, b) => b.days - a.days || a.n - b.n)
    .map(({ one }) => one)
}

export type DigestProject = {
  root: string
  display: { name: string; path: string }
  isCurrent: boolean
  error?: 'unreadable'
  asked: string[]
  answered: { title: string; by: string }[]
  // Who answered, over every answer in the window: the top delegates by count, then the rest.
  answeredBy: AnsweredBy
  overturned: string[]
  delegate: { runs: number; escalated: number; failed: number; timedOut: number; comments: number }
  waitingLongest?: { title: string; age: string }
  moreAsked: number
  moreAnswered: number
  moreOverturned: number
  isQuiet: boolean
}

// Within the last 24 hours: exactly 24 hours old is in, a moment more is out, and a time
// still to come is out (a clock or a hand edit ahead of now is not believed).
const inWindow = (at: unknown, now: number): boolean => isTime(at) && Date.parse(at) >= now - DAY && Date.parse(at) <= now

const titleOf = (title: unknown): string => (typeof title === 'string' ? clip(cleanText(title), MAX_TITLE) : '') || UNTITLED

const byOf = (answeredBy: unknown): string => {
  if (answeredBy === 'rule') return 'a rule'
  if (typeof answeredBy === 'string' && answeredBy.startsWith('delegate:')) {
    const persona = cleanText(answeredBy.slice('delegate:'.length))

    return persona === '' ? 'a delegate' : clip(`delegate ${persona}`, MAX_TITLE)
  }

  return 'you'
}

export type AnsweredBy = { you: number; rule: number; delegates: Array<{ persona: string; count: number }>; otherDelegates: number }

// The answers counted by who gave them: the owner, a rule, and each delegate persona (its name
// cleaned and clipped; '' for none). At most MAX_PERSONAS personas, the most answers first (the
// first seen among equals); the answers of the others in `otherDelegates`. The counts sum to all.
function answeredByOf(items: ActionItem[]): AnsweredBy {
  let you = 0
  let rule = 0
  const personas = new Map<string, number>()
  for (const one of items) {
    if (one.answeredBy === 'rule') rule += 1
    else if (typeof one.answeredBy === 'string' && one.answeredBy.startsWith('delegate:')) {
      const persona = clip(cleanText(one.answeredBy.slice('delegate:'.length)), MAX_TITLE)
      personas.set(persona, (personas.get(persona) ?? 0) + 1)
    } else you += 1
  }
  const ranked = [...personas].map(([persona, count], n) => ({ persona, count, n })).sort((a, b) => b.count - a.count || a.n - b.n)
  const delegates = ranked.slice(0, MAX_PERSONAS).map(({ persona, count }) => ({ persona, count }))
  const otherDelegates = ranked.slice(MAX_PERSONAS).reduce((sum, one) => sum + one.count, 0)

  return { you, rule, delegates, otherDelegates }
}

type Window = {
  asked: string[]
  answered: { title: string; by: string }[]
  answeredBy: AnsweredBy
  byDelegates: number
  overturned: string[]
  delegate: DigestProject['delegate']
  waitingLongest?: { title: string; age: string }
}

// What one project did in the window. `items` is undefined when the list could not be read:
// the log still counts. Only the newest LOG_LIMIT log entries are looked at.
function windowOf(items: ActionItem[] | undefined, log: LogEntry[], now: number): Window {
  const list = items ?? []
  const days = new Set(askedDays(now))
  const asked = list.filter(one => typeof one.since === 'string' && days.has(one.since.slice(0, 10))).map(one => titleOf(one.title))
  const answeredItems = list.filter(one => inWindow(one.respondedAt, now))
  const answered = answeredItems.map(one => ({ title: titleOf(one.title), by: byOf(one.answeredBy) }))
  const answeredBy = answeredByOf(answeredItems)
  const byDelegates = answeredItems.filter(one => typeof one.answeredBy === 'string' && one.answeredBy.startsWith('delegate:')).length
  const recent = log.slice(-LOG_LIMIT)
  const overturned = recent
    .filter(e => e.overturned === true && inWindow(isTime(e.overturnedAt) ? e.overturnedAt : e.at, now))
    .map(e => titleOf(e.title))
  const delegate = { runs: 0, escalated: 0, failed: 0, timedOut: 0, comments: 0 }
  for (const e of recent) {
    if (!inWindow(e.at, now)) continue
    if (e.route === 'opinion') delegate.comments += 1
    // A run: a delegate route with an outcome. `stopped` is not one: it is logged before any run
    // begins, when another session holds the lock (route.ts runJob), and that session logs the run.
    // Nor is an `invalid` with no duration: the question changed before the run began.
    if (e.route !== 'delegate' || e.outcome === undefined || e.outcome === 'stopped') continue
    if (e.outcome === 'invalid' && typeof e.durationMs !== 'number') continue
    delegate.runs += 1
    if (e.outcome === 'escalated') delegate.escalated += 1
    else if (e.outcome === 'failed' || e.outcome === 'invalid') delegate.failed += 1
    else if (e.outcome === 'timeout') delegate.timedOut += 1
  }
  let longest: { one: ActionItem; days: number } | undefined
  for (const one of list) {
    // Waiting: open and not answered (an answer not yet closed is not waiting on the owner).
    const waited = isOpen(one) && !one.response ? daysOf(one.since, now) : undefined
    if (waited !== undefined && (longest === undefined || waited > longest.days)) longest = { one, days: waited }
  }
  const age = longest ? ageOf(longest.one.since, now) : undefined

  return {
    asked,
    answered,
    answeredBy,
    byDelegates,
    overturned,
    delegate,
    ...(longest && age !== undefined ? { waitingLongest: { title: titleOf(longest.one.title), age } } : {}),
  }
}

// A project's log, or none when the store cannot be read.
// A function declaration: the hooks module follows $ past an import only into one.
async function logOf($: EngineInterface, root: string): Promise<LogEntry[]> {
  try {
    return await readLog($, root)
  } catch {
    return []
  }
}

// The digest of the projects the all-projects view shows (this one first, at most VIEW_PROJECTS;
// another project whose list does not exist is left out), over the last 24 hours. Each list is
// read once by the bounded read, each log once from the store. This project's list not made yet
// is not unreadable: it holds nothing, and its log still counts.
export async function buildDigest($: EngineInterface, current: string, now: number, currentFile?: string): Promise<{ projects: DigestProject[]; moreProjects: number }> {
  const { order } = await shownProjects($, current, currentFile)
  const shown = order.slice(0, VIEW_PROJECTS)
  const projects = await Promise.all(
    shown.map(async ({ root, file, isCurrent, isMissing }): Promise<DigestProject> => {
      const [items, log] = await Promise.all([isMissing ? [] : allItems($, file, MAX_LIST_ITEMS), logOf($, root)])
      const w = windowOf(items, log, now)
      const isQuiet = w.asked.length + w.answered.length + w.overturned.length + w.delegate.runs + w.delegate.comments === 0

      return {
        root,
        display: displayOf(root),
        isCurrent,
        ...(items === undefined ? { error: 'unreadable' as const } : {}),
        asked: w.asked.slice(0, MAX_SHOWN),
        answered: w.answered.slice(0, MAX_SHOWN),
        answeredBy: w.answeredBy,
        overturned: w.overturned.slice(0, MAX_SHOWN),
        delegate: w.delegate,
        ...(w.waitingLongest ? { waitingLongest: w.waitingLongest } : {}),
        moreAsked: Math.max(0, w.asked.length - MAX_SHOWN),
        moreAnswered: Math.max(0, w.answered.length - MAX_SHOWN),
        moreOverturned: Math.max(0, w.overturned.length - MAX_SHOWN),
        isQuiet,
      }
    }),
  )

  return { projects, moreProjects: Math.max(0, order.length - shown.length) }
}

// The counts the daily delivery decides on and sends, for one project. A list that cannot be
// read counts for nothing, and the log still counts (`listReadable` says which).
export async function activityFor(
  $: EngineInterface,
  root: string,
  file: string,
  now: number,
): Promise<{ asked: number; answered: number; byDelegates: number; overturned: number; runs: number; listReadable: boolean }> {
  const [items, log] = await Promise.all([allItems($, file, MAX_LIST_ITEMS), logOf($, root)])
  const w = windowOf(items, log, now)

  return { asked: w.asked.length, answered: w.answered.length, byDelegates: w.byDelegates, overturned: w.overturned.length, runs: w.delegate.runs, listReadable: items !== undefined }
}

// Every notification key the mod sends: its kind and a hash of its parts (the list's absolute
// path, and for a blocked item its id or a batch's time). The host takes a key of 1 to 64
// characters with no hidden characters or spaces, and a real path alone passes 64, so no path or
// id text goes in: a kind of at most 7 letters and 28 hex digits, 36 at most. The parts are hashed
// as one JSON array, so ("/a:b", "c") and ("/a", "b:c") differ. One helper, so sending and taking
// back always name the same key.
export function notifyKeyOf(kind: 'blocked' | 'stale' | 'digest', ...parts: string[]): string {
  return `${kind}:${hash(JSON.stringify(parts))}`
}

// The notification key of a list's reminder (`stale`) or digest (`digest`).
export function listKeyOf(prefix: 'stale' | 'digest', list: string): string {
  return notifyKeyOf(prefix, list)
}

type Claim = { day: string; by: string; cancelled?: true }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

// A real calendar date `YYYY-MM-DD`: the pattern, and a day that exists (not 2026-99-99 or 2026-02-30).
function isValidDay(day: string): boolean {
  if (!DATE.test(day)) return false
  const t = Date.parse(`${day}T00:00:00Z`)

  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === day
}

// A stored claim as read from the store, or undefined when there is none or a hand edit left it not whole.
export function claimOf(raw: unknown): Claim | undefined {
  if (!isObject(raw) || typeof raw.day !== 'string' || !isValidDay(raw.day) || typeof raw.by !== 'string' || raw.by.length > MAX_BY) return undefined

  return { day: raw.day, by: raw.by, ...(raw.cancelled === true ? { cancelled: true as const } : {}) }
}

async function loadClaim($: EngineInterface, name: string): Promise<Claim | undefined> {
  return claimOf(await $.store.get(name))
}

// One claim change at a time in this process, each reading the store fresh in its turn.
// A failed turn rejects to its own caller and does not stop the next.
let turn: Promise<unknown> = Promise.resolve()

function serial<T>(job: () => Promise<T>): Promise<T> {
  const run = turn.then(job)
  turn = run.catch(() => undefined)

  return run
}

// Claims today's reminder (`nudged`) or digest (`digest`) of a list file: written, read back,
// and true only when the stored claim names this session. Keyed by the list's absolute path, as
// phase 3's `notified:` is, so projects that share one list share one claim. Once a day is
// claimed, it is not claimed again, by this session after a restart or by another. A claim for
// a later day (a hand edit, a clock that once ran ahead) is no claim: it would silence every day until then.
export async function claimDay($: EngineInterface, key: 'nudged' | 'digest', list: string, day: string): Promise<boolean> {
  if ((key !== 'nudged' && key !== 'digest') || !isPath(list) || !isValidDay(day)) return false
  const by = String(await $.session.id()).slice(0, MAX_BY)
  const name = `${key}:${list}`

  return serial(async () => {
    const was = await loadClaim($, name)
    if (was !== undefined && was.day === day) return false
    await $.store.set(name, { day, by })
    const back = await loadClaim($, name)

    return back?.day === day && back.by === by
  })
}

// The reminder was taken back: true the first time only, and only for a reminder claimed on
// `today` or before (a claim for a later day is no claim).
export async function markNudgeCancelled($: EngineInterface, list: string, today: string): Promise<boolean> {
  if (!isPath(list)) return false
  const name = `nudged:${list}`

  return serial(async () => {
    const was = await loadClaim($, name)
    if (!was || was.cancelled || was.day > today) return false
    await $.store.set(name, { ...was, cancelled: true })

    return true
  })
}
