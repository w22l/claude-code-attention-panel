import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { ActionItem, AnswerType, Board, DelegationView, Draft, Drafts, Reply, StandingRule } from '../types'
import { ANSWERS, MAX_LABEL, MAX_OPTIONS, MIN_OPTIONS, type Entry, type Format, ageOf, clean, formatOf, isEntry, isOpen, parse, plural, readAnswer, text } from './format'
import { markOverturned } from './log'
import { OWNER_ORIGINS, configureNotify, kickNotify, noteActivity, noteSessionStart, noteTurn, startNotify, watchActivity } from './notify'
import { hash } from './opinion'
import { DEFAULTS, editSettings, isPlainName } from './personas'
import { type By, type RouterDeps, changeDelegation, isOwnersNow, kickRouting, note, requestOpinion, resume, shownMode, startRouting } from './route'
import { closeAll, drawAll, openAll, refreshAll } from './all-projects'
import { configureDaily, kickDaily, resetDaily } from './digest-daily'
import { closeDigest, drawDigest, openDigest, refreshDigest } from './digest-view'
import { countOthers, isMissing, loadProjects, registerProject } from './projects'
import { STALE_MARK, configureStale, kickStale, staleHeader, startStale, waitingStale } from './stale'
import { type SetupDeps, closeViews, drawViews, openLog, openSetup, startSetup } from './setup'

const PANE = 'attention'
const TITLE = 'Needs your attention'
const DEFAULT_FILE = '.claude/action-items.json'
const ADD_TOOL = 'attention_add'
const RESOLVE_TOOL = 'attention_resolve'
// How long, in milliseconds, the session's start waits for the first read of the list.
const START_WAIT = 1000
// The other projects' open items are counted at most this often, in milliseconds.
const COUNT_MS = 60_000
type Kind = ActionItem['kind']
type Group = Kind | 'other'
const KINDS: Kind[] = ['blocked', 'decision', 'sign-off', 'review']
const LABEL: Record<Group, string> = {
  decision: 'Decide',
  'sign-off': 'Sign off',
  blocked: 'Blocked on you',
  review: 'Review',
  other: 'Other',
}
// An item whose kind is not one of the four is still shown, last, under "Other".
const ORDER: Group[] = [...KINDS, 'other']
// An id the mod can name in a prompt it sends for the person.
const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/
// The fields an answer writes on an item; all of them go when it is taken back or asked again.
const ANSWER_FIELDS = ['response', 'selected', 'note', 'respondedAt', 'answeredBy', 'reasoning']
// Theme keys, so the headings follow the person's Claude Code theme.
// The colour a command is drawn in: the one the prompt uses for a shell line.
const COMMAND = 'bashBorder'

const TINT: Record<Group, 'error' | 'warning' | 'success' | 'suggestion' | 'inactive'> = {
  blocked: 'error',
  decision: 'warning',
  'sign-off': 'success',
  review: 'suggestion',
  other: 'inactive',
}

// Words in Claude's answer that mean it is waiting on the person. Deliberately
// broad: a miss loses an item, a false alarm costs one dismissible line.
const ASKS =
  /\?\s*$|\b(need(s|ed)? (from you|you to|your)|waiting on you|blocked on you|let me know|your (decision|approval|sign-?off|call|answer|go-ahead)|(do|would) you (want|like|prefer)|should i\b|shall i\b|which (one |option )?(do|would|should) (you|i|we)|please (confirm|decide|approve|review|choose|sign))|需要你|需要您|請確認|請決定|請核准|請審閱/im

// What Claude is sent when asked to list what its last answer asked for. It
// names the file and nothing from the answer, so no text Claude or a document
// wrote arrives with the person's authority.
const captureRequest = (file: string): string =>
  `Your last message asked me for something that is not in the action list. Add each thing you are waiting on me for to ${file} (the ${ADD_TOOL} tool does it), mark anything already settled as done, then reply in one line.`

// Added to the system prompt, so the list is kept in every project without a
// line in its CLAUDE.md.
const instruction = (file: string): string =>
  [
    '# Action items for the project owner',
    `This project keeps a list of what is waiting on the person at ${file}; a pane beside the chat shows it.`,
    'Whenever you need something only they can give (a decision, a sign-off, a review, or a step only they can take), add it to the list in the same turn in which you ask, before you finish your reply. If a reply asks for three things, the list gains three items.',
    `Add an item with the ${ADD_TOOL} tool (id, kind, title, and where useful detail, path and recommendation); kind is one of blocked, decision, sign-off, review. Give path as a full path to the file to look at. Put a command they should run between backticks, so the pane sets it apart. When an item is settled, by them or by events, call ${RESOLVE_TOOL} with its id.`,
    `Say what kind of answer you need with answer_type, so they can give it in the pane: confirm (yes or no), choice (one of the options you give), multi (any number of the options you give) or text (they type it). Give ${MIN_OPTIONS} to ${MAX_OPTIONS} short options for choice and multi, and name the ones you would pick in recommended.`,
    'An item with a response has been answered in the pane: read its response, selected (the options they picked) and note (what they typed), act on that answer, then resolve the item.',
    'If you edit the file directly instead, keep it a JSON array and keep every other item as it is. Do not list work you can do yourself.',
  ].join('\n')

const board = atom({ plugin: 'attention-panel', key: 'board' } as const, { items: [] } as Board, {
  shape: 'board-6',
})

// What the router shows of delegation: the same atom as the router's own (a
// read must name its atom in the file that reads it).
const delegation = atom(
  { plugin: 'attention-panel', key: 'delegation' } as const,
  { mode: DEFAULTS.mode, persona: DEFAULTS.persona, count: 0, budget: DEFAULTS.budget, reasons: {} } as DelegationView,
  { shape: 'delegation-1' },
)

// What the person has begun and not sent, by item id.
const drafts = atom({ plugin: 'attention-panel', key: 'drafts' } as const, {} as Drafts, { shape: 'drafts-1' })

// The item that holds the pane's focus ring, by id; null while none does.
const focused = atom({ plugin: 'attention-panel', key: 'focused' } as const, null as string | null, { shape: 'focused-1' })

// The keys an item's controls are drawn under: `<prefix>:<id>`, and for an
// option `pick:<id>:<n>`.
const PREFIXES = ['yes', 'no', 'accept', 'reject', 'submit', 'reply', 'text', 'note', 'cancel', 'change', 'opinion']

// The item a control belongs to. An id may hold a colon (a list written by
// hand), so a key is never split: each item's own keys are compared with it,
// and the first item with a match owns it.
const ownerOf = (key: string, items: ActionItem[]): string | null =>
  items.find(
    item =>
      PREFIXES.some(prefix => key === `${prefix}:${item.id}`) ||
      (key.startsWith(`pick:${item.id}:`) && /^\d+$/.test(key.slice(`pick:${item.id}:`.length))),
  )?.id ?? null

const groupOf = (item: ActionItem): Group => (KINDS.includes(item.kind) ? item.kind : 'other')
const today = (): string => new Date().toISOString().slice(0, 10)

// The list belongs to the project the session is in. In a git worktree the
// session's root is the worktree, so the list is looked up in the main
// checkout: one list per project, whichever worktree the session moved to.
async function findRoot($: EngineInterface): Promise<string> {
  const root = await $.session.root()
  try {
    const git = await $.process.run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root })
    const common = git.stdout.trim()
    if (git.exitCode === 0 && common.endsWith('/.git')) return common.slice(0, -'/.git'.length)
  } catch {
    // not a git repository, or git is missing: the session's root stands
  }

  return root
}

// Asked once: the answer cannot change while the session lives, and the list
// is read every few seconds.
let root: Promise<string> | undefined

const projectRoot = ($: EngineInterface): Promise<string> => (root ??= findRoot($))

