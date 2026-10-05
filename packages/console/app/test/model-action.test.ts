import { afterAll, beforeAll, expect, mock, test } from "bun:test"

const actions = new Map<string, (form: FormData) => Promise<unknown>>()
const writes: string[] = []
let finish: (() => void) | undefined
let wait: Promise<void> = Promise.resolve()

beforeAll(async () => {
  await mock.module("@opencode-ai/console-resource", () => ({
    Resource: { Database: { host: "unused.invalid", username: "fixture", password: "fixture" }, ZEN_LITE_PRICE: {} },
  }))
  await mock.module("../src/context/auth.withActor", () => ({
    withActor: (fn: () => unknown) => fn(),
    withAdmin: (fn: () => unknown) => fn(),
  }))
  await mock.module("@opencode-ai/console-core/model.js", () => ({
    ZenData: { list: () => ({ models: {} }) },
    Model: {
      enable: async () => {
        await wait
        writes.push("enabled")
      },
      disable: async () => {
        await wait
        writes.push("disabled")
      },
    },
  }))
  await mock.module("@solidjs/router", () => ({
    json: (value: unknown) => new Response(JSON.stringify(value)),
    action: (fn: (form: FormData) => Promise<unknown>, name: string) => {
      actions.set(name, fn)
      return fn
    },
    query: (fn: unknown) => fn,
    A: () => null,
    useParams: () => ({}),
    createAsync: () => undefined,
    useAction: () => undefined,
    useSubmission: () => ({}),
  }))
  await import("../src/routes/workspace/[id]/model-section")
})
afterAll(() => mock.restore())

test.each(["true", "false"])("model toggle %s waits for persistence before completing", async (enabled) => {
  writes.length = 0
  wait = new Promise<void>((resolve) => {
    finish = resolve
  })
  const form = new FormData()
  form.set("workspaceID", "wrk_fixture")
  form.set("model", "fixture")
  form.set("enabled", enabled)
  let settled = false
  const result = actions.get("model.toggle")!(form).finally(() => {
    settled = true
  })
  await Bun.sleep(10)
  const early = settled
  const before = writes.slice()
  finish!()
  await result
  await wait
  expect(early).toBe(false)
  expect(before).toEqual([])
  expect(writes).toEqual([enabled === "true" ? "disabled" : "enabled"])
})

test("a persistence failure rejects the model action", async () => {
  let reject: ((error: Error) => void) | undefined
  wait = new Promise<void>((_, failure) => {
    reject = failure
  })
  const form = new FormData()
  form.set("workspaceID", "wrk_fixture")
  form.set("model", "fixture")
  const result = actions.get("model.toggle")!(form).catch((error: unknown) => error)
  const failure = new Error("fixture write failed")
  reject!(failure)
  expect(await result).toBe(failure)
})
