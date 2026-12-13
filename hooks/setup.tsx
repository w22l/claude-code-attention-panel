import { atom, read, update } from 'claude-code'
import type { ElementConstructor, EngineInterface, Elements, InputProps, SelectProps } from 'claude-code'

import type { ActionItem, Category, LogEntry, Persona, Reply, Settings, SetupView, StandingRule } from '../types'
import { runDelegate } from './delegate'
import { FLOOR, ruleHits } from './gate'
import { exportLog, readLog } from './log'
import { DEFAULT_MODEL, editSettings, isModelId, isPlainName, loadPersonas, loadSettings, personaFrom, savePersona } from './personas'

// The guided setup and the log view: what the pane draws in place of the list
// while one of them is open. register.tsx draws the list and hands in what this
// file needs as closures, so this file imports nothing of it.

type Step = NonNullable<SetupView>['step']
type Draft = Record<string, string>
type Table = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'> & { Input?: ElementConstructor<InputProps>; Select?: ElementConstructor<SelectProps> }

export type SetupDeps = {
  root: () => Promise<string>
  // Changes the settings as the owner (turning on records the backlog); why not, or undefined.
  change: (edit: (s: Settings) => Settings) => Promise<string | undefined>
}

const setup = atom({ plugin: 'attention-panel', key: 'setup' } as const, null as SetupView, { shape: 'setup-1' })
const logView = atom({ plugin: 'attention-panel', key: 'logView' } as const, false as boolean, { shape: 'log-view-1' })

const NAMES: Record<Step, string> = { 1: 'mode', 2: 'persona', 3: 'new persona', 4: 'model', 5: 'limits', 6: 'summary' }
const MODE_LINES = {
  off: 'Off: everything comes to you.',
  partial: 'Partial: you get the floor, security and permission requests, and anything the gate is unsure of; the delegate answers the rest.',
  full: 'Full: you get the floor and anything the gate is unsure of; the delegate answers the rest.',
} as const
const MODES = ['off', 'partial', 'full'] as const
// The categories setup can add: the floor is reserved in every mode and is not offered.
const EXTRA: readonly Category[] = ['security', 'permission']
const LOG_LINES = 20
const RULE_CLIP = 80
const TELL = 'Delegated answers are always told to Claude, even when "Tell Claude when you answer" is off.'
const BAD_NAME = 'Use letters, digits, - or _ for the name.'
const NAME_TAKEN = 'A persona with that name exists; pick it in the list or use another name.'
const BAD_MODEL = 'A model id may use letters, digits and . _ : / @ - only, and may not start with -.'
const BAD_LIMITS = 'Budget and time limit must be whole numbers above 0.'
// The item a model test answers: fixed, so nothing of the owner's reaches the model.
const TEST_ITEM: ActionItem = { id: 'setup-test', kind: 'decision', title: 'Pick A or B', answer: { type: 'choice', options: ['A', 'B'] } }

const isOn = (d: Draft, key: string): boolean => d[key] === '1'
const positive = (value: string | undefined): number | undefined => {
  const trimmed = (value ?? '').trim()

  return /^[1-9][0-9]{0,8}$/.test(trimmed) ? Number(trimmed) : undefined
}

// The model the owner chose: a typed one first, then the one picked from the list.
// Blank is undefined: an existing persona keeps its model, a new one gets the default.
function chosenModel(d: Draft): string | undefined {
  const typed = (d['model-typed'] ?? '').trim()
  if (typed !== '') return typed
  const picked = (d.model ?? '').trim()

  return picked === '' ? undefined : picked
}

// The persona setup has in hand: a new one made from the four answers, or a stored one.
function personaOf(d: Draft, personas: Persona[]): Persona | undefined {
  const model = chosenModel(d)
  if (isOn(d, 'isNew')) {
    const answers = { name: (d['new-name'] ?? '').trim(), field: (d['new-field'] ?? '').trim(), values: (d['new-values'] ?? '').trim(), escalate: (d['new-escalate'] ?? '').trim() }
    if (!isPlainName(answers.name) || (model !== undefined && !isModelId(model))) return undefined

    return personaFrom({ ...answers, model })
  }
  const stored = personas.find(p => p.name === d.persona)
  if (!stored) return undefined

  return model === undefined ? stored : { ...stored, model }
}