const sourceOf = async ($: EngineInterface, file: string): Promise<string> =>
  file.startsWith('/') ? file : `${await projectRoot($)}/${file}`

// The list's text as it stands, or undefined when there is no file.
async function rawList($: EngineInterface, file: string): Promise<string | undefined> {
  try {
    return String(await $.fs.read(await sourceOf($, file)))
  } catch {
    return undefined
  }
}

// Every change to the list file is read-modify-write of the whole array, so the
// writers (the two tools and a press on Accept or Reject) take turns: a second
// one starts only when the first has written, and reads what it wrote.
let writing: Promise<unknown> = Promise.resolve()

function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const run = writing.then(job, job)
  writing = run.catch(() => undefined)

  return run
}

// The ids of the open items in the list's text; empty when there is no list
// or it cannot be read.
function openIds(text: string | undefined): Set<string> {
  if (text === undefined) return new Set()
  try {
    return new Set(parse(text).items.filter(isOpen).map(item => item.id))
  } catch {
    return new Set()
  }
}

// Module memory of which open items the person has been told about. It starts
// over on a reload, when the first read fills it without a toast.
let known: Set<string> | undefined

// The open items of the other registered projects, as last counted, and when (by the
// session's clock) the count was last asked for. Set again at each session start.
let others = 0
let othersAt: number | undefined
// A count under way: another is not started beside it.
let isCounting = false

// The status line: what waits on the person, what waits in other projects, and the delegation mode when it is on.
function statusOf(waiting: number): string | undefined {
  const mode = shownMode()
  const parts = [waiting > 0 ? `${waiting} waiting on you` : '', others > 0 ? `${others} in other projects` : '', mode === 'off' ? '' : `delegation ${mode}`]

  return parts.filter(part => part !== '').join(' · ') || undefined
}

// This session's project in the shared registry, under the root the rest of the mod uses and
// the absolute path of the list it reads. Said at the start and on every refresh: the
// registry itself is written at most once an hour. A store that fails changes nothing here.
async function registerHere($: EngineInterface, file: string): Promise<void> {
  try {
    const source = await sourceOf($, file)
    // A project is registered once its list exists: until then it has nothing to show elsewhere.
    // Bounded: a disk that never answers counts as the list being there (the view then shows it unreadable).
    if (await isMissing($, source)) return
    await registerProject($, await projectRoot($), source)
  } catch {
    // the next refresh says it again
  }
}

// Counts the open items of the other projects, at most once a minute, and says the status
// line again only when the count changed. With no other project registered nothing is
// read. A count that fails leaves the last one standing.
async function countElsewhere($: EngineInterface, file: string): Promise<void> {
  if (isCounting) return
  isCounting = true
  let next: number
  try {
    const now = await $.clock.now()
    if (othersAt !== undefined && now - othersAt < COUNT_MS) return
    const here = await projectRoot($)
    const mine = await sourceOf($, file)
    const isAlone = [...(await loadProjects($))].every(([key, entry]) => key === here || entry.file === mine)
    next = isAlone ? 0 : await countOthers($, here)
    // Only a count that worked waits its minute: one that failed is tried on the next refresh.
    othersAt = now
  } catch {
    return
  } finally {
    isCounting = false
  }
  if (next === others) return
  others = next
  $.ui.status(statusOf((await read($, board)).items.filter(isOpen).length))
}

// What the projects need of each refresh: the registry kept, the all-projects view read
// again while it is open (nothing while it is closed), and the count. Never throws.
async function refreshProjects($: EngineInterface, file: string): Promise<void> {
  // The views are read after this session's own registration, so they draw the list path just written.
  const view = async () => {
    await registerHere($, file)
    await Promise.all([
      projectRoot($)
        .then(async here => refreshAll($, here, await sourceOf($, file)))
        .catch(() => undefined),
      projectRoot($)
        .then(async here => refreshDigest($, here, await sourceOf($, file)))
        .catch(() => undefined),
    ])
  }
  await Promise.all([view(), countElsewhere($, file).catch(() => undefined)])
  kickDaily($, { root: () => projectRoot($), file: () => sourceOf($, file) })
}

function announce($: EngineInterface, state: Board): void {
  const open = state.items.filter(isOpen)
  $.ui.status(statusOf(open.length))
  // A broken file says nothing about what is new. A missing one does: nothing
  // is known yet, so the first item Claude adds is announced.
  if (state.error === 'invalid') return
  const fresh = known === undefined ? [] : open.filter(item => !known?.has(item.id))
  known = new Set(open.map(item => item.id))
  if (fresh.length === 1) void $.ui.toast(`Waiting on you: ${fresh[0]?.title ?? ''}`)
  if (fresh.length > 1) void $.ui.toast(`${fresh.length} new items are waiting on you.`)
}

// The ids that more than one item carries: a press can only name the first.
function duplicatesOf(items: ActionItem[]): string[] {
  const seen = new Set<string>()
  const twice = new Set<string>()
  for (const item of items) (seen.has(item.id) ? twice : seen).add(item.id)

  return [...twice]
}

// What the last read found, so a file that has not changed costs one read and
// nothing else. `null` is a file that was not there.
let last: { source: string; text: string | null } | undefined

function routerDeps($: EngineInterface, file: string, isTelling: boolean): RouterDeps {
  return {
    root: () => projectRoot($),
    items: async () => (await read($, board)).items,
    isListRead: async () => (await read($, board)).error === undefined,
    // Only a list that is not there is an empty one: any other failure to read
    // says nothing about what is open. Whether it is there is asked, not read from
    // the wording of the failure.
    openNow: async () => {
      let raw: string
      try {
        raw = String(await $.fs.read(await sourceOf($, file)))
      } catch {
        const isThere = await sourceOf($, file)
          .then(source => $.fs.exists(source))
          .catch(() => true)

        return isThere ? undefined : []
      }
      try {
        return parse(raw).items.filter(isOpen).map(item => item.id)
      } catch {
        return undefined
      }
    },
    shownOf,
    answer: (id, seen, reply, by) => inTurn(() => answer($, file, id, seen, reply, isTelling, by)),
    modeChanged: async () => {
      $.ui.status(statusOf((await read($, board)).items.filter(isOpen).length))
    },
  }
}

// What setup needs of the mod: the project, and a change of settings made as the owner.
function setupDeps($: EngineInterface, file: string, isTelling: boolean): SetupDeps {
  return {
    root: () => projectRoot($),
    change: edit => changeDelegation($, routerDeps($, file, isTelling), edit),
  }
}

// OWNER_ORIGINS (kept in notify.ts) is where a run of the command came from that is
// the owner's own: typed at the terminal, or sent from their phone or Slack. A plugin, a peer session, the
// model's own channels and an SDK host (whose prompt may be built from untrusted
// text) cannot change the mode.
const MODES = ['off', 'partial', 'full'] as const
const SETTINGS_UNSAVED = 'Delegation settings could not be saved.'

// Every read of the list ends with a routing pass, which runs on its own and
// is never waited for here.
async function refresh($: EngineInterface, file: string): Promise<void> {
  try {
    await reload($, file)
  } finally {
    kickRouting()
    kickNotify($, {
      root: () => projectRoot($),
      file: () => sourceOf($, file),
      board: () => read($, board),
      isThere: () => sourceOf($, file).then(source => $.fs.exists(source)),
      isOwners: item => projectRoot($).then(here => isOwnersNow($, here, item)),
    })
    kickStale($, { root: () => projectRoot($), file: () => sourceOf($, file), board: () => read($, board) })
  }
}

