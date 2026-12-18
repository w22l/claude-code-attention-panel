import { atom, read, update } from 'claude-code'
import type { EngineInterface, Elements } from 'claude-code'

import type { DigestView } from '../types'
import { type DigestProject, buildDigest } from './digest'
import { plural } from './format'
import { cleanText } from './projects'

// The digest view: the last 24 hours of the projects the all-projects view shows, drawn in place of the list
// while it is open. Read-only: it reads the lists (bounded) and the logs in the store, and draws.
// The atom holds only what is drawn, already cleaned, never a raw root or file. Null while closed.

type Table = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>

const digestView = atom({ plugin: 'attention-panel', key: 'digest' } as const, null as DigestView, { shape: 'digest-1' })

const BOTTOM = 'Nothing here is sent to Claude.'
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// `Fri 18 Dec`, local time, in fixed words whatever the locale.
const dateOf = (now: number): string => {
  const d = new Date(now)

  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`
}

// A section of titles: `none`, or the count, at most five titles, then `+ N more`.
const section = (label: string, titles: string[], more: number): string => {
  const total = titles.length + more
  if (total === 0) return `${label}: none`

  return `${label} (${total}): ${[...titles, ...(more > 0 ? [`+ ${more} more`] : [])].join(' · ')}`
}

const delegateLine = ({ runs, escalated, failed, timedOut, comments }: DigestProject['delegate']): string =>
  runs + comments === 0
    ? 'Delegate: none'
    : `Delegate: ${plural(runs, 'run', 'runs')} · ${escalated} escalated · ${failed} failed · ${timedOut} timed out · ${plural(comments, 'comment', 'comments')} asked for`

// Answered: the count by who answered, over every answer in the window (`by you` and `by a rule`
// always), then at most five titles and `+ N more` on the next line.
function answeredLines(p: DigestProject): string[] {
  const total = p.answered.length + p.moreAnswered
  if (total === 0) return ['Answered: none']
  const { you, rule, delegates, otherDelegates } = p.answeredBy
  const by = [
    `by you ${you}`,
    ...delegates.map(one => `${one.persona === '' ? 'by a delegate' : `by delegate ${one.persona}`} ${one.count}`),
    ...(otherDelegates > 0 ? [`+ ${otherDelegates} by other delegates`] : []),
    `by a rule ${rule}`,
  ]
  const titles = [...p.answered.map(one => one.title), ...(p.moreAnswered > 0 ? [`+ ${p.moreAnswered} more`] : [])]

  return [`Answered (${total}): ${by.join(' · ')}`, titles.join(' · ')]
}

// What is drawn of one project. Quiet: one line (and, for another project, its path). An unreadable list says so (in preference to
// quiet) and draws only the log sections that hold something: `none` from a list never read would mislead.
function drawnOf(p: DigestProject): NonNullable<DigestView>['projects'][number] {
  const isUnreadable = p.error === 'unreadable'
  const base = { name: cleanText(p.display.name), path: cleanText(p.display.path), isCurrent: p.isCurrent }
  // A quiet day still says what has waited longest: it is what a quiet day leaves undone.
  if (p.isQuiet) return { ...base, status: isUnreadable ? 'list unreadable' : 'quiet', lines: p.waitingLongest ? [cleanText(`Waiting longest: ${p.waitingLongest.title} · ${p.waitingLongest.age}`)] : [] }
  const lines: string[] = []
  if (!isUnreadable) {
    lines.push(section('Asked', p.asked, p.moreAsked))
    lines.push(...answeredLines(p))
  }
  if (!isUnreadable || p.overturned.length > 0) lines.push(section('Overturned', p.overturned, p.moreOverturned))
  if (!isUnreadable || p.delegate.runs + p.delegate.comments > 0) lines.push(delegateLine(p.delegate))
  if (!isUnreadable) lines.push(p.waitingLongest ? `Waiting longest: ${p.waitingLongest.title} · ${p.waitingLongest.age}` : 'Waiting longest: none')

  return { ...base, ...(isUnreadable ? { status: 'list unreadable' as const } : {}), lines: lines.map(cleanText) }
}

// `current` is this session's root and `file` its list.
async function snapshot($: EngineInterface, current: string, file: string): Promise<NonNullable<DigestView>> {
  const now = await $.clock.now()
  const { projects, moreProjects } = await buildDigest($, current, now, file)

  return { header: `Daily digest · ${dateOf(now)}`, projects: projects.map(drawnOf), moreProjects }
}

export async function closeDigest($: EngineInterface): Promise<void> {
  if ((await read($, digestView)) !== null) await update($, digestView, () => null)
}

// Opens the view and reads the projects once; a read that fails leaves it open and empty.
export async function openDigest($: EngineInterface, current: string, file: string): Promise<void> {
  if ((await read($, digestView)) === null) {
    const now = await $.clock.now()
    await update($, digestView, () => ({ header: `Daily digest · ${dateOf(now)}`, projects: [], moreProjects: 0 }))
  }
  await refreshDigest($, current, file)
}

// Reads again while the view is open; nothing at all while it is closed. A read that ends
// after the view closed does not open it again.
export async function refreshDigest($: EngineInterface, current: string, file: string): Promise<void> {
  if ((await read($, digestView)) === null) return
  let next: NonNullable<DigestView>
  try {
    next = await snapshot($, current, file)
  } catch {
    // Nothing read yet: the view says the projects could not be read, not that none is
    // registered (as the all-projects view does). A view already drawn stays as it was.
    await update($, digestView, now => (now === null || now.projects.length > 0 ? now : { ...now, isUnread: true as const }))

    return
  }
  await update($, digestView, now => (now === null ? null : next))
}

// What the pane draws while the view is open; undefined otherwise. The same on every surface: no field.
export async function drawDigest($: EngineInterface, table: Table) {
  const view = await read($, digestView)
  if (view === null) return undefined
  const { Box, Button, Text } = table

  return (
    <Box flexDirection="column">
      <Text bold>{view.header}</Text>
      {view.projects.length === 0 && <Text dimColor>{view.isUnread ? 'Could not read the project list.' : 'No project is registered yet.'}</Text>}
      {view.projects.map(project => (
        <Box flexDirection="column" marginTop={1}>
          <Box flexDirection="row" columnGap={2}>
            <Box flexShrink={1}>
              <Text bold={project.isCurrent}>{project.isCurrent ? `${project.name} (this project)` : project.name}</Text>
            </Box>
            {project.status !== undefined && (
              <Box flexShrink={0}>
                <Text dimColor>{project.status}</Text>
              </Box>
            )}
          </Box>
          {!project.isCurrent && <Text dimColor>{project.path}</Text>}
          {project.lines.map(line => (
            <Text>{line}</Text>
          ))}
        </Box>
      ))}
      {view.moreProjects > 0 && <Text dimColor>{`+ ${view.moreProjects} more projects`}</Text>}
      <Box flexDirection="row" marginTop={1}>
        <Button
          key="close-digest"
          label="Close"
          onPress={() => {
            void closeDigest($)
          }}
        />
      </Box>
      <Text dimColor>{BOTTOM}</Text>
    </Box>
  )
}
