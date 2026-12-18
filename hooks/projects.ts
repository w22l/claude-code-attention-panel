import type { EngineInterface } from 'claude-code'

import type { ActionItem } from '../types'
import { ageOf, clean, isOpen, parseEntries, type Entry } from './format'

// The projects this person has a list in, kept in the store so every session can see
// the others, and what the pane and the notifications read from them. Everything
// here is read-only toward the lists themselves: only the store is written.
export type ProjectEntry = { file: string; at: string }
export type ViewItem = { kind: string; title: string; age?: string }
// `root` and `file` are the raw keys; draw only `display`, which is cleaned and clipped.
export type ProjectView = {
  root: string
  name: string
  display: { name: string; path: string }
  file: string
  isCurrent: boolean
  open: ViewItem[]
  moreItems: number
  // The list exists but cannot be read as one (invalid, too big, a directory, too slow).
  error?: 'unreadable'
  // This session's own list, not made yet: nothing is waiting. Only ever on the current project;
  // another project whose list does not exist is left out.
  isMissing?: true
}

export const MAX_PROJECTS = 50
export const KEEP_DAYS = 90
export const REGISTER_MS = 3_600_000
export const VIEW_PROJECTS = 20
export const VIEW_ITEMS = 5

const DAY = 86_400_000
const MINUTE = 60_000
const MAX_PATH = 500
const MAX_ID = 200
const MAX_BY = 200
const MAX_AT = 64
const MAX_TITLE = 60
const MAX_DISPLAY_PATH = 120
// A list that does not answer in this long is shown as unreadable, so one slow disk cannot hold back the rest.
const READ_MS = 3000
const MAX_KIND = 20
const KEEP_NOTIFIED = 200
// Entries still waiting are never pruned, but a hand-edited record is cut to this many in all.
const MAX_NOTIFIED = 1000
// A notification taken back this long ago no longer stops its id from being notified again.
const REUSE_MS = 86_400_000
// A list bigger than this is not read: it is no list this mod's tool wrote.
const MAX_LIST = 2_000_000
const DEFAULT_AWAY = 10

// Item and project text is untrusted: every control character (C0 including newline and tab,
// DEL, C1, so ESC and BEL too), format character (bidi controls, zero-width, BOM, soft hyphen)
// and line or paragraph separator becomes a space, then runs of spaces collapse and the ends are trimmed.
export const cleanText = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/ {2,}/g, ' ').trim()