async function reload($: EngineInterface, file: string): Promise<void> {
  let source = file
  let text: string | null = null
  try {
    source = await sourceOf($, file)
    text = String(await $.fs.read(source))
  } catch {
    text = null
  }
  if (last?.source === source && last.text === text) return
  const now = await read($, board)
  let next: Board
  if (text === null) next = { items: [], source, error: 'missing' }
  else {
    try {
      const { items, skipped } = parse(text)
      const duplicates = duplicatesOf(items)
      next = { items, skipped, source, readAt: new Date().toISOString(), ...(duplicates.length > 0 ? { duplicates } : {}) }
    } catch {
      // A half-written or broken file must not blank the pane: the last list
      // that could be read stays up, marked as stale.
      const kept = now.source === source ? now.items : []
      next = { items: kept, source, error: 'invalid', isStale: kept.length > 0 }
    }
  }
  if (
    JSON.stringify(now.items) !== JSON.stringify(next.items) ||
    now.error !== next.error ||
    now.source !== next.source ||
    (now.skipped ?? 0) !== (next.skipped ?? 0)
  ) {
    // The flag is taken as it stands when the write lands, not as it stood
    // before the file was read: a press or a turn's end may have changed it.
    await update($, board, state => ({ ...next, isUncaptured: state.isUncaptured }))
    // What was begun on an item that is gone, done or answered goes with it.
    const waiting = new Set(next.items.filter(item => isOpen(item) && !item.response).map(item => item.id))
    const begun = await read($, drafts)
    if (Object.keys(begun).some(id => !waiting.has(id))) {
      await update($, drafts, all => Object.fromEntries(Object.entries(all).filter(([id]) => waiting.has(id))))
    }
    // The ring does not stay on an item that is gone, done or answered.
    if ((await read($, focused)) !== null) await update($, focused, id => (id !== null && waiting.has(id) ? id : null))
  }
  // Remembered only now: a read whose result did not reach the pane is made again.
  last = { source, text }
  announce($, next)
}

async function setUncaptured($: EngineInterface, isUncaptured: boolean): Promise<void> {
  const now = await read($, board)
  if (Boolean(now.isUncaptured) !== isUncaptured) await update($, board, state => ({ ...state, isUncaptured }))
}

// Every writer (the two tools and a press in the pane) changes the list this
// way: the whole array is read, one entry is changed and the array is written
// back, so entries the pane cannot show and fields it does not know are kept as
// they are. `edit` changes the entries in place, or returns why it will not.
// Nothing here throws: a file that cannot be parsed or written is an answer.
type Changed = { source: string; entries: unknown[] } | { error: string; isRefused?: true }

async function change($: EngineInterface, file: string, edit: (entries: unknown[]) => string | undefined): Promise<Changed> {
  let source = file
  let raw: string | undefined
  try {
    source = await sourceOf($, file)
    raw = await rawList($, file)
  } catch {
    return { error: `${source} could not be read.` }
  }
  let entries: unknown[] = []
  if (raw !== undefined) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) throw new Error('not an array')
      entries = parsed
    } catch {
      return { error: `${source} is not a valid JSON array. Repair the file first (keep every item), then call this tool again.` }
    }
  }
  const refusal = edit(entries)
  if (refusal !== undefined) return { error: refusal, isRefused: true }
  try {
    await $.fs.write(source, `${JSON.stringify(entries, null, 2)}\n`)
  } catch {
    return { error: `${source} could not be written. Check that the file can be changed, then call this tool again.` }
  }
  // The change is in the file; a pane that could not be redrawn now is redrawn by the next read.
  await refresh($, file).catch(() => undefined)

  return { source, entries }
}

// The delegate's run folders (persona, item, policy) live under the panel's
// folder in HOME. Claude's tools and shell may not touch them: a change there
// would be a change to what the delegate is allowed to do. This is a guard
// against mistakes, not a sandbox: a Bash command that splits the path with
// `cd`, quotes or globs gets past it; the runner re-reads the files after each
// run for that. Everything is compared in lower case, as macOS does.
const GUARD_TEXT = "The attention panel's delegation files are kept by the panel. Ask the owner to change delegation with /attention setup."
const GUARD_SEGMENT = '/.claude/attention-panel'
const OWN_TOOLS = 'mcp__attention-panel__'
const PATH_FIELDS = ['file_path', 'path', 'notebook_path']

// A path with `.`, `..` and repeated slashes resolved, a leading `~` made HOME, in lower case.
function cleaned(path: string, home: string | undefined): string {
  const full = path === '~' || path.startsWith('~/') ? `${home ?? '~'}${path.slice(1)}` : path
  const kept: string[] = []
  for (const part of full.toLowerCase().split('/')) {
    if (part === '..') kept.pop()
    else if (part !== '' && part !== '.') kept.push(part)
  }

  return `/${kept.join('/')}`
}

// The reason a call is refused, or undefined. Without HOME, and for a relative
// path, the literal `/.claude/attention-panel/` segment is guarded instead of nothing.
async function guardDenial($: EngineInterface, e: Record<string, unknown>): Promise<string | undefined> {
  const tool = String(e.tool)
  if (tool.startsWith(OWN_TOOLS)) return undefined
  if (tool === 'Bash') {
    const command = typeof e.command === 'string' ? e.command.toLowerCase().replace(/\/+/g, '/').replace(/\/(\.\/)+/g, '/') : ''

    return command.includes('.claude/attention-panel') ? GUARD_TEXT : undefined
  }
  const paths = PATH_FIELDS.map(field => e[field]).filter((one): one is string => typeof one === 'string')
  if (paths.length === 0) return undefined
  const home = await $.env.get('HOME')
  const base = typeof home === 'string' && home.startsWith('/') ? home : undefined
  const isGuarded = (path: string): boolean => {
    const place = `${cleaned(path, base)}/`
    // A relative path is not resolved against HOME: the segment anywhere in it is guarded.
    const isRelative = !path.startsWith('/') && !path.startsWith('~')
    if (base === undefined || isRelative) return place.includes(`${GUARD_SEGMENT}/`)

    return place.startsWith(`${cleaned(base, undefined)}${GUARD_SEGMENT}/`)
  }

  return paths.some(isGuarded) ? GUARD_TEXT : undefined
}

// The first entry with that id: the one a press or a tool call means.
const entryOf = (entries: unknown[], id: string): Entry | undefined => entries.filter(isEntry).find(one => one.id === id)

// The options ticked on a multi: the person's own ticks once they have changed
// one, and until then what Claude recommends. A tick for an option that is no
// longer offered does not count.
const pickedOf = (format: Format, draft: Draft | undefined): string[] =>
  format.options.filter(label => (draft?.picked ?? format.recommended).includes(label))

// A press on a tick. The change is worked out from the ticks as they stand
// when it is written, not as they were drawn: two presses before a redraw both count.
const toggle = ($: EngineInterface, id: string, format: Format, label: string): Promise<unknown> =>
  update($, drafts, all => {
    const now = pickedOf(format, all[id])

    return { ...all, [id]: { ...all[id], picked: now.includes(label) ? now.filter(one => one !== label) : [...now, label] } }
  })

// Moves the ring to a control of the pane. Not awaited: the engine waits for the next drawing,
// and a ring that cannot move changes nothing else. The kit cannot observe it (a live check).
const ringTo = ($: EngineInterface, key: string): void => {
  void $.ui.focus({ requestId: PANE, key }).catch(() => undefined)
}

const setDraft = ($: EngineInterface, id: string, draft: Draft): Promise<unknown> =>
  update($, drafts, all => ({ ...all, [id]: { ...all[id], ...draft } }))

// The key of the first control an item draws, where the ring starts on it: its
// first option, its field, its first button, and on an answered item Change.
const firstKeyOf = (item: ActionItem): string => {
  if (item.response) return `change:${item.id}`
  const format = formatOf(item)
  if (format.type === 'choice' || format.type === 'multi') return `pick:${item.id}:0`
  if (format.type === 'text') return `text:${item.id}`
  if (format.type === 'confirm') return `${item.recommendation ? 'accept' : 'yes'}:${item.id}`

  return `reply:${item.id}`
}

