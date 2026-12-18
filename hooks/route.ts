import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { ActionItem, DelegationView, LogEntry, Opinion, OpinionView, Persona, Reply, Settings, StandingRule, Verdict } from '../types'
import { runDelegate, runOpinion, sweepRuns } from './delegate'
import { formatOf } from './format'
import { fingerprint, judge } from './gate'
import { appendLog, forgetStale } from './log'
import { editOpinions, hash, loadOpinions } from './opinion'
import { cleanText } from './projects'
import { claimLock, DEFAULTS, editSettings, loadPersonas, LOCK_STALE_MS, loadSettings } from './personas'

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
  // Whether the pane's last read found the list and could parse it.
  isListRead: () => Promise<boolean>
  // The ids open in the list file now: none when there is no file, undefined when it cannot be read.
  openNow: () => Promise<string[] | undefined>
  shownOf: (item: ActionItem) => string
  // Writes the answer if the item still reads as `seen`; false when refused.
  answer: (id: string, seen: string, reply: Reply, by: By) => Promise<boolean>
  // Called when the mode the pane shows has changed, so the status line follows it.
  modeChanged: () => Promise<void>
}

type Job = { id: string; item: ActionItem; seen: string; fp: string; mode: Settings['mode']; extraReserved: Settings['extraReserved'] }
// A verdict for the delegate is pending until its run ends: one that never
// ended (its session went away, or a restart dropped its queue) is judged again.
// `holder` is the session that will run it, and `at` when that session last said
// so: it renews `at` on every pass while it holds the item, even without the lock.
type Pending = { fp: string; verdict: Verdict; isPending?: true; holder?: string; at?: number }
type Verdicts = Record<string, Pending>

const MAX_FAILURES = 3
// Log entries carry at most this much of an item's title and of a reason, of a
// typed answer and of the reasoning: the store is shared by every project.
const CLIP = 200
const NOTE_CLIP = 500
const REASONING_CLIP = 600
const clip = (value: string | undefined, most = CLIP): string | undefined => (value === undefined ? undefined : value.slice(0, most))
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
    const extra = one as { isPending?: unknown; holder?: unknown; at?: unknown }
    kept[id] = {
      fp: entry.fp,
      verdict: entry.verdict as Verdict,
      ...(extra.isPending === true ? { isPending: true as const } : {}),
      ...(extra.isPending === true && typeof extra.holder === 'string' ? { holder: extra.holder } : {}),
      ...(extra.isPending === true && typeof extra.at === 'number' ? { at: extra.at } : {}),
    }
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
// The session's own pass, over the engine of session.start, which lives as long as the session.
let beat: (() => void) | undefined
// Set once the items open at the start are known as the owner's (or delegation is off).
let isReady = false
// Every change to the stored verdicts goes through here, one at a time.
let verdictTurn: Promise<unknown> = Promise.resolve()
const queue: Job[] = []
let isPumping = false
// The id of the job taken off the queue and not yet ended.
let inFlight: string | undefined
// The session's counters: answers given, and runs failed in a row.
let count = 0
let failures = 0
let pausedBy: DelegationView['pausedBy']
let isElsewhere = false
let running: string | undefined
let reasons: Record<string, string> = {}
// Why the delegate escalated an item, shown under its reason while that reason stands.
let escalations: Record<string, string> = {}
const ESCALATED = 'kept for you: delegate escalated'
const ELSEWHERE = 'kept for you: delegation runs in another session'
let shown: Settings = DEFAULTS
// The mode the status line was last told about, and who tells it.
let told: Settings['mode'] = DEFAULTS.mode
let onModeChange: (() => Promise<void>) | undefined

// Second opinions: the owner's requests wait in a queue of their own, run by the same
// pump as the delegate's jobs, and only when no delegate job waits. They never touch
// the budget, the failures, the pause or the verdicts.
type OpinionJob = { id: string; item: ActionItem; seen: string; fp: string; persona: string }
const MAX_WAITING_OPINIONS = 5
const TOAST_CLIP = 80
const TOO_MANY_OPINIONS = 'Too many second opinions waiting.'
const opinionQueue: OpinionJob[] = []
// The id of the request taken off the queue and not yet ended.
let opinionInFlight: string | undefined
// The requests waiting or running, as the pane shows them, by id (a Map: any id is a key).
const opinionViews = new Map<string, OpinionView>()
// The comments in the store, as last read or written, by id: shown under their items.
let storedOpinions = new Map<string, Opinion>()
// Counts the session's writes of a comment, so a read that began before one does not hide it.
let opinionWrites = 0
// Starts the pump over the session's engine, which lives as long as the session.
let kickPump: (() => void) | undefined
// Counts the session's starts. An opinion run, and a pass's read of the comments, that began
// under an older start ends without storing or showing anything.
let generation = 0
const RESTARTED = 'session restarted'

