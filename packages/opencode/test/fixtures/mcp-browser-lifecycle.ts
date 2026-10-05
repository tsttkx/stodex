import { mock } from "bun:test"
import { ChildProcess } from "node:child_process"
import { Effect, Exit, Fiber } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"

const scenario = process.argv[2]!
const child = new ChildProcess()
const ready = Promise.withResolvers<void>()
const failure = new Error("fixture browser launch failed")
const existingError = () => {}
const existingExit = () => {}
child.on("error", existingError)
child.on("exit", existingExit)
child.on("newListener", (name) => {
  if (name === "exit") ready.resolve()
})
// Browser launch is the only replaced boundary. Never open the user's browser.
mock.module("open", () => ({ default: async () => child }))
const { McpBrowser } = await import("../../src/mcp/browser")
const fiber = Effect.runFork(
  Effect.gen(function* () {
    const browser = yield* McpBrowser.Service
    yield* browser.open("https://fixture.invalid")
  }).pipe(Effect.provide(LayerNode.compile(McpBrowser.node))),
)
await ready.promise
if (scenario === "cancel") await Effect.runPromise(Fiber.interrupt(fiber))
if (scenario === "error") child.emit("error", failure)
if (scenario === "failure-exit") child.emit("exit", 1)
if (scenario === "clean-exit") child.emit("exit", 0)
if (scenario === "signal-exit") child.emit("exit", null)
const result = await Effect.runPromise(Fiber.await(fiber))
console.log(
  JSON.stringify({
    success: Exit.isSuccess(result),
    errorListeners: child.listeners("error").length,
    exitListeners: child.listeners("exit").length,
    preservedError: child.listeners("error").includes(existingError),
    preservedExit: child.listeners("exit").includes(existingExit),
  }),
)
