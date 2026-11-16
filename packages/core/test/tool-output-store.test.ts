import { describe, expect } from "bun:test"
import path from "path"
import { Cause, Effect, Exit, Fiber, Layer, Option } from "effect"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Global } from "@stodex-ai/core/global"
import { Config } from "@stodex-ai/core/config"
import { ConfigToolOutput } from "@stodex-ai/core/config/tool-output"
import { SessionV2 } from "@stodex-ai/core/session"
import { ToolOutputStore } from "@stodex-ai/core/tool-output-store"
import { testEffect } from "./lib/effect"
import { tmpdir } from "./fixture/tmpdir"

const sessionID = SessionV2.ID.make("ses_tool_output_store")

const withStore = <A, E, R>(
  body: (input: { root: string; store: ToolOutputStore.Interface; fs: FSUtil.Interface }) => Effect.Effect<A, E, R>,
  config?: Config.Info,
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => {
      const global = Global.layerWith({ data: tmp.path })
      const configured = config
        ? Layer.succeed(
            Config.Service,
            Config.Service.of({
              entries: () => Effect.succeed([new Config.Document({ type: "document", info: config })]),
            }),
          )
        : Layer.empty

      const store = AppNodeBuilder.build(LayerNode.group([ToolOutputStore.node, FSUtil.node]), [
        [Global.node, global],
        [Config.node, configured],
      ])
      return Effect.gen(function* () {
        return yield* body({ root: tmp.path, store: yield* ToolOutputStore.Service, fs: yield* FSUtil.Service })
      }).pipe(Effect.provide(store))
    },
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )

const it = testEffect(Layer.empty)