export const clip = (text: string, max: number): string => {
  const chars = [...text]

  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const time = (at: string): number => {
  const t = Date.parse(at)

  return Number.isNaN(t) ? 0 : t
}

// A path as this mod writes it: absolute and short. A folder may be named anything, so its
// characters are cleaned where they are drawn, not refused here.
export const isPath = (path: unknown): path is string => typeof path === 'string' && path.startsWith('/') && path.length <= MAX_PATH

// An ISO time as this mod writes it: short, and a date.
export const isTime = (at: unknown): at is string => typeof at === 'string' && at.length <= MAX_AT && !Number.isNaN(Date.parse(at))

// Within `ms` of now, in either direction: a stored time far in the future is not trusted to stay fresh.
const isFresh = (at: string, now: number, ms: number): boolean => {
  const age = now - Date.parse(at)

  return age >= -ms && age <= ms
}

// One change at a time to the registry and to the notified maps, each reading the store fresh
// inside its turn. A failed turn rejects to its own caller and does not stop the next.
let turn: Promise<unknown> = Promise.resolve()

function serial<T>(job: () => Promise<T>): Promise<T> {
  const run = turn.then(job)
  turn = run.catch(() => undefined)

  return run
}

// The stored registry. A hand edit may have left anything in it: an entry that is not whole is
// dropped, and the newest MAX_PROJECTS are kept. A Map, so a root such as `__proto__` is no special key.
export async function loadProjects($: EngineInterface): Promise<Map<string, ProjectEntry>> {
  const [raw, now] = await Promise.all([$.store.get('projects') as Promise<unknown>, $.clock.now()])
  const kept = new Map<string, ProjectEntry>()
  if (!isObject(raw)) return kept
  const valid: Array<[string, ProjectEntry]> = []
  for (const root in raw) {
    if (!Object.prototype.hasOwnProperty.call(raw, root)) continue
    const entry = raw[root]
    if (!isPath(root) || !isObject(entry) || !isPath(entry.file) || !isTime(entry.at) || Date.parse(entry.at) > now + REGISTER_MS) continue
    valid.push([root, { file: entry.file, at: entry.at }])
  }
  valid.sort((a, b) => time(b[1].at) - time(a[1].at))
  for (const [root, entry] of valid.slice(0, MAX_PROJECTS)) kept.set(root, entry)

  return kept
}

// Said at a session's start, and again only when the stored time is over an hour old or the file moved.
export async function registerProject($: EngineInterface, root: string, file: string): Promise<void> {
  if (!isPath(root) || !isPath(file)) return
  const now = await $.clock.now()
  await serial(async () => {
    const all = await loadProjects($)
    const was = all.get(root)
    if (was && was.file === file && isFresh(was.at, now, REGISTER_MS)) return
    all.set(root, { file, at: new Date(now).toISOString() })
    const others = [...all].filter(([key, entry]) => key !== root && now - time(entry.at) <= KEEP_DAYS * DAY)
    others.sort((a, b) => time(b[1].at) - time(a[1].at))
    // The caller's own root always stays; Object.fromEntries makes own data properties, so a key such as `__proto__` is safe (isPath refuses it anyway).
    await $.store.set('projects', Object.fromEntries([[root, all.get(root) as ProjectEntry], ...others.slice(0, MAX_PROJECTS - 1)]))
  })
}

// One call in flight per key: a pass that finds one under way waits on it rather than start
// another, so a disk that never answers holds one read per file, not one every 5 seconds. A call
// still pending after STUCK_MS is let go (not cancelled: the engine has no way to) and the next
// pass starts afresh, so a file that recovers is read again; the map holds one call per file.
const STUCK_MS = 60_000
const inFlight = new Map<string, { run: Promise<unknown>; at: number }>()

function once<T>(key: string, now: number, job: () => Promise<T>): Promise<T> {
  const was = inFlight.get(key)
  if (was && now - was.at < STUCK_MS && now >= was.at) return was.run as Promise<T>
  const run = job()
  inFlight.set(key, { run, at: now })
  const done = () => {
    if (inFlight.get(key)?.run === run) inFlight.delete(key)
  }
  void run.then(done, done)

  return run
}

// `work` raced against READ_MS: what it gives, or `late` when it is slower; its timer is always cancelled.
async function timed<T>($: EngineInterface, work: Promise<T>, late: T): Promise<T> {
  let timer: { cancel: () => void } | undefined
  const slow = new Promise<T>(resolve => {
    timer = $.clock.after(READ_MS, () => resolve(late))
  })
  try {
    return await Promise.race([work, slow])
  } finally {
    timer?.cancel()
  }
}

// Whether a list file is not there. A check that fails or is slow counts as there: the read then
// says whether it can be read. Bounded by READ_MS, and one check in flight per file.
export async function isMissing($: EngineInterface, file: string): Promise<boolean> {
  const now = await $.clock.now()
  const check = once(`exists:${file}`, now, async () => !(await $.fs.exists(file))).catch(() => false)

  return timed($, check, false)
}

// The entries of a project's list that are items, or undefined when it cannot be read as a list
// (or does not answer in READ_MS). The read is by range, which rejects a directory or a device
// and takes at most MAX_LIST + 1 bytes; one read in flight per file, shared by every caller.
async function listEntries($: EngineInterface, file: string): Promise<Entry[] | undefined> {
  const now = await $.clock.now()
  const read = once(`read:${file}`, now, async () => {
    const text = String(await $.fs.read(file, { length: MAX_LIST + 1 }))
    if (text.length > MAX_LIST) return undefined
    const { entries, skipped } = parseEntries(text)
    // Every entry unusable (or nested out of reach): not a list of ours, not an empty one.
    if (entries.length === 0 && skipped > 0) return undefined

    return entries
  }).catch(() => undefined)

  return timed($, read, undefined)
}

// What a project's list holds that is still open, or undefined when it cannot be read.
async function openItems($: EngineInterface, file: string): Promise<ActionItem[] | undefined> {
  return (await listEntries($, file))?.map(clean).filter(isOpen)
}

// Every item of a project's list, open or closed, with the time it was answered when that is
// a string: the newest `max` (items are added at the end), or undefined when it cannot be read.
export async function allItems($: EngineInterface, file: string, max: number): Promise<ActionItem[] | undefined> {
  const entries = await listEntries($, file)

  return entries?.slice(-max).map(one => ({ ...clean(one), ...(typeof one.respondedAt === 'string' ? { respondedAt: one.respondedAt } : {}) }))
}

export const nameOf = (root: string): string => {
  const last = root.split('/').filter(part => part !== '').pop() ?? ''

  return clip(cleanText(last) || cleanText(root) || '/', MAX_TITLE)
}

// What may be drawn of a project's root: its last folder's name and its path, cleaned and clipped.
export const displayOf = (root: string): { name: string; path: string } => ({ name: nameOf(root), path: clip(cleanText(root), MAX_DISPLAY_PATH) })

// One entry per file (the newest, or the current one when it shares the file), the current
// project first, then newest `at`. `current` is the session's root or its list file.
export function arranged(all: Map<string, ProjectEntry>, current: string): Array<{ root: string; file: string; isCurrent: boolean }> {
  const files = new Set([...all].filter(([root, entry]) => root === current || entry.file === current).map(([, entry]) => entry.file))
  const byFile = new Map<string, { root: string; file: string; at: number; isCurrent: boolean }>()
  for (const [root, entry] of all) {
    const one = { root, file: entry.file, at: time(entry.at), isCurrent: files.has(entry.file) }
    const was = byFile.get(entry.file)
    if (!was || (root === current && was.root !== current) || (was.root !== current && one.at > was.at)) byFile.set(entry.file, one)
  }

  return [...byFile.values()]
    .sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || b.at - a.at)
    .map(({ root, file, isCurrent }) => ({ root, file, isCurrent }))
}

