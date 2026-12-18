import type { EngineInterface, ProcessRunInit, ProcessRunResult, ProcessSpawnChunk, ProcessSpawnRequest, ProcessSpawnResult } from 'claude-code'

export type ClassifyCall = { text: string; labels: readonly string[]; options?: { model?: string } }

// An in-memory `$.store`. Values are JSON round-tripped, as the real store does.
// Pass the same one to two engines to model two sessions on one store.
export function fakeStore(data: Map<string, string> = new Map()) {
  return {
    data,
    get: async (key: string) => (data.has(key) ? JSON.parse(data.get(key) as string) : undefined),
    set: async (key: string, value: unknown) => {
      data.set(key, JSON.stringify(value))
    },
    delete: async (key: string) => {
      data.delete(key)
    },
    keys: async () => [...data.keys()],
  }
}

export type RunCall = { argv: string[]; init?: ProcessRunInit }

export const ran = (stdout = '', exitCode = 0, stderr = ''): ProcessRunResult => ({
  exitCode,
  stdout,
  stderr,
  isStdoutTruncated: false,
  isStderrTruncated: false,
})

// Lets every pending promise chain run on before the test looks again.
export async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>(resolve => resolve())
}

export type SpawnRun = AsyncGenerator<ProcessSpawnChunk, ProcessSpawnResult>

// A child that writes `chunks` (stdout unless marked) and exits with `code`.
export async function* streamed(chunks: Array<string | ProcessSpawnChunk>, code: number | null = 0, signal: string | null = null): SpawnRun {
  for (const chunk of chunks) yield typeof chunk === 'string' ? { stream: 'stdout', text: chunk } : chunk
  await settle()

  return { code, signal }
}

// A child that cannot start: its first pull rejects with `why` (and `code`, if given).
export async function* unstartable(why: string, code?: string): SpawnRun {
  await settle()
  throw Object.assign(new Error(why), code === undefined ? {} : { code })
}

// A child that writes `chunks` and then says nothing more until it is stopped.
export async function* silent(chunks: string[] = []): SpawnRun {
  for (const text of chunks) yield { stream: 'stdout', text }
  await new Promise<never>(() => undefined)

  return { code: 0, signal: null }
}

type Pending = { at: number; period?: number; fn: () => void; isCancelled: boolean }

// A clock the test moves on by hand: `every` and `after` fire only inside `advance`.
export function fakeClock(start = 1_000_000) {
  const timers: Pending[] = []
  const clock = {
    time: start,
    timers,
    now: async () => clock.time,
    add(ms: number, fn: () => void, period?: number) {
      const timer: Pending = { at: clock.time + ms, period, fn, isCancelled: false }
      timers.push(timer)

      return { cancel: () => void (timer.isCancelled = true) }
    },
    // Fires each timer due within `ms`, in time order, letting the mod's promises run between.
    async advance(ms: number) {
      const end = clock.time + ms
      await settle()
      for (;;) {
        const due = timers.filter(t => !t.isCancelled && t.at <= end).sort((a, b) => a.at - b.at)[0]
        if (!due) break
        clock.time = due.at
        if (due.period === undefined) due.isCancelled = true
        else due.at += due.period
        await due.fn()
        await settle()
      }
      clock.time = end
      await settle()
    },
  }

  return clock
}

