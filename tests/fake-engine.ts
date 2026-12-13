import type { EngineInterface } from 'claude-code'

export type ClassifyCall = { text: string; labels: readonly string[]; options?: { model?: string } }

// A hand-made engine with only `model.classify`, for tests that call the gate
// directly. `reply` is what the classifier returns: a label, undefined, or an
// Error to throw. Every call is recorded, in order.
export function fakeEngine(reply: string | undefined | Error) {
  const fake = {
    reply,
    calls: [] as ClassifyCall[],
    engine: undefined as unknown as EngineInterface,
  }
  const model = {
    classify: async (text: string, labels: readonly string[], options?: { model?: string }) => {
      fake.calls.push({ text, labels, options })
      if (fake.reply instanceof Error) throw fake.reply

      return fake.reply
    },
  }
  fake.engine = { model } as unknown as EngineInterface

  return fake
}