// The mode as the pane shows it.
export const shownMode = (): Settings['mode'] => shown.mode

// A log write that fails must not stop a route or an answer. The entry is a new
// object: the answer may be a standing rule's own, which is not changed.
export async function note($: EngineInterface, root: string, entry: Omit<LogEntry, 'at'>): Promise<void> {
  const answer = entry.answer
  const clipped = {
    ...entry,
    title: clip(entry.title) ?? '',
    ...(entry.reason === undefined ? {} : { reason: clip(entry.reason) }),
    ...(entry.why === undefined ? {} : { why: clip(entry.why) }),
    ...(entry.reasoning === undefined ? {} : { reasoning: clip(entry.reasoning, REASONING_CLIP) }),
    ...(answer !== undefined && 'note' in answer ? { answer: { note: answer.note.slice(0, NOTE_CLIP) } } : {}),
  }
  await appendLog($, root, clipped).catch(() => undefined)
}

// Reads the stored verdicts, changes them and writes them back, in turn with
// every other change. `edit` returns false to write nothing. Rejects when the
// store fails, so a caller that must not go on without the write stops.
function editVerdicts($: EngineInterface, root: string, edit: (v: Verdicts) => boolean): Promise<boolean> {
  const run = verdictTurn.then(async () => {
    const verdicts = await loadVerdicts($, root)
    if (!edit(verdicts)) return false
    await $.store.set(verdictsKey(root), verdicts)

    return true
  })
  verdictTurn = run.catch(() => undefined)

  return run
}

// The run ended with the item answered: its verdict stands, and is no longer pending.
async function settle($: EngineInterface, root: string, id: string, fp: string): Promise<void> {
  await editVerdicts($, root, verdicts => {
    const one = verdicts[id]
    if (one?.fp !== fp || one.isPending !== true) return false
    verdicts[id] = { fp: one.fp, verdict: one.verdict }

    return true
  }).catch(() => undefined)
}

// Whether this session will run the item: in its queue, or running now.
const isHeld = (id: string): boolean => inFlight === id || queue.some(job => job.id === id)

// A pending verdict whose run will not end: this session's and not held, or another
// session's that has not renewed it for 30 s, or one no session holds.
function isLost(id: string, one: Pending, me: string, now: number): boolean {
  if (one.isPending !== true) return false
  if (one.holder === me) return !isHeld(id)

  return one.holder === undefined || one.at === undefined || now - one.at > LOCK_STALE_MS
}

// Every pass, with or without the lock, the session says again that it holds what it holds.
async function renew($: EngineInterface, root: string, me: string, now: number): Promise<void> {
  if (inFlight === undefined && queue.length === 0) return
  await editVerdicts($, root, verdicts => {
    let isChanged = false
    for (const [id, one] of Object.entries(verdicts)) {
      if (one.isPending !== true || one.holder !== me || !isHeld(id)) continue
      verdicts[id] = { ...one, at: now }
      isChanged = true
    }

    return isChanged
  }).catch(() => undefined)
}

// A job this session will not run after all: its own pending verdict is let go, so
// the session that holds the lock routes the item at once. A hold another session
// has taken since is left as it is.
async function release($: EngineInterface, root: string, job: Job): Promise<void> {
  const me = await $.session.id()
  await editVerdicts($, root, verdicts => {
    const one = verdicts[job.id]
    if (one?.fp !== job.fp || one.isPending !== true || one.holder !== me) return false
    verdicts[job.id] = { fp: one.fp, verdict: one.verdict, isPending: true }

    return true
  }).catch(() => undefined)
}

// The stored comments, with the requests waiting or running on top: a press of Ask again
// shows `waiting…` in place of the old comment, which comes back if the new run fails.
function opinionsShown(): { opinions?: Record<string, OpinionView> } {
  const shown = new Map<string, OpinionView>()
  for (const [id, one] of storedOpinions) shown.set(id, { state: 'done', persona: one.persona, text: `${one.leaning}. ${one.reasons}`, at: one.at, fp: one.fp, seen: one.seen })
  for (const [id, live] of opinionViews) shown.set(id, live)

  return shown.size > 0 ? { opinions: Object.fromEntries(shown) } : {}
}

