export * as ToolOutputStore from "./tool-output-store"

import path from "path"
import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { mkdir, open, rename, unlink, writeFile } from "node:fs/promises"
import { Context, Duration, Effect, Layer, Option, Schedule, Schema, Semaphore } from "effect"
import { Config } from "./config"
import { FSUtil } from "./fs-util"
import { Global } from "./global"
import { makeGlobalNode, makeLocationNode } from "./effect/app-node"
import { SessionSchema } from "./session/schema"
import type { ToolOutput } from "@stodex-ai/llm"
import { decodeProcessOutput } from "./util/process-output"

export const MAX_LINES = 2_000
export const MAX_BYTES = 50 * 1024
export const RETENTION = Duration.days(7)

export const MANAGED_DIRECTORY = "tool-output"
export const PREVIEW_SIZE_BYTES = 2_000
export const PERSISTED_OUTPUT_TAG = "<persisted-output>"
export const PERSISTED_OUTPUT_CLOSING_TAG = "</persisted-output>"
export const TOOL_RESULT_CLEARED_MESSAGE = "[Old tool result content cleared]"

export interface BoundInput {
  readonly sessionID: SessionSchema.ID
  readonly toolCallID: string
  readonly toolName?: string
  readonly output: ToolOutput
}

export interface BoundResult {
  readonly output: ToolOutput
  readonly outputPaths: ReadonlyArray<string>
}

export interface PersistInput {
  readonly sessionID: SessionSchema.ID
  readonly toolCallID: string
  readonly content: string
  readonly isJson?: boolean
}

export interface PersistedResult {
  readonly filepath: string
  readonly originalSize: number
  readonly preview: string
  readonly hasMore: boolean
}

export interface StreamCapture {
  readonly filepath: string
  readonly append: (chunk: Uint8Array) => void | Promise<void>
  readonly spill: () => Effect.Effect<void, Error>
  readonly flush: () => Effect.Effect<void, Error>
  readonly finalize: (input: { readonly persist: boolean }) => Effect.Effect<PersistedResult | undefined, Error>
}

export class StorageError extends Schema.TaggedErrorClass<StorageError>()("ToolOutputStore.StorageError", {
  operation: Schema.Literals(["encode", "write", "read"]),
  cause: Schema.Defect(),
}) {
  override get message() {
    const detail = this.cause instanceof Error ? this.cause.message : String(this.cause)
    return `Failed to ${this.operation} tool output${detail ? `: ${detail}` : ""}`
  }
}

export type Error = StorageError

export interface Interface {
  readonly taskFile?: (sessionID: string, taskID: string) => {
    readonly path: string
    readonly prepare: Effect.Effect<void, Error>
    readonly complete: (text: string) => Effect.Effect<void, Error>
  }
  readonly limits: () => Effect.Effect<{ readonly maxLines: number; readonly maxBytes: number }>
  readonly persist: (input: PersistInput) => Effect.Effect<PersistedResult, Error>
  readonly read?: (filepath: string) => Effect.Effect<string, Error>
  /** Captures producer output without removing AppProcess's bounded in-memory preview. */
  readonly capture?: (input: { readonly sessionID: SessionSchema.ID; readonly toolCallID: string }) => StreamCapture
  readonly bound: (input: BoundInput) => Effect.Effect<BoundResult, Error>
  readonly cleanup: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/ToolOutputStore") {}

const lineCount = (text: string) => {
  let count = 1
  for (const char of text) if (char === "\n") count++
  return count
}

const formatFileSize = (sizeInBytes: number) => {
  const kb = sizeInBytes / 1024
  if (kb < 1) return `${sizeInBytes} bytes`
  if (kb < 1024) return `${kb.toFixed(1).replace(/\.0$/, "")}KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1).replace(/\.0$/, "")}MB`
  return `${(mb / 1024).toFixed(1).replace(/\.0$/, "")}GB`
}

export const buildPersistedOutput = (result: PersistedResult) =>
  `${PERSISTED_OUTPUT_TAG}\n` +
  `Output too large (${formatFileSize(result.originalSize)}). Full output saved to: ${result.filepath}\n\n` +
  `Preview (first ${formatFileSize(PREVIEW_SIZE_BYTES)}):\n` +
  result.preview +
  (result.hasMore ? "\n...\n" : "\n") +
  PERSISTED_OUTPUT_CLOSING_TAG

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const config = yield* Effect.serviceOption(Config.Service)
    const directory = path.join(global.data, MANAGED_DIRECTORY)
    const limits = Effect.fn("ToolOutputStore.limits")(function* () {
      if (Option.isNone(config)) return { maxLines: MAX_LINES, maxBytes: MAX_BYTES }
      const entries = yield* config.value.entries().pipe(Effect.catch(() => Effect.succeed([] as Config.Entry[])))
      const configured = Object.assign(
        {},
        ...entries.flatMap((entry) => (entry.type === "document" ? [entry.info.tool_output ?? {}] : [])),
      )
      return { maxLines: configured.max_lines ?? MAX_LINES, maxBytes: configured.max_bytes ?? MAX_BYTES }
    })

