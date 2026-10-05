import assert from "node:assert/strict"
import { test } from "node:test"
import { mock } from "bun:test"

type Message = { message: { channel: string; ts: string; thread_ts: string; text: string }; say: () => Promise<void> }
let receive: (input: Message) => Promise<void>
type Created = { data: { id: string } } | { error: { message: string } }
const pending: Array<{ resolve: (value: Created) => void; reject: (error: Error) => void }> = []
const prompts: string[] = []
let shares = 0

mock.module("@slack/bolt", () => ({
  App: class {
    client = { chat: { postMessage: async () => undefined } }
    use() {}
    command() {}
    message(listener: typeof receive) {
      receive = listener
    }
    async start() {}
  },
}))
mock.module("@opencode-ai/sdk", () => ({
  createOpencode: async () => ({
    client: {
      event: { subscribe: async () => ({ stream: (async function* () {})() }) },
      session: {
        create: () => new Promise<Created>((resolve, reject) => pending.push({ resolve, reject })),
        share: async () => {
          shares++
          return { data: {} }
        },
        prompt: async (input: { path: { id: string } }) => {
          prompts.push(input.path.id)
          return { data: { parts: [{ type: "text", text: "done" }] } }
        },
      },
    },
    server: {},
  }),
}))
await import("./index")

test("concurrent messages in one Slack thread share one session creation", async () => {
  const messages = ["first", "second"].map((text) =>
    receive({
      message: { channel: "channel", ts: text, thread_ts: "thread", text },
      say: async () => undefined,
    }),
  )
  pending.forEach((item, index) => item.resolve({ data: { id: `session-${index}` } }))
  await Promise.all(messages)
  assert.equal(pending.length, 1)
  assert.equal(shares, 1)
  assert.deepEqual(prompts, ["session-0", "session-0"])
})

test("different Slack threads create independently", async () => {
  const start = pending.length
  const messages = ["other-one", "other-two"].map((thread) =>
    receive({
      message: { channel: "channel", ts: thread, thread_ts: thread, text: thread },
      say: async () => undefined,
    }),
  )
  assert.equal(pending.length, start + 2)
  pending[start + 1].resolve({ data: { id: "other-two" } })
  await messages[1]
  assert.equal(prompts.at(-1), "other-two")
  pending[start].resolve({ data: { id: "other-one" } })
  await messages[0]
  assert.equal(prompts.at(-1), "other-one")
})

for (const failure of ["response", "transport"] as const) {
  test(`failed ${failure} creation can be retried in the same Slack thread`, async () => {
    const start = pending.length
    const message = { channel: "channel", ts: failure, thread_ts: failure, text: failure }
    const first = Promise.allSettled([receive({ message, say: async () => undefined })])
    if (failure === "response") pending[start].resolve({ error: { message: "unavailable" } })
    if (failure === "transport") pending[start].reject(new Error("offline"))
    const result = await first
    assert.equal(result[0].status, failure === "response" ? "fulfilled" : "rejected")
    const retry = receive({ message, say: async () => undefined })
    assert.equal(pending.length, start + 2)
    pending[start + 1].resolve({ data: { id: `retry-${failure}` } })
    await retry
    assert.equal(prompts.at(-1), `retry-${failure}`)
  })
}