const replyText = (reply: Reply): string => {
  if ('response' in reply) return reply.response === 'accepted' ? 'Yes' : 'No'
  if ('selected' in reply) return reply.selected.join(', ')

  return reply.note.length > RULE_CLIP ? `${reply.note.slice(0, RULE_CLIP)}…` : reply.note
}

// A rule whose question names a floor category is never used: the gate keeps that item for the owner.
const isNeverUsed = (rule: StandingRule, root: string): boolean =>
  ruleHits({ id: 'rule', kind: 'decision', title: rule.title, ...(rule.detail === undefined ? {} : { detail: rule.detail }), answer: { type: rule.type, ...(rule.options ? { options: rule.options } : {}) } }, root).some(c => FLOOR.includes(c))

// What setup starts from: the settings as they stand.
function draftOf(s: Settings): Draft {
  const d: Draft = {
    mode: s.mode,
    persona: s.persona,
    isNew: '',
    budget: String(s.budget),
    'time-limit': String(s.timeLimitSec),
  }
  for (const c of EXTRA) d[`reserve:${c}`] = s.extraReserved.includes(c) ? '1' : ''
  // Kept to put a skipped step back as it was.
  for (const [key, value] of Object.entries(d)) d[`was:${key}`] = value

  return d
}

function setDraft($: EngineInterface, change: Draft): Promise<unknown> {
  return update($, setup, now => (now === null ? null : { ...now, draft: { ...now.draft, ...change } }))
}

// The session's own runner for the model test, armed at session start: a test can
// take minutes, longer than the engine of the press that started it.
let tester: ((persona: Persona, limitSec: number) => Promise<void>) | undefined

export function startSetup($: EngineInterface): void {
  tester = (persona, limitSec) => testModel($, persona, limitSec)
}

// Runs the delegate on the fixed test item. Answers no item and counts nothing.
// Never throws: a failure is shown as a line.
async function testModel($: EngineInterface, persona: Persona, limitSec: number): Promise<void> {
  let shownAs: string
  try {
    const result = await runDelegate($, { item: TEST_ITEM, persona, timeLimitSec: limitSec })
    const reply = result.reply
    const label = reply && 'selected' in reply ? reply.selected.join(', ') : undefined
    shownAs =
      result.outcome === 'answered' && label !== undefined
        ? `Test answer: ${label} in ${Math.round(result.durationMs / 1000)} s`
        : `Test failed: ${result.outcome === 'answered' ? 'invalid' : result.outcome}`
  } catch {
    shownAs = 'Test failed: failed'
  }
  await setDraft($, { test: shownAs, testing: '' }).catch(() => undefined)
}

export async function openSetup($: EngineInterface, root: string): Promise<void> {
  const settings = await loadSettings($, root)
  await update($, logView, () => false)
  await update($, setup, () => ({ step: 1, draft: draftOf(settings) }))
}

export async function closeViews($: EngineInterface): Promise<void> {
  if ((await read($, setup)) !== null) await update($, setup, () => null)
  if (await read($, logView)) await update($, logView, () => false)
}

export async function openLog($: EngineInterface): Promise<void> {
  await update($, setup, () => null)
  await update($, logView, () => true)
}

// `ollama list` names, first column, header dropped, each as an opencode model id.
async function ollamaModels($: EngineInterface): Promise<string[]> {
  try {
    const listed = await $.process.run(['ollama', 'list'])
    if (listed.exitCode !== 0) return []
    const names = listed.stdout
      .split('\n')
      .slice(1)
      .map(line => line.trim().split(/\s+/)[0] ?? '')
      .filter(name => name !== '')
      .map(name => `ollama/${name}`)
      .filter(isModelId)

    return [...new Set(names)]
  } catch {
    return []
  }
}

