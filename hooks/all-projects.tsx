import { atom, read, update } from 'claude-code'
import type { EngineInterface, Elements } from 'claude-code'

import type { AllProjectsView } from '../types'
import { readProjects } from './projects'

// The all-projects view: what the pane draws in place of the list while it is open.
// Read-only: it reads the registered projects' lists and draws them, and nothing else.
// The atom holds only what is drawn (cleaned names, paths and items), never a raw root
// or file, so nothing uncleaned can reach the pane. It is null while the view is closed.

type Table = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>

const allView = atom({ plugin: 'attention-panel', key: 'allProjects' } as const, null as AllProjectsView, { shape: 'all-projects-1' })

const BOTTOM = 'To answer, use the session in that project.'

// The projects as they stand, cleaned for drawing; `current` is this session's root and `file` its list.
async function snapshot($: EngineInterface, current: string, file: string): Promise<NonNullable<AllProjectsView>> {
  const { projects, moreProjects } = await readProjects($, current, file)

  return {
    projects: projects.map(one => ({
      name: one.display.name,
      path: one.display.path,
      isCurrent: one.isCurrent,
      open: one.open,
      moreItems: one.moreItems,
      ...(one.error ? { isUnreadable: true } : {}),
      ...(one.isMissing ? { isMissing: true } : {}),
    })),
    moreProjects,
  }
}

export async function closeAll($: EngineInterface): Promise<void> {
  if ((await read($, allView)) !== null) await update($, allView, () => null)
}

// Opens the view and reads the projects once; a read that fails leaves it open and empty.
export async function openAll($: EngineInterface, current: string, file: string): Promise<void> {
  if ((await read($, allView)) === null) await update($, allView, () => ({ projects: [], moreProjects: 0 }))
  await refreshAll($, current, file)
}

// Reads the projects again while the view is open; nothing at all while it is closed.
// A read that ends after the view closed does not open it again.
export async function refreshAll($: EngineInterface, current: string, file: string): Promise<void> {
  if ((await read($, allView)) === null) return
  let next: NonNullable<AllProjectsView>
  try {
    next = await snapshot($, current, file)
  } catch {
    // Nothing read yet: the view says the list could not be read, not that it is empty. A view
    // already drawn stays as it was. The next refresh tries again.
    await update($, allView, now => (now === null || now.projects.length > 0 ? now : { ...now, isUnread: true as const }))

    return
  }
  await update($, allView, now => (now === null ? null : next))
}

const waiting = (count: number): string => `${count} waiting`

// What the pane draws while the view is open; undefined otherwise. The same on every surface: no field.
export async function drawAll($: EngineInterface, table: Table) {
  const view = await read($, allView)
  if (view === null) return undefined
  const { Box, Button, Text } = table

  return (
    <Box flexDirection="column">
      <Text bold>All projects</Text>
      {view.projects.length === 0 && <Text dimColor>{view.isUnread ? 'Could not read the project list.' : 'No project is registered yet.'}</Text>}
      {view.projects.map(project => (
        <Box flexDirection="column" marginTop={1}>
          <Box flexDirection="row" columnGap={2}>
            <Box flexShrink={1}>
              <Text bold={project.isCurrent}>{project.isCurrent ? `${project.name} (this project)` : project.name}</Text>
            </Box>
            <Box flexShrink={0}>
              <Text dimColor>{project.isUnreadable ? 'list unreadable' : project.isMissing ? 'nothing waiting' : waiting(project.open.length + project.moreItems)}</Text>
            </Box>
          </Box>
          {!project.isCurrent && <Text dimColor>{project.path}</Text>}
          {project.open.map((one, index) => (
            <Text>{`${index + 1}. ${one.kind}  ${one.title}${one.age === undefined ? '' : `  ${one.age}`}`}</Text>
          ))}
          {project.moreItems > 0 && <Text dimColor>{`+ ${project.moreItems} more`}</Text>}
        </Box>
      ))}
      {view.moreProjects > 0 && <Text dimColor>{`+ ${view.moreProjects} more projects`}</Text>}
      <Box flexDirection="row" marginTop={1}>
        <Button
          key="close-all"
          label="Close"
          onPress={() => {
            void closeAll($)
          }}
        />
      </Box>
      <Text dimColor>{BOTTOM}</Text>
    </Box>
  )
}
