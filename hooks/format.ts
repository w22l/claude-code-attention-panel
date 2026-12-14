import type { ActionItem, AnswerSpec, AnswerType } from '../types'

// The answers an item can ask for, and what a list of options may hold.
export const ANSWERS: AnswerType[] = ['confirm', 'choice', 'multi', 'text']
export const MIN_OPTIONS = 2
export const MAX_OPTIONS = 8
export const MAX_LABEL = 60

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

// The item a Second opinion names: the first open item with the id. A closed item
// ahead of it with the same id does not take its button. The pane and the router
// both ask this, so a press, a run and a kept comment name the same item.
export const firstOpenOf = (items: readonly ActionItem[], id: string): ActionItem | undefined => items.find(item => item.id === id && !item.done)