// The projects in order, without those whose list does not exist (they take no read slot);
// the current one stays, marked missing when its list is not there.
async function present($: EngineInterface, order: ReturnType<typeof arranged>): Promise<Array<ReturnType<typeof arranged>[number] & { isMissing: boolean }>> {
  const marked = await Promise.all(order.map(async one => ({ ...one, isMissing: await isMissing($, one.file) })))

  return marked.filter(one => one.isCurrent || !one.isMissing)
}

// The projects a view shows, in order (this one first), by the rules of the all-projects view:
// one per list file, those whose list does not exist left out, the current one kept and marked
// missing when its list is not there. `currentFile`, the list this session reads, puts this
// project first even before it is registered. The digest view reads the same set.
export async function shownProjects(
  $: EngineInterface,
  current: string,
  currentFile?: string,
): Promise<{ order: Array<ReturnType<typeof arranged>[number] & { isMissing: boolean }>; now: number }> {
  const [all, now] = await Promise.all([loadProjects($), $.clock.now()])
  if (currentFile !== undefined && isPath(current) && isPath(currentFile) && ![...all].some(([root, entry]) => root === current || entry.file === currentFile)) {
    all.set(current, { file: currentFile, at: new Date(now).toISOString() })
  }

  return { order: await present($, arranged(all, current)), now }
}