// Where the ring starts: the first control of the first open item that has not been
// answered, or of the first open item when all are answered; none for an empty list.
export const startKeyOf = (items: ActionItem[]): string | undefined => {
  const open = ORDER.flatMap(group => items.filter(item => isOpen(item) && groupOf(item) === group))
  const first = open.find(item => !item.response) ?? open[0]

  return first ? firstKeyOf(first) : undefined
}

// A line of an item, cut into words and commands, so a command can be drawn
// in a colour of its own. A command is what stands between backticks, or a
// shell line written as "! …", which runs to the end of the line.
type Part = { text: string; isCommand: boolean }

function partsOf(line: string): Part[] {
  const parts: Part[] = []
  const push = (text: string, isCommand: boolean): void => {
    if (text !== '') parts.push({ text, isCommand })
  }
  let rest = line
  for (;;) {
    const tick = /`([^`\n]+)`/.exec(rest)
    const bang = /(^|\s)(! \S.*)$/s.exec(rest)
    const bangAt = bang ? bang.index + (bang[1] ?? '').length : -1
    if (bang && (!tick || bangAt < tick.index)) {
      push(rest.slice(0, bangAt), false)
      push(bang[2] ?? '', true)
      break
    }
    if (!tick) {
      push(rest, false)
      break
    }
    push(rest.slice(0, tick.index), false)
    push(tick[1] ?? '', true)
    rest = rest.slice(tick.index + tick[0].length)
  }

  return parts
}

// What the pane draws of an item, as one string: the question as the person
// saw it. An answer carries it, so a yes cannot land on wording that was
// rewritten between the drawing and the press.
const shownOf = (item: ActionItem): string =>
  JSON.stringify([item.kind, item.title, item.detail, item.path, item.recommendation, formatOf(item)])

const GONE = 'That item is no longer waiting for an answer.'
const MOVED = 'The question changed; look again.'

// An answer given in the pane is written onto the item in the list file, so it
// survives the session and Claude finds it there. The file is read again
// first, so an edit made since the pane last drew is kept; an answer to a
// question that is no longer the one drawn is refused. `by` names a delegate
// or a standing rule that answered in the owner's place. Says whether the
// answer was written.
async function answer(
  $: EngineInterface,
  file: string,
  id: string,
  seen: string,
  reply: Reply,
  isTelling: boolean,
  by?: By,
): Promise<boolean> {
  let hasRecommendation = false
  let title = ''
  const changed = await change($, file, entries => {
    const item = entryOf(entries, id)
    // Judged as the pane reads it, so a field of the wrong type counts for nothing here too.
    const view = item && clean(item)
    if (!item || !view || view.done || view.response) return GONE
    if (shownOf(view) !== seen) return MOVED
    title = view.title
    const format = formatOf(view)
    // A step only the owner can take is never done in their name.
    if (by && format.isClosing) return MOVED
    hasRecommendation = Boolean(view.recommendation)
    // Only what this answer gives goes onto the item. A note or picks already
    // there were not the person's, and are taken off so the answer does not
    // vouch for them.
    const given: Record<string, unknown> = {}
    if ('response' in reply) {
      if (format.type !== 'confirm' || (reply.response === 'rejected' && !format.negative)) return MOVED
      given.response = reply.response
      if (format.isClosing) given.done = true
    } else if ('selected' in reply) {
      const isOne = format.type === 'choice' && reply.selected.length === 1
      const isSome = format.type === 'multi' && reply.selected.length > 0
      if (!(isOne || isSome) || reply.selected.some(label => !format.options.includes(label))) return MOVED
      given.response = 'answered'
      // Kept in the order the options are listed, whatever order they were ticked in.
      given.selected = format.options.filter(label => reply.selected.includes(label))
    } else {
      if (reply.note.trim() === '') return 'Type an answer first.'
      given.response = 'answered'
      given.note = reply.note
    }
    if (by) {
      given.answeredBy = by.kind === 'rule' ? 'rule' : `delegate:${by.persona}`
      if (by.kind === 'delegate') given.reasoning = by.reasoning
    }
    for (const key of ANSWER_FIELDS) delete item[key]
    Object.assign(item, given)
    item.respondedAt = new Date().toISOString()

    return undefined
  })
  const name = SAFE_ID.test(id) ? `"${id}"` : 'one item'
  // A delegate or a rule answered: the owner pressed nothing, so nothing is
  // toasted, and Claude is always told, in fixed words that carry no item text.
  if (by) {
    if ('error' in changed) {
      await refresh($, file)

      return false
    }
    const who = by.kind === 'rule' ? 'A standing rule' : isPlainName(by.persona) ? `The ${by.persona} delegate` : 'The delegate'
    void $.prompt.submit({
      text: `${who} answered action item ${name} in the attention panel. Read the item in ${file} and act on that answer, then update the list.`,
    })

    return true
  }
  if ('error' in changed) {
    await $.ui.toast(changed.isRefused ? changed.error : 'The action list could not be updated.')
    await refresh($, file)

    return false
  }
  // With delegation on, the decision log holds the owner's answers too. Clipped
  // there; a log that fails does not undo the answer.
  if (shownMode() !== 'off') {
    const root = await projectRoot($).catch(() => undefined)
    if (root !== undefined) await note($, root, { id, title, route: 'answered-by-owner', answer: reply })
  }
  const word = 'response' in reply ? reply.response : 'answered'
  await $.ui.toast(hasRecommendation && 'response' in reply ? `Recommendation ${word}.` : 'Answer saved.')
  // Only the item's id and, for a yes or a no, that word are sent as a prompt,
  // never the item's own text, the options picked or what was typed: Claude
  // reads those from the file, so nothing in the file arrives with the
  // person's authority. An id that is not a plain token is left out.
  if (isTelling) {
    const what = hasRecommendation && 'response' in reply ? `${word} your recommendation for action item ${name}` : `${word} action item ${name}`
    void $.prompt.submit({
      text: `In the attention panel I ${what}. Read the item in ${file} and act on that answer, then update the list.`,
    })
  }

  return true
}

// A press on Change: the answer comes off the item, and the pane asks again.
// Claude is not told: there is nothing to act on until a new answer is given.
async function reopen($: EngineInterface, file: string, id: string): Promise<void> {
  const changed = await change($, file, entries => {
    const item = entryOf(entries, id)
    if (!item || item.done) return GONE
    for (const key of ANSWER_FIELDS) delete item[key]

    return undefined
  })
  if ('error' in changed) {
    await $.ui.toast(changed.isRefused ? changed.error : 'The action list could not be updated.')
    await refresh($, file)
  }
}

// A press on Overturn: the item is made the owner's for good first, so no routing
// pass between the two writes can hand it to the delegate again; then the
// delegate's (or rule's) answer comes off, and Claude is told to wait. A store
// that fails leaves the answer to come off all the same, and says so. The prompt
// is fixed words, the item's id when it is a plain token, and the file: never the
// item's text. Called in turn with the list's writers; the settings' turn never
// waits on the list's, so the two cannot wait on each other.
async function overturn($: EngineInterface, file: string, id: string): Promise<void> {
  const root = await projectRoot($).catch(() => undefined)
  const isKept =
    root !== undefined &&
    (await editSettings($, root, s => (s.ownerOnly.includes(id) ? undefined : { ...s, ownerOnly: [...s.ownerOnly, id] })).then(
      () => true,
      () => false,
    ))
  const changed = await change($, file, entries => {
    const item = entryOf(entries, id)
    if (!item || item.done) return GONE
    const by = item.answeredBy
    if (by !== 'rule' && !(typeof by === 'string' && by.startsWith('delegate:'))) return MOVED
    for (const key of ANSWER_FIELDS) delete item[key]

    return undefined
  })
  if ('error' in changed) {
    await $.ui.toast(changed.isRefused ? changed.error : 'The action list could not be updated.')
    await refresh($, file)

    return
  }
  if (!isKept) await $.ui.toast('Could not keep this item for you; delegation may answer it again.')
  // The answer is off the item; a log that fails must not undo that or hide it from Claude.
  if (root !== undefined) await markOverturned($, root, id).catch(() => undefined)
  const name = SAFE_ID.test(id) ? `"${id}"` : 'one item'
  void $.prompt.submit({
    text: `In the attention panel I overturned the delegate's answer to action item ${name}. Read the item in ${file}; wait for my answer before acting on it again.`,
  })
}

