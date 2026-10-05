import { expect, test } from "bun:test"
import { Effect, Fiber, Schema } from "effect"
import { CodeMode, Tool } from "../src/index.js"

test("native regex work respects the execution timeout and leaves the host responsive", async () => {
  const started = Promise.withResolvers<void>()
  const execution = Effect.runPromise(
    CodeMode.execute({
      code: 'await tools.started({}); console.log("native-start"); return /^(a+)+$/.test("a".repeat(28) + "!")',
      tools: {
        started: Tool.make({
          description: "Publish test readiness",
          input: Schema.Struct({}),
          output: Schema.Null,
          run: () =>
            Effect.sync(() => {
              started.resolve()
              return null
            }),
        }),
      },
      limits: { timeoutMs: 200 },
    }),
  )
  await started.promise
  expect(await Promise.race([execution.then(() => "finished"), Bun.sleep(20).then(() => "responsive")])).toBe(
    "responsive",
  )
  expect(await execution).toMatchObject({ ok: false, error: { kind: "TimeoutExceeded" }, logs: ["native-start"] })
}, 10_000)

test("host cancellation interrupts tool fibers while native script work is running", async () => {
  const started = Promise.withResolvers<void>()
  const state = { interrupted: 0, late: 0 }
  const fiber = Effect.runFork(
    CodeMode.execute({
      code: 'tools.hold({}); await tools.started({}); /^(a+)+$/.test("a".repeat(28) + "!"); return tools.late({})',
      tools: {
        hold: Tool.make({
          description: "Wait for cancellation",
          input: Schema.Struct({}),
          output: Schema.Null,
          run: () =>
            Effect.never.pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  state.interrupted++
                }),
              ),
            ),
        }),
        started: Tool.make({
          description: "Publish test readiness",
          input: Schema.Struct({}),
          output: Schema.Null,
          run: () =>
            Effect.sync(() => {
              started.resolve()
              return null
            }),
        }),
        late: Tool.make({
          description: "Must not run after cancellation",
          input: Schema.Struct({}),
          output: Schema.Null,
          run: () =>
            Effect.sync(() => {
              state.late++
              return null
            }),
        }),
      },
    }),
  )
  await started.promise
  await Bun.sleep(20)
  await Effect.runPromise(Fiber.interrupt(fiber))
  expect(state).toEqual({ interrupted: 1, late: 0 })
}, 10_000)

test("concurrent and reused interpreters keep tool scopes and variables isolated", async () => {
  const run = (value: string) =>
    Effect.runPromise(
      CodeMode.execute({
        code: "const privateValue = await tools.value({}); console.log(privateValue); return privateValue",
        tools: {
          value: Tool.make({
            description: "Return this execution's value",
            input: Schema.Struct({}),
            output: Schema.String,
            run: () => Effect.succeed(value),
          }),
        },
      }),
    )
  const results = await Promise.all([run("first"), run("second")])
  expect(results).toEqual([
    { ok: true, value: "first", logs: ["first"], toolCalls: [{ name: "value" }] },
    { ok: true, value: "second", logs: ["second"], toolCalls: [{ name: "value" }] },
  ])
  expect(await Effect.runPromise(CodeMode.execute({ code: "return typeof privateValue" }))).toMatchObject({
    ok: true,
    value: "undefined",
    toolCalls: [],
  })
}, 10_000)