async function goTo($: EngineInterface, step: Step, change: Draft = {}): Promise<void> {
  await update($, setup, now => (now === null ? null : { step, draft: { ...now.draft, ...change, error: '', notice: '' } }))
  if (step !== 4) return
  const now = await read($, setup)
  if (now === null || now.draft.models !== undefined) return
  const models = await ollamaModels($)
  await setDraft($, { models: JSON.stringify(models) })
}

function refuse($: EngineInterface, error: string): Promise<unknown> {
  return setDraft($, { error })
}

// The keys a step owns, put back as they were when it is skipped.
const OWNED: Record<Step, string[]> = {
  1: ['mode'],
  2: ['persona', 'isNew'],
  3: ['persona', 'isNew'],
  4: [],
  5: ['budget', 'time-limit', ...EXTRA.map(c => `reserve:${c}`)],
  6: [],
}

async function onNext($: EngineInterface): Promise<void> {
  const view = await read($, setup)
  if (view === null) return
  const d = view.draft
  switch (view.step) {
    case 1:
      return goTo($, 2)
    case 2:
      return goTo($, isOn(d, 'isNew') ? 3 : 4)
    case 3: {
      const name = (d['new-name'] ?? '').trim()
      if (!isPlainName(name)) return void (await refuse($, BAD_NAME))
      // A new persona never replaces a stored one of the same name.
      if ((await loadPersonas($)).some(p => p.name === name)) return void (await refuse($, NAME_TAKEN))
      if (['new-field', 'new-values', 'new-escalate'].some(key => (d[key] ?? '').trim() === '')) {
        return void (await refuse($, 'Answer all four questions.'))
      }

      return goTo($, 4)
    }
    case 4: {
      const model = chosenModel(d)
      if (model !== undefined && !isModelId(model)) return void (await refuse($, BAD_MODEL))

      return goTo($, 5)
    }
    case 5:
      if (positive(d.budget) === undefined || positive(d['time-limit']) === undefined) return void (await refuse($, BAD_LIMITS))

      return goTo($, 6)
    default:
      return undefined
  }
}

async function onBack($: EngineInterface): Promise<unknown> {
  const view = await read($, setup)
  if (view === null) return undefined
  const back: Record<Step, Step | undefined> = { 1: undefined, 2: 1, 3: 2, 4: isOn(view.draft, 'isNew') ? 3 : 2, 5: 4, 6: 5 }
  const to = back[view.step]

  return to === undefined ? update($, setup, () => null) : goTo($, to)
}

async function onSkip($: EngineInterface): Promise<unknown> {
  const view = await read($, setup)
  if (view === null) return undefined
  const d = view.draft
  if (view.step === 6) return update($, setup, () => null)
  const reset: Draft = Object.fromEntries(OWNED[view.step].map(key => [key, d[`was:${key}`] ?? '']))
  if (view.step === 4) Object.assign(reset, { model: '', 'model-typed': '' })
  const to: Record<Step, Step> = { 1: 2, 2: 4, 3: 4, 4: 5, 5: 6, 6: 6 }

  return goTo($, to[view.step], reset)
}

async function onTest($: EngineInterface): Promise<void> {
  const view = await read($, setup)
  if (view === null) return
  const d = view.draft
  if (isOn(d, 'testing')) return
  const model = chosenModel(d)
  if (model !== undefined && !isModelId(model)) return void (await refuse($, BAD_MODEL))
  const personas = await loadPersonas($)
  // A new persona not yet complete is tested as the generalist with the chosen model.
  const base = personaOf(d, personas) ?? personas.find(p => p.name === 'generalist') ?? personas[0]
  if (!base) return void (await setDraft($, { test: 'Test failed: no persona' }))
  const persona = { ...base, model: model ?? base.model }
  await setDraft($, { testing: '1', test: 'Testing…', error: '' })
  const limit = positive(d['time-limit']) ?? 600
  // Not waited for: presses go on while it runs.
  void (tester ? tester(persona, limit) : testModel($, persona, limit)).catch(() => undefined)
}

