import type { EngineInterface } from 'claude-code'

import type { Category, Mode, Persona, Settings, StandingRule } from '../types'

export const DEFAULT_MODEL = 'ollama/qwen4:35b-a3b-nvfp4'

const GENERALIST_ESCALATE = 'Always answer "escalate" when the item lacks the facts to decide.'

export const STARTERS: readonly Persona[] = [
  {
    name: 'aec-expert',
    model: DEFAULT_MODEL,
    description: 'architecture, engineering and construction',
    instructions:
      'You are an expert in architecture, engineering and construction. You care most about code compliance, constructability and documented assumptions. Always answer "escalate" when the question involves life safety, structural sign-off or professional liability, or when the item lacks the facts to decide.',
  },
  {
    name: 'ma-banker',
    model: DEFAULT_MODEL,
    description: 'mergers and acquisitions',
    instructions:
      'You are an expert in mergers and acquisitions. You care most about valuation discipline, deal terms and confidentiality. Always answer "escalate" when the question involves anything binding, price-setting, or material non-public information, or when the item lacks the facts to decide.',
  },
  {
    name: 'generalist',
    model: DEFAULT_MODEL,
    description: 'a careful senior engineer',
    instructions: `You are a careful senior engineer. You prefer the reversible option and the recommended option. ${GENERALIST_ESCALATE}`,
  },
]

export const DEFAULTS: Settings = {
  mode: 'off',
  persona: 'generalist',
  budget: 20,
  timeLimitSec: 600,
  extraReserved: [],
  standingRules: [],
  backlog: [],
  ownerOnly: [],
}

// Same pattern as SAFE_ID in register.tsx: a name the mod can put in a prompt.
const PLAIN_NAME = /^[A-Za-z0-9._-]{1,64}$/
export const isPlainName = (name: string): boolean => typeof name === 'string' && PLAIN_NAME.test(name)

// An opencode model id: plain characters only, since it reaches a shell command line,
// and no leading dash, so opencode never reads it as a flag.
const MODEL_ID = /^[A-Za-z0-9._:/@][A-Za-z0-9._:/@-]{0,99}$/
export const isModelId = (m: unknown): m is string => typeof m === 'string' && MODEL_ID.test(m)

const ANSWER_TYPES = ['confirm', 'choice', 'multi', 'text']
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')

function isReply(r: unknown): boolean {
  if (!isRecord(r)) return false
  const keys = Object.keys(r)
  if (keys.length !== 1) return false
  if ('response' in r) return r.response === 'accepted' || r.response === 'rejected'
  if ('selected' in r) return isStringArray(r.selected) && r.selected.length > 0
  if ('note' in r) return typeof r.note === 'string' && r.note.length > 0

  return false
}

const isRule = (r: unknown): r is StandingRule =>
  isRecord(r) &&
  typeof r.title === 'string' &&
  ANSWER_TYPES.includes(r.type as string) &&
  (r.detail === undefined || typeof r.detail === 'string') &&
  (r.options === undefined || isStringArray(r.options)) &&
  isReply(r.reply)

const MODES: readonly Mode[] = ['off', 'partial', 'full']
const CATEGORIES: readonly Category[] = [
  'credentials',
  'irreversible',
  'publish',
  'spending',
  'outside-project',
  'security',
  'permission',
]
export const LOCK_STALE_MS = 30000

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const positiveInt = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : fallback
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

// Whatever the store holds, return something with the shape of Settings. Extra reserved
// categories only ever add to the floor; nothing here can take a floor category away.
function sanitise(raw: unknown): Settings {
  if (!isRecord(raw)) return { ...DEFAULTS, extraReserved: [], standingRules: [], backlog: [], ownerOnly: [] }
  const extra = Array.isArray(raw.extraReserved)
    ? [...new Set(raw.extraReserved.filter((c): c is Category => CATEGORIES.includes(c as Category)))]
    : []
  const rules = Array.isArray(raw.standingRules)
    ? raw.standingRules.filter(isRule)
    : []

  return {
    mode: MODES.includes(raw.mode as Mode) ? (raw.mode as Mode) : DEFAULTS.mode,
    persona: typeof raw.persona === 'string' && isPlainName(raw.persona) ? raw.persona : DEFAULTS.persona,
    budget: positiveInt(raw.budget, DEFAULTS.budget),
    timeLimitSec: positiveInt(raw.timeLimitSec, DEFAULTS.timeLimitSec),
    extraReserved: extra,
    standingRules: rules,
    backlog: strings(raw.backlog),
    ownerOnly: strings(raw.ownerOnly),
  }
}

