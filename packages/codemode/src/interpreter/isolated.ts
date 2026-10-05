import { Worker } from "node:worker_threads"
import { Cause, Effect, Exit, Fiber } from "effect"
import type { DataValue, Diagnostic } from "../codemode.js"
import { ToolError } from "../tool-error.js"
import { isBlockedMember, ToolRuntimeError, type ToolRuntime } from "../tool-runtime.js"

declare const OPENCODE_CODEMODE_WORKER_PATH: string | undefined

// Reuse one idle interpreter to avoid reloading TypeScript for every MCP program.
const idle: Array<Worker> = []

export type ProgramResult = { ok: true; value: DataValue } | { ok: false; error: Diagnostic }

export type HostMessage =
  | { type: "execute"; code: string; namespaces: Array<[string, ReadonlyArray<string>]> }
  | { type: "result"; id: number; value: unknown }
  | {
      type: "failure"
      id: number
      message: string
      kind?: ToolRuntimeError["kind"]
      suggestions?: ReadonlyArray<string>
    }
  | { type: "cancelled"; id: number }

export type WorkerMessage =
  | { type: "ready" }
  | { type: "call"; id: number; path: ReadonlyArray<string>; args: Array<unknown> }
  | { type: "cancel"; id: number }
  | { type: "log"; values: Array<string> }
  | { type: "interrupted" }
  | { type: "done"; result: ProgramResult }

export const executeIsolated = <R>(
  code: string,
  tools: ToolRuntime<R>,
  logs: Array<string>,
  timeoutMs: number | undefined,
): Effect.Effect<ProgramResult, unknown, R> =>
  Effect.gen(function* () {
    const services = yield* Effect.context<R>()
    const calls = new Map<number, Fiber.Fiber<unknown, unknown>>()
    const namespaces: Array<[string, ReadonlyArray<string>]> = []
    const collect = (path: ReadonlyArray<string>) => {
      const keys = tools.keys(path)
      namespaces.push([JSON.stringify(path), keys])
      keys.filter((key) => !isBlockedMember(key)).forEach((key) => collect([...path, key]))
    }
    collect([])
    const state = { active: true, reusable: false }
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const cached = idle.pop()
        if (cached) {
          cached.ref()
          return { worker: cached, ready: true }
        }
        return {
          worker: new Worker(
            typeof OPENCODE_CODEMODE_WORKER_PATH === "string"
              ? OPENCODE_CODEMODE_WORKER_PATH
              : new URL(
                  import.meta.url.endsWith(".ts") ? "./program-worker.ts" : "./program-worker.js",
                  import.meta.url,
                ),
          ),
          ready: false,
        }
      }),
      (entry) =>
        Effect.gen(function* () {
          const worker = entry.worker
          // Loading the interpreter is setup; the execution budget starts at its ready boundary.
          if (!entry.ready)
            yield* Effect.callback<void, Error>((resume) => {
              worker.once("error", () => resume(Effect.fail(new Error("CodeMode worker failed to start."))))
              worker.once("exit", () => resume(Effect.fail(new Error("CodeMode worker exited before starting."))))
              worker.once("message", (message: WorkerMessage) => {
                if (message.type === "ready") resume(Effect.void)
                else resume(Effect.fail(new Error("Invalid CodeMode worker startup message.")))
              })
            })
          worker.removeAllListeners("error")
          worker.removeAllListeners("exit")
          const post = (message: HostMessage) => {
            if (state.active) worker.postMessage(message)
          }
          const program = Effect.callback<ProgramResult, Error>((resume) => {
            worker.on("error", () => resume(Effect.fail(new Error("CodeMode worker failed."))))
            worker.on("exit", () => resume(Effect.fail(new Error("CodeMode worker exited before returning a result."))))
            worker.on("message", (message: WorkerMessage) => {
              if (!state.active) return
              if (message.type === "log") {
                logs.push(...message.values)
                return
              }
              if (message.type === "done") {
                state.reusable = true
                resume(Effect.succeed(message.result))
                return
              }
              if (message.type === "interrupted") {
                resume(Effect.interrupt)
                return
              }
              if (message.type === "cancel") {
                const call = calls.get(message.id)
                if (!call) {
                  post({ type: "cancelled", id: message.id })
                  return
                }
                Effect.runFork(
                  Fiber.interrupt(call).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        post({ type: "cancelled", id: message.id })
                      }),
                    ),
                  ),
                )
                return
              }
              if (message.type !== "call") return
              const call = Effect.runForkWith(services)(tools.invoke(message.path, message.args))
              calls.set(message.id, call)
              call.addObserver((exit) => {
                calls.delete(message.id)
                if (Exit.isSuccess(exit)) {
                  post({ type: "result", id: message.id, value: exit.value })
                  return
                }
                if (Cause.hasInterruptsOnly(exit.cause)) {
                  post({ type: "cancelled", id: message.id })
                  return
                }
                const error = Cause.squash(exit.cause)
                post(
                  error instanceof ToolRuntimeError
                    ? {
                        type: "failure",
                        id: message.id,
                        message: error.message,
                        kind: error.kind,
                        suggestions: error.suggestions,
                      }
                    : {
                        type: "failure",
                        id: message.id,
                        message: error instanceof ToolError ? error.message : "Tool execution failed",
                      },
                )
              })
            })
            post({ type: "execute", code, namespaces })
          })
          if (timeoutMs === undefined) return yield* program
          return yield* program.pipe(
            Effect.timeoutOrElse({
              duration: timeoutMs,
              orElse: () =>
                Effect.succeed({
                  ok: false,
                  error: { kind: "TimeoutExceeded", message: `Execution timed out after ${timeoutMs}ms.` },
                } satisfies ProgramResult),
            }),
          )
        }),
      (entry) =>
        Effect.gen(function* () {
          const worker = entry.worker
          state.active = false
          worker.removeAllListeners("message")
          worker.removeAllListeners("error")
          worker.removeAllListeners("exit")
          worker.on("error", () => {})
          yield* Effect.forEach([...calls.values()], Fiber.interrupt, { concurrency: "unbounded", discard: true })
          if (state.reusable && idle.length === 0) {
            idle.push(worker)
            worker.once("exit", () => {
              const index = idle.indexOf(worker)
              if (index !== -1) idle.splice(index, 1)
            })
            worker.unref()
            return
          }
          // Bun can finish native RegExp work after requesting termination. Keep that off the host's cancellation path.
          void worker.terminate().catch(() => {})
          worker.unref()
        }),
    )
  })