async function onSave($: EngineInterface, deps: SetupDeps): Promise<void> {
  try {
    const view = await read($, setup)
    if (view === null) return
    const d = view.draft
    const personas = await loadPersonas($)
    const model = chosenModel(d)
    if (model !== undefined && !isModelId(model)) return void (await refuse($, BAD_MODEL))
    const budget = positive(d.budget)
    const timeLimitSec = positive(d['time-limit'])
    if (budget === undefined || timeLimitSec === undefined) return void (await refuse($, BAD_LIMITS))
    const persona = personaOf(d, personas)
    if (isOn(d, 'isNew') && persona === undefined) return void (await refuse($, BAD_NAME))
    if (persona && isOn(d, 'isNew') && personas.some(p => p.name === persona.name)) return void (await refuse($, NAME_TAKEN))
    const mode = MODES.find(m => m === d.mode) ?? 'off'
    // Saved first: the settings that name it start a routing pass, which must find it.
    // A save the settings then refuse leaves the persona, and the owner is told why.
    if (persona && (isOn(d, 'isNew') || persona.model !== personas.find(p => p.name === persona.name)?.model)) {
      await savePersona($, persona)
      // Saved, it is no longer new: a Save again after a refusal picks it rather than refusing its name.
      if (isOn(d, 'isNew')) await setDraft($, { isNew: '', persona: persona.name })
    }
    const why = await deps.change(s => ({
      ...s,
      mode,
      persona: persona?.name ?? s.persona,
      budget,
      timeLimitSec,
      // Whatever else was reserved stays; setup adds or takes off only these two.
      extraReserved: [...s.extraReserved.filter(c => !EXTRA.includes(c)), ...EXTRA.filter(c => isOn(d, `reserve:${c}`))],
    }))
    if (why !== undefined) return void (await refuse($, why))
    await update($, setup, () => null)
    await $.ui.toast('Delegation settings saved.')
  } catch {
    await refuse($, 'Delegation settings could not be saved.').catch(() => undefined)
  }
}

async function onExport($: EngineInterface, deps: SetupDeps): Promise<void> {
  const view = await read($, setup)
  const target = (view?.draft['export-path'] ?? '').trim()
  if (!target.startsWith('/')) return void (await refuse($, 'Give a full path, starting with /.'))
  try {
    const n = await exportLog($, await deps.root(), target)
    await setDraft($, { notice: `Exported ${n} ${n === 1 ? 'entry' : 'entries'} to ${target}.`, error: '' })
  } catch {
    await refuse($, `The log could not be written to ${target}.`)
  }
}

// Deletes the rule drawn at `index`, only if it is still the one there.
async function onDelete($: EngineInterface, deps: SetupDeps, index: number, drawn: string): Promise<void> {
  try {
    const root = await deps.root()
    let isDrawn = true
    await editSettings($, root, s => {
      isDrawn = JSON.stringify(s.standingRules[index]) === drawn

      return isDrawn ? { ...s, standingRules: s.standingRules.filter((_, i) => i !== index) } : undefined
    })
    if (!isDrawn) return void (await refuse($, 'The rules changed; look again.'))
    await setDraft($, { notice: 'Rule deleted.', error: '' })
  } catch {
    await refuse($, 'The rule could not be deleted.')
  }
}

const logLine = (e: LogEntry): string => `${e.at.slice(11, 19)} ${e.id} ${e.route} ${e.outcome ?? e.reason ?? ''}`.trim()