    const persist = Effect.fn("ToolOutputStore.persist")(function* (
      input: PersistInput,
      file = path.join(directory, `tool_${randomUUID()}.${input.isJson ? "json" : "txt"}`),
    ) {
      yield* fs.ensureDir(directory).pipe(Effect.mapError((cause) => new StorageError({ operation: "write", cause })))
      yield* fs
        .writeFileString(file, input.content, { flag: "wx" })
        .pipe(Effect.mapError((cause) => new StorageError({ operation: "write", cause })))
      const originalSize = Buffer.byteLength(input.content, "utf8")
      const truncated =
        originalSize <= PREVIEW_SIZE_BYTES
          ? input.content
          : new TextDecoder().decode(
              Buffer.from(input.content.slice(0, PREVIEW_SIZE_BYTES)).subarray(0, PREVIEW_SIZE_BYTES),
              { stream: true },
            )
      const lastNewline = truncated.lastIndexOf("\n")
      const cutPoint = lastNewline > truncated.length * 0.5 ? lastNewline : truncated.length
      return {
        filepath: file,
        originalSize,
        preview: originalSize <= PREVIEW_SIZE_BYTES ? input.content : truncated.slice(0, cutPoint),
        hasMore: originalSize > PREVIEW_SIZE_BYTES,
      }
    })

