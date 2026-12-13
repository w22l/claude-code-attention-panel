import type { EngineInterface } from 'claude-code'

import type { LogEntry } from '../types'

export const LOG_LIMIT = 1000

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

export async function appendLog($: EngineInterface, root: string, entry: Omit<LogEntry, 'at'>): Promise<void> {
  const log = await readLog($, root)
  log.push({ ...entry, at: new Date().toISOString() })
  await $.store.set(key(root), log.slice(-LOG_LIMIT))
}

// Marks the newest delegate or rule entry for this id; owner routes are never marked.
export async function markOverturned($: EngineInterface, root: string, id: string): Promise<void> {
  const log = await readLog($, root)
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]!
    if (e.id === id && (e.route === 'delegate' || e.route === 'rule')) {
      e.overturned = true
      await $.store.set(key(root), log)

      return
    }
  }
}

export async function exportLog($: EngineInterface, root: string, path: string): Promise<number> {
  const log = await readLog($, root)
  await $.fs.write(path, log.map((e) => JSON.stringify(e)).join('\n') + (log.length ? '\n' : ''))

  return log.length
}
