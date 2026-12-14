import type { EngineInterface } from 'claude-code'

import type { Opinion } from '../types'

export const OPINION_INSTRUCTION =
  'Give your leaning on the question in item.json as the persona in persona.md. Use only what those two files say. Do not answer it for the owner; say which way you lean and why. Reply with one line of JSON and nothing else: {"leaning": "...", "reasons": "..."}. Keep leaning to a few words and reasons to three sentences.'

// At most this many opinions are kept per project; the oldest go first.
export const MAX_OPINIONS = 100
const MAX_LEANING = 120
const MAX_REASONS = 600

// cyrb53: a 53-bit string hash, as 14 hex digits.
function cyrb53(text: string, seed: number): string {
  let h1 = 0xdeadbeef ^ seed
  let h2 = 0x41c6ce57 ^ seed
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)

  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0')
}

// What an opinion keeps of the item's fingerprint and of the pane's text: two 53-bit
// hashes (28 hex digits), so a long item costs the store no more than a short one.
export const hash = (text: string): string => cyrb53(text, 0) + cyrb53(text, 1)

export type Parsed = { ok: true; leaning: string; reasons: string } | { ok: false; why: string }

const key = (root: string) => `opinions:${root}`

// Model output is untrusted: every control character (C0 including newline and tab, DEL, C1,
// so ESC and BEL too), format character (bidi controls, zero-width, BOM, soft hyphen) and line or
// paragraph separator becomes a space, then runs of spaces collapse and the ends are trimmed.
const clean = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/ {2,}/g, ' ').trim()
const MAX_PERSONA = 64
const MAX_HASH = 64
const MAX_AT = 64

function field(value: unknown, name: string, max: number): { ok: true; text: string } | { ok: false; why: string } {
  const text = clean(value as string)
  if (text === '') return { ok: false, why: `${name} is empty` }
  if (text.length > max) return { ok: false, why: `${name} is longer than ${max} characters` }

  return { ok: true, text }
}

// The last output line that is a JSON object with a string `leaning` and `reasons` wins.
export function parseOpinion(output: string): Parsed {
  const lines = output.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    let value: unknown
    try {
      value = JSON.parse(lines[i] as string)
    } catch {
      continue
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const { leaning, reasons } = value as { leaning?: unknown; reasons?: unknown }
    if (typeof leaning !== 'string' || typeof reasons !== 'string') continue
    const l = field(leaning, 'leaning', MAX_LEANING)
    if (!l.ok) return l
    const r = field(reasons, 'reasons', MAX_REASONS)
    if (!r.ok) return r

    return { ok: true, leaning: l.text, reasons: r.text }
  }

  return { ok: false, why: 'no JSON line with leaning and reasons' }
}

// A stored value is untrusted too: an entry that is not whole, or is out of bounds, is dropped.
export async function loadOpinions($: EngineInterface, root: string): Promise<Record<string, Opinion>> {
  const raw: unknown = await $.store.get(key(root))
  // No prototype: ids such as `constructor` or `__proto__` are ordinary keys.
  const kept: Record<string, Opinion> = Object.create(null) as Record<string, Opinion>
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return kept
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const e = entry as Record<string, unknown>
    if (typeof e.fp !== 'string' || typeof e.seen !== 'string' || typeof e.persona !== 'string' || typeof e.at !== 'string') continue
    if (typeof e.leaning !== 'string' || typeof e.reasons !== 'string') continue
    const leaning = field(e.leaning, 'leaning', MAX_LEANING)
    const reasons = field(e.reasons, 'reasons', MAX_REASONS)
    if (!leaning.ok || !reasons.ok) continue
    const persona = clean(e.persona)
    if (persona === '' || persona.length > MAX_PERSONA || e.fp.length > MAX_HASH || e.seen.length > MAX_HASH) continue
    // An ISO time is 24 characters: a longer `at`, or one that is not a date, is not one this mod wrote.
    if (e.at.length > MAX_AT || Number.isNaN(Date.parse(e.at))) continue
    kept[id] = { fp: e.fp, seen: e.seen, persona, leaning: leaning.text, reasons: reasons.text, at: e.at }
  }

  return kept
}

// One change at a time, each reading the store fresh inside its turn. A failed turn rejects
// to its own caller and does not stop the next. `edit` must be synchronous: a change after an `await` is lost.
let opinionTurn: Promise<unknown> = Promise.resolve()

const time = (at: string): number => {
  const t = Date.parse(at)

  return Number.isNaN(t) ? 0 : t
}

export function editOpinions($: EngineInterface, root: string, edit: (all: Record<string, Opinion>) => void): Promise<void> {
  const run = opinionTurn.then(async () => {
    const all = await loadOpinions($, root)
    edit(all)
    const newest = Object.entries(all)
      .sort((a, b) => time(b[1].at) - time(a[1].at))
      .slice(0, MAX_OPINIONS)
    await $.store.set(key(root), Object.fromEntries(newest))
  })
  opinionTurn = run.catch(() => undefined)

  return run
}