// The view as the module's state stands at this moment.
function viewNow(): DelegationView {
  const escalated = Object.entries(escalations).filter(([id]) => reasons[id] === ESCALATED)

  return {
    mode: shown.mode,
    persona: shown.persona,
    count,
    budget: shown.budget,
    reasons: { ...reasons },
    ...(escalated.length > 0 ? { escalations: Object.fromEntries(escalated) } : {}),
    ...(pausedBy ? { pausedBy } : {}),
    ...(isElsewhere ? { isElsewhere } : {}),
    ...(running ? { running } : {}),
    ...opinionsShown(),
  }
}

// Mirrors run at the same time (a press, a run, the pump, a pass). The view written is
// built inside the write, never before a wait: a mirror that resumes late writes the state
// as it is then, not as it was when it began, so it cannot put back what a later one cleared.
async function mirror($: EngineInterface): Promise<void> {
  if (JSON.stringify(await read($, delegation)) !== JSON.stringify(viewNow())) await update($, delegation, () => viewNow())
  if (told !== shown.mode) {
    told = shown.mode
    await onModeChange?.().catch(() => undefined)
  }
}

// The owner takes a pause off (budget used up, or runs failed): the counts start again.
// A missing opencode is not lifted this way; it needs opencode installed and the mode set again.
export async function resume($: EngineInterface): Promise<void> {
  if (pausedBy !== 'budget' && pausedBy !== 'failures') return
  pausedBy = undefined
  count = 0
  failures = 0
  await mirror($)
}

// The owner changes delegation settings (`/attention mode`, or Save in setup). Read
// fresh and changed by `edit`, in turn with every other change of the settings, so
// rules, owner-only ids and the backlog are kept. Turning on from off records the
// items open now as the owner's, in the same write as the mode; a list that cannot
// be read keeps delegation off. The list is read before the turn, so no turn waits
// on a file. The pane's view and the status line follow at once. Returns why
// nothing changed, or undefined; rejects when the store fails.
export async function changeDelegation(
  $: EngineInterface,
  deps: Pick<RouterDeps, 'root' | 'openNow'>,
  edit: (s: Settings) => Settings,
): Promise<string | undefined> {
  const root = await deps.root()
  const open = await deps.openNow()
  let isTurningOn = false
  const written = await editSettings($, root, before => {
    const next = edit(before)
    isTurningOn = before.mode === 'off' && next.mode !== 'off'
    if (!isTurningOn) return next

    return open === undefined ? undefined : { ...next, backlog: open }
  })
  if (written === undefined) return 'The action list cannot be read now, so delegation stays off. Repair the file, then try again.'
  shown = written
  // Setting the mode again is how a missing opencode is lifted.
  if (isTurningOn && pausedBy === 'no-opencode') {
    pausedBy = undefined
    failures = 0
  }
  await mirror($)
  kickRouting()

  return undefined
}

// Settings are read fresh inside the turn, so a change made elsewhere is kept.
async function changeSettings($: EngineInterface, root: string, edit: (s: Settings) => Settings): Promise<void> {
  const written = await editSettings($, root, edit)
  if (written !== undefined) shown = written
}

