import type { ActionItem, AnswerSpec, AnswerType } from '../types'

// The answers an item can ask for, and what a list of options may hold.
export const ANSWERS: AnswerType[] = ['confirm', 'choice', 'multi', 'text']
export const MIN_OPTIONS = 2
export const MAX_OPTIONS = 8
export const MAX_LABEL = 60

type Kind = ActionItem['kind']

export type Entry = Record<string, unknown>

// The array may hold anything a hand edit left in it: only an object is looked into.
export const isEntry = (one: unknown): one is Entry => typeof one === 'object' && one !== null && !Array.isArray(one)

export const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

// The answer an item asks for, as written in the file or given to the tool:
// undefined when there is none, the cleaned-up answer when it can be drawn, and
// otherwise a sentence saying what to put right.
export function readAnswer(value: unknown): AnswerSpec | string | undefined {
  if (value === undefined) return undefined
  if (!isEntry(value) || !ANSWERS.includes(value.type as AnswerType)) return `answer_type must be one of ${ANSWERS.join(', ')}.`
  const type = value.type as AnswerType
  if (type === 'confirm' || type === 'text') return { type }
  const given: unknown[] = Array.isArray(value.options) ? value.options : []
  const options = given.map(text)
  if (
    options.length < MIN_OPTIONS ||
    options.length > MAX_OPTIONS ||
    options.some(label => label === undefined || label.length > MAX_LABEL) ||
    new Set(options).size !== options.length
  ) {
    return `${type} needs ${MIN_OPTIONS} to ${MAX_OPTIONS} options: short labels of at most ${MAX_LABEL} characters, each different.`
  }
  const labels = options as string[]
  const wanted: unknown[] = Array.isArray(value.recommended) ? value.recommended : []
  const named = wanted.map(text).filter((label): label is string => label !== undefined && labels.includes(label))
  // A choice has one pick, the first Claude named; a multi keeps the options' order.
  const recommended = type === 'choice' ? named.slice(0, 1) : labels.filter(label => named.includes(label))

  return { type, options: labels, ...(recommended.length > 0 ? { recommended } : {}) }
}

// What the pane draws for an item, and what a press on it means.
export type Format = {
  type: AnswerType | 'none'
  options: string[]
  recommended: string[]
  // The words on the confirm buttons; a confirm with no negative has one button.
  positive?: string
  negative?: string
  // A press on the positive button also marks the item done.
  isClosing: boolean
}

export function formatOf(item: ActionItem): Format {
  const read = readAnswer(item.answer ?? undefined)
  // An answer a hand edit broke is passed over: the item falls back to what its kind gets.
  const spec = typeof read === 'object' ? read : undefined
  const plain = { options: [], recommended: [], isClosing: false }
  if (spec && spec.type !== 'confirm') {
    return { ...plain, type: spec.type, options: spec.options ?? [], recommended: spec.recommended ?? [] }
  }
  // A recommendation with no answer asked for is the question of 0.4.0: accept
  // it or reject it, whatever the item's kind.
  if (!spec && item.recommendation) return { ...plain, type: 'confirm', positive: 'Accept', negative: 'Reject' }
  if (item.kind === 'sign-off') return { ...plain, type: 'confirm', positive: 'Approve', negative: 'Reject' }
  if (item.kind === 'review') return { ...plain, type: 'confirm', positive: 'Reviewed', isClosing: true }
  if (item.kind === 'blocked') return { ...plain, type: 'confirm', positive: 'Done', isClosing: true }
  if (spec) return { ...plain, type: 'confirm', positive: 'Accept', negative: 'Reject' }

  return { ...plain, type: 'none' }
}

export const isOpen = (item: ActionItem): boolean => !item.done

// A count with its noun, singular for one.
export const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`
const DAY = 24 * 60 * 60 * 1000

// Whole days since the date an item was raised (its UTC midnight): what its drawn age and
// its staleness are both counted from. Nothing when the date is missing, cannot be read, or is still to come.
export function daysOf(since: unknown, now: number): number | undefined {
  if (typeof since !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(since)) return undefined
  const raised = Date.parse(`${since.slice(0, 10)}T00:00:00Z`)
  if (Number.isNaN(raised)) return undefined
  const days = Math.floor((now - raised) / DAY)

  return days < 0 ? undefined : days
}

// How long an item has waited, from the date it was raised: today, then days,
// then whole weeks from the fourteenth day. Nothing when the date is missing,
// cannot be read, or is still to come.
export function ageOf(since: unknown, now: number): string | undefined {
  const days = daysOf(since, now)
  if (days === undefined) return undefined
  if (days === 0) return 'today'

  return days < 14 ? `${days}d` : `${Math.floor(days / 7)}w`
}

// An item as the pane draws it. The file may be edited by hand, so every field
// the pane reads is taken only when it is of the type the pane expects: a
// number where a sentence should be is left out, not drawn. The file itself is
// never rewritten from this: a write starts from the entries as they are.
export function clean(one: Entry): ActionItem {
  const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
  const picked = (key: string): object => (str(one[key]) === undefined ? {} : { [key]: one[key] })
  const responses = ['accepted', 'rejected', 'answered']
  const hasSelected = Array.isArray(one.selected) && one.selected.every(label => typeof label === 'string')

  return {
    id: String(one.id),
    kind: one.kind as Kind,
    title: String(one.title),
    ...picked('detail'),
    ...picked('path'),
    ...picked('since'),
    ...picked('recommendation'),
    ...picked('note'),
    ...(one.done ? { done: true } : {}),
    ...(one.answer === undefined || one.answer === null ? {} : { answer: one.answer as AnswerSpec }),
    ...(responses.includes(one.response as string) ? { response: one.response as ActionItem['response'] } : {}),
    ...(hasSelected ? { selected: one.selected as string[] } : {}),
    ...picked('answeredBy'),
    ...picked('reasoning'),
  }
}

// An entry is an item when it has an id and a title to show. Anything else in
// the array is counted, so the pane can say that something was left out.
export function parse(text: string): { items: ActionItem[]; skipped: number } {
  const { entries, skipped } = parseEntries(text)

  return { items: entries.map(clean), skipped }
}

// The entries that are items, as written in the file (not yet cleaned), and the count of the rest.
export function parseEntries(text: string): { entries: Entry[]; skipped: number } {
  const parsed: unknown = JSON.parse(text)
  if (!Array.isArray(parsed)) throw new Error('not an array')
  const entries = parsed.filter(
    (one): one is Entry => isEntry(one) && typeof one.id === 'string' && one.id !== '' && typeof one.title === 'string' && one.title !== '',
  )

  return { entries, skipped: parsed.length - entries.length }
}

