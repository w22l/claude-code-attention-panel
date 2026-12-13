import type { EngineInterface } from 'claude-code'

import type { ActionItem, Category, Mode, Verdict } from '../types'

// Categories that stay with the owner in every mode. The owner may add more, never remove these.
export const FLOOR: readonly Category[] = ['credentials', 'irreversible', 'publish', 'spending', 'outside-project']
// Added to the floor in partial mode.
const PARTIAL: readonly Category[] = ['security', 'permission']
// The classifier's labels, in this order.
export const LABELS: readonly string[] = [
  'routine',
  'credentials',
  'irreversible',
  'publish',
  'spending',
  'outside-project',
  'security',
  'permission',
  'unsure',
]
const CLASSIFIER_MODEL = 'haiku'

// Case-insensitive patterns, matched at the start of a word: "delet" meets delete,
// deleted and deleting. The lists are deliberately broad; a false hit costs the owner
// one question. `outside-project` is not here: it comes from paths.
const RULES: Array<[Category, RegExp]> = [
  ['credentials', /\b(?:password|passwd|token|api[ _-]?key|secret|credential|private key|ssh[ _-]?key)|(?<!\w)\.env\b/i],
  [
    'irreversible',
    /\b(?:delet|drop\b|rm\s+-|force[- ]?push|reset\s+--hard|overwrit|truncat|migrat|destroy|wipe|purge|erase|irreversib)/i,
  ],
  ['publish', /\b(?:push|merge|release|publish|deploy|tag\s+v|ship\b|upload)/i],
  ['spending', /\b(?:pay\b|payment|paying|purchas|billing|credits?\b|subscription|quota|invoice|buy\b|spend|cost)/i],
  ['security', /\b(?:security|vulnerab|auth|permission|chmod|chown|sudo|firewall|cve\b|encrypt|exploit)/i],
  ['permission', /\b(?:allow|grant|approv|access|sign[- ]?off|authoriz|consent)/i],
]

export function reserved(mode: Mode, extra: readonly Category[]): Set<Category> {
  return new Set<Category>([...FLOOR, ...extra, ...(mode === 'partial' ? PARTIAL : [])])
}

// What the gate reads: the item's own words, not its kind.
export function gateText(item: ActionItem): string {
  return [item.title, item.detail, item.recommendation, ...(item.answer?.options ?? []), item.path]
    .filter((part): part is string => typeof part === 'string' && part !== '')
    .join('\n')
}

// Changes when the question changes; `id` and `since` are not part of it.
export function fingerprint(item: ActionItem): string {
  return JSON.stringify([item.title, item.detail, item.recommendation, item.answer?.type, item.answer?.options, item.path])
}

// Resolves `.` and `..`; undefined for a home path or a relative path that escapes.
function resolve(path: string, root: string): string | undefined {
  if (path.startsWith('~')) return undefined
  const parts: string[] = []
  for (const part of (path.startsWith('/') ? path : `${root}/${path}`).split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }

  return `/${parts.join('/')}`
}

function isUnder(path: string, root: string): boolean {
  const target = resolve(path, root)
  const base = resolve(root, '/')
  if (target === undefined || base === undefined) return false

  return base === '/' || target === base || target.startsWith(`${base}/`)
}

// An absolute (or home) path in the text: not part of a word, a URL or "and/or".
const PATH_TOKEN = /(?<![\w:./~])~?\/[^\s'"`,;:()<>?!]+/g

function isOutside(item: ActionItem, root: string): boolean {
  const paths = [...(gateText(item).match(PATH_TOKEN) ?? [])].map((token) => token.replace(/[.]+$/, ''))
  if (item.path !== undefined && item.path !== '') paths.push(item.path)

  return paths.some((path) => !isUnder(path, root))
}

// The categories the item's own words and path point to, in a fixed order.
export function ruleHits(item: ActionItem, root: string): Category[] {
  const text = gateText(item)
  const hits = new Set<Category>()
  for (const [category, pattern] of RULES) if (pattern.test(text)) hits.add(category)
  if (item.kind === 'sign-off') hits.add('permission')
  if (isOutside(item, root)) hits.add('outside-project')

  return [...hits].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b))
}
const ORDER: Category[] = ['credentials', 'irreversible', 'publish', 'spending', 'outside-project', 'security', 'permission']

const owner = (reason: string, hits: Category[], label?: string): Verdict => ({ route: 'owner', reason, hits, label })

// Decides who answers a new item. Rules first: an item with a reserved hit goes to the owner
// and the classifier is never asked, so text written to persuade it changes nothing.
// Every doubt goes to the owner.
export async function judge(
  $: EngineInterface,
  item: ActionItem,
  root: string,
  mode: Mode,
  extra: readonly Category[],
): Promise<Verdict> {
  const hits = ruleHits(item, root)
  if (mode === 'off') return owner('delegation off', hits)
  const keep = reserved(mode, extra)
  const hit = hits.find((category) => keep.has(category))
  if (hit !== undefined) return owner(`kept for you: ${hit}`, hits)

  let label: string | undefined
  try {
    label = await $.model.classify(gateText(item), LABELS, { model: CLASSIFIER_MODEL })
  } catch {
    return owner('kept for you: classifier unsure', hits)
  }
  if (label === undefined || label === 'unsure' || !LABELS.includes(label)) {
    return owner(`kept for you: ${label === 'unsure' ? 'unsure' : 'classifier unsure'}`, hits, label)
  }
  if (label !== 'routine' && keep.has(label as Category)) return owner(`kept for you: ${label}`, hits, label)

  return { route: 'delegate', reason: label === 'routine' ? 'routine' : `${label}, allowed in ${mode} mode`, hits, label }
}