// Items open when delegation starts are the owner's: only what is raised later is judged.
// Until this has worked no item is judged; a pass that finds it undone tries again.
async function init($: EngineInterface, deps: RouterDeps): Promise<void> {
  const root = await deps.root()
  shown = await loadSettings($, root)
  if (shown.mode !== 'off') {
    const open = await deps.openNow()
    // A list that cannot be read says nothing about what is open: try again on the next pass.
    if (open === undefined) return
    await changeSettings($, root, s => ({ ...s, backlog: open }))
  }
  isReady = true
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

// The rule that matches the item in all four of title, detail, type and options (in order).
function ruleFor(item: ActionItem, rules: StandingRule[]): StandingRule | undefined {
  const format = formatOf(item)

  return rules.find(
    rule =>
      rule.title === item.title &&
      rule.detail === item.detail &&
      rule.type === format.type &&
      JSON.stringify(rule.options ?? []) === JSON.stringify(format.options),
  )
}

// The rule that may answer the item now, with the settings read fresh: the
// classifier may have taken a while, and the owner may have turned delegation
// off, tightened it, taken the item or deleted the rule meanwhile. The same
// checks as a delegate's run; undefined when the item goes to the queue instead.
async function ruleNow($: EngineInterface, root: string, item: ActionItem, judgedUnder: Settings): Promise<{ rule: StandingRule; settings: Settings } | undefined> {
  const settings = await loadSettings($, root)
  if (stopOf(settings, { id: item.id, mode: judgedUnder.mode, extraReserved: judgedUnder.extraReserved }) !== undefined) return undefined
  const rule = ruleFor(item, settings.standingRules)

  return rule && { rule, settings }
}

async function route($: EngineInterface, deps: RouterDeps): Promise<void> {
  const root = await deps.root()
  // Before any early return: comments are kept up to date with delegation off too,
  // and reach the pane even while the list could not be read at the start.
  await refreshOpinions($, deps, root).catch(() => undefined)
  if (!isReady) await init($, deps)
  if (!isReady) {
    await mirror($).catch(() => undefined)

    return
  }
  const settings = await loadSettings($, root)
  shown = settings
  if (settings.mode === 'off') {
    isElsewhere = false
    await mirror($)

    return
  }
  // The beat that keeps the lock: every pass claims it again.
  const me = await $.session.id()
  const now = await $.clock.now()
  isElsewhere = !(await claimLock($, root, now))
  await renew($, root, me, now)
  if (isElsewhere) {
    await mirror($)

    return
  }
  // Whatever happens in the pass, what it queued is run.
  try {
    if (!pausedBy && count >= settings.budget) pausedBy = 'budget'
    // Of items sharing an id only the first counts: a press, and an answer, names the first.
    const firsts = new Map<string, ActionItem>()
    for (const item of await deps.items()) if (!firsts.has(item.id)) firsts.set(item.id, item)
    const open = [...firsts.values()].filter(item => !item.done)
    const openIds = new Set(open.map(item => item.id))
    // A list that is missing or broken says nothing about what is closed: nothing is pruned then.
    if (await deps.isListRead()) {
      reasons = Object.fromEntries(Object.entries(reasons).filter(([id]) => openIds.has(id)))
      escalations = Object.fromEntries(Object.entries(escalations).filter(([id]) => openIds.has(id)))
      // A verdict goes when its item is no longer open; an answered item keeps it, so Change does not route it again.
      await editVerdicts($, root, verdicts => {
        const gone = Object.keys(verdicts).filter(id => !openIds.has(id))
        for (const id of gone) delete verdicts[id]

        return gone.length > 0
      })
    }
    const judged = await loadVerdicts($, root)
    // Taken now: a run that ends while the pass goes on is not lost.
    const lost = new Set(Object.entries(judged).filter(([id, one]) => isLost(id, one, me, now)).map(([id]) => id))
    for (const item of open) {
      const was = judged[item.id]
      if (item.response) {
        // Answered by the owner after its run was lost: the verdict stands, so Change does not route it again.
        if (lost.has(item.id) && was !== undefined) await settle($, root, item.id, was.fp)
        continue
      }
      if (settings.backlog.includes(item.id) || settings.ownerOnly.includes(item.id)) continue
      const fp = fingerprint(item)
      // A pending verdict whose run will not end is judged again.
      if (was?.fp === fp && !lost.has(item.id)) continue
      const verdict = await verdictFor($, item, root, settings)
      // Kept before anything is done on it: a store that fails leaves the item unrouted, with the owner.
      // Written only over the entry the pass saw: one changed meanwhile (a run that ended, another
      // session's verdict) stands, and the item waits for the next pass.
      let isSame = true
      await editVerdicts($, root, verdicts => {
        isSame = JSON.stringify(verdicts[item.id]) === JSON.stringify(was)
        if (!isSame) return false
        verdicts[item.id] = verdict.route === 'delegate' ? { fp, verdict, isPending: true, holder: me, at: now } : { fp, verdict }

        return true
      })
      if (!isSame) continue
      // A standing rule answers only what the gate would have sent to the delegate, and only while it has budget.
      const byRule = verdict.route === 'delegate' && !pausedBy && ruleFor(item, settings.standingRules) ? await ruleNow($, root, item, settings) : undefined
      // The answer is refused when the reply does not fit the item as it is now; then the delegate has it.
      if (byRule && (await deps.answer(item.id, deps.shownOf(item), byRule.rule.reply, { kind: 'rule' }).catch(() => false))) {
        delete reasons[item.id]
        await settle($, root, item.id, fp)
        count += 1
        if (count >= byRule.settings.budget) pausedBy = 'budget'
        await note($, root, { id: item.id, title: item.title, route: 'rule', answer: byRule.rule.reply })
        continue
      }
      await note($, root, { id: item.id, title: item.title, route: verdict.route, reason: verdict.reason, hits: verdict.hits, ...(verdict.label ? { label: verdict.label } : {}) })
      const at = queue.findIndex(job => job.id === item.id)
      if (at !== -1) queue.splice(at, 1)
      if (verdict.route === 'owner') reasons[item.id] = verdict.reason
      else {
        delete reasons[item.id]
        queue.push({ id: item.id, item, seen: deps.shownOf(item), fp, mode: settings.mode, extraReserved: settings.extraReserved })
      }
    }
  } finally {
    await mirror($).catch(() => undefined)
    void pump($, deps)
  }
}

// An item the delegate did not answer goes back to the owner, with the reason.
// Resolves to whether the run's wording was still the item's.
async function keep($: EngineInterface, root: string, job: Job, reason: string): Promise<boolean> {
  let isCurrent = true
  await editVerdicts($, root, verdicts => {
    // A run for wording that has since changed says nothing about the new wording.
    isCurrent = verdicts[job.id] === undefined || verdicts[job.id]?.fp === job.fp
    if (isCurrent) verdicts[job.id] = { fp: job.fp, verdict: owner(reason) }

    return isCurrent
  }).catch(() => undefined)
  if (isCurrent) reasons[job.id] = reason

  return isCurrent
}

// The same categories, in any order.
const isSameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every(c => b.includes(c))

// Why a job may not go on now, from settings read fresh: undefined when it may.
function stopOf(settings: Settings, job: Pick<Job, 'id' | 'mode' | 'extraReserved'>): string | undefined {
  if (settings.mode === 'off') return 'kept for you: delegation off'
  // Judged under other settings (a category allowed in full and the mode now partial, or a category reserved since).
  if (settings.mode !== job.mode || !isSameSet(settings.extraReserved, job.extraReserved) || settings.ownerOnly.includes(job.id)) {
    return 'kept for you: delegation settings changed'
  }
  if (pausedBy) return 'kept for you: delegation paused'
  if (isElsewhere) return ELSEWHERE

  return undefined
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
  const stop = stopOf(settings, job)
  if (stop === ELSEWHERE) {
    // Shown here, but the stored verdict stays pending and is let go: the session that holds the lock routes the item.
    reasons[job.id] = stop
    await release($, root, job)
    await note($, root, { id: job.id, title: job.item.title, route: 'delegate', outcome: 'stopped', why: 'lock moved' })

    return
  }
  if (stop) {
    await keep($, root, job, stop)
    await note($, root, { id: job.id, title: job.item.title, route: 'owner', reason: stop })

    return
  }
  // Answered or closed while it waited: nothing to run, the owner has it. An
  // item not found stays pending, so a later pass that finds it open routes it.
  const now = (await deps.items()).find(item => item.id === job.id)
  if (!now || now.done) return
  if (now.response) return void (await settle($, root, job.id, job.fp))
  // Reworded in a way the fingerprint does not see (recommended options): the owner takes it.
  if (deps.shownOf(now) !== job.seen) {
    await keep($, root, job, 'kept for you: delegate invalid')
    await note($, root, { id: job.id, title: job.item.title, route: 'delegate', outcome: 'invalid', why: 'question changed' })

    return
  }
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
    // Settings changed during the run (mode off or another mode, or the item made the owner's): nothing is written.
    // The budget too is the owner's as it is now, not as it was when the run began.
    const fresh = await loadSettings($, root)
    const after = stopOf(fresh, job)
    if (after !== undefined && after !== ELSEWHERE) {
      await keep($, root, job, after)
      await note($, root, { ...base, outcome: 'invalid', why: after, reasoning })

      return
    }
    const isWritten = await deps.answer(job.id, job.seen, result.reply, { kind: 'delegate', persona: persona.name, reasoning }).catch(() => false)
    if (isWritten) {
      await settle($, root, job.id, job.fp)
      count += 1
      failures = 0
      if (count >= fresh.budget) pausedBy = 'budget'
      await note($, root, { ...base, outcome: 'answered', answer: result.reply, reasoning })

      return
    }
    // The owner answered first, or the question changed: the owner's answer, or the new question, stands.
    await keep($, root, job, 'kept for you: delegate invalid')
    await note($, root, { ...base, outcome: 'invalid', why: 'question changed', reasoning })

    return
  }
  const outcome = result.outcome === 'answered' ? 'failed' : result.outcome
  if (outcome === 'escalated') failures = 0
  else {
    failures += 1
    if (result.isOpencodeMissing) {
      pausedBy = 'no-opencode'
      await changeSettings($, root, s => ({ ...s, mode: 'off' })).catch(() => undefined)
    } else if (failures >= MAX_FAILURES) pausedBy = 'failures'
  }
  const isCurrent = await keep($, root, job, `kept for you: delegate ${outcome}`)
  // An escalation of wording since changed says nothing about the new wording.
  if (outcome === 'escalated' && isCurrent) {
    await changeSettings($, root, s => ({ ...s, ownerOnly: s.ownerOnly.includes(job.id) ? s.ownerOnly : [...s.ownerOnly, job.id] })).catch(() => undefined)
    if (result.reasoning) escalations[job.id] = clip(result.reasoning, REASONING_CLIP) ?? ''
    else delete escalations[job.id]
  } else if (isCurrent) delete escalations[job.id]
  await note($, root, {
    ...base,
    outcome,
    ...(result.why ? { why: result.why } : {}),
    ...(result.reasoning !== undefined ? { reasoning: result.reasoning } : {}),
  })
}