// A hand-made engine with `model.classify`, `store` and `session.id`, for tests that
// call the exports directly. `reply` is what the classifier returns: a label,
// undefined, or an Error to throw. Every classify call is recorded, in order.
// Also: `env.get` (HOME is `home`), `fs.read`/`write`/`list` over `files`,
// `process.run` answered by `exec` (which may throw) and recorded in `runs`,
// `process.spawn` answered by `child` and recorded in `spawns`,
// and a `clock` the test advances.
export function fakeEngine(
  reply: string | undefined | Error = undefined,
  opts: { store?: ReturnType<typeof fakeStore>; sessionId?: string; home?: string } = {},
) {
  const fake = {
    reply,
    calls: [] as ClassifyCall[],
    store: opts.store ?? fakeStore(),
    written: [] as { path: string; text: string }[],
    files: {} as Record<string, string>,
    home: opts.home ?? ('/home/me' as string | undefined),
    runs: [] as RunCall[],
    exec: (_argv: string[], _init?: ProcessRunInit): ProcessRunResult | Promise<ProcessRunResult> => ran(),
    // `process.spawn`: each request recorded, its child made by `child`, and
    // every `return()` on a stream (what stops the child) counted.
    spawns: [] as ProcessSpawnRequest[],
    child: (_request: ProcessSpawnRequest): SpawnRun => streamed([]),
    stops: 0,
    clock: fakeClock(),
    engine: undefined as unknown as EngineInterface,
  }
  const model = {
    classify: async (text: string, labels: readonly string[], options?: { model?: string }) => {
      fake.calls.push({ text, labels, options })
      if (fake.reply instanceof Error) throw fake.reply

      return fake.reply
    },
  }
  const fs = {
    write: async (path: string, text: string) => {
      fake.written.push({ path, text })
      fake.files[path] = text
    },
    read: async (path: string) => {
      const text = fake.files[path]
      if (text === undefined) throw new Error(`ENOENT: no such file, open '${path}'`)

      return text
    },
    // A file is a key of `files`; a folder is any key below it.
    exists: async (path: string) => fake.files[path] !== undefined || Object.keys(fake.files).some(key => key.startsWith(`${path.replace(/\/$/, '')}/`)),
    // The entries directly in `path`: a file is a key there, a folder any key below it.
    list: async (path: string) => {
      const prefix = `${path.replace(/\/$/, '')}/`
      const names = new Map<string, 'file' | 'dir'>()
      for (const key of Object.keys(fake.files)) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        const cut = rest.indexOf('/')
        names.set(cut < 0 ? rest : rest.slice(0, cut), cut < 0 ? 'file' : 'dir')
      }
      if (names.size === 0) throw new Error(`ENOENT: no such directory, scandir '${path}'`)

      return [...names].map(([name, kind]) => ({ name, kind, size: 0, mtimeMs: 0, isLink: false }))
    },
  }
  const env = { get: async (name: string) => (name === 'HOME' ? fake.home : undefined) }
  const process = {
    run: async (argv: readonly string[], init?: ProcessRunInit) => {
      fake.runs.push({ argv: [...argv], init })

      return fake.exec([...argv], init)
    },
    spawn: (request: ProcessSpawnRequest) => {
      fake.spawns.push(request)
      const child = fake.child(request)
      let settled: (result: ProcessSpawnResult) => void = () => undefined
      let failed: (why: unknown) => void = () => undefined
      const result = new Promise<ProcessSpawnResult>((resolve, reject) => {
        settled = resolve
        failed = reject
      })
      const stream = (async function* () {
        try {
          const ended = yield* child
          settled(ended)

          return ended
        } catch (why) {
          failed(why)
          throw why
        }
      })()
      // A stop is counted when asked for, even while a pull waits on a silent child.
      // (A wrapper: the generator's own methods cannot be replaced here.)
      const handle = {
        next: () => stream.next(),
        throw: (why: unknown) => stream.throw(why),
        return: (value: ProcessSpawnResult) => {
          fake.stops += 1
          failed(new Error('closed'))

          return stream.return(value)
        },
        [Symbol.asyncIterator]() {
          return handle
        },
        result,
      }

      return handle
    },
  }
  const clock = {
    now: () => fake.clock.now(),
    every: (ms: number, fn: () => void) => fake.clock.add(ms, fn, ms),
    after: (ms: number, fn: () => void) => fake.clock.add(ms, fn),
  }
  const session = { id: async () => opts.sessionId ?? 's1' }
  fake.engine = { model, store: fake.store, session, fs, env, process, clock } as unknown as EngineInterface

  return fake
}
