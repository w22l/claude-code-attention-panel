import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { ActionItem, DelegationView, LogEntry, Persona, Reply, Settings, Verdict } from '../types'
import { runDelegate, sweepRuns } from './delegate'
import { formatOf } from './format'
import { fingerprint, judge } from './gate'
import { appendLog } from './log'
import { claimLock, DEFAULTS, loadPersonas, loadSettings, saveSettings } from './personas'

// What the pane shows of delegation in this session.
export const delegation = atom(
  { plugin: 'attention-panel', key: 'delegation' } as const,
  { mode: DEFAULTS.mode, persona: DEFAULTS.persona, count: 0, budget: DEFAULTS.budget, reasons: {} } as DelegationView,
  { shape: 'delegation-1' },
)

// Who answered, as `answer()` writes it on the item.
export type By = { kind: 'delegate'; persona: string; reasoning: string } | { kind: 'rule' }

// What the router needs from the mod; passed in, so this file imports nothing of register.tsx.
// Each closes over the engine of the hook that kicked the pass (`$` is only ever passed to a function by name).
export type RouterDeps = {
  root: () => Promise<string>
  // The items as the pane last read them.
  items: () => Promise<ActionItem[]>
  // The ids open in the list file now.
  openNow: () => Promise<string[]>
  shownOf: (item: ActionItem) => string
  // Writes the answer if the item still reads as `seen`; false when refused.
  answer: (id: string, seen: string, reply: Reply, by: By) => Promise<boolean>
}

type Job = { id: string; item: ActionItem; seen: string; fp: string }
type Verdicts = Record<string, { fp: string; verdict: Verdict }>

const MAX_FAILURES = 3
// Log entries carry at most this much of an item's title and of a reason.
const CLIP = 200
const clip = (value: string | undefined): string | undefined => (value === undefined ? undefined : value.slice(0, CLIP))
const owner = (reason: string): Verdict => ({ route: 'owner', reason, hits: [] })
const verdictsKey = (root: string) => `verdicts:${root}`

async function loadVerdicts($: EngineInterface, root: string): Promise<Verdicts> {
  const raw: unknown = await $.store.get(verdictsKey(root))
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const kept: Verdicts = {}
  for (const [id, one] of Object.entries(raw as Record<string, unknown>)) {
    const entry = one as { fp?: unknown; verdict?: { route?: unknown; reason?: unknown } } | null
    if (typeof entry?.fp !== 'string' || typeof entry.verdict?.reason !== 'string') continue
    if (entry.verdict.route !== 'owner' && entry.verdict.route !== 'delegate') continue
    kept[id] = { fp: entry.fp, verdict: entry.verdict as Verdict }
  }

  return kept
}

// New open items are judged in turn (one routing pass at a time) and the ones
// for the delegate wait in a queue that runs one delegate at a time. Neither is
// awaited by the list's readers and writers: a run can take minutes, and a
// press in the pane must not wait for it. Whatever fails leaves the item as it
// is, unanswered in the pane, which is the owner's.
// Module state: it belongs to the session, as the module does.
let chain: Promise<void> = Promise.resolve()
let isPassQueued = false
let isStarted = false
const queue: Job[] = []
let isPumping = false
// The session's counters: answers given, and runs failed in a row.
let count = 0
let failures = 0
let pausedBy: DelegationView['pausedBy']
let isElsewhere = false
let running: string | undefined
let reasons: Record<string, string> = {}
let shown: Settings = DEFAULTS

// A log write that fails must not stop a route or an answer.
async function note($: EngineInterface, root: string, entry: Omit<LogEntry, 'at'>): Promise<void> {
  await appendLog($, root, { ...entry, title: clip(entry.title) ?? '', ...(entry.reason === undefined ? {} : { reason: clip(entry.reason) }) }).catch(
    () => undefined,
  )
}

async function mirror($: EngineInterface): Promise<void> {
  const next: DelegationView = {
    mode: shown.mode,
    persona: shown.persona,
    count,
    budget: shown.budget,
    reasons: { ...reasons },
    ...(pausedBy ? { pausedBy } : {}),
    ...(isElsewhere ? { isElsewhere } : {}),
    ...(running ? { running } : {}),
  }
  if (JSON.stringify(await read($, delegation)) !== JSON.stringify(next)) await update($, delegation, () => next)
}