// The owner's answer on an item, as a reply a rule can give; undefined when it has none.
function replyOf(item: ActionItem): Reply | undefined {
  if (item.note !== undefined) return { note: item.note }
  if (item.selected !== undefined) return { selected: item.selected }
  if (item.response === 'accepted' || item.response === 'rejected') return { response: item.response }

  return undefined
}

// A press on "Always answer this way": the item's question and the owner's answer
// become a standing rule; one rule per question, the newest answer standing.
async function saveRule($: EngineInterface, item: ActionItem): Promise<void> {
  const reply = replyOf(item)
  const format = formatOf(item)
  if (!reply || format.type === 'none' || format.isClosing) return
  const rule: StandingRule = {
    title: item.title,
    ...(item.detail === undefined ? {} : { detail: item.detail }),
    type: format.type,
    ...(format.options.length > 0 ? { options: format.options } : {}),
    reply,
  }
  try {
    const root = await projectRoot($)
    const same = (one: StandingRule) =>
      one.title === rule.title &&
      one.detail === rule.detail &&
      one.type === rule.type &&
      JSON.stringify(one.options ?? []) === JSON.stringify(rule.options ?? [])
    await editSettings($, root, s => ({ ...s, standingRules: [...s.standingRules.filter(one => !same(one)), rule] }))
    await $.ui.toast('Standing rule saved.')
  } catch {
    await $.ui.toast('The standing rule could not be saved.')
  }
}

async function addItem($: EngineInterface, file: string, input: Record<string, unknown>): Promise<{ result: string; isError?: true }> {
  const id = text(input.id)
  const title = text(input.title)
  const kind = text(input.kind)
  if (!id || !title) return { result: 'An item needs an id and a title.', isError: true }
  if (!kind || !KINDS.includes(kind as Kind)) {
    return { result: `kind must be one of ${KINDS.join(', ')}.`, isError: true }
  }
  if (!SAFE_ID.test(id)) {
    return { result: 'id must be 1 to 64 letters, digits, dots, dashes or underscores, with no spaces.', isError: true }
  }
  if (input.answer_type === undefined && input.options !== undefined) {
    return { result: `Options need an answer_type: choice or multi.`, isError: true }
  }
  const answer =
    input.answer_type === undefined
      ? undefined
      : readAnswer({ type: input.answer_type, options: input.options, recommended: input.recommended })
  if (typeof answer === 'string') return { result: answer, isError: true }
  const fields = {
    kind: kind as Kind,
    title,
    ...(text(input.detail) ? { detail: text(input.detail) } : {}),
    ...(text(input.path) ? { path: text(input.path) } : {}),
    ...(text(input.recommendation) ? { recommendation: text(input.recommendation) } : {}),
    ...(answer ? { answer } : {}),
  }
  let isNew = false
  const changed = await change($, file, entries => {
    const at = entries.findIndex(one => isEntry(one) && one.id === id)
    isNew = at === -1
    if (isNew) {
      entries.push({ id, ...fields, since: today(), done: false })
    } else {
      const old = entries[at] as Entry
      const merged: Entry = { ...old, ...fields, done: false }
      // A new recommendation, other options to pick from, or an item raised
      // again after it was closed is a new question: the answer to the old one goes.
      const isAsking =
        Boolean(old.done) ||
        (fields.recommendation !== undefined && fields.recommendation !== old.recommendation) ||
        (answer !== undefined && JSON.stringify(answer) !== JSON.stringify(readAnswer(old.answer ?? undefined)))
      if (isAsking) for (const key of ANSWER_FIELDS) delete merged[key]
      entries[at] = merged
    }

    return undefined
  })
  if ('error' in changed) return { result: changed.error, isError: true }
  await setUncaptured($, false)
  const open = changed.entries.filter(one => isEntry(one) && !one.done).length

  return { result: `${isNew ? 'Added' : 'Updated'} "${id}". ${plural(open, 'item is', 'items are')} open in ${changed.source}.` }
}

async function resolveItem($: EngineInterface, file: string, input: Record<string, unknown>): Promise<{ result: string; isError?: true }> {
  const id = text(input.id)
  if (!id) return { result: 'Give the id of the item to mark done.', isError: true }
  const changed = await change($, file, entries => {
    const item = entryOf(entries, id)
    if (!item) {
      const ids = entries.filter(isEntry).map(one => one.id).filter(Boolean)

      return `No item "${id}". The list holds: ${ids.join(', ') || 'nothing'}.`
    }
    item.done = true

    return undefined
  })
  if ('error' in changed) return { result: changed.error, isError: true }

  return { result: `Marked "${id}" done.` }
}

// A press on Second opinion: queued for the session's runner, never waited for here.
// Only a toast comes back (too many waiting); nothing is written to the list.
async function askOpinion($: EngineInterface, file: string, isTelling: boolean, id: string): Promise<void> {
  const toast = await requestOpinion($, routerDeps($, file, isTelling), id).catch(() => 'Second opinion failed: could not start it.')
  if (toast === undefined) return
  try {
    await $.ui.toast(toast)
  } catch {
    // A toast that cannot be shown changes nothing.
  }
}

