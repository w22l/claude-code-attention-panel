import type { EngineInterface, ProcessSpawnChunk, ProcessSpawnResult } from 'claude-code'

import type { ActionItem, Persona, Reply } from '../types'
import { formatOf, isEntry } from './format'
import { OPINION_INSTRUCTION, parseOpinion } from './opinion'

// The fixed words the delegate is given. Nothing of the item's goes here: the
// item and the persona reach it only as files.
export const INSTRUCTION =
  'Answer the question in item.json as the persona in persona.md. Use only what those two files say. Reply with one line of JSON and nothing else: {"answer": ..., "reasoning": "..."}. For answer type confirm, answer "yes" or "no". For choice, one option exactly as written. For multi, a list of options exactly as written. For text, a string. If you cannot answer well, answer "escalate". Keep reasoning to two sentences.'

// The deny-all policy, passed to opencode inline: every tool is denied.
export const POLICY = '{"policies":[{"action":"tool.use","resource":"*","effect":"deny"}]}'

const OLLAMA = 'ollama/'

// The run config for a model, passed to opencode inline in its environment. Standalone opencode does not
// discover local Ollama models, so an `ollama/<name>` model is declared as a
// provider next to the policy. Any other provider gets the policy alone.
export function runConfig(model: string): string {
  if (!model.startsWith(OLLAMA) || model.length === OLLAMA.length) return POLICY
  const { policies } = JSON.parse(POLICY) as { policies: unknown }

  return JSON.stringify({
    provider: {
      ollama: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Ollama',
        options: { baseURL: 'http://localhost:11434/v1' },
        models: { [model.slice(OLLAMA.length)]: {} },
      },
    },
    policies,
  })
}

const MAX_REASONING = 600
const MAX_TEXT = 2000
const KEEP_RUNS_MS = 7 * 24 * 60 * 60 * 1000
// How long a cmux call may take.
const CMUX_MS = 10_000
// What of the child's output is kept: its stdout's tail for the answer, and
// the start of everything for the pane.
const MAX_OUTPUT = 1_000_000

export type Checked =
  | { ok: true; reply: Reply; reasoning: string }
  | { ok: false; outcome: 'escalated' | 'invalid'; reasoning?: string; why: string }

export type RunResult = {
  outcome: 'answered' | 'escalated' | 'invalid' | 'timeout' | 'failed'
  reply?: Reply
  reasoning?: string
  why?: string
  durationMs: number
  isOpencodeMissing?: boolean
}

type Input = { item: ActionItem; persona: Persona; timeLimitSec: number }

// How one run of the agent went, before its output is judged.
export type AgentRun =
  | { kind: 'done'; output: string; durationMs: number }
  | { kind: 'failed' | 'timeout' | 'invalid'; why: string; durationMs: number; isOpencodeMissing?: boolean }

const invalid = (why: string): Checked => ({ ok: false, outcome: 'invalid', why })

// The last line of the output that parses as a JSON object with an `answer`.
// Only that line is judged: an earlier line that would have fitted does not count.
function lastAnswer(output: string): Record<string, unknown> | undefined {
  const lines = output.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (!line.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isEntry(parsed) && 'answer' in parsed) return parsed
    } catch {
      // chatter that looks like JSON: passed over
    }
  }

  return undefined
}