// One opencode at a time: the flag is set before the first wait, so a second call returns at once.
// A delegate job goes first; an opinion request runs only when no delegate job waits.
async function pump($: EngineInterface, deps: RouterDeps): Promise<void> {
  if (isPumping) return
  isPumping = true
  try {
    for (;;) {
      const job = queue.shift()
      if (job === undefined) {
        const request = opinionQueue.shift()
        if (request === undefined) break
        await pumpOpinion($, deps, request)
        continue
      }
      inFlight = job.id
      try {
        await runJob($, deps, job)
      } catch (error) {
        // A run that throws is a failed run: counted towards the pause, and logged.
        failures += 1
        if (failures >= MAX_FAILURES) pausedBy ??= 'failures'
        const root = await deps.root().catch(() => undefined)
        if (root !== undefined) {
          await keep($, root, job, 'kept for you: delegate failed').catch(() => undefined)
          const why = clip(error instanceof Error ? error.message : String(error)) ?? ''
          await note($, root, { id: job.id, title: job.item.title, route: 'delegate', outcome: 'failed', why })
        }
      } finally {
        inFlight = undefined
        running = undefined
        await mirror($).catch(() => undefined)
      }
    }
  } finally {
    isPumping = false
  }
}

// Model and error text is untrusted: control and format characters become spaces before a toast.
const plain = cleanText