export const register: Register = (on, options) => {
  const file = typeof options.file === 'string' && options.file.trim() !== '' ? options.file.trim() : DEFAULT_FILE
  const isTelling = options.tellClaude !== false
  const isInstructing = options.instructClaude !== false
  const isAutoCapturing = options.autoCapture === true
  configureNotify(options)
  configureStale(options)
  configureDaily(options)
  watchActivity(on, PANE)

  // The open items when the turn began, and whether this turn is the mod's own
  // capture request (which must never raise another). The request is marked
  // when it is sent, not recognised by its text, which a hook may rewrite.
  let before = new Set<string>()
  let isCapturePending = false
  let isCaptureTurn = false
  // The first read of the list, started when the session starts.
  let loaded: Promise<unknown> = Promise.resolve()
  // The five-second read: one, whichever start of the session set it last.
  let tick: ReturnType<EngineInterface['clock']['every']> | undefined

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'attention',
      description: 'Show the action items in this project that need your attention',
    })
    if (isInstructing) {
      await $.tool.register({
        name: ADD_TOOL,
        description:
          'Add an item to the list of things waiting on the project owner (or update the item with that id). Call it in the same turn in which you ask them for a decision, a sign-off, a review, or a step only they can take.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Short stable identifier, unique in the list, e.g. "choose-region"' },
            kind: { type: 'string', enum: KINDS, description: 'blocked: you cannot continue without it; decision; sign-off; review' },
            title: { type: 'string', description: 'One line saying what is needed from them' },
            detail: { type: 'string', description: 'One or two sentences of context; put a command they should run between backticks' },
            path: { type: 'string', description: 'Full path of the file or folder to look at' },
            recommendation: { type: 'string', description: 'What you recommend, in one sentence; the pane shows it above the buttons' },
            answer_type: {
              type: 'string',
              enum: ANSWERS,
              description:
                'The answer you need, which the pane draws a control for. confirm: yes or no. choice: one of options. multi: any number of options. text: they type it. Leave it out and the kind decides',
            },
            options: {
              type: 'array',
              items: { type: 'string' },
              description: `For choice and multi: ${MIN_OPTIONS} to ${MAX_OPTIONS} short labels, each different, at most ${MAX_LABEL} characters`,
            },
            recommended: { type: 'array', items: { type: 'string' }, description: 'The options you would pick, as written in options (one for choice)' },
          },
          required: ['id', 'kind', 'title'],
        },
        isDeferred: false,
      })
      await $.tool.register({
        name: RESOLVE_TOOL,
        description: 'Mark an item of the list of things waiting on the project owner as done, once it is settled.',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string', description: 'The id of the item' } },
          required: ['id'],
        },
        isDeferred: false,
      })
    }
    // Delegation starts first, so the items open now are known as the owner's
    // before any routing pass can judge them. Nothing here is waited for.
    startRouting($, routerDeps($, file, isTelling))
    startSetup($)
    // The reset first: the seed below must outlive it, or absence counts from the first read.
    startNotify()
    startStale()
    others = 0
    othersAt = undefined
    resetDaily()
    await noteSessionStart($).catch(() => undefined)
    // The start waits for the first read, but not for long: a slow disk or a
    // slow git must not hold the session up. The pane and the timer wait for
    // the read itself.
    loaded = refresh($, file).catch(() => undefined)
    await Promise.race([
      loaded,
      new Promise<void>(done => {
        void $.clock.after(START_WAIT, () => done())
      }),
    ])
    // The project is registered, then counted, on its own: the start does not wait for the store.
    void registerHere($, file).then(() => countElsewhere($, file)).catch(() => undefined)
    tick?.cancel()
    tick = $.clock.every(5000, async () => {
      await loaded
      try {
        await refresh($, file)
      } finally {
        await refreshProjects($, file)
      }
    })
    void $.ui.open({ id: PANE, title: TITLE })

    return next(e)
  })

  // The mod's two tools are answered here; every other tool call passes
  // straight through, and stays untouched if this hook ever fails.
  on('tool.call', ($, e, next) => {
    const tool = String(e.tool)
    if (tool === `mcp__attention-panel__${ADD_TOOL}`) return inTurn(() => addItem($, file, e as Record<string, unknown>))
    if (tool === `mcp__attention-panel__${RESOLVE_TOOL}`) {
      return inTurn(() => resolveItem($, file, e as Record<string, unknown>))
    }

    return guardDenial($, e as Record<string, unknown>).then(deny => (deny === undefined ? next(e) : { deny }))
  }).catch(($, e, next) =>
    String(e.tool).startsWith('mcp__attention-panel__')
      ? { result: 'The action list could not be updated; edit the file directly.', isError: true }
      : next(e),
  )

  // Claude is told about the list in the system prompt, so a project needs no
  // line in its CLAUDE.md for the list to be kept.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (!isInstructing) return composed

    return {
      ...composed,
      sections: [...composed.sections, { id: 'attention-panel:keep-current', text: instruction(file), scope: 'session' as const }],
    }
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      noteTurn($)
      before = openIds(await rawList($, file))
      isCaptureTurn = isCapturePending
      isCapturePending = false
    }

    return next(e)
  })

  // The net under the instruction: an answer that asks the person for something
  // while the list stayed as it was is flagged in the pane, where one press
  // asks Claude to list it (or, with the option on, the mod asks by itself).
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId !== undefined || e.reason !== 'answer') return done
    // Only a new open item answers an ask. Any other change in the turn (an
    // item resolved, a recommendation answered) leaves the ask unlisted.
    const after = openIds(await rawList($, file))
    const hasListed = [...after].some(id => !before.has(id))
    await refresh($, file)
    if (hasListed) {
      await setUncaptured($, false)
    } else if (!isCaptureTurn && ASKS.test(e.answer)) {
      await setUncaptured($, true)
      if (isAutoCapturing) {
        isCapturePending = true
        void $.prompt.submit({ text: captureRequest(file) })
      } else void $.ui.toast('Claude asked you for something that is not in the attention list.')
    }

    return done
  })

  // Where the ring goes is recorded, never decided: the move always goes on.
  on('ui.focus', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    try {
      if (e.origin.kind === 'person') void noteActivity($)
      const owner = e.element === undefined ? null : ownerOf(e.element, (await read($, board)).items)
      if ((await read($, focused)) !== owner) await update($, focused, () => owner)
    } catch {
      // The record is a convenience; a failure must not hold the ring.
    }

    return next(e)
  })

  on('command.run', { command: 'attention' }, async ($, e) => {
    const [verb = '', ...rest] = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    if (verb === 'mode') {
      const mode = MODES.find(m => m === rest[0])
      if (rest.length !== 1 || mode === undefined) return { text: 'Use /attention mode off, partial or full.' }
      if (!OWNER_ORIGINS.includes(e.origin.kind)) return { text: 'Only you can change the delegation mode: type /attention mode in the prompt.' }
      try {
        const why = await changeDelegation($, routerDeps($, file, isTelling), s => ({ ...s, mode }))

        return { text: why ?? `Delegation is now ${mode}.` }
      } catch {
        return { text: SETTINGS_UNSAVED }
      }
    }
    if (verb === 'digest') {
      await closeViews($)
      await closeAll($)
      // Registered first, so this project is among those read even on a session's first minute.
      await registerHere($, file)
      await openDigest($, await projectRoot($), await sourceOf($, file))
      await $.ui.open({ id: PANE, title: TITLE })

      return { text: 'Digest opened in the attention pane.' }
    }
    if (verb === 'all') {
      await closeViews($)
      await closeDigest($)
      // Registered first, so this project is among those read even on a session's first minute.
      await registerHere($, file)
      await openAll($, await projectRoot($), await sourceOf($, file))
      await $.ui.open({ id: PANE, title: TITLE })

      return { text: 'All projects opened in the attention pane.' }
    }
    if (verb === 'log' || verb === 'setup') {
      await closeAll($)
      await closeDigest($)
      if (verb === 'log') await openLog($)
      else await openSetup($, await projectRoot($))
      await $.ui.open({ id: PANE, title: TITLE })

      return { text: verb === 'log' ? 'Decision log opened in the attention pane.' : 'Setup opened in the attention pane.' }
    }
    if (verb !== '') return { text: 'Use /attention, /attention all, /attention digest, /attention mode off|partial|full, /attention log or /attention setup.' }
    await closeViews($)
    await closeAll($)
    await closeDigest($)
    await refresh($, file)
    // The pane takes the keyboard (a request: the surface grants it when the prompt is idle),
    // and the ring starts on the first open item.
    await $.ui.open({ id: PANE, title: TITLE, focus: true })
    const state = await read($, board)
    const start = startKeyOf(state.items)
    // Not awaited: the engine waits for the pane's next drawing before it moves the ring, and
    // the command's answer need not. A ring that cannot move leaves the pane open all the same.
    if (start) void $.ui.focus({ requestId: PANE, key: start }).catch(() => undefined)
    const flagged = state.isUncaptured ? ' Claude asked you for something that is not listed.' : ''
    if (state.error === 'invalid') {
      return { text: `Attention pane opened, but the list is not a valid JSON array: ${state.source}${flagged}` }
    }
    if (state.error) {
      return { text: `Attention pane opened. Nothing is listed yet; Claude creates the list at ${state.source} when it first needs you.${flagged}` }
    }
    const open = state.items.filter(isOpen).length
    const skipped = state.skipped ? ` ${plural(state.skipped, 'entry', 'entries')} could not be shown.` : ''

    return { text: `Attention pane opened: ${plural(open, 'open item', 'open items')} from ${state.source}.${skipped}${flagged}` }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const table = $.ui.resolve(e)
    const { Box, Button, Text } = table
    // The mobile app draws no field yet: there, a typed answer goes in the chat.
    // The surface is asked as well as the table, which may name a field the
    // surface then leaves out of the drawing.
    const Input = e.surface !== 'mobile' && 'Input' in table ? table.Input : undefined
    await loaded
    // Setup or the log, when one is open, stands in place of the list.
    const view = await drawViews($, table, e.surface, setupDeps($, file, isTelling))
    if (view !== undefined) return view
    // The all-projects view, when it is open, likewise.
    const elsewhere = await drawAll($, table)
    if (elsewhere !== undefined) return elsewhere
    // The digest view, likewise.
    const digest = await drawDigest($, table)
    if (digest !== undefined) return digest
    const now = await $.clock.now()
    const state = await read($, board)
    const begun = await read($, drafts)
    const dv = await read($, delegation)
    const shown = ORDER.flatMap(group => state.items.filter(item => isOpen(item) && groupOf(item) === group))
    const done = state.items.filter(item => item.done).length
    // The stale items, marked by their age and counted in a dim line above the list.
    const stale = new Set(waitingStale(shown, now))
    const header = staleHeader(stale.size)
    // The pane has the keyboard only where there is one to have: never on the mobile app.
    const hasKeyboard = e.surface !== 'mobile' && e.props.isFocused
    const ring = await read($, focused)
    // One number per open item, counted down the pane, so "item 3" names one thing.
    const numberOf = new Map(shown.map((item, index) => [item, index + 1]))
    // The number sits in a column of its own: wrapped lines of the title, detail
    // and path start under the text, never under the number.
    const gutter = String(shown.length).length + 2
    // A line with a command in it is drawn in pieces, the command in the shell's
    // colour and never dim; a line without one is drawn whole, as before.
    const line = (value: string, style: { color?: 'claude'; dimColor?: boolean }) => {
      const parts = partsOf(value)
      if (!parts.some(part => part.isCommand)) return <Text {...style}>{value}</Text>

      return (
        <Text>
          {parts.map(part => (part.isCommand ? <Text color={COMMAND}>{part.text}</Text> : <Text {...style}>{part.text}</Text>))}
        </Text>
      )
    }
    // Of items sharing an id only the first is drawn with buttons: a press names an id.
    const isFirst = (item: ActionItem): boolean => state.items.find(one => one.id === item.id) === item
    // The item that holds the ring, while the pane has the keyboard and the item can still be answered.
    const held = hasKeyboard ? shown.find(item => item.id === ring && isFirst(item) && !item.response) : undefined
    // A hotkey only on the held item's controls, so a key can never answer another item.
    // None while that item's reply field is open: typing in it must not press a button.
    const keyed = (item: ActionItem, hotkey: string) => (held === item && !begun[item.id]?.isReplying ? { hotkey } : {})

    // The comment a second opinion left on an item, read only for the item's own id
    // (an id may be `constructor`). A request waiting or running shows as such.
    // A finished comment whose item has been reworded since is treated as absent until the next pass drops it.
    const opinionOf = (item: ActionItem) => {
      const one = Object.hasOwn(dv.opinions ?? {}, item.id) ? dv.opinions?.[item.id] : undefined

      return one?.state === 'done' && one.seen !== undefined && one.seen !== hash(shownOf(item)) ? undefined : one
    }
    // Plain dim text, never through `line`: the model's words are not a command.
    const opinionLine = (item: ActionItem) => {
      const one = opinionOf(item)
      if (one === undefined) return null
      if (one.state !== 'done') return <Text dimColor>{`Second opinion from ${one.persona}: ${one.state === 'waiting' ? 'waiting' : 'thinking'}…`}</Text>
      const age = ageOf(one.at, now)

      return <Text dimColor>{`Second opinion from ${one.persona}${age === undefined ? '' : ` (${age})`}: ${one.text ?? ''}`}</Text>
    }

    // The buttons an unanswered item gets. An item that carries a
    // recommendation keeps the keys it had before there were other answers.
    const controls = (item: ActionItem) => {
      const format = formatOf(item)
      const [yes, no] = item.recommendation ? ['accept', 'reject'] : ['yes', 'no']
      const seen = shownOf(item)
      const give = (reply: Reply) => () => {
        void inTurn(() => answer($, file, item.id, seen, reply, isTelling))
      }

      const picked = pickedOf(format, begun[item.id])
      const isReplying = Boolean(begun[item.id]?.isReplying)
      // An empty line is not an answer; anything else is kept as it was typed.
      const send = (typed: string): void => {
        if (typed.trim() !== '') give({ note: typed })()
      }

      return (
        <Box flexDirection="column">
          {format.type === 'choice' && (
            <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
              {format.options.map((label, index) => {
                const isRecommended = format.recommended.includes(label)

                return (
                  <Button
                    key={`pick:${item.id}:${index}`}
                    label={isRecommended ? `${label} (recommended)` : label}
                    {...(isRecommended ? { variant: 'primary' as const } : {})}
                    {...keyed(item, String(index + 1))}
                    onPress={give({ selected: [label] })}
                  />
                )
              })}
            </Box>
          )}
          {format.type === 'multi' && (
            <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
              {format.options.map((label, index) => (
                <Button
                  key={`pick:${item.id}:${index}`}
                  label={`${picked.includes(label) ? '[x]' : '[ ]'} ${label}`}
                  plain
                  {...keyed(item, String(index + 1))}
                  onPress={() => {
                    void toggle($, item.id, format, label)
                    // Unticking the last option removes Submit: the ring must not be left on it.
                    if (picked.length === 1 && picked[0] === label) ringTo($, `pick:${item.id}:${index}`)
                  }}
                />
              ))}
            </Box>
          )}
          <Box flexDirection="row" gap={1}>
            {format.type === 'confirm' && (
              <Button key={`${yes}:${item.id}`} label={format.positive} {...keyed(item, 'y')} onPress={give({ response: 'accepted' })} />
            )}
            {format.type === 'confirm' && format.negative && (
              <Button key={`${no}:${item.id}`} label={format.negative} {...keyed(item, 'n')} onPress={give({ response: 'rejected' })} />
            )}
            {format.type === 'multi' && picked.length > 0 && (
              <Button
                key={`submit:${item.id}`}
                label={`Submit ${picked.length} selected`}
                variant="primary"
                {...keyed(item, 's')}
                onPress={give({ selected: picked })}
              />
            )}
            {format.type === 'multi' && picked.length === 0 && <Text dimColor>Tick at least one.</Text>}
            {Input && format.type !== 'text' && !isReplying && (
              <Button
                key={`reply:${item.id}`}
                label="Reply…"
                dimColor
                {...keyed(item, 'r')}
                onPress={() => {
                  void setDraft($, item.id, { isReplying: true })
                  ringTo($, `note:${item.id}`)
                }}
              />
            )}
          </Box>
          {format.type === 'text' &&
            (Input ? (
              <Input key={`text:${item.id}`} placeholder="Type your answer" submitLabel="send" onSubmit={send} />
            ) : (
              <Text dimColor>Answer this one in the chat.</Text>
            ))}
          {Input && format.type !== 'text' && isReplying && (
            <Box flexDirection="column">
              <Input key={`note:${item.id}`} placeholder="Say it in your own words" submitLabel="send" autoFocus onSubmit={send} />
              <Box flexDirection="row">
                <Button
                  key={`cancel:${item.id}`}
                  label="Cancel"
                  onPress={() => {
                    void setDraft($, item.id, { isReplying: false })
                    ringTo($, `reply:${item.id}`)
                  }}
                />
              </Box>
            </Box>
          )}
        </Box>
      )
    }
    // The keys the held item has, and no others.
    const hint = (item: ActionItem | undefined): string => {
      const keys = ['Tab next']
      if (item && !begun[item.id]?.isReplying) {
        const format = formatOf(item)
        if (format.type === 'confirm') keys.push(format.negative ? 'y/n answer' : 'y answer')
        if (format.type === 'choice' || format.type === 'multi') keys.push(`1–${format.options.length} pick`)
        if (format.type === 'multi' && pickedOf(format, begun[item.id]).length > 0) keys.push('s send')
        if (Input && format.type !== 'text' && !begun[item.id]?.isReplying) keys.push('r reply')
      }

      return keys.join(' · ')
    }
    // The line an answered item shows until Claude resolves it.
    const answered = (item: ActionItem) => {
      const format = formatOf(item)
      // A delegate or a standing rule gave this answer, not the person.
      const by = item.answeredBy
      const isRule = by === 'rule'
      const persona = by?.startsWith('delegate:') ? by.slice('delegate:'.length) : undefined
      const isDelegated = isRule || persona !== undefined
      const who = (mine: string, theirs: string) => (isDelegated ? theirs : mine)
      const said =
        item.note !== undefined
          ? `${who('You replied', 'Replied')}: ${item.note}`
          : item.selected !== undefined
            ? `${who('You chose', 'Chose')}: ${item.selected.join(', ')}`
            : item.recommendation
              ? `${who('You', 'Gave')} ${item.response}: ${item.recommendation}`
              : `${who('You answered', 'Answered')}: ${(item.response === 'rejected' ? format.negative : format.positive) ?? item.response}`

      return (
        <Box flexDirection="column">
          <Text dimColor>{said}</Text>
          {isDelegated && <Text>{isRule ? 'Answered by a standing rule' : `Answered by ${persona}`}</Text>}
          {isDelegated && !isRule && item.reasoning && <Text dimColor>{item.reasoning}</Text>}
          <Box flexDirection="row" gap={1}>
            <Button
              key={`change:${item.id}`}
              label="Change"
              onPress={() => {
                void inTurn(() => reopen($, file, item.id))
              }}
            />
            {!isDelegated && dv.mode !== 'off' && (
              <Button
                key={`always:${item.id}`}
                label="Always answer this way"
                onPress={() => {
                  void saveRule($, item)
                }}
              />
            )}
            {isDelegated && (
              <Button
                key={`overturn:${item.id}`}
                label="Overturn"
                onPress={() => {
                  void inTurn(() => overturn($, file, item.id))
                }}
              />
            )}
          </Box>
        </Box>
      )
    }

    const pauses: Record<NonNullable<typeof dv.pausedBy>, string> = {
      budget: 'budget used up',
      failures: '3 delegate runs failed in a row',
      'no-opencode': 'opencode was not found',
    }

    return (
      <Box flexDirection="column">
        {dv.mode !== 'off' && (
          <Box flexDirection="column" marginBottom={1}>
            <Text dimColor>{`Delegation: ${dv.mode} · ${dv.persona} · ${dv.count}/${dv.budget}`}</Text>
            {dv.isElsewhere && <Text dimColor>Delegation runs in another session</Text>}
          </Box>
        )}
        {dv.pausedBy && (
          <Box flexDirection="column" marginBottom={1}>
            <Text color="warning">{`Delegation paused: ${pauses[dv.pausedBy]}`}</Text>
            {(dv.pausedBy === 'budget' || dv.pausedBy === 'failures') && (
              <Box flexDirection="row">
                <Button
                  key="resume"
                  label="Resume"
                  onPress={() => {
                    void resume($)
                  }}
                />
              </Box>
            )}
          </Box>
        )}
        {state.isUncaptured && (
          <Box flexDirection="column" marginBottom={1}>
            <Text color="warning">Claude asked you for something that is not in this list.</Text>
            <Box flexDirection="row" gap={1}>
              <Button
                key="capture"
                label="Ask Claude to list it"
                onPress={() => {
                  void setUncaptured($, false)
                  isCapturePending = true
                  void $.prompt.submit({ text: captureRequest(file) })
                }}
              />
              <Button
                key="dismiss"
                label="Dismiss"
                onPress={() => {
                  void setUncaptured($, false)
                }}
              />
            </Box>
          </Box>
        )}
        {state.error === 'invalid' && (
          <Box flexDirection="column" marginBottom={state.isStale ? 1 : 0}>
            <Text color="error">The action list is not a valid JSON array.</Text>
            {state.isStale && <Text dimColor>Showing the last list that could be read.</Text>}
            <Text dimColor>{state.source}</Text>
          </Box>
        )}
        {state.error === 'missing' && (
          <Box flexDirection="column">
            <Text dimColor>Nothing is waiting on you.</Text>
            <Text dimColor>Claude creates the list when it first needs you: {state.source}</Text>
          </Box>
        )}
        {!state.error && shown.length === 0 && <Text dimColor>Nothing is waiting on you.</Text>}
        {header !== undefined && (
          <Box marginBottom={1}>
            <Text dimColor>{header}</Text>
          </Box>
        )}
        {ORDER.map(group => {
          const items = shown.filter(item => groupOf(item) === group)
          if (items.length === 0) return null

          return (
            <Box flexDirection="column" marginBottom={1}>
              <Text bold color={TINT[group]}>
                {LABEL[group]} ({items.length})
              </Text>
              {items.map(item => (
                <Box flexDirection="row" {...(!hasKeyboard ? {} : held === item ? { borderStyle: 'round', borderColor: 'claude' as const } : { padding: 1 })}>
                  <Box width={gutter} flexShrink={0}>
                    <Text color={TINT[group]}>{numberOf.get(item)}.</Text>
                  </Box>
                  <Box flexDirection="column" flexGrow={1} flexShrink={1}>
                    <Box flexDirection="row" columnGap={1}>
                      <Box flexShrink={1}>
                        {line(held === item ? `▶ ${item.title}` : item.title, {})}
                      </Box>
                      {ageOf(item.since, now) !== undefined && (
                        <Box flexShrink={0}>
                          {stale.has(item) ? (
                            <Text dimColor>
                              {STALE_MARK}
                              <Text dimColor>{ageOf(item.since, now)}</Text>
                            </Text>
                          ) : (
                            <Text dimColor>{ageOf(item.since, now)}</Text>
                          )}
                        </Box>
                      )}
                    </Box>
                    {item.detail && line(item.detail, { dimColor: true })}
                    {item.path && <Text dimColor>{item.path}</Text>}
                    {item.recommendation && !item.response && line(`Claude recommends: ${item.recommendation}`, { color: 'claude' })}
                    {isFirst(item) && !item.response && dv.running === item.id && <Text dimColor>delegate answering…</Text>}
                    {isFirst(item) && !item.response && dv.mode !== 'off' && dv.reasons[item.id] && <Text dimColor>{dv.reasons[item.id]}</Text>}
                    {isFirst(item) && !item.response && dv.mode !== 'off' && dv.reasons[item.id] && dv.escalations?.[item.id] && (
                      <Text dimColor>{dv.escalations[item.id]}</Text>
                    )}
                    {isFirst(item) && (item.response ? answered(item) : controls(item))}
                    {isFirst(item) && !item.response && (
                      <Box flexDirection="row">
                        <Button
                          key={`opinion:${item.id}`}
                          label={opinionOf(item)?.state === 'done' ? 'Ask again' : 'Second opinion'}
                          onPress={() => {
                            void askOpinion($, file, isTelling, item.id)
                          }}
                        />
                      </Box>
                    )}
                    {isFirst(item) && !item.response && opinionLine(item)}
                  </Box>
                </Box>
              ))}
            </Box>
          )
        })}
        {(state.duplicates ?? []).map(id => (
          <Text color="warning">More than one item has the id "{id}"; a press answers the first.</Text>
        ))}
        {Boolean(state.skipped) && (
          <Text color="warning">
            {plural(state.skipped ?? 0, 'entry', 'entries')} could not be shown: each needs an id and a title.
          </Text>
        )}
        {done > 0 && <Text dimColor>{done} done</Text>}
        {hasKeyboard && <Text dimColor>{hint(held)}</Text>}
      </Box>
    )
  })
}