// The projects as the pane draws them: at most VIEW_PROJECTS, read at the same time, each
// read caught on its own so one bad list does not blank the others.
export async function readProjects($: EngineInterface, current: string, currentFile?: string): Promise<{ projects: ProjectView[]; moreProjects: number }> {
  const { order, now } = await shownProjects($, current, currentFile)
  const shown = order.slice(0, VIEW_PROJECTS)
  const projects = await Promise.all(
    shown.map(async ({ root, file, isCurrent, isMissing: isGone }): Promise<ProjectView> => {
      const display = displayOf(root)
      const base = { root, name: display.name, display, file, isCurrent }
      if (isGone) return { ...base, open: [], moreItems: 0, isMissing: true }
      const found = await openItems($, file)
      if (!found) return { ...base, open: [], moreItems: 0, error: 'unreadable' }
      // Blocked items first, then the order of the file, as the pane lists them.
      const items = [...found.filter(one => one.kind === 'blocked'), ...found.filter(one => one.kind !== 'blocked')]
      const open = items.slice(0, VIEW_ITEMS).map((one): ViewItem => {
        const age = ageOf(one.since, now)

        const kind = typeof one.kind === 'string' ? cleanText(one.kind) : ''

        return { kind: kind === '' ? 'other' : clip(kind, MAX_KIND), title: clip(cleanText(one.title), MAX_TITLE), ...(age === undefined ? {} : { age }) }
      })

      return { ...base, open, moreItems: Math.max(0, items.length - VIEW_ITEMS) }
    }),
  )

  return { projects, moreProjects: Math.max(0, order.length - shown.length) }
}

// How many open items the other projects hold; a list that cannot be read counts for none.
export async function countOthers($: EngineInterface, current: string): Promise<number> {
  const all = await loadProjects($)
  // The same projects the view reads, no more.
  const others = (await present($, arranged(all, current))).slice(0, VIEW_PROJECTS).filter(one => !one.isCurrent)
  const counts = await Promise.all(others.map(async ({ file }) => (await openItems($, file))?.length ?? 0))

  return counts.reduce((sum, count) => sum + count, 0)
}

// `batch` is the key of the one notification that announced several items at once.
type Notified = { at: string; by: string; cancelled?: true; batch?: string }

// Keyed by the list's absolute path: projects that share one list share one record.
const notifiedKey = (list: string) => `notified:${list}`
const MAX_BATCH = 700

// Which items were announced, and whether the notification was taken back. Entries not whole are dropped.
export async function loadNotified($: EngineInterface, list: string): Promise<Map<string, Notified>> {
  const raw: unknown = await $.store.get(notifiedKey(list))
  const kept = new Map<string, Notified>()
  if (!isObject(raw)) return kept
  for (const id in raw) {
    if (!Object.prototype.hasOwnProperty.call(raw, id)) continue
    const entry = raw[id]
    if (id === '' || id.length > MAX_ID || !isObject(entry) || !isTime(entry.at) || typeof entry.by !== 'string' || entry.by.length > MAX_BY) continue
    const batch = typeof entry.batch === 'string' && entry.batch !== '' && entry.batch.length <= MAX_BATCH ? { batch: entry.batch } : {}
    kept.set(id, { at: entry.at, by: entry.by, ...(entry.cancelled === true ? { cancelled: true as const } : {}), ...batch })
  }

  return kept
}

// What is kept of the record, `keep` always among it: every entry not taken back (a notification
// that may still need taking back, newest first, at most MAX_NOTIFIED in all), then the newest
// taken-back entries while there is room under KEEP_NOTIFIED.
function newest(all: Map<string, Notified>, keep: string): Record<string, Notified> {
  const rest = [...all].filter(([id]) => id !== keep).sort((a, b) => time(b[1].at) - time(a[1].at))
  const mine = all.get(keep)
  const room = mine ? 1 : 0
  const live = rest.filter(([, one]) => !one.cancelled).slice(0, MAX_NOTIFIED - room)
  const done = rest.filter(([, one]) => one.cancelled).slice(0, Math.max(0, KEEP_NOTIFIED - room - live.length))

  // Object.fromEntries makes own data properties: an id such as `__proto__` is an ordinary key.
  return Object.fromEntries([...(mine ? [[keep, mine] as const] : []), ...live, ...done])
}