// What the pane draws instead of the list while setup or the log is open; undefined otherwise.
export async function drawViews($: EngineInterface, table: Table, surface: string, deps: SetupDeps) {
  const { Box, Button, Text } = table
  const view = await read($, setup)
  const isLog = await read($, logView)
  if (view === null && !isLog) return undefined
  const root = await deps.root()

  if (view === null) {
    const log = (await readLog($, root)).slice(-LOG_LINES).reverse()

    return (
      <Box flexDirection="column">
        <Text bold>Decision log, newest first</Text>
        {log.length === 0 && <Text dimColor>Nothing logged yet.</Text>}
        {log.map(entry => (
          <Text>{logLine(entry)}</Text>
        ))}
        <Box flexDirection="row" marginTop={1}>
          <Button
            key="close-log"
            label="Close"
            onPress={() => {
              void update($, logView, () => false)
            }}
          />
        </Box>
      </Box>
    )
  }

  const settings = await loadSettings($, root)
  const personas = await loadPersonas($)
  const { Input, Select } = table
  const close = (
    <Button
      key="setup-close"
      label="Close"
      onPress={() => {
        void update($, setup, () => null)
      }}
    />
  )

  // The mobile app draws no field: setup shows what is set, and where to change it.
  if (surface === 'mobile' || !Input || !Select) {
    const active = personas.find(p => p.name === settings.persona)

    return (
      <Box flexDirection="column">
        <Text bold>Delegation settings</Text>
        <Text>{`Mode: ${settings.mode}`}</Text>
        <Text>{`Persona: ${settings.persona}${active ? ` (${active.model})` : ''}`}</Text>
        <Text>{`Budget: ${settings.budget} answers per session`}</Text>
        <Text>{`Time limit: ${settings.timeLimitSec} s`}</Text>
        <Text>{`Also kept for you: ${settings.extraReserved.join(', ') || 'nothing beyond the floor'}`}</Text>
        <Text dimColor>Run /attention setup in a terminal to change these.</Text>
        <Box flexDirection="row" marginTop={1}>
          {close}
        </Box>
      </Box>
    )
  }

  const d = view.draft
  const set = (key: string) => (value: string) => {
    void setDraft($, { [key]: value })
  }
  const field = (key: string, label: string, placeholder?: string) => (
    <Input key={key} label={label} value={d[key] ?? ''} {...(placeholder ? { placeholder } : {})} onInput={set(key)} onSubmit={set(key)} />
  )
  const tick = (key: string, label: string) => (
    <Button
      key={key}
      label={`${isOn(d, key) ? '[x]' : '[ ]'} ${label}`}
      plain
      onPress={() => {
        void update($, setup, now => (now === null ? null : { ...now, draft: { ...now.draft, [key]: isOn(now.draft, key) ? '' : '1' } }))
      }}
    />
  )

  let body
  if (view.step === 1) {
    body = (
      <Box flexDirection="column">
        {MODES.map(m => (
          <Button
            key={`mode:${m}`}
            label={`${d.mode === m ? '(•)' : '( )'} ${MODE_LINES[m]}`}
            plain
            onPress={() => {
              void setDraft($, { mode: m })
            }}
          />
        ))}
      </Box>
    )
  } else if (view.step === 2) {
    body = (
      <Box flexDirection="column">
        {personas.map(p => (
          <Button
            key={`persona:${p.name}`}
            label={`${!isOn(d, 'isNew') && d.persona === p.name ? '(•)' : '( )'} ${p.name}: ${p.description}`}
            plain
            onPress={() => {
              void setDraft($, { persona: p.name, isNew: '' })
            }}
          />
        ))}
        <Button
          key="persona:new"
          label={`${isOn(d, 'isNew') ? '(•)' : '( )'} Make a new one`}
          plain
          onPress={() => {
            void setDraft($, { isNew: '1' })
          }}
        />
      </Box>
    )
  } else if (view.step === 3) {
    body = (
      <Box flexDirection="column">
        {field('new-name', 'Name: ', 'tax-advisor')}
        {field('new-field', 'Field of expertise: ')}
        {field('new-values', 'What they care about most: ')}
        {field('new-escalate', 'What they must always hand back to you: ')}
      </Box>
    )
  } else if (view.step === 4) {
    const models = (() => {
      try {
        const parsed: unknown = JSON.parse(d.models ?? '[]')

        return Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === 'string') : []
      } catch {
        return []
      }
    })()
    const current = personaOf(d, personas)?.model ?? DEFAULT_MODEL
    body = (
      <Box flexDirection="column">
        <Text dimColor>{`Now: ${current}`}</Text>
        {models.length > 0 && (
          <Select
            key="model"
            label="Local model: "
            options={models.map(value => ({ value }))}
            {...(models.includes(d.model ?? '') ? { value: d.model } : {})}
            onSelect={set('model')}
          />
        )}
        {field('model-typed', 'Or type a model id: ', 'provider/model')}
        <Box flexDirection="row">
          <Button
            key="model-test"
            label="Test the model"
            onPress={() => {
              void onTest($)
            }}
          />
        </Box>
        {d.test && <Text dimColor={isOn(d, 'testing')}>{d.test}</Text>}
      </Box>
    )
  } else if (view.step === 5) {
    const rules = settings.standingRules
    body = (
      <Box flexDirection="column">
        {field('budget', 'Budget (delegated answers per session): ')}
        {field('time-limit', 'Time limit (seconds): ')}
        <Text>Always kept for you:</Text>
        {FLOOR.map(c => (
          <Text dimColor>{`[x] ${c} (always yours)`}</Text>
        ))}
        {EXTRA.map(c => tick(`reserve:${c}`, c))}
        <Text>{rules.length === 0 ? 'Standing rules: none' : 'Standing rules:'}</Text>
        {rules.map((rule, index) => (
          <Box flexDirection="row" columnGap={1}>
            <Box flexShrink={1}>
              <Text>{`${rule.title}: ${replyText(rule.reply)}${isNeverUsed(rule, root) ? ' (never used: kept for you)' : ''}`}</Text>
            </Box>
            <Button
              key={`rule-delete:${index}`}
              label="Delete"
              onPress={() => {
                void onDelete($, deps, index, JSON.stringify(rule))
              }}
            />
          </Box>
        ))}
        {field('export-path', 'Export the log to: ', '/full/path/log.jsonl')}
        <Box flexDirection="row">
          <Button
            key="export-log"
            label="Export log"
            onPress={() => {
              void onExport($, deps)
            }}
          />
        </Box>
      </Box>
    )
  } else {
    const persona = personaOf(d, personas)
    const extra = EXTRA.filter(c => isOn(d, `reserve:${c}`))
    body = (
      <Box flexDirection="column">
        <Text>{`Mode: ${d.mode}`}</Text>
        <Text>{`Persona: ${persona ? `${persona.name}${isOn(d, 'isNew') ? ', new' : ''} (${persona.model})` : d.persona}`}</Text>
        <Text>{`Budget: ${d.budget} answers per session`}</Text>
        <Text>{`Time limit: ${d['time-limit']} s`}</Text>
        <Text>{`Also kept for you: ${extra.join(', ') || 'nothing beyond the floor'}`}</Text>
        <Text>{TELL}</Text>
      </Box>
    )
  }

  return (
    <Box flexDirection="column">
      <Text bold>{`Setup, step ${view.step} of 6: ${NAMES[view.step]}`}</Text>
      {body}
      {d.error && <Text color="error">{d.error}</Text>}
      {d.notice && !d.error && <Text dimColor>{d.notice}</Text>}
      <Box flexDirection="row" gap={1} marginTop={1}>
        <Button
          key="setup-back"
          label={view.step === 1 ? 'Close' : 'Back'}
          onPress={() => {
            void onBack($)
          }}
        />
        <Button
          key="setup-skip"
          label={view.step === 6 ? 'Close without saving' : 'Skip'}
          onPress={() => {
            void onSkip($)
          }}
        />
        {view.step === 6 ? (
          <Button
            key="setup-save"
            label="Save"
            variant="primary"
            onPress={() => {
              void onSave($, deps)
            }}
          />
        ) : (
          <Button
            key="setup-next"
            label="Next"
            variant="primary"
            onPress={() => {
              void onNext($)
            }}
          />
        )}
      </Box>
    </Box>
  )
}