async function toastOpinionFailure($: EngineInterface, why: string, isOpencodeMissing = false): Promise<void> {
  const text = isOpencodeMissing ? 'opencode was not found.' : `Second opinion failed: ${Array.from(plain(why)).slice(0, TOAST_CLIP).join('')}`
  try {
    await $.ui.toast(text)
  } catch {
    // A toast that cannot be shown changes nothing.
  }
}

// One opinion request, from the queue to its end. Never rejects: whatever throws is a
// failed opinion (a toast and a log entry), and the delegate's counters are never touched.
// The view of the id leaves `waiting`/`thinking` whatever happened.
// A run that outlives its session's start (the session started again meanwhile) touches
// nothing of the new one: no toast, no view, no comment; only the log says so.
async function pumpOpinion($: EngineInterface, deps: RouterDeps, request: OpinionJob): Promise<void> {
  const started = generation
  opinionInFlight = request.id
  try {
    await runOpinionJob($, deps, request, started)
  } catch (error) {
    const isStale = started !== generation
    const why = isStale ? RESTARTED : error instanceof Error ? error.message : String(error)
    if (!isStale) await toastOpinionFailure($, why)
    const root = await deps.root().catch(() => undefined)
    if (root !== undefined) {
      await note($, root, { id: request.id, title: request.item.title, route: 'opinion', persona: request.persona, outcome: isStale ? 'stopped' : 'failed', why })
    }
  } finally {
    // The new start cleared the views and the request in flight; a request of its own may hold the id now.
    if (started === generation) {
      opinionInFlight = undefined
      opinionViews.delete(request.id)
      await mirror($).catch(() => undefined)
    }
  }
}

// Whether the item is still the one the owner asked about: open, unanswered, and read as it was.
async function isStillAsked(deps: RouterDeps, request: OpinionJob): Promise<boolean> {
  const now = (await deps.items()).find(item => item.id === request.id)

  return now !== undefined && !now.done && !now.response && fingerprint(now) === request.fp && deps.shownOf(now) === request.seen
}