// Claims the announcement of an item, reads the claim back and says whether it is this
// session's: true once per (list, id) among the callers that share the store. An id whose
// notification was taken back over a day ago may be claimed again (an id reused for a new item).
export async function takeNotified($: EngineInterface, list: string, id: string): Promise<boolean> {
  if (!isPath(list) || id === '' || id.length > MAX_ID) return false
  const [me, now] = await Promise.all([$.session.id(), $.clock.now()])
  const by = String(me).slice(0, MAX_BY)
  const at = new Date(now).toISOString()

  return serial(async () => {
    const all = await loadNotified($, list)
    const was = all.get(id)
    if (was && !(was.cancelled && now - time(was.at) > REUSE_MS)) return false
    all.set(id, { at, by })
    await $.store.set(notifiedKey(list), newest(all, id))
    const back = (await loadNotified($, list)).get(id)

    return back?.by === by && back.at === at && !back.cancelled
  })
}

// Notes on each of `ids` (this session's claims) the key of the one notification that announced them together.
export async function markBatch($: EngineInterface, list: string, ids: string[], batch: string): Promise<void> {
  if (!isPath(list) || batch === '' || batch.length > MAX_BATCH) return
  await serial(async () => {
    const all = await loadNotified($, list)
    for (const id of ids) {
      const one = all.get(id)
      if (one) all.set(id, { ...one, batch })
    }
    await $.store.set(notifiedKey(list), newest(all, ids[0] ?? ''))
  })
}

// The notification was taken back: true the first time only, and only for an item that was announced.
export async function markCancelled($: EngineInterface, list: string, id: string): Promise<boolean> {
  if (!isPath(list) || id === '' || id.length > MAX_ID) return false

  return serial(async () => {
    const all = await loadNotified($, list)
    const one = all.get(id)
    if (!one || one.cancelled) return false
    all.set(id, { ...one, cancelled: true })
    await $.store.set(notifiedKey(list), newest(all, id))

    return true
  })
}

// A take-back that failed: the entry is marked as not taken back again, so a later pass tries once more.
export async function unmarkCancelled($: EngineInterface, list: string, id: string): Promise<void> {
  if (!isPath(list) || id === '' || id.length > MAX_ID) return
  await serial(async () => {
    const all = await loadNotified($, list)
    const one = all.get(id)
    if (!one?.cancelled) return
    const { cancelled: _, ...rest } = one
    all.set(id, rest)
    await $.store.set(notifiedKey(list), newest(all, id))
  })
}

// Any session may say it was active; the store keeps the latest, at most one write a minute.
export async function lastActiveShared($: EngineInterface): Promise<number | undefined> {
  const [raw, now] = await Promise.all([$.store.get('active') as Promise<unknown>, $.clock.now()])
  // A time beyond a minute from now is not believed: it would hold the person "active" for good.
  if (!isTime(raw) || Date.parse(raw) > now + MINUTE) return undefined

  return Date.parse(raw)
}

export async function noteActive($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  const was = await lastActiveShared($)
  if (was !== undefined && now - was <= MINUTE && now - was >= -MINUTE) return
  await $.store.set('active', new Date(now).toISOString())
}

// The minutes of silence after which the person counts as away: a number of zero or more, else ten.
export function awayMinutesOf(raw: unknown): number {
  const value = typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw

  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_AWAY
}

// Zero minutes is always away; otherwise away once that long has passed since the last activity.
export const isAway = (lastActive: number, now: number, minutes: number): boolean => minutes === 0 || now - lastActive >= minutes * MINUTE
