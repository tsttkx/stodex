import { describe, expect } from "bun:test"
import { DateTime, Effect, Layer } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { Config } from "@opencode-ai/core/config"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { NestedMemory } from "@opencode-ai/core/session/runner/nested-memory"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { tmpdir } from "./fixture/tmpdir"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(FSUtil.node))

const claudeContext = (directory: string) => ({
  config: Config.Service.of({ entries: () => Effect.succeed([]) }),
  global: Global.make({ home: path.join(directory, ".home") }),
  location: location(
    { directory: AbsolutePath.make(directory) },
    { projectDirectory: AbsolutePath.make(directory) },
  ),
})

const assistant = (
  id: string,
  reads: ReadonlyArray<{
    readonly id: string
    readonly path: string
    readonly status?: "completed" | "error"
    readonly directory?: boolean
  }>,
) =>
  SessionMessage.Assistant.make({
    id: SessionMessage.ID.make(id),
    type: "assistant",
    agent: "build",
    model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
    content: reads.map((read) =>
      SessionMessage.AssistantTool.make({
        type: "tool",
        id: read.id,
        name: "read",
        state:
          read.status === "error"
            ? {
                status: "error",
                input: { path: read.path },
                content: [],
                structured: {},
                error: { type: "unknown", message: "denied" },
              }
            : {
                status: "completed",
                input: { path: read.path },
                content: [],
                structured: read.directory ? { entries: [], truncated: false } : { type: "text-page" },
              },
        time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
      }),
    ),
    time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
  })

const synthetic = (id: string, metadata: Readonly<Record<string, unknown>>) =>
  SessionMessage.Synthetic.make({
    id: SessionMessage.ID.make(id),
    sessionID: SessionSchema.ID.make("ses_nested_memory"),
    type: "synthetic",
    text: "",
    metadata,
    time: { created: DateTime.makeUnsafe(2) },
  })