async function runOpinionJob($: EngineInterface, deps: RouterDeps, request: OpinionJob, started: number): Promise<void> {
  // Answered, closed, gone or reworded while it waited: dropped, with no run and no log.
  if (!(await isStillAsked(deps, request))) return
  const root = await deps.root()
  const settings = await loadSettings($, root)
  const personas = await loadPersonas($)
  // The persona fixed at the press; if it is gone, the generalist, then the first.
  const persona = personas.find(p => p.name === request.persona) ?? personas.find(p => p.name === 'generalist') ?? personas[0]
  const base = { id: request.id, title: request.item.title, route: 'opinion' as const }
  const stopped = () => note($, root, { ...base, persona: persona?.name ?? request.persona, outcome: 'stopped', why: RESTARTED })
  if (started !== generation) return void (await stopped())
  if (!persona) {
    await toastOpinionFailure($, 'no persona')
    await note($, root, { ...base, persona: request.persona, outcome: 'failed', why: 'no persona' })

    return
  }
  opinionViews.set(request.id, { state: 'thinking', persona: persona.name })
  await mirror($)
  const result = await runOpinion($, { item: request.item, persona, timeLimitSec: settings.timeLimitSec })
  const entry = { ...base, persona: persona.name, model: persona.model, durationMs: result.durationMs }
  if (started !== generation) {
    await note($, root, { ...entry, outcome: 'stopped', why: RESTARTED })

    return
  }
  if (result.outcome !== 'answered') {
    await toastOpinionFailure($, result.why, result.isOpencodeMissing === true)
    await note($, root, { ...entry, outcome: result.outcome, why: result.why })

    return
  }
  const reasoning = clip(result.leaning) ?? ''
  // Answered or reworded while it ran: nothing is stored or shown.
  if (!(await isStillAsked(deps, request))) {
    await note($, root, { ...entry, outcome: 'invalid', why: 'question changed', reasoning })

    return
  }
  const at = new Date(await $.clock.now()).toISOString()
  // Hashes, not text: a long item costs the store no more than a short one. A new comment replaces the old.
  const stored: Opinion = { fp: hash(request.fp), seen: hash(request.seen), persona: persona.name, leaning: result.leaning, reasons: result.reasons, at }
  // Residual: the item may change between the check above and this write; the next pass drops it then.
  // Checked inside the turn too: a start since then gets nothing written.
  let isWritten = false
  await editOpinions($, root, all => {
    if (started !== generation) return
    all[request.id] = stored
    isWritten = true
  })
  if (!isWritten) {
    await note($, root, { ...entry, outcome: 'stopped', why: RESTARTED, reasoning })

    return
  }
  // Written, the comment is the store's: a start since the write reads it from there, so only
  // this start's own view of it is updated here.
  if (started === generation) {
    opinionWrites += 1
    storedOpinions.set(request.id, stored)
  }
  await note($, root, { ...entry, outcome: 'answered', reasoning })
}

// The same stored comment: every field alike.
const isSameOpinion = (a: Opinion | undefined, b: Opinion): boolean =>
  a !== undefined && a.fp === b.fp && a.seen === b.seen && a.at === b.at && a.persona === b.persona && a.leaning === b.leaning && a.reasons === b.reasons

// Every pass: reads the stored comments for the pane and, while the list can be read,
// drops those whose item is gone, done, answered or reworded (by `fp` and `seen`), and
// the waiting requests whose item changed. A list that is missing or broken prunes nothing.
async function refreshOpinions($: EngineInterface, deps: RouterDeps, root: string): Promise<void> {
  const started = generation
  const writes = opinionWrites
  let stored = await loadOpinions($, root)
  // The entries this pass deleted from the store, as they were.
  const pruned = new Map<string, Opinion>()
  if (await deps.isListRead()) {
    // A press, and a comment, names the first item with an id (done or not), as the pane's controls do.
    const firsts = new Map<string, ActionItem>()
    for (const item of await deps.items()) if (!firsts.has(item.id)) firsts.set(item.id, item)
    // A pass that began before a start reads for a session that is gone.
    if (started !== generation) return
    const openNow = (id: string): ActionItem | undefined => {
      const item = firsts.get(id)

      return item && !item.done && !item.response ? item : undefined
    }
    const isCurrent = (id: string, one: Opinion): boolean => {
      const item = openNow(id)

      return item !== undefined && hash(fingerprint(item)) === one.fp && hash(deps.shownOf(item)) === one.seen
    }
    for (let i = opinionQueue.length - 1; i >= 0; i--) {
      const request = opinionQueue[i]!
      const item = openNow(request.id)
      if (item && fingerprint(item) === request.fp && deps.shownOf(item) === request.seen) continue
      opinionQueue.splice(i, 1)
      opinionViews.delete(request.id)
    }
    const stale = Object.entries(stored).filter(([id, one]) => !isCurrent(id, one))
    if (stale.length > 0) {
      // Only an entry still as it was found stale goes: a comment written meanwhile (for the item
      // as it is now, which the items read above may not show, or by another session) stays.
      await editOpinions($, root, all => {
        for (const [id, one] of stale) {
          if (!isSameOpinion(all[id], one)) continue
          delete all[id]
          pruned.set(id, one)
        }
      })
      stored = await loadOpinions($, root)
    }
  }
  // A comment written while this read was under way is newer than what was read: the next pass
  // takes it. What this pass pruned leaves the pane all the same.
  if (started !== generation) return
  if (writes === opinionWrites) storedOpinions = new Map(Object.entries(stored))
  else for (const [id, one] of pruned) if (isSameOpinion(storedOpinions.get(id), one)) storedOpinions.delete(id)
}