// Settings are read fresh before each change, so a change made elsewhere is kept.
async function changeSettings($: EngineInterface, root: string, edit: (s: Settings) => Settings): Promise<void> {
  const next = edit(await loadSettings($, root))
  await saveSettings($, root, next)
  shown = next
}

// Items open when delegation starts are the owner's: only what is raised later is judged.
async function init($: EngineInterface, deps: RouterDeps): Promise<void> {
  await sweepRuns($)
  const root = await deps.root()
  shown = await loadSettings($, root)
  if (shown.mode !== 'off') {
    const open = await deps.openNow()
    await changeSettings($, root, s => ({ ...s, backlog: open }))
  }
  await mirror($)
}

async function verdictFor($: EngineInterface, item: ActionItem, root: string, settings: Settings): Promise<Verdict> {
  const format = formatOf(item)
  // "Done" and "Reviewed" say the owner did something only they can do.
  if (format.isClosing) return owner('kept for you: needs you to act')
  // An item that asks for no set answer cannot be answered by a delegate.
  if (format.type === 'none') return owner('kept for you: no answer to give')
  if (pausedBy) return owner('kept for you: delegation paused')

  return judge($, item, root, settings.mode, settings.extraReserved)
}

async function route($: EngineInterface, deps: RouterDeps): Promise<void> {
  const root = await deps.root()
  const settings = await loadSettings($, root)
  shown = settings
  if (settings.mode === 'off') {
    isElsewhere = false
    await mirror($)

    return
  }
  // The beat that keeps the lock: every pass claims it again.
  isElsewhere = !(await claimLock($, root, await $.clock.now()))
  if (isElsewhere) {
    await mirror($)

    return
  }
  if (!pausedBy && count >= settings.budget) pausedBy = 'budget'
  // Of items sharing an id only the first counts: a press, and an answer, names the first.
  const firsts = new Map<string, ActionItem>()
  for (const item of await deps.items()) if (!firsts.has(item.id)) firsts.set(item.id, item)
  const open = [...firsts.values()].filter(item => !item.done)
  const openIds = new Set(open.map(item => item.id))
  const stored = await loadVerdicts($, root)
  const verdicts: Verdicts = Object.fromEntries(Object.entries(stored).filter(([id]) => openIds.has(id)))
  reasons = Object.fromEntries(Object.entries(reasons).filter(([id]) => openIds.has(id)))
  if (Object.keys(verdicts).length !== Object.keys(stored).length) await $.store.set(verdictsKey(root), verdicts)
  for (const item of open) {
    if (item.response || settings.backlog.includes(item.id) || settings.ownerOnly.includes(item.id)) continue
    const fp = fingerprint(item)
    if (verdicts[item.id]?.fp === fp) continue
    const verdict = await verdictFor($, item, root, settings)
    // Kept before anything is done on it: a store that fails leaves the item unrouted, with the owner.
    verdicts[item.id] = { fp, verdict }
    await $.store.set(verdictsKey(root), verdicts)
    await note($, root, { id: item.id, title: item.title, route: verdict.route, reason: verdict.reason, hits: verdict.hits, ...(verdict.label ? { label: verdict.label } : {}) })
    const at = queue.findIndex(job => job.id === item.id)
    if (at !== -1) queue.splice(at, 1)
    if (verdict.route === 'owner') reasons[item.id] = verdict.reason
    else {
      delete reasons[item.id]
      queue.push({ id: item.id, item, seen: deps.shownOf(item), fp })
    }
  }
  await mirror($)
  void pump($, deps)
}

// An item the delegate did not answer goes back to the owner, with the reason.
async function keep($: EngineInterface, root: string, job: Job, reason: string): Promise<void> {
  const stored = await loadVerdicts($, root).catch((): Verdicts => ({}))
  // A run for wording that has since changed says nothing about the new wording.
  if (stored[job.id] !== undefined && stored[job.id]?.fp !== job.fp) return
  reasons[job.id] = reason
  await $.store.set(verdictsKey(root), { ...stored, [job.id]: { fp: job.fp, verdict: owner(reason) } }).catch(() => undefined)
}