describe("SessionRunner nested memory", () => {
  it.live("loads nested STODEX instructions from parent to child and excludes the current-directory baseline", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          const parent = path.join(tmp.path, "src")
          const child = path.join(parent, "feature")
          const target = path.join(child, "index.ts")
          yield* Effect.promise(async () => {
            await fs.mkdir(child, { recursive: true })
            await Promise.all([
              fs.writeFile(path.join(tmp.path, "STODEX.md"), "root instructions"),
              fs.writeFile(path.join(parent, "STODEX.md"), "parent instructions"),
              fs.writeFile(path.join(parent, "STODEX.local.md"), "parent local instructions"),
              fs.writeFile(path.join(child, "STODEX.md"), "child instructions"),
              fs.writeFile(target, "export {}"),
            ])
          })

          const prepared = yield* NestedMemory.prepare({
            messages: [assistant("msg_nested_read", [{ id: "call-nested-read", path: target }])],
            root: tmp.path,
            fs: filesystem,
            ...claudeContext(tmp.path),
          })

          expect(prepared).toEqual({
            processedTriggerIDs: ["call-nested-read"],
            attachments: [
              {
                path: path.join(parent, "STODEX.md"),
                content: "parent instructions",
                triggerPath: target,
              },
              {
                path: path.join(parent, "STODEX.local.md"),
                content: "parent local instructions",
                triggerPath: target,
              },
              {
                path: path.join(child, "STODEX.md"),
                content: "child instructions",
                triggerPath: target,
              },
            ],
          })
        }),
      ),
    ),
  )

  it.live("deduplicates loaded instructions and marks empty, failed, and directory trigger batches correctly", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          const directory = path.join(tmp.path, "src")
          const target = path.join(directory, "index.ts")
          const instruction = path.join(directory, "STODEX.md")
          yield* Effect.promise(async () => {
            await fs.mkdir(directory, { recursive: true })
            await fs.writeFile(instruction, "nested")
            await fs.writeFile(target, "export {}")
          })
          const loaded = synthetic("msg_nested_loaded", {
            modelVisible: true,
            nestedMemory: { path: instruction, triggerPath: target },
          })
          const processed = synthetic("msg_nested_processed", {
            modelVisible: false,
            nestedMemory: { processedTriggerIDs: ["call-first"] },
          })

          expect(
            yield* NestedMemory.prepare({
              messages: [
                assistant("msg_first", [{ id: "call-first", path: target }]),
                loaded,
                processed,
                assistant("msg_second", [
                  { id: "call-second", path: target },
                  { id: "call-directory", path: directory, directory: true },
                  { id: "call-denied", path: target, status: "error" },
                ]),
              ],
              root: tmp.path,
              fs: filesystem,
              ...claudeContext(tmp.path),
            }),
          ).toEqual({ attachments: [], processedTriggerIDs: ["call-second"] })
        }),
      ),
    ),
  )

  it.live("reprocesses restored files after compaction removes the old nested-memory dedup state", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          const directory = path.join(tmp.path, "src")
          const target = path.join(directory, "index.ts")
          const instruction = path.join(directory, "STODEX.md")
          yield* Effect.promise(async () => {
            await fs.mkdir(directory, { recursive: true })
            await fs.writeFile(instruction, "nested after compact")
            await fs.writeFile(target, "export {}")
          })

          const prepared = yield* NestedMemory.prepare({
            messages: [
              synthetic("msg_compact_file", {
                modelVisible: true,
                compactionAttachment: {
                  type: "file",
                  filename: target,
                  result: { type: "text", value: "export {}" },
                },
              }),
            ],
            root: tmp.path,
            fs: filesystem,
            ...claudeContext(tmp.path),
          })

          expect(prepared).toEqual({
            processedTriggerIDs: ["msg_compact_file"],
            attachments: [{ path: instruction, content: "nested after compact", triggerPath: target }],
          })
        }),
      ),
    ),
  )

  it.live("injects nested Claude instructions once and preserves their durable dedup metadata", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          const directory = path.join(tmp.path, "src", "feature")
          const target = path.join(directory, "index.ts")
          const instruction = path.join(directory, "CLAUDE.md")
          const conditional = path.join(tmp.path, ".stodex", "rules", "typescript.md")
          yield* Effect.promise(async () => {
            await Promise.all([
              fs.mkdir(directory, { recursive: true }),
              fs.mkdir(path.dirname(conditional), { recursive: true }),
            ])
            await Promise.all([
              fs.writeFile(target, "export {}"),
              fs.writeFile(instruction, "nested Claude"),
              fs.writeFile(conditional, "---\npaths: src/**/*.ts\n---\nTypeScript rule"),
            ])
          })

          const first = yield* NestedMemory.prepare({
            messages: [assistant("msg_claude_first", [{ id: "call-claude-first", path: target }])],
            root: tmp.path,
            fs: filesystem,
            ...claudeContext(tmp.path),
          })
          expect(first).toEqual({
            processedTriggerIDs: ["call-claude-first"],
            attachments: [
              { path: instruction, content: "nested Claude", triggerPath: target },
              { path: conditional, content: "TypeScript rule", triggerPath: target },
            ],
          })
          if (!first) return yield* Effect.die("Expected nested Claude instructions")
          expect(NestedMemory.message(first.attachments[0])).toBe(
            `<system-reminder>\nContents of ${instruction}:\n\nnested Claude\n</system-reminder>`,
          )

          const second = yield* NestedMemory.prepare({
            messages: [
              assistant("msg_claude_first", [{ id: "call-claude-first", path: target }]),
              ...first.attachments.map((attachment, index) =>
                synthetic(`msg_claude_loaded_${index}`, NestedMemory.attachmentMetadata(attachment)),
              ),
              synthetic("msg_claude_processed", NestedMemory.processedMetadata(first.processedTriggerIDs)),
              assistant("msg_claude_second", [{ id: "call-claude-second", path: target }]),
            ],
            root: tmp.path,
            fs: filesystem,
            ...claudeContext(tmp.path),
          })
          expect(second).toEqual({ attachments: [], processedTriggerIDs: ["call-claude-second"] })
        }),
      ),
    ),
  )
})
