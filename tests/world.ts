import type { ProcessRunResult, ProcessSpawnChunk, ProcessSpawnRequest, ProcessSpawnResult } from 'claude-code'
import { mock } from 'claude-code/testing'

// The test's `on`, as the harness types it (the type itself is not exported).
export type On = Parameters<typeof mock.clock>[0]

export const PANE = {
  plugin: 'attention-panel',
  component: 'Pane',
  requestId: 'attention',
  props: {
    title: 'Needs your attention',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
  surface: 'terminal',
} as const

export const ATTENTION = {
  command: 'attention',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 160 },
} as const

export const ADD = 'mcp__attention-panel__attention_add'
export const RESOLVE = 'mcp__attention-panel__attention_resolve'
export const FILE = '/proj/.claude/action-items.json'
export const START = { cwd: '/proj', surface: 'terminal', isInteractive: true } as const

export type Entry = Record<string, unknown>
export type Tooling = { call: (input: Record<string, unknown>) => Promise<{ result?: unknown; isError?: boolean }> }

// A session in memory: one list file (undefined while it does not exist), and
// a record of what the mod showed the person and sent to Claude.
// `now` sets the clock the mod reads, for what depends on the date.
export function session(on: On, initial?: string, now?: number) {
  const world = {
    text: initial,
    writes: [] as string[],
    prompts: [] as string[],
    opens: [] as Array<Record<string, unknown>>,
    // The moves of the pane's focus ring that reached the bottom.
    focuses: [] as Array<{ element?: string; requestId: string }>,
    toasts: [] as string[],
    statuses: [] as Array<string | undefined>,
    // The native notifications the mod raised, with the store as it stood when each was asked for,
    // and the ones it took back by key. Set, a notification fails as a refused hook does.
    notifies: [] as Array<{ text: string; title?: string; key?: string; store: Record<string, unknown> }>,
    cancels: [] as string[],
    isNotifyFailing: false,
    // Set, taking a notification back fails (and is not recorded in `cancels`).
    isCancelFailing: false,
    // Every take-back asked for, failed or not.
    cancelCalls: 0,
    // What a take-back that does not fail answers: `isSent` false is a surface with no client to hand it to.
    cancelSent: true,
    // Set, a notification waits for it before it is answered, as a slow channel would.
    notifyHold: undefined as Promise<void> | undefined,
    // Set, a store write to a key it says yes to fails.
    storeSetFails: undefined as undefined | ((key: string) => boolean),
    // Set, every `fs.exists` waits for it, as a disk that never answers would.
    existsHold: undefined as Promise<void> | undefined,
    // How often git was run, and switches that make the file fail.
    runs: 0,
    isUnreadable: false,
    // How often the list was read.
    reads: 0,
    // Set, a read of the list fails with this message instead (not a missing file).
    readFailure: undefined as string | undefined,
    isUnwritable: false,
    // A read waits for this: a test holds it open to stand for a slow disk.
    gate: Promise.resolve() as Promise<void>,
    // One read of the settings waits for this, with the value as it stood when
    // asked: a test sets it to stand for a store that answers slowly.
    settingsHold: undefined as Promise<void> | undefined,
    // Asked before every store read, with its key: a promise it returns holds that read,
    // and the value is taken once it settles.
    storeHold: undefined as undefined | ((key: string) => Promise<void> | undefined),
    // The next classifier call waits for this, as a slow model would.
    classifyHold: undefined as Promise<void> | undefined,
    // Files other than the list, by absolute path.
    files: {} as Record<string, string>,
    // The mod's store, the session id, and the classifier (label it returns,
    // whether it fails, what it was asked).
    store: {} as Record<string, unknown>,
    sessionId: 's1',
    label: 'routine' as string | undefined,
    isClassifyFailing: false,
    classified: [] as string[],
    // What a command run outside the mod's own git call does: argv in, result out.
    exec: (_argv: string[], _opts?: unknown): ProcessRunResult => ({
      exitCode: 1,
      stdout: '',
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    }),
    // What a spawned command does: a child that writes pieces and ends. Unset,
    // `exec` answers it as one piece per stream, and a throw there is a child
    // that cannot start (its message the reason).
    // `signal` aborts when the caller stops the stream, as the engine kills its child.
    spawn: undefined as undefined | ((request: ProcessSpawnRequest, signal: AbortSignal) => AsyncGenerator<ProcessSpawnChunk, ProcessSpawnResult>),
    clock: now === undefined ? mock.clock(on) : mock.clock(on, { now }),
  }
  on('command.register', () => ({ value: { command: 'attention' } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__attention-panel__${e.name}` } }))
  on('ui.open', (_, e) => {
    world.opens.push({ ...e })

    return { value: { isPlaced: true } }
  })
  // The bottom answers a move of the ring as the engine does and keeps the event. A plugin's own
  // `$.ui.focus` does not reach it in the kit (nor `$.ui.scroll`), so only the person's moves are seen.
  on('ui.focus', { plugin: '*' }, (_, e) => {
    world.focuses.push(e as never)

    return {}
  })
  on('ui.toast', (_, e) => {
    world.toasts.push(e.text)

    return { value: undefined }
  })
  // The host refuses a notification key over 64 characters (its check: "key is a string of 1 to
  // 64 characters, with no hidden characters or stray spaces"). Checked here too, on send and on
  // cancel, so a test with a short path cannot hide a key that a real, longer path would make too long.
  const MAX_KEY = 64
  on('ui.notify', async (_, e) => {
    if (e.key !== undefined && (e.key.length < 1 || e.key.length > MAX_KEY)) throw new Error(`key over ${MAX_KEY} characters`)
    world.notifies.push({ text: e.text, title: e.title, key: e.key, store: JSON.parse(JSON.stringify(world.store)) as Record<string, unknown> })
    if (world.notifyHold !== undefined) await world.notifyHold
    if (world.isNotifyFailing) throw new Error('notify failed')

    return { value: { isSent: true as const, channel: 'client' as const } }
  })
  on('ui.cancelNotify', (_, e) => {
    if (e.key.length < 1 || e.key.length > MAX_KEY) throw new Error(`key over ${MAX_KEY} characters`)
    world.cancelCalls += 1
    if (world.isCancelFailing) throw new Error('cancel failed')
    world.cancels.push(e.key)

    return { value: { isSent: world.cancelSent } }
  })
  on('ui.status', (_, e) => {
    world.statuses.push(e.text)

    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.root', () => ({ value: '/proj' }))
  on('process.run', (_, e) => {
    world.runs += 1

    return { value: world.exec([...e.argv], e.init) }
  })
  on('process.spawn', async function* (_, e, next) {
    // A stand-in answers its result as { value }.
    if (world.spawn !== undefined) return { value: yield* world.spawn({ ...e, argv: [...e.argv] }, next.signal) }
    let ran: ProcessRunResult
    try {
      ran = world.exec([...e.argv], { cwd: e.cwd, env: e.env, stdin: e.input })
    } catch (error) {
      // A child that cannot start: the caller's first pull rejects with why.
      return { deny: error instanceof Error ? error.message : String(error) }
    }
    // The engine refuses an empty piece.
    if (ran.stdout !== '') yield { stream: 'stdout' as const, text: ran.stdout }
    if (ran.stderr !== '') yield { stream: 'stderr' as const, text: ran.stderr }

    return { value: { code: ran.exitCode, signal: null } }
  })
  on('fs.read', async (_, e) => {
    await world.gate
    if (e.path !== FILE) {
      const other = world.files[e.path]
      if (other === undefined) throw new Error('ENOENT')

      return { value: other }
    }
    // Refused with why, as the engine refuses a read the OS refused.
    world.reads += 1
    if (world.readFailure !== undefined) return { deny: world.readFailure }
    if (world.isUnreadable || world.text === undefined) return { deny: 'ENOENT: no such file or directory' }

    return { value: world.text }
  })
  // Asked with `in`, so a test that counts the reads of a file (a getter on `files`) counts reads only.
  on('fs.exists', async (_, e) => {
    if (world.existsHold !== undefined) await world.existsHold

    return { value: e.path === FILE ? world.readFailure !== undefined || (!world.isUnreadable && world.text !== undefined) : e.path in world.files }
  })
  on('fs.write', (_, e) => {
    if (world.isUnwritable) throw new Error('EACCES')
    if (e.path === FILE) world.text = e.text
    else world.files[e.path] = e.text
    world.writes.push(e.path)

    return { value: undefined }
  })
  on('store.get', async (_, e) => {
    const wait = world.storeHold?.(e.key)
    if (wait !== undefined) await wait
    const value = world.store[e.key]
    const hold = world.settingsHold
    if (hold !== undefined && e.key.startsWith('settings:')) {
      world.settingsHold = undefined
      await hold
    }

    return { value }
  })
  on('store.set', (_, e) => {
    if (world.storeSetFails?.(e.key)) throw new Error('store write failed')
    world.store[e.key] = e.value

    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    delete world.store[e.key]

    return { value: undefined }
  })
  on('store.keys', () => ({ value: Object.keys(world.store) }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('session.id', () => ({ value: world.sessionId }))
  on('model.classify', async (_, e) => {
    const hold = world.classifyHold
    if (hold !== undefined) {
      world.classifyHold = undefined
      await hold
    }
    world.classified.push(e.text)
    if (world.isClassifyFailing) throw new Error('classify failed')

    return { value: world.label }
  })
  on('prompt.submit', (_, e) => {
    world.prompts.push(e.text)

    return { text: e.text }
  })
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' as const }] }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))

  return world
}

export const saved = (world: { text?: string }): Entry[] => JSON.parse(world.text ?? '[]') as Entry[]
export const list = (...items: Entry[]): string => JSON.stringify(items)