// Whether the delegate's output answers the item in the form the item asks for.
// Labels are compared exactly: a difference in case or spacing is refused.
export function checkAnswer(output: string, item: ActionItem): Checked {
  const found = lastAnswer(output)
  if (!found) return invalid('no line of JSON with an answer')
  const { answer, reasoning } = found
  const isReasoningFit = typeof reasoning === 'string' && reasoning.length <= MAX_REASONING
  if (answer === 'escalate') {
    return { ok: false, outcome: 'escalated', ...(isReasoningFit ? { reasoning } : {}), why: 'the delegate escalated' }
  }
  if (typeof reasoning !== 'string') return invalid('reasoning is not a string')
  if (reasoning.length > MAX_REASONING) return invalid(`reasoning is over ${MAX_REASONING} characters`)
  const format = formatOf(item)
  const taken = (reply: Reply): Checked => ({ ok: true, reply, reasoning })

  switch (format.type) {
    case 'confirm':
      if (answer === 'yes') return taken({ response: 'accepted' })
      if (answer === 'no' && format.negative !== undefined) return taken({ response: 'rejected' })

      return invalid(format.negative === undefined ? 'a confirm with no negative takes only "yes"' : 'a confirm takes "yes" or "no"')
    case 'choice':
      if (typeof answer === 'string' && format.options.includes(answer)) return taken({ selected: [answer] })

      return invalid('the answer is not one of the options')
    case 'multi': {
      if (!Array.isArray(answer) || answer.length === 0) return invalid('a multi takes a non-empty list of options')
      if (!answer.every(one => typeof one === 'string' && format.options.includes(one))) {
        return invalid('the list holds something that is not an option')
      }
      if (new Set(answer).size !== answer.length) return invalid('the list names an option twice')

      return taken({ selected: format.options.filter(label => answer.includes(label)) })
    }
    case 'text':
      if (typeof answer !== 'string' || answer.trim() === '') return invalid('a text answer must be a non-empty string')
      if (answer.length > MAX_TEXT) return invalid(`the text is over ${MAX_TEXT} characters`)

      return taken({ note: answer })
    default:
      return invalid('the item asks for no answer')
  }
}

// One argument for sh: in single quotes, each quote inside written as '\''.
const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

const runsFolder = (home: string): string => `${home.replace(/\/+$/, '')}/.claude/attention-panel/runs`