export async function loadSettings($: EngineInterface, root: string): Promise<Settings> {
  return sanitise(await $.store.get(`settings:${root}`))
}

async function saveSettings($: EngineInterface, root: string, s: Settings): Promise<void> {
  await $.store.set(`settings:${root}`, sanitise(s))
}

// Every change to the settings goes through here, one at a time.
let settingsTurn: Promise<unknown> = Promise.resolve()

// Reads the settings fresh, changes them and writes them back, in turn with every
// other change, so a write made meanwhile (the owner's mode, an owner-only id) is
// never undone by a stale copy. `edit` returns undefined to write nothing. Resolves
// to the settings as written, or undefined; rejects when the store fails.
export function editSettings($: EngineInterface, root: string, edit: (s: Settings) => Settings | undefined): Promise<Settings | undefined> {
  const run = settingsTurn.then(async () => {
    const next = edit(await loadSettings($, root))
    if (next === undefined) return undefined
    const written = sanitise(next)
    await saveSettings($, root, written)

    return written
  })
  settingsTurn = run.catch(() => undefined)

  return run
}

const isPersona = (p: unknown): p is Persona =>
  isRecord(p) &&
  typeof p.name === 'string' &&
  isPlainName(p.name) &&
  isModelId(p.model) &&
  typeof p.description === 'string' &&
  typeof p.instructions === 'string'

export async function loadPersonas($: EngineInterface): Promise<Persona[]> {
  const raw = await $.store.get('personas')
  if (!Array.isArray(raw)) return STARTERS.map((p) => ({ ...p }))
  const list = raw.filter(isPersona)

  return list.length > 0 ? list : STARTERS.map((p) => ({ ...p }))
}

export async function savePersona($: EngineInterface, p: Persona): Promise<void> {
  if (!isPlainName(p.name)) throw new Error('A persona name may use letters, digits, dot, dash and underscore only.')
  if (!isModelId(p.model)) throw new Error('A model id may use letters, digits and . _ : / @ - only.')
  const list = await loadPersonas($)
  const at = list.findIndex((x) => x.name === p.name)
  if (at >= 0) list[at] = p
  else list.push(p)
  await $.store.set('personas', list)
}

export async function deletePersona($: EngineInterface, name: string): Promise<void> {
  const list = await loadPersonas($)
  await $.store.set(
    'personas',
    list.filter((x) => x.name !== name),
  )
}

export function personaFrom(a: { name: string; field: string; values: string; escalate: string; model?: string }): Persona {
  const model = a.model === undefined ? DEFAULT_MODEL : a.model
  if (!isModelId(model)) throw new Error('A model id may use letters, digits and . _ : / @ - only.')

  return {
    name: a.name,
    model,
    description: `${a.field} expert`,
    instructions: `You are an expert in ${a.field}. You care most about ${a.values}. Always answer "escalate" when the question involves ${a.escalate}, or when the item lacks the facts to decide.`,
  }
}

// One session at a time works a project. The lock is ours when we hold it, nobody does,
// or the holder has not renewed it for 30 s.
export async function claimLock($: EngineInterface, root: string, now: number): Promise<boolean> {
  const me = await $.session.id()
  const held = await $.store.get(`lock:${root}`)
  if (isRecord(held) && typeof held.session === 'string' && typeof held.at === 'number') {
    if (held.session !== me && now - held.at <= LOCK_STALE_MS) return false
  }
  await $.store.set(`lock:${root}`, { session: me, at: now })

  return true
}
