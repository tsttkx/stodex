import { parentPort } from "node:worker_threads"
import { Cause, Effect } from "effect"
import { toolError } from "../tool-error.js"
import { copyIn, copyOut, ToolRuntimeError } from "../tool-runtime.js"
import { runProgram } from "./runtime.js"
import type { HostMessage, WorkerMessage } from "./isolated.js"

const port = parentPort
if (!port) throw new Error("CodeMode worker requires a parent port.")
const post = (message: WorkerMessage) => port.postMessage(message)
const pending = new Map<number, (effect: Effect.Effect<unknown, unknown>) => void>()
const cancelling = new Map<number, () => void>()
let nextID = 0

port.on("message", (message: HostMessage) => {
  if (message.type === "cancelled") {
    cancelling.get(message.id)?.()
    cancelling.delete(message.id)
    pending.get(message.id)?.(Effect.interrupt)
    pending.delete(message.id)
    return
  }
  if (message.type === "result" || message.type === "failure") {
    const resume = pending.get(message.id)
    if (!resume) return
    pending.delete(message.id)
    resume(
      message.type === "result"
        ? Effect.try({ try: () => copyIn(message.value, "Tool result"), catch: (error) => error })
        : Effect.fail(
            message.kind
              ? new ToolRuntimeError(message.kind, message.message, message.suggestions)
              : toolError(message.message),
          ),
    )
    return
  }
  const namespaces = new Map(message.namespaces)
  const logs: Array<string> = []
  logs.push = (...values) => {
    post({ type: "log", values })
    return Array.prototype.push.apply(logs, values)
  }
  const invoke = (path: ReadonlyArray<string>, args: Array<unknown>) =>
    Effect.callback<unknown, unknown>((resume) => {
      const id = nextID++
      const input = args.map((arg) => copyOut(copyIn(arg, `Arguments for tool '${path.join(".")}'`)))
      pending.set(id, resume)
      post({ type: "call", id, path, args: input })
      return Effect.callback<void>((cancelled) => {
        pending.delete(id)
        cancelling.set(id, () => cancelled(Effect.void))
        post({ type: "cancel", id })
      })
    })
  const keys = (path: ReadonlyArray<string>) => {
    const value = namespaces.get(JSON.stringify(path))
    if (value) return value
    throw new ToolRuntimeError("UnknownTool", `Unknown tool namespace '${path.join(".")}'.`, [
      "Object.keys(tools) lists the available namespaces; tools.$codemode.search({ query }) finds described tools.",
    ])
  }
  Effect.runFork(runProgram(message.code, invoke, keys, logs)).addObserver((exit) => {
    if (exit._tag === "Success") post({ type: "done", result: exit.value })
    else if (Cause.hasInterruptsOnly(exit.cause)) post({ type: "interrupted" })
    else {
      post({
        type: "done",
        result: { ok: false, error: { kind: "ExecutionFailure", message: "CodeMode execution failed." } },
      })
    }
  })
})
void Effect.runPromise(
  runProgram(
    "return null",
    () => Effect.die("Unexpected warmup tool call."),
    () => [],
    [],
  ),
).then(() => post({ type: "ready" }))
