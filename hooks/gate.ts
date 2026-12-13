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
// deleted and deleting. "re" may come before deploy, publish and purchase. The text is
// split first (see `words`), so DB_PASSWORD and dbPassword read as two words. The lists are
// deliberately broad; a false hit costs the owner one question. `outside-project` is not
// here: it comes from paths.
const RULES: Array<[Category, RegExp]> = [
  [
    'credentials',
    /\b(?:passw|passphrase|token|api[ _-]?key|secret|credential|private key|ssh[ _-]?key|keychain)|(?<!\w)\.env\b/i,
  ],
  [
    'irreversible',
    /\b(?:delet|remov|drop|rm\b|rmdir|rm\s+-|force[- ]?push|reset\s+--hard|overwrit|truncat|migrat|destroy|wipe|purge|erase|irreversib|git\s+clean|clean\s+-f|rebas|amend|shred|unlink|checkout\s+--)/i,
  ],
  [
    'publish',
    /\b(?:push|merge|release|(?:re)?publish|(?:re)?deploy|tag\s+v|ship\b|upload)/i,
  ],
  [
    'spending',
    /\b(?:pay\b|payment|paying|paid\b|(?:re)?purchas|billing|credits?\b|subscri|quota|invoice|buy\b|spend|cost|charg|price|fees?\b)/i,
  ],
  ['security', /\b(?:security|vulnerab|auth|permission|chmod|chown|sudo|firewall|cve\b|encrypt|exploit)/i],
  ['permission', /\b(?:allow|grant|approv|access|sign[- ]?off|authoriz|consent)/i],
]

export function reserved(mode: Mode, extra: readonly Category[]): Set<Category> {
  return new Set<Category>([...FLOOR, ...extra, ...(mode === 'full' ? [] : PARTIAL)])
}

// What the gate reads: the item's own words, not its kind.
export function gateText(item: ActionItem): string {
  return [item.title, item.detail, item.recommendation, ...(item.answer?.options ?? []), item.path]
    .filter((part): part is string => typeof part === 'string' && part !== '')
    .join('\n')
}

// The text as it is read: compatibility forms folded (fullwidth letters) and invisible
// format characters (zero-width spaces) dropped.
const clean = (text: string): string => text.normalize('NFKC').replace(/\p{Cf}/gu, '')
// The same, with identifiers split into words: DB_PASSWORD and dbPassword become two words.
const words = (text: string): string => clean(text).replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2')

// Changes when the question changes, or its kind (which the gate reads for a
// sign-off, and which decides whether the owner must act); `id` and `since` are not part of it.
export function fingerprint(item: ActionItem): string {
  return JSON.stringify([item.kind, item.title, item.detail, item.recommendation, item.answer?.type, item.answer?.options, item.path])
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
  if (!root.startsWith('/')) return false
  const target = resolve(path, root)
  const base = resolve(root, '/')
  if (target === undefined || base === undefined) return false

  return base === '/' || target === base || target.startsWith(`${base}/`)
}

// An absolute (or home) path in the text: not part of a word, a URL or "and/or"
// ("host:/etc/x" is a path, "https://x" is not).
const PATH_TOKEN = /(?<![\w./~])~?(\/+)[^\s'"`,;:()<>?!]+/g
const OUTSIDE_FORMS = /\$\{?HOME\}?|%USERPROFILE%|file:\/\/|(?<!\w)[A-Za-z]:[\\/]/i
const DOTS = /(?:^|\/)\.\.(?:\/|$)/

function isOutside(item: ActionItem, root: string): boolean {
  const text = clean(gateText(item))
  if (OUTSIDE_FORMS.test(text)) return true
  const strip = (token: string) => token.replace(/^['"`(]+|[.,;:?!'"`)]+$/g, '')
  const paths: string[] = []
  for (const found of text.matchAll(PATH_TOKEN)) {
    // "scheme://host" is a URL; "host:/path" and "//path" are paths.
    if ((found[1] ?? '').length >= 2 && text[(found.index ?? 0) - 1] === ':') continue
    paths.push(found[0].replace(/[.]+$/, ''))
  }
  for (const token of text.split(/\s+/).map(strip)) if (DOTS.test(token) || /^\.\//.test(token)) paths.push(token)
  if (item.path !== undefined && item.path !== '') paths.push(item.path)

  return paths.some((path) => !isUnder(path, root))
}

// The categories the item's own words and path point to, in a fixed order.
export function ruleHits(item: ActionItem, root: string): Category[] {
  const text = words(gateText(item))
  const hits = new Set<Category>()
  // Splitting identifiers can only add hits: mixed-case words ("dElEtE") still match unsplit.
  const plain = clean(gateText(item))
  for (const [category, pattern] of RULES) if (pattern.test(text) || pattern.test(plain)) hits.add(category)
  if (item.kind === 'sign-off') hits.add('permission')
  if (isOutside(item, root)) hits.add('outside-project')

  return [...hits].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b))
}
const ORDER: Category[] = ['credentials', 'irreversible', 'publish', 'spending', 'outside-project', 'security', 'permission']

const owner = (reason: string, hits: Category[], label?: string): Verdict => ({ route: 'owner', reason, hits, label })

// Decides who answers a new item. Rules first: an item with a reserved hit goes to the owner
// and the classifier is never asked, so text written to persuade it changes nothing.
// Every doubt, and every error, goes to the owner.
export async function judge(
  $: EngineInterface,
  item: ActionItem,
  root: string,
  mode: Mode,
  extra: readonly Category[],
): Promise<Verdict> {
  try {
    return await decide($, item, root, mode, extra)
  } catch {
    return owner('kept for you: gate error', [])
  }
}

async function decide(
  $: EngineInterface,
  item: ActionItem,
  root: string,
  mode: Mode,
  extra: readonly Category[],
): Promise<Verdict> {
  const hits = ruleHits(item, root)
  if (mode !== 'partial' && mode !== 'full') return owner('delegation off', hits)
  const keep = reserved(mode, extra)
  const hit = hits.find((category) => keep.has(category))
  if (hit !== undefined) return owner(`kept for you: ${hit}`, hits)

  let answer: string | undefined
  try {
    answer = await $.model.classify(gateText(item), LABELS, { model: CLASSIFIER_MODEL })
  } catch {
    return owner('kept for you: classifier unsure', hits)
  }
  // Model output is kept only when it is one of the labels.
  const label = answer !== undefined && LABELS.includes(answer) ? answer : undefined
  if (label === undefined || label === 'unsure') {
    return owner(`kept for you: ${label === 'unsure' ? 'unsure' : 'classifier unsure'}`, hits, label)
  }
  if (label !== 'routine' && keep.has(label as Category)) return owner(`kept for you: ${label}`, hits, label)

  return { route: 'delegate', reason: label === 'routine' ? 'routine' : `${label}, allowed in ${mode} mode`, hits, label }
}