async function pick($: EngineInterface, settings: Settings): Promise<{ persona: Persona; fallback?: string } | undefined> {
  const personas = await loadPersonas($)
  const chosen = personas.find(p => p.name === settings.persona)
  if (chosen) return { persona: chosen }
  const persona = personas.find(p => p.name === 'generalist') ?? personas[0]

  return persona && { persona, fallback: `persona ${settings.persona} not found; ${persona.name} used` }
}

async function runJob($: EngineInterface, deps: RouterDeps, job: Job): Promise<void> {
  const root = await deps.root()
  const settings = await loadSettings($, root)
  shown = settings
  const stop =
    settings.mode === 'off'
      ? 'kept for you: delegation off'
      : pausedBy
        ? 'kept for you: delegation paused'
        : isElsewhere
          ? 'kept for you: delegation runs in another session'
          : undefined
  if (stop) {
    await keep($, root, job, stop)
    await note($, root, { id: job.id, title: job.item.title, route: 'owner', reason: stop })

    return
  }
  // Answered, closed or reworded while it waited: nothing to run.
  const now = (await deps.items()).find(item => item.id === job.id)
  if (!now || now.done || now.response || deps.shownOf(now) !== job.seen) return
  const picked = await pick($, settings)
  if (!picked) {
    await keep($, root, job, 'kept for you: delegate failed')

    return
  }
  const { persona, fallback } = picked
  running = job.id
  await mirror($)
  const result = await runDelegate($, { item: job.item, persona, timeLimitSec: settings.timeLimitSec })
  const base = { id: job.id, title: job.item.title, route: 'delegate' as const, persona: persona.name, model: persona.model, durationMs: result.durationMs, ...(fallback ? { reason: fallback } : {}) }
  if (result.outcome === 'answered' && result.reply) {
    const reasoning = result.reasoning ?? ''
    const isWritten = await deps.answer(job.id, job.seen, result.reply, { kind: 'delegate', persona: persona.name, reasoning }).catch(() => false)
    if (isWritten) {
      count += 1
      failures = 0
      if (count >= settings.budget) pausedBy = 'budget'
      await note($, root, { ...base, outcome: 'answered', answer: result.reply, reasoning })

      return
    }
    // The owner answered first, or the question changed: the owner's answer, or the new question, stands.
    await keep($, root, job, 'kept for you: delegate invalid')
    await note($, root, { ...base, outcome: 'invalid', why: 'question changed', reasoning })

    return
  }
  const outcome = result.outcome === 'answered' ? 'failed' : result.outcome
  if (outcome === 'escalated') {
    failures = 0
    await changeSettings($, root, s => ({ ...s, ownerOnly: s.ownerOnly.includes(job.id) ? s.ownerOnly : [...s.ownerOnly, job.id] })).catch(() => undefined)
  } else {
    failures += 1
    if (result.isOpencodeMissing) {
      pausedBy = 'no-opencode'
      await changeSettings($, root, s => ({ ...s, mode: 'off' })).catch(() => undefined)
    } else if (failures >= MAX_FAILURES) pausedBy = 'failures'
  }
  await keep($, root, job, `kept for you: delegate ${outcome}`)
  await note($, root, {
    ...base,
    outcome,
    ...(result.why ? { why: result.why } : {}),
    ...(result.reasoning !== undefined ? { reasoning: result.reasoning } : {}),
  })
}

// One delegate at a time: the flag is set before the first wait, so a second call returns at once.
async function pump($: EngineInterface, deps: RouterDeps): Promise<void> {
  if (isPumping) return
  isPumping = true
  try {
    for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
      try {
        await runJob($, deps, job)
      } catch {
        const root = await deps.root().catch(() => undefined)
        if (root !== undefined) await keep($, root, job, 'kept for you: delegate failed').catch(() => undefined)
      } finally {
        running = undefined
        await mirror($).catch(() => undefined)
      }
    }
  } finally {
    isPumping = false
  }
}

// Passes run one after another; a kick while one waits to start adds nothing.
export function startRouting($: EngineInterface, deps: RouterDeps): void {
  isStarted = true
  chain = chain.then(() => init($, deps).catch(() => undefined))
}

export function kickRouting($: EngineInterface, deps: RouterDeps): void {
  // Before the session starts, the items open at its start are not yet known as the owner's.
  if (isPassQueued || !isStarted) return
  isPassQueued = true
  chain = chain.then(async () => {
    isPassQueued = false
    await route($, deps).catch(() => undefined)
  })
}
