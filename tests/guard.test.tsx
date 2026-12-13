import { expect, test } from 'claude-code/testing'

import { START, session } from './world'

type Called = { result?: unknown; isError?: boolean; deny?: string }
type Calling = { call: (input: Record<string, unknown>) => Promise<Called> }
const call = ($: unknown, input: Record<string, unknown>): Promise<Called> => ($ as { tool: Calling }).tool.call(input)

const DENY = "The attention panel's delegation files are kept by the panel. Ask the owner to change delegation with /attention setup."
const RUN = '/home/me/.claude/attention-panel/runs/a/run.sh'

// What the tool does when the guard lets it through.
const open = ($: unknown, on: Parameters<typeof session>[0]) => {
  session(on, '[]')
  on('tool.call', (_, e) => ({ result: `ran ${String(e.tool)}` }))
}

test('an edit of the delegation files is refused', async ($, on) => {
  open($, on)
  await $.session.start(START)
  expect((await call($, { tool: 'Edit', file_path: RUN, old_string: 'a', new_string: 'b' })).deny).toBe(DENY)
  expect((await call($, { tool: 'Write', file_path: RUN, content: 'x' })).deny).toBe(DENY)
  expect((await call($, { tool: 'NotebookEdit', notebook_path: '/home/me/.claude/attention-panel/runs/a/n.ipynb' })).deny).toBe(DENY)
})

test('a Bash command naming them is refused', async ($, on) => {
  open($, on)
  await $.session.start(START)
  expect((await call($, { tool: 'Bash', command: 'echo x >> ~/.claude/attention-panel/runs/a/run.sh' })).deny).toBe(DENY)
})

test('edits elsewhere pass', async ($, on) => {
  open($, on)
  await $.session.start(START)
  expect((await call($, { tool: 'Edit', file_path: '/proj/a.ts' })).result).toBe('ran Edit')
  expect((await call($, { tool: 'Edit', file_path: '/home/me/.claude/other/a.ts' })).result).toBe('ran Edit')
  expect((await call($, { tool: 'Edit', file_path: '/home/me/.claude/attention-panel-x/a.ts' })).result).toBe('ran Edit')
  expect((await call($, { tool: 'Bash', command: 'ls' })).result).toBe('ran Bash')
})

test('paths are compared once cleaned up', async ($, on) => {
  open($, on)
  await $.session.start(START)
  for (const file_path of [
    '/home/me/.claude/x/../attention-panel/runs/a/run.sh',
    '/home/me//.claude/./attention-panel//runs/a/run.sh',
    '~/.claude/attention-panel/runs/a/run.sh',
    '/home/me/.claude/attention-panel',
  ]) {
    expect((await call($, { tool: 'Edit', file_path })).deny).toBe(DENY)
  }
  expect((await call($, { tool: 'Edit', file_path: '/home/me/.claude/attention-panel/../other/a.ts' })).result).toBe('ran Edit')
})

test("a Bash command in this repository's path still passes", async ($, on) => {
  open($, on)
  await $.session.start(START)
  const command = 'cd "/Volumes/OWC Envoy Ultra/projects/claude-code-attention-panel" && ls .claude-plugin'
  expect((await call($, { tool: 'Bash', command })).result).toBe('ran Bash')
})
