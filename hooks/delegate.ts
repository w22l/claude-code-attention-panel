import type { EngineInterface } from 'claude-code'

import type { ActionItem, Persona, Reply } from '../types'
import { formatOf, isEntry } from './format'

// The fixed words the delegate is given. Nothing of the item's goes here: the
// item and the persona reach it only as files.
export const INSTRUCTION =
  'Answer the question in item.json as the persona in persona.md. Use only what those two files say. Reply with one line of JSON and nothing else: {"answer": ..., "reasoning": "..."}. For answer type confirm, answer "yes" or "no". For choice, one option exactly as written. For multi, a list of options exactly as written. For text, a string. If you cannot answer well, answer "escalate". Keep reasoning to two sentences.'

// opencode's policy file, in the run folder it starts in: every tool is denied.
export const POLICY = '{"policies":[{"action":"tool.use","resource":"*","effect":"deny"}]}'

const POLL_MS = 2000
const MAX_REASONING = 600
const MAX_TEXT = 2000
const KEEP_RUNS_MS = 7 * 24 * 60 * 60 * 1000
// `$.process.run` waits ten minutes at most.
const MAX_RUN_MS = 10 * 60 * 1000
const CLOSE_MS = 10_000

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

const isMissing = (error: unknown): boolean => /ENOENT/.test(String(error instanceof Error ? error.message : error))

// The pane's script, handed to `sh -c` whole (there is no script file on disk
// for anything to rewrite). Every value is quoted.
// opencode runs standalone, with the policy named in OPENCODE_CONFIG: the
// background service ignores that variable, and may be told to skip the folder's config.
const script = (dir: string, model: string, persona: string, item: string): string =>
  `cd ${quote(dir)} && OPENCODE_CONFIG=${quote(`${dir}/opencode.json`)} opencode run --standalone -m ${quote(model)} --file ${quote(persona)} --file ${quote(item)} ${quote(INSTRUCTION)}` +
  ` > ${quote(`${dir}/answer.txt`)} 2>${quote(`${dir}/error.txt`)}; echo $? > ${quote(`${dir}/exit.txt`)}`

type Ended = { kind: 'exit'; code: number; output: string; error: string } | { kind: 'timeout' } | { kind: 'failed'; why: string }

// Starts the delegate in a cmux pane, polls for its exit and closes the pane:
// on exit, or by force at the time limit. Undefined when cmux could not open a
// pane, so the run goes headless. A split that exited 0 with no OK line may
// have opened a pane anyway: that is a failure, never a second run.
async function inPane($: EngineInterface, dir: string, command: string, limitMs: number): Promise<Ended | undefined> {
  let split: Awaited<ReturnType<EngineInterface['process']['run']>>
  try {
    split = await $.process.run(['cmux', 'new-split', 'right', '--focus', 'false', '--command', `sh -c ${quote(command)}`])
  } catch {
    return undefined
  }
  const surface = /^\s*OK surface:(\S+)/m.exec(split.stdout)?.[1]
  if (surface === undefined) {
    if (split.exitCode !== 0) return undefined

    return { kind: 'failed', why: 'cmux gave no surface for the pane' }
  }
  const pane = surface
  const read = (name: string): Promise<string | undefined> => $.fs.read(`${dir}/${name}`).catch(() => undefined)

  return new Promise<Ended>(resolve => {
    let isDone = false
    let isBusy = false
    const end = async (ended: Ended): Promise<void> => {
      if (isDone) return
      isDone = true
      poll.cancel()
      limit.cancel()
      // The pane is closed whatever happened; a close that fails changes nothing.
      await $.process.run(['cmux', 'close-surface', '--surface', pane, '--force'], { timeoutMs: CLOSE_MS }).catch(() => undefined)
      resolve(ended)
    }
    const check = async (): Promise<void> => {
      const exit = await read('exit.txt')
      // The shell makes exit.txt before it writes the code: empty is not done yet.
      if (exit === undefined || !/^\s*\d+\s*$/.test(exit)) return
      const output = (await read('answer.txt')) ?? ''
      const error = (await read('error.txt')) ?? ''
      await end({ kind: 'exit', code: Number.parseInt(exit, 10), output, error })
    }
    const poll = $.clock.every(POLL_MS, () => {
      if (isDone || isBusy) return
      isBusy = true
      void check()
        .catch(why => end({ kind: 'failed', why: `the answer could not be read: ${String(why)}` }))
        .finally(() => {
          isBusy = false
        })
    })
    const limit = $.clock.after(limitMs, () => {
      void end({ kind: 'timeout' })
    })
  })
}

