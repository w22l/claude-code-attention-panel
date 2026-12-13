import type { EngineInterface } from 'claude-code'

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

// A hand-made engine with `model.classify`, `store` and `session.id`, for tests that
// call the exports directly. `reply` is what the classifier returns: a label,
// undefined, or an Error to throw. Every classify call is recorded, in order.
export function fakeEngine(
  reply: string | undefined | Error = undefined,
  opts: { store?: ReturnType<typeof fakeStore>; sessionId?: string } = {},
) {
  const fake = {
    reply,
    calls: [] as ClassifyCall[],
    store: opts.store ?? fakeStore(),
    written: [] as { path: string; text: string }[],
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
    },
  }
  const session = { id: async () => opts.sessionId ?? 's1' }
  fake.engine = { model, store: fake.store, session, fs } as unknown as EngineInterface

  return fake
}