// The owner asks for a second opinion on an item. Returns a toast to show, or undefined.
// Nothing is written to the list, no answer is given and nothing is sent to Claude:
// the request waits in the session's queue and its comment goes to the mod's store.
export async function requestOpinion($: EngineInterface, deps: RouterDeps, id: string): Promise<string | undefined> {
  if (kickPump === undefined) return undefined
  // A press names the first item with the id, done or not: the one the pane draws controls on.
  const item = (await deps.items()).find(one => one.id === id)
  if (!item || item.done || item.response) return undefined
  const { persona } = await loadSettings($, await deps.root())
  // From here to the push nothing waits, so two quick presses cannot both pass.
  if (opinionInFlight === id || opinionQueue.some(request => request.id === id)) return undefined
  if (opinionQueue.length >= MAX_WAITING_OPINIONS) return TOO_MANY_OPINIONS
  opinionQueue.push({ id, item, seen: deps.shownOf(item), fp: fingerprint(item), persona })
  opinionViews.set(id, { state: 'waiting', persona })
  kickPump()
  await mirror($).catch(() => undefined)

  return undefined
}

// Passes run one after another; a kick while one waits to start adds nothing.
// Called once, from session.start: every pass and every run uses that engine,
// which lives as long as the session, not the engine of the hook that kicked it.
export function startRouting($: EngineInterface, deps: RouterDeps): void {
  // A session started again in this module starts its counts, queue and reasons
  // again too. A run under way finishes; what waited in the queue is the owner's.
  // The items open now are recorded again: until that works no item is judged.
  isReady = false
  count = 0
  failures = 0
  pausedBy = undefined
  queue.length = 0
  reasons = {}
  escalations = {}
  // Opinion requests that waited are dropped, and so are the views and the comments held:
  // the next pass reads the comments from the store again. One running finishes, but
  // stores and shows nothing (it only logs that it stopped).
  generation += 1
  opinionQueue.length = 0
  opinionViews.clear()
  opinionInFlight = undefined
  storedOpinions = new Map()
  kickPump = () => void pump($, deps)
  chain = chain.then(async () => {
    await sweepRuns($)
    // Best effort: a store that fails here must not keep routing from starting.
    await deps
      .root()
      .then(async root => forgetStale($, root, await $.clock.now()))
      .catch(() => undefined)
    await init($, deps).catch(() => undefined)
  })
  onModeChange = deps.modeChanged
  beat = () => {
    chain = chain.then(async () => {
      isPassQueued = false
      await route($, deps).catch(() => undefined)
    })
  }
}

// Whether an open item is the owner's to be told of now. With delegation off, always. With it on,
// only once the router is done with it: kept for the owner (a stored owner verdict for its
// wording, from this session or another), or never the router's to judge (open when delegation
// started, or made the owner's). An item not judged yet, or waiting for the delegate, is not.
// Read only: it changes nothing the router keeps.
export async function isOwnersNow($: EngineInterface, root: string, item: ActionItem): Promise<boolean> {
  const settings = await loadSettings($, root)
  if (settings.mode === 'off') return true
  if (settings.backlog.includes(item.id) || settings.ownerOnly.includes(item.id)) return true
  const one = (await loadVerdicts($, root))[item.id]

  return one !== undefined && one.fp === fingerprint(item) && one.verdict.route === 'owner'
}

// Before the session starts nothing is routed.
export function kickRouting(): void {
  if (isPassQueued || beat === undefined) return
  isPassQueued = true
  beat()
}