// A start failure that means there is no opencode to run: the code, or the
// words the runtime uses for it ("Executable not found in $PATH").
const isMissing = (error: unknown): boolean =>
  (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT') ||
  /ENOENT|not found/i.test(String(error instanceof Error ? error.message : error))

// What the pane may show of the child's output: every control character but
// newline and tab removed, so no escape sequence reaches the owner's terminal.
const shown = (text: string): string => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')

type Ended =
  | { kind: 'exit'; code: number | null; signal: string | null; output: string }
  | { kind: 'timeout' }
  | { kind: 'failed'; why: string; isOpencodeMissing?: boolean }

// Opens a cmux pane that follows the progress log, for the owner to watch.
// It only shows: nothing the run decides comes from it. Undefined when no
// pane opened, so there is nothing to close.
async function openPane($: EngineInterface, progress: string): Promise<string | undefined> {
  try {
    const split = await $.process.run(['cmux', 'new-split', 'right', '--focus', 'false', '--command', `tail -f ${quote(progress)}`], { timeoutMs: CMUX_MS })

    return /^\s*OK (surface:\S+)/m.exec(split.stdout)?.[1]
  } catch {
    return undefined
  }
}

// Runs opencode as the panel's own child and reads what it writes from the
// stream the panel holds: the answer is taken from there and nowhere else.
// Each piece is also appended, cleaned, to progress.log for the pane. At the time limit
// the stream is closed, which kills the child. The pane is closed whatever happened.
async function delegate($: EngineInterface, dir: string, model: string, limitMs: number, instruction: string): Promise<Ended> {
  const progress = `${dir}/progress.log`
  // `tail -f` gives up on a file that is not there yet.
  await $.fs.write(progress, '').catch(() => undefined)
  // opencode runs standalone, with the config inline in OPENCODE_CONFIG_CONTENT
  // (no file Claude could edit) and any config file in the folder ignored.
  const child = $.process.spawn({
    argv: ['opencode', 'run', '--standalone', '-m', model, '--file', `${dir}/persona.md`, '--file', `${dir}/item.json`, instruction],
    cwd: dir,
    env: { OPENCODE_CONFIG_CONTENT: runConfig(model), OPENCODE_DISABLE_PROJECT_CONFIG: '1' },
    input: '',
  })
  let isOver = false
  let limit: { cancel: () => void } | undefined
  let pane: Promise<string | undefined> | undefined
  // The progress log is appended to for real (`tee -a`), so `tail -f` shows
  // each piece once. One append at a time; pieces that come meanwhile wait
  // and go out together in the next.
  let waiting = ''
  let logged = 0
  let appending: Promise<void> | undefined
  const drain = async (): Promise<void> => {
    while (waiting !== '') {
      const text = waiting
      waiting = ''
      await $.process.run(['tee', '-a', progress], { stdin: text, timeoutMs: CMUX_MS }).catch(() => undefined)
    }
    appending = undefined
  }
  const append = (text: string): void => {
    const clean = shown(text).slice(0, Math.max(0, MAX_OUTPUT - logged))
    if (isOver || clean === '') return
    logged += clean.length
    waiting += clean
    appending ??= drain()
  }

  try {
    // Closing the stream early rejects its result; nothing waits on it.
    child.result.catch(() => undefined)
    let onLimit: () => void = () => undefined
    const limited = new Promise<Ended>(resolve => {
      onLimit = () => resolve({ kind: 'timeout' })
    })
    limit = $.clock.after(limitMs, () => onLimit())
    pane = openPane($, progress)

    const read = async (): Promise<Ended> => {
      let output = ''
      for (;;) {
        let step: IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>
        try {
          // Pulled by hand, one piece at a time, so the time limit can cut in between.
          step = await child.next()
        } catch (error) {
          if (isMissing(error)) return { kind: 'failed', why: 'opencode is not installed', isOpencodeMissing: true }

          return { kind: 'failed', why: `opencode could not be run: ${String(error instanceof Error ? error.message : error)}` }
        }
        if (step.done) return { kind: 'exit', code: step.value.code, signal: step.value.signal, output }
        if (isOver) continue
        const { stream, text } = step.value
        // The answer is judged on stdout as it came; only the pane's copy is cleaned.
        if (stream === 'stdout') output = (output + text).slice(-MAX_OUTPUT)
        append(text)
      }
    }

    return await Promise.race([read(), limited])
  } finally {
    // No piece is taken after this; what is already waiting is written before the run ends.
    isOver = true
    limit?.cancel()
    // Leaving the stream kills the child; after a normal exit it does nothing.
    void child.return({ code: null, signal: null }).catch(() => undefined)
    await appending
    const surface = await pane
    if (surface !== undefined) await $.process.run(['cmux', 'close-surface', '--surface', surface, '--force'], { timeoutMs: CMUX_MS }).catch(() => undefined)
  }
}

// Runs the agent on one item with the instruction given, up to and including the
// check that the run files are unchanged. Never rejects: whatever goes wrong
// comes back as a kind, so the caller can carry on.
export async function runAgent($: EngineInterface, input: Input & { instruction: string }): Promise<AgentRun> {
  const startedAt = await $.clock.now().catch(() => Date.now())
  const since = async (): Promise<number> => (await $.clock.now().catch(() => Date.now())) - startedAt
  const failed = async (why: string, isOpencodeMissing = false): Promise<AgentRun> => ({
    kind: 'failed',
    why,
    durationMs: await since(),
    ...(isOpencodeMissing ? { isOpencodeMissing } : {}),
  })
  try {
    const { item, persona, timeLimitSec, instruction } = input
    // A model with a leading dash would reach opencode as a flag.
    if (typeof persona.model !== 'string' || persona.model.startsWith('-')) return await failed('bad model')
    // So would an instruction: opencode would read it as a flag.
    if (typeof instruction !== 'string' || instruction.startsWith('-')) return await failed('bad instruction')
    const home = await $.env.get('HOME')
    if (typeof home !== 'string' || !home.startsWith('/')) return await failed('HOME is not set to an absolute path')
    const name = String(item.id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'item'
    const dir = `${runsFolder(home)}/${name}-${Date.now()}`
    const made = await $.process.run(['mkdir', '-p', dir])
    if (made.exitCode !== 0) return await failed(`the run folder could not be made: ${made.stderr.trim()}`)
    const format = formatOf(item)
    const card = { title: item.title, detail: item.detail, recommendation: item.recommendation, answer_type: format.type, options: format.options }
    // The exact text of the run files, kept here: they are read back after the
    // run, and any difference means something changed them while it ran.
    // The policy is no longer a file: it goes to opencode in its environment.
    // Residual: Claude runs as the owner's OS user, so it could still replace
    // the opencode program itself.
    const written = {
      'persona.md': `# ${persona.name}\n\n${persona.instructions}`,
      'item.json': JSON.stringify(card, null, 2),
    }
    // The folder is new, so a config file in it was put there by something else.
    if ((await $.fs.read(`${dir}/opencode.json`).catch(() => undefined)) !== undefined) return await failed('unexpected config file')
    for (const [file, text] of Object.entries(written)) await $.fs.write(`${dir}/${file}`, text)

    const limitMs = Math.max(1, timeLimitSec) * 1000
    const ended = await delegate($, dir, persona.model, limitMs, instruction)
    if (ended.kind === 'timeout') return { kind: 'timeout', why: `no answer within ${timeLimitSec} s`, durationMs: await since() }
    if (ended.kind === 'failed') return await failed(ended.why, ended.isOpencodeMissing === true)
    if (ended.code !== 0) return await failed(ended.code === null ? `opencode was stopped by ${ended.signal ?? 'a signal'}` : `opencode stopped with exit code ${ended.code}`)
    for (const [file, text] of Object.entries(written)) {
      if ((await $.fs.read(`${dir}/${file}`).catch(() => undefined)) !== text) return { kind: 'invalid', why: 'run files changed', durationMs: await since() }
    }
    return { kind: 'done', output: ended.output, durationMs: await since() }
  } catch (error) {
    return await failed(`the delegate could not be run: ${String(error instanceof Error ? error.message : error)}`)
  }
}

// Runs one delegate on one item and says how it went. Never rejects: whatever
// goes wrong comes back as an outcome, so the item can go to the owner.
export async function runDelegate($: EngineInterface, input: Input): Promise<RunResult> {
  const run = await runAgent($, { ...input, instruction: INSTRUCTION })
  if (run.kind !== 'done') {
    const { kind, ...rest } = run

    return { outcome: kind, ...rest }
  }
  try {
    const checked = checkAnswer(run.output, input.item)
    const { durationMs } = run
    if (checked.ok) return { outcome: 'answered', reply: checked.reply, reasoning: checked.reasoning, durationMs }

    return { outcome: checked.outcome, why: checked.why, durationMs, ...(checked.reasoning !== undefined ? { reasoning: checked.reasoning } : {}) }
  } catch (error) {
    return { outcome: 'failed', why: `the delegate could not be run: ${String(error instanceof Error ? error.message : error)}`, durationMs: run.durationMs }
  }
}

export type OpinionRun =
  | { outcome: 'answered'; leaning: string; reasons: string; durationMs: number }
  | { outcome: 'invalid' | 'timeout' | 'failed'; why: string; durationMs: number; isOpencodeMissing?: boolean }

// Asks the persona for its leaning on one item, with the same run as a delegate's.
// Never rejects. The leaning and reasons come back cleaned of control characters.
export async function runOpinion($: EngineInterface, input: Input): Promise<OpinionRun> {
  const run = await runAgent($, { ...input, instruction: OPINION_INSTRUCTION })
  if (run.kind !== 'done') {
    const { kind, ...rest } = run

    return { outcome: kind, ...rest }
  }
  try {
    const parsed = parseOpinion(run.output)
    if (parsed.ok) return { outcome: 'answered', leaning: parsed.leaning, reasons: parsed.reasons, durationMs: run.durationMs }

    return { outcome: 'invalid', why: parsed.why, durationMs: run.durationMs }
  } catch (error) {
    return { outcome: 'failed', why: `the opinion could not be read: ${String(error instanceof Error ? error.message : error)}`, durationMs: run.durationMs }
  }
}

// Removes run folders more than seven days old, by the time in their names
// (a folder's own modified time is not listed). Only folders named as the
// runner names them are touched.
export async function sweepRuns($: EngineInterface): Promise<void> {
  try {
    const home = await $.env.get('HOME')
    if (typeof home !== 'string' || !home.startsWith('/')) return
    const runs = runsFolder(home)
    const entries = await $.fs.list(runs).catch(() => [])
    const now = await $.clock.now()
    for (const entry of entries) {
      const stamp = /^[A-Za-z0-9_-]*-(\d+)$/.exec(entry.name)?.[1]
      if (entry.kind !== 'dir' || entry.isLink || stamp === undefined) continue
      if (now - Number(stamp) <= KEEP_RUNS_MS) continue
      await $.process.run(['rm', '-rf', `${runs}/${entry.name}`]).catch(() => undefined)
    }
  } catch {
    // A sweep that fails leaves old folders for the next session.
  }
}