// No cmux: opencode is run directly, its output read from stdout.
async function headless($: EngineInterface, dir: string, model: string, limitMs: number): Promise<Ended> {
  try {
    const run = await $.process.run(
      ['opencode', 'run', '--standalone', '-m', model, '--file', `${dir}/persona.md`, '--file', `${dir}/item.json`, INSTRUCTION],
      { cwd: dir, env: { OPENCODE_CONFIG: `${dir}/opencode.json` }, stdin: '', timeoutMs: Math.min(limitMs, MAX_RUN_MS) },
    )

    return { kind: 'exit', code: run.exitCode, output: run.stdout, error: run.stderr }
  } catch (error) {
    if (isMissing(error)) return { kind: 'exit', code: 127, output: '', error: 'opencode: command not found' }
    // The call rejects when the command cannot start or outlasts its time.
    if (/time(d)?\s*out|timeout/i.test(String(error))) return { kind: 'timeout' }

    return { kind: 'failed', why: `opencode could not be run: ${String(error)}` }
  }
}

// Runs one delegate on one item and says how it went. Never rejects: whatever
// goes wrong comes back as an outcome, so the item can go to the owner.
export async function runDelegate($: EngineInterface, input: Input): Promise<RunResult> {
  const startedAt = await $.clock.now().catch(() => Date.now())
  const since = async (): Promise<number> => (await $.clock.now().catch(() => Date.now())) - startedAt
  const failed = async (why: string, isOpencodeMissing = false): Promise<RunResult> => ({
    outcome: 'failed',
    why,
    durationMs: await since(),
    ...(isOpencodeMissing ? { isOpencodeMissing } : {}),
  })
  try {
    const { item, persona, timeLimitSec } = input
    // A model with a leading dash would reach opencode as a flag.
    if (typeof persona.model !== 'string' || persona.model.startsWith('-')) return await failed('bad model')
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
    // Residual: a policy file changed during the ~11 s the pane takes to start
    // could let that one run use tools; its answer is still discarded below.
    const written = {
      'persona.md': `# ${persona.name}\n\n${persona.instructions}`,
      'item.json': JSON.stringify(card, null, 2),
      'opencode.json': POLICY,
    }
    for (const [file, text] of Object.entries(written)) await $.fs.write(`${dir}/${file}`, text)

    const limitMs = Math.max(1, timeLimitSec) * 1000
    const ended = (await inPane($, dir, script(dir, persona.model, `${dir}/persona.md`, `${dir}/item.json`), limitMs)) ?? (await headless($, dir, persona.model, limitMs))
    if (ended.kind === 'timeout') return { outcome: 'timeout', why: `no answer within ${timeLimitSec} s`, durationMs: await since() }
    if (ended.kind === 'failed') return await failed(ended.why)
    if (ended.code !== 0) {
      const isOpencodeMissing = ended.code === 127 || /opencode: (command )?not found|command not found: opencode/i.test(ended.error)
      const why = isOpencodeMissing ? 'opencode is not installed' : `opencode stopped with exit code ${ended.code}`

      return await failed(why, isOpencodeMissing)
    }
    for (const [file, text] of Object.entries(written)) {
      if ((await $.fs.read(`${dir}/${file}`).catch(() => undefined)) !== text) return { outcome: 'invalid', why: 'run files changed', durationMs: await since() }
    }
    const checked = checkAnswer(ended.output, item)
    const durationMs = await since()
    if (checked.ok) return { outcome: 'answered', reply: checked.reply, reasoning: checked.reasoning, durationMs }

    return { outcome: checked.outcome, why: checked.why, durationMs, ...(checked.reasoning !== undefined ? { reasoning: checked.reasoning } : {}) }
  } catch (error) {
    return await failed(`the delegate could not be run: ${String(error instanceof Error ? error.message : error)}`)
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
