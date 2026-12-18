import type { EngineInterface } from 'claude-code'

import type { LogEntry } from '../types'
import { loadProjects } from './projects'

export const LOG_LIMIT = 1000
// The store is shared by every project: each one's log is also kept under this many characters of JSON.
export const LOG_BYTES = 256 * 1024
// A project whose lock and log have not been touched for this long has its log, verdicts, lock and opinions dropped.
const STALE_MS = 30 * 24 * 60 * 60 * 1000

const key = (root: string) => `log:${root}`

const valid = (e: unknown): e is LogEntry => {
  if (typeof e !== 'object' || e === null) return false
  const o = e as Record<string, unknown>

  return typeof o.at === 'string' && typeof o.id === 'string' && typeof o.route === 'string'
}

// The store may have been hand-edited: keep only entries that look like log entries.
export async function readLog($: EngineInterface, root: string): Promise<LogEntry[]> {
  const raw = await $.store.get(key(root))

  return Array.isArray(raw) ? raw.filter(valid) : []
}

// Every change to a project's log goes through here, one at a time, so two
// writers never read the same log and the second drop what the first added.
const turns = new Map<string, Promise<unknown>>()

function inTurn<T>(root: string, job: () => Promise<T>): Promise<T> {
  const run = (turns.get(root) ?? Promise.resolve()).then(job)
  turns.set(root, run.catch(() => undefined))

  return run
}

// The newest entries that fit: at most LOG_LIMIT, and at most LOG_BYTES of JSON.
function newest(log: LogEntry[]): LogEntry[] {
  const kept = log.slice(-LOG_LIMIT)
  // The array's brackets, then each entry and the comma before it.
  let size = 2 + kept.reduce((sum, e) => sum + JSON.stringify(e).length + 1, 0) - (kept.length > 0 ? 1 : 0)
  let from = 0
  while (from < kept.length && size > LOG_BYTES) {
    size -= JSON.stringify(kept[from]).length + (kept.length - from > 1 ? 1 : 0)
    from += 1
  }

  return kept.slice(from)
}

export function appendLog($: EngineInterface, root: string, entry: Omit<LogEntry, 'at'>): Promise<void> {
  return inTurn(root, async () => {
    const log = await readLog($, root)
    log.push({ ...entry, at: new Date().toISOString() })
    await $.store.set(key(root), newest(log))
  })
}

// Marks the newest delegate or rule entry for this id, and when it was overturned; owner routes are never marked.
export function markOverturned($: EngineInterface, root: string, id: string): Promise<void> {
  return inTurn(root, async () => {
    const now = await $.clock.now()
    const log = await readLog($, root)
    for (let i = log.length - 1; i >= 0; i--) {
      const e = log[i]!
      if (e.id === id && (e.route === 'delegate' || e.route === 'rule')) {
        e.overturned = true
        e.overturnedAt = new Date(now).toISOString()
        await $.store.set(key(root), log)

        return
      }
    }
  })
}

// Drops the log, verdicts, lock and opinions of every other project whose lock and log were
// last touched more than 30 days before `now`. Its reminder and digest claims (`nudged:`,
// `digest:`) go when the newest of its lock, log and claimed days is that old and it is no
// longer in the project registry (which drops a project unseen for 90 days), so a project
// with delegation off, which has only claims, is swept too. Settings and personas are never
// dropped, nor anything of the session's own project, nor a project with no time to go by.
// The notification records (`notified:<list file>`) are keyed by a list, not a root, and are not
// swept here: they are small and bounded. Best effort: a key that cannot be read or removed is left.
export async function forgetStale($: EngineInterface, root: string, now: number): Promise<void> {
  const PREFIXES = ['log:', 'verdicts:', 'lock:', 'opinions:']
  const CLAIMS = ['nudged:', 'digest:']
  const roots = new Set<string>()
  for (const name of await $.store.keys()) {
    const prefix = [...PREFIXES, ...CLAIMS].find(p => name.startsWith(p))
    if (prefix !== undefined) roots.add(name.slice(prefix.length))
  }
  roots.delete(root)
  if (roots.size === 0) return
  let registered: Set<string> | undefined
  try {
    registered = new Set((await loadProjects($)).keys())
  } catch {
    // without the registry no claim is dropped
  }
  const isOld = (times: number[]): boolean => times.length > 0 && now - Math.max(...times) > STALE_MS
  for (const other of roots) {
    try {
      const lock: unknown = await $.store.get(`lock:${other}`)
      const lockAt = typeof lock === 'object' && lock !== null ? (lock as { at?: unknown }).at : undefined
      const last = (await readLog($, other)).at(-1)
      const times = [typeof lockAt === 'number' ? lockAt : NaN, last === undefined ? NaN : Date.parse(last.at)].filter(t => !Number.isNaN(t))
      if (isOld(times)) for (const prefix of PREFIXES) await $.store.delete(`${prefix}${other}`)
      if (registered === undefined || registered.has(other)) continue
      const claimed: number[] = []
      for (const prefix of CLAIMS) {
        const claim: unknown = await $.store.get(`${prefix}${other}`)
        const day = typeof claim === 'object' && claim !== null ? (claim as { day?: unknown }).day : undefined
        // A claimed day lasts to its end.
        const t = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) + 24 * 60 * 60 * 1000 : NaN
        if (!Number.isNaN(t)) claimed.push(t)
      }
      if (isOld([...times, ...claimed])) for (const prefix of CLAIMS) await $.store.delete(`${prefix}${other}`)
    } catch {
      // left for the next session
    }
  }
}

export async function exportLog($: EngineInterface, root: string, path: string): Promise<number> {
  const log = await readLog($, root)
  await $.fs.write(path, log.map((e) => JSON.stringify(e)).join('\n') + (log.length ? '\n' : ''))

  return log.length
}