    const capture = (input: { readonly sessionID: SessionSchema.ID; readonly toolCallID: string }) => {
      const filepath = path.join(directory, `tool_${randomUUID()}.txt`)
      const maxMemory = MAX_BYTES
      let memory: Uint8Array[] = []
      let memoryBytes = 0
      let totalBytes = 0
      let fileHandle: Awaited<ReturnType<typeof open>> | undefined
      let queue: Uint8Array[] = []
      let spilled = false
      let draining: Promise<void> | undefined
      let failure: unknown
      const lifecycle = Semaphore.makeUnsafe(1)
      let finished = false
      let finalized: PersistedResult | undefined

      const writeAll = async () => {
        if (!fileHandle) {
          await mkdir(directory, { recursive: true })
          fileHandle = await open(
            filepath,
            process.platform === "win32"
              ? "wx"
              : constants.O_WRONLY | constants.O_EXCL | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
          )
        }
        while (queue.length > 0) {
          const chunks = queue.splice(0, queue.length)
          await fileHandle.appendFile(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))))
        }
      }

      const drain = async () => {
        try {
          await writeAll()
        } catch (error) {
          failure = error
        } finally {
          draining = undefined
        }
      }

      const append = (chunk: Uint8Array) => {
        if (finished) return
        const copy = new Uint8Array(chunk)
        totalBytes += copy.byteLength
        if (memoryBytes + copy.byteLength <= maxMemory && !spilled) {
          memory.push(copy)
          memoryBytes += copy.byteLength
          return
        }
        if (!spilled) {
          spilled = true
          queue = [...memory, copy]
          memory = []
          memoryBytes = 0
        } else queue.push(copy)
        if (!draining) draining = drain()
        // Waiting here applies pipe backpressure instead of queuing unbounded output in JS.
        return draining.then(() => {
          if (failure) throw new StorageError({ operation: "write", cause: failure })
        })
      }

      const flush = Effect.fn("ToolOutputStore.capture.flush")(function* () {
        const pending = draining
        if (pending) yield* Effect.promise(() => pending)
        if (failure) return yield* Effect.fail(new StorageError({ operation: "write", cause: failure }))
      })

      const spill = Effect.fn("ToolOutputStore.capture.spill")(function* () {
        if (finished) return
        if (!spilled) {
          spilled = true
          queue.push(...memory)
          memory = []
          memoryBytes = 0
          if (!draining) draining = drain()
        }
        yield* flush()
      }, lifecycle.withPermit)

      const finalize = Effect.fn("ToolOutputStore.capture.finalize")(
        function* (result: { readonly persist: boolean }) {
          if (finished) return finalized
          yield* flush()
          if (result.persist && totalBytes === 0) {
            if (fileHandle) {
              yield* Effect.promise(() => fileHandle!.close())
              fileHandle = undefined
            }
            return undefined
          }
          if (!result.persist) {
            if (fileHandle) {
              yield* Effect.promise(() => fileHandle!.close())
              fileHandle = undefined
              yield* Effect.promise(() => unlink(filepath).catch(() => undefined))
            }
            return undefined
          }
          const content = fileHandle
            ? yield* Effect.promise(async () =>
                decodeProcessOutput(Buffer.from(await Bun.file(filepath).slice(0, PREVIEW_SIZE_BYTES).arrayBuffer())),
              )
            : decodeProcessOutput(Buffer.concat(memory.map((chunk) => Buffer.from(chunk))))
          if (!fileHandle) {
            return yield* persist(
              {
                sessionID: input.sessionID,
                toolCallID: input.toolCallID,
                content,
              },
              filepath,
            )
          }
          yield* Effect.promise(() => fileHandle!.close())
          fileHandle = undefined
          const preview = content.slice(0, PREVIEW_SIZE_BYTES)
          const lastNewline = preview.lastIndexOf("\n")
          const cutPoint = lastNewline > PREVIEW_SIZE_BYTES * 0.5 ? lastNewline : PREVIEW_SIZE_BYTES
          return {
            filepath,
            originalSize: totalBytes,
            preview: content.length <= PREVIEW_SIZE_BYTES ? content : content.slice(0, cutPoint),
            hasMore: totalBytes > PREVIEW_SIZE_BYTES,
          }
        },
        (effect) =>
          effect.pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                finalized = result
              }),
            ),
            Effect.ensuring(
              Effect.promise(async () => {
                finished = true
                if (fileHandle) {
                  const handle = fileHandle
                  fileHandle = undefined
                  await handle.close()
                }
              }),
            ),
            lifecycle.withPermit,
          ),
      )

      return { filepath, append, spill, flush, finalize }
    }

    const bound = Effect.fn("ToolOutputStore.bound")(function* (input: BoundInput) {
      const outputLimits = yield* limits()
      const media = input.output.content.filter((item) => item.type === "file")
      const text = input.output.content.filter((item) => item.type === "text")
      const references = input.output.content.filter((item) => item.type === "tool-reference")
      const contextual =
        input.output.content.length === 0
          ? yield* Effect.try({
              try: () => JSON.stringify(input.output.structured, null, 2) ?? String(input.output.structured),
              catch: (cause) => new StorageError({ operation: "encode", cause }),
            })
          : text.map((item) => item.text).join("")
      if (contextual.trim() === "" && media.length === 0 && references.length === 0)
        return {
          output: {
            structured: input.output.structured,
            content: [{ type: "text" as const, text: `(${input.toolName ?? "tool"} completed with no output)` }],
          },
          outputPaths: [],
        }
      if (
        lineCount(contextual) <= outputLimits.maxLines &&
        Buffer.byteLength(contextual, "utf-8") <= outputLimits.maxBytes
      )
        return {
          output: input.output,
          outputPaths: [],
        }

      const persisted = yield* persist({
        sessionID: input.sessionID,
        toolCallID: input.toolCallID,
        content: contextual,
        isJson: input.output.content.length === 0,
      })

      return {
        output: {
          structured: input.output.structured,
          content: [{ type: "text" as const, text: buildPersistedOutput(persisted) }, ...media, ...references],
        },
        outputPaths: [persisted.filepath],
      }
    })

    const cleanup = Effect.fn("ToolOutputStore.cleanup")(function* () {
      const entries = yield* fs.readDirectory(directory).pipe(Effect.catch(() => Effect.succeed([])))
      const cutoff = Date.now() - Duration.toMillis(RETENTION)
      for (const entry of entries) {
        if (!entry.startsWith("tool_")) continue
        const file = path.join(directory, entry)
        const info = yield* fs.stat(file).pipe(Effect.catch(() => Effect.void))
        const modified = info?.mtime.pipe(
          Option.map((date) => date.getTime()),
          Option.getOrElse(() => 0),
        )
        if (modified !== undefined && modified < cutoff) yield* fs.remove(file).pipe(Effect.catch(() => Effect.void))
      }
    })

    const read = (filepath: string) =>
      Effect.tryPromise({
        try: async () => {
          if (
            path.dirname(path.resolve(filepath)) !== path.resolve(directory) ||
            !path.basename(filepath).startsWith("tool_")
          )
            throw new Error("Output file is outside managed tool storage")
          const file = Bun.file(filepath)
          if (!(await file.exists())) return ""
          const content = decodeProcessOutput(Buffer.from(await file.slice(0, MAX_BYTES).arrayBuffer()))
          return file.size > MAX_BYTES ? `${content}\n[Output truncated. Full output: ${filepath}]` : content
        },
        catch: (cause) => new StorageError({ operation: "read", cause }),
      })
    const taskFile = (sessionID: string, taskID: string) => {
      const key = createHash("sha256").update(JSON.stringify([sessionID, taskID])).digest("hex")
      const file = path.join(directory, `tool_${key}.txt`)
      return {
        path: file,
        // A very short job can finish before its launch response is delivered.
        // Preparing the path must never truncate an already committed result.
        prepare: Effect.tryPromise(async () => {
          await mkdir(directory, { recursive: true })
          const handle = await open(file, constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600)
          await handle.close()
        }).pipe(Effect.mapError((cause) => new StorageError({ operation: "write", cause }))),
        complete: (text: string) => Effect.tryPromise(async () => {
          await mkdir(directory, { recursive: true })
          const temp = path.join(directory, `tool_${randomUUID()}.tmp`)
          try {
            await writeFile(temp, text, { flag: "wx", mode: 0o600 })
            await rename(temp, file)
          } finally {
            await unlink(temp).catch(error => { if (error.code !== "ENOENT") throw error })
          }
        }).pipe(Effect.mapError((cause) => new StorageError({ operation: "write", cause }))),
      }
    }
    return Service.of({ limits, persist, capture, read, bound, cleanup, taskFile })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [FSUtil.node, Global.node, Config.node] })

export const nodeWithoutConfig = makeLocationNode({ service: Service, layer, deps: [FSUtil.node, Global.node] })

/** Runs retention scanning once globally rather than once per active Location. */
export const cleanupLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Service
    yield* store.cleanup().pipe(Effect.repeat(Schedule.spaced(Duration.hours(1))), Effect.forkScoped)
  }),
)

export const cleanupNode = makeGlobalNode({
  name: "tool-output-cleanup",
  layer: Layer.merge(layer, cleanupLayer.pipe(Layer.provide(layer))),
  deps: [FSUtil.node, Global.node],
})