describe("ToolOutputStore", () => {
  it.live("publishes background results at the advertised path even if completion precedes prepare", () =>
    withStore(({ store, fs }) => Effect.gen(function* () {
      const first = store.taskFile!(sessionID, "same")
      const other = store.taskFile!("ses_other", "same")
      expect(first.path).not.toBe(other.path)
      yield* first.prepare
      expect(yield* fs.readFileString(first.path)).toBe("")
      yield* Effect.all([first.complete("first result"), other.complete("other result")], { concurrency: 2 })
      yield* first.prepare
      expect(yield* fs.readFileString(store.taskFile!(sessionID, "same").path)).toBe("first result")
      expect(yield* fs.readFileString(other.path)).toBe("other result")
    })),
  )

  it.live("keeps artifacts independent across ambiguous and repeated provider IDs", () =>
    withStore(({ store, fs }) =>
      Effect.gen(function* () {
        const inputs = [
          { sessionID: SessionV2.ID.make("ses_output_a"), toolCallID: "b" },
          { sessionID: SessionV2.ID.make("ses_output"), toolCallID: "a_b" },
          { sessionID: SessionV2.ID.make("ses_output_a"), toolCallID: "b" },
          { sessionID: SessionV2.ID.make("ses_output_a"), toolCallID: "B" },
        ]
        const results = yield* Effect.forEach(inputs, (input, index) =>
          store.persist({ ...input, content: `output-${index}` }),
        )
        expect(new Set(results.map((result) => result.filepath)).size).toBe(inputs.length)
        for (const [index, result] of results.entries()) {
          expect(yield* fs.readFileString(result.filepath)).toBe(`output-${index}`)
          expect(result.preview).toBe(`output-${index}`)
        }
      }),
    ),
  )

  it.live("retains output with long Unicode provider IDs", () =>
    withStore(({ store, fs }) =>
      Effect.gen(function* () {
        const result = yield* store.persist({ sessionID, toolCallID: "call-" + "界".repeat(300), content: "retained" })
        expect(yield* fs.readFileString(result.filepath)).toBe("retained")
      }),
    ),
  )

  it.live("keeps overlapping captures and persisted output independent for the same call ID", () =>
    withStore(({ store, fs }) =>
      Effect.gen(function* () {
        const input = { sessionID, toolCallID: "repeated" }
        const saved = yield* store.persist({ ...input, content: "saved output" })
        const first = store.capture!(input)
        const second = store.capture!(input)
        first.append(new TextEncoder().encode("first stream"))
        second.append(new TextEncoder().encode("second stream"))
        yield* first.spill()
        yield* second.spill()
        const results = yield* Effect.all([first.finalize({ persist: true }), second.finalize({ persist: true })])
        expect(new Set([saved.filepath, first.filepath, second.filepath]).size).toBe(3)
        expect(results.map((result) => result?.filepath)).toEqual([first.filepath, second.filepath])
        expect(yield* fs.readFileString(saved.filepath)).toBe("saved output")
        expect(yield* fs.readFileString(first.filepath)).toBe("first stream")
        expect(yield* fs.readFileString(second.filepath)).toBe("second stream")
        expect(yield* first.finalize({ persist: true })).toEqual(results[0])
      }),
    ),
  )

  it.live("refuses to overwrite a file that already occupies a capture path", () =>
    withStore(({ store, fs }) =>
      Effect.gen(function* () {
        const capture = store.capture!({ sessionID, toolCallID: "occupied" })
        yield* fs.writeWithDirs(capture.filepath, "existing content")
        capture.append(new TextEncoder().encode("new output"))
        const result = yield* capture.spill().pipe(Effect.exit)
        yield* capture.finalize({ persist: false }).pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
        expect(yield* fs.readFileString(capture.filepath)).toBe("existing content")
      }),
    ),
  )

  it.live("measures persisted Unicode output and limits previews in UTF-8 bytes", () =>
    withStore(({ store, fs }) =>
      Effect.gen(function* () {
        const contents = ["界".repeat(2000), "🙂".repeat(1001), "x".repeat(1999) + "🙂tail"]
        for (const [index, content] of contents.entries()) {
          const result = yield* store.persist({ sessionID, toolCallID: `call-unicode-${index}`, content })
          expect(result.originalSize).toBe(Buffer.byteLength(content, "utf8"))
          expect(Buffer.byteLength(result.preview, "utf8")).toBeLessThanOrEqual(ToolOutputStore.PREVIEW_SIZE_BYTES)
          expect(result.preview).not.toContain("\ufffd")
          expect(content.startsWith(result.preview)).toBe(true)
          expect(result.hasMore).toBe(true)
          expect(yield* fs.readFileString(result.filepath)).toBe(content)
        }
      }),
    ),
  )
  it.live("bounds the provider-facing text channel with one managed file", () =>
    withStore(({ store, fs }) =>
      Effect.gen(function* () {
        const first = "HEAD-" + "x".repeat(30_000)
        const second = "y".repeat(30_000) + "-TAIL"
        const result = yield* store.bound({
          sessionID,
          toolCallID: "call-aggregate",
          output: {
            structured: { kind: "report" },
            content: [
              { type: "text", text: first },
              { type: "text", text: second },
            ],
          },
        })
        expect(result.output.structured).toEqual({ kind: "report" })
        expect(result.outputPaths).toHaveLength(1)
        expect(yield* fs.readFileString(result.outputPaths[0])).toBe(first + second)
        if (result.output.content[0]?.type !== "text") throw new Error("expected text preview")
        expect(Buffer.byteLength(result.output.content[0].text)).toBeLessThanOrEqual(ToolOutputStore.MAX_BYTES)
      }),
    ),
  )

  it.live("uses bounded text for oversized structured-only output", () =>
    withStore(({ store, fs }) =>
      Effect.gen(function* () {
        const structured = { text: "x".repeat(ToolOutputStore.MAX_BYTES) }
        const result = yield* store.bound({ sessionID, toolCallID: "call-json", output: { structured, content: [] } })
        expect(result.output.structured).toEqual(structured)
        expect(result.outputPaths).toHaveLength(1)
        expect(JSON.parse(yield* fs.readFileString(result.outputPaths[0]))).toEqual(structured)
        expect(result.output.content).toHaveLength(1)
      }),
    ),
  )

  it.live("preserves native media and structured metadata without applying a settlement media limit", () =>
    withStore(({ store }) =>
      Effect.gen(function* () {
        const data = "a".repeat(6 * 1024 * 1024)
        const result = yield* store.bound({
          sessionID,
          toolCallID: "call-file",
          output: {
            structured: { caption: "pixel" },
            content: [{ type: "file", uri: `data:image/png;base64,${data}`, mime: "image/png", name: "pixel.png" }],
          },
        })
        expect(result.outputPaths).toEqual([])
        expect(result.output.structured).toEqual({ caption: "pixel" })
        expect(result.output.content).toHaveLength(1)
        expect(result.output.content[0]).toEqual({
          type: "file",
          uri: `data:image/png;base64,${data}`,
          mime: "image/png",
          name: "pixel.png",
        })
      }),
    ),
  )

  it.live("preserves structured metadata and native media when bounding text", () =>
    withStore(({ store, fs }) =>
      Effect.gen(function* () {
        const text = "x".repeat(ToolOutputStore.MAX_BYTES + 1)
        const media = {
          type: "file" as const,
          uri: "data:image/png;base64,aGVsbG8=",
          mime: "image/png",
          name: "pixel.png",
        }
        const result = yield* store.bound({
          sessionID,
          toolCallID: "call-text-and-media",
          output: { structured: { caption: "pixel" }, content: [{ type: "text", text }, media] },
        })

        expect(result.output.structured).toEqual({ caption: "pixel" })
        expect(result.output.content[1]).toEqual(media)
        expect(yield* fs.readFileString(result.outputPaths[0])).toBe(text)
      }),
    ),
  )

  it.live("does not double-count structured data duplicated in projected text", () =>
    withStore(({ store }) =>
      Effect.gen(function* () {
        const text = "x".repeat(30_000)
        const output = { structured: { output: text }, content: [{ type: "text" as const, text }] }
        expect(yield* store.bound({ sessionID, toolCallID: "call-duplicated", output })).toEqual({
          output,
          outputPaths: [],
        })
      }),
    ),
  )

  it.live("fails oversized settlement when complete retention cannot be written", () =>
    withStore(({ root, store, fs }) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(path.join(root, "tool-output"), "not a directory")
        const exit = yield* store
          .bound({
            sessionID,
            toolCallID: "call-lossy",
            output: { structured: {}, content: [{ type: "text", text: "x".repeat(ToolOutputStore.MAX_BYTES + 1) }] },
          })
          .pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit))
          expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))?._tag).toBe("ToolOutputStore.StorageError")
      }),
    ),
  )

  it.live("does not encode ignored structured metadata when projected content exists", () =>
    withStore(({ store }) =>
      Effect.gen(function* () {
        const output = { structured: { value: 1n }, content: [{ type: "text" as const, text: "readable text" }] }
        expect(yield* store.bound({ sessionID, toolCallID: "call-unencodable", output })).toEqual({
          output,
          outputPaths: [],
        })
      }),
    ),
  )

  it.live("preserves interruption while retaining complete output", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() => tmpdir())
      const blockedFilesystem = Layer.effect(
        FSUtil.Service,
        Effect.gen(function* () {
          const fs = yield* FSUtil.Service
          return FSUtil.Service.of({
            ...fs,
            ensureDir: () => Effect.void,
            writeFileString: () => Effect.never,
          })
        }),
      ).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))
      const store = AppNodeBuilder.build(ToolOutputStore.nodeWithoutConfig, [
        [Global.node, Global.layerWith({ data: root.path })],
        [FSUtil.node, blockedFilesystem],
      ])
      const exit = yield* Effect.gen(function* () {
        const service = yield* ToolOutputStore.Service
        const fiber = yield* service
          .bound({
            sessionID,
            toolCallID: "call-interrupted",
            output: { structured: {}, content: [{ type: "text", text: "x".repeat(ToolOutputStore.MAX_BYTES + 1) }] },
          })
          .pipe(Effect.forkChild)
        yield* Fiber.interrupt(fiber)
        return yield* Fiber.await(fiber)
      }).pipe(Effect.provide(store))
      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true)
      yield* Effect.promise(() => root[Symbol.asyncDispose]())
    }),
  )

  it.live("honors configured limits", () =>
    withStore(
      ({ store }) =>
        Effect.gen(function* () {
          expect(yield* store.limits()).toEqual({ maxLines: 2, maxBytes: 1_000 })
          const result = yield* store.bound({
            sessionID,
            toolCallID: "call-config",
            output: { structured: {}, content: [{ type: "text", text: "one\ntwo\nthree" }] },
          })
          expect(result.outputPaths).toHaveLength(1)
        }),
      new Config.Info({ tool_output: new ConfigToolOutput.Info({ max_lines: 2, max_bytes: 1_000 }) }),
    ),
  )

  it.live("captures producer overflow to the managed output path", () =>
    withStore(({ store, fs }) =>
      Effect.gen(function* () {
        const capture = store.capture?.({ sessionID, toolCallID: "call-stream" })
        if (!capture) throw new Error("stream capture is not available")
        const first = new TextEncoder().encode("head\n" + "x".repeat(ToolOutputStore.MAX_BYTES))
        const second = new TextEncoder().encode("\ntail")
        capture.append(first)
        capture.append(second)
        const result = yield* capture.finalize({ persist: true })
        if (!result) throw new Error("expected persisted capture")
        expect(yield* fs.readFileString(result.filepath)).toBe(
          "head\n" + "x".repeat(ToolOutputStore.MAX_BYTES) + "\ntail",
        )
        expect(result.hasMore).toBe(true)
      }),
    ),
  )

  it.live("cleans expired managed files and preserves unrelated files", () =>
    withStore(({ root, store, fs }) =>
      Effect.gen(function* () {
        const old = path.join(root, "tool-output", "tool_old")
        const recent = path.join(root, "tool-output", "tool_recent")
        const unrelated = path.join(root, "tool-output", "keep.txt")
        yield* fs.ensureDir(path.join(root, "tool-output"))
        yield* fs.writeFileString(old, "old")
        yield* fs.writeFileString(recent, "recent")
        yield* fs.writeFileString(unrelated, "keep")
        const expired = new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000)
        yield* fs.utimes(old, expired, expired)
        yield* store.cleanup()
        expect(yield* fs.exists(old)).toBe(false)
        expect(yield* fs.exists(recent)).toBe(true)
        expect(yield* fs.exists(unrelated)).toBe(true)
      }),
    ),
  )

  it.live("keeps finalization idempotent when background promotion arrives after completion", () =>
    withStore(({ store, fs }) =>
      Effect.gen(function* () {
        const capture = store.capture!({ sessionID, toolCallID: "call-late-promotion" })
        capture.append(new TextEncoder().encode("already completed"))
        const result = yield* capture.finalize({ persist: true })
        yield* capture.spill()
        expect(yield* capture.finalize({ persist: true })).toEqual(result)
        expect(yield* fs.readFileString(capture.filepath)).toBe("already completed")
        const foreground = store.capture!({ sessionID, toolCallID: "call-late-foreground" })
        foreground.append(new TextEncoder().encode("short output"))
        yield* foreground.finalize({ persist: false })
        yield* foreground.spill()
        expect(yield* fs.exists(foreground.filepath)).toBe(false)
      }),
    ),
  )
})
