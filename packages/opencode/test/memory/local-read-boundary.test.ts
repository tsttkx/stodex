import { expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Effect } from "effect"
import { Agent } from "@/agent/agent"
import { LocalMemory } from "@/memory/local"
import { Permission } from "@/permission"
import { Session } from "@/session/session"
import { MessageID } from "@/session/schema"
import { LocalMemoryRecall } from "@/tool/local-memory-recall"
import { Truncate } from "@/tool/truncate"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Agent.node,
      Session.node,
      SessionProjector.node,
      Permission.node,
      Truncate.node,
      FSUtil.node,
      CrossSpawnSpawner.node,
    ]),
  ),
)

const prepare = Effect.gen(function* () {
  const directory = (yield* TestInstance).directory
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const prior = process.env.STODEX_REMOTE_MEMORY_DIR
      process.env.STODEX_REMOTE_MEMORY_DIR = directory
      return prior
    }),
    (prior) =>
      Effect.sync(() => {
        if (prior === undefined) delete process.env.STODEX_REMOTE_MEMORY_DIR
        else process.env.STODEX_REMOTE_MEMORY_DIR = prior
        LocalMemoryRecall.resetFetchBudgetForTest()
      }),
  )
  LocalMemory.setEntry("a&b", "entry", "stored <content> & data")
  const definition = yield* LocalMemoryRecall.LocalMemoryRecallTool
  return yield* definition.init()
})

for (const preview of [true, false]) {
  it.instance(
    `bounded memory preview=${preview} does not expose a partial UTF-8 codepoint after stripping controls`,
    () =>
      Effect.gen(function* () {
        const tool = yield* prepare
        const cap = preview ? LocalMemoryRecall.PREVIEW_CAP_BYTES : LocalMemoryRecall.FETCH_CAP_BYTES
        LocalMemory.setEntry("a&b", "entry", "\x00".repeat(20) + "a".repeat(cap - 5) + "中tail")
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          permission: [{ permission: LocalMemoryRecall.ID, pattern: "fetch:a&b/entry", action: "allow" }],
        })
        const result = yield* tool.execute(
          { action: "fetch", store: "a&b", key: "entry", preview_only: preview },
          {
            sessionID: session.id,
            messageID: MessageID.ascending(),
            callID: "memory",
            agent: "build",
            abort: AbortSignal.any([]),
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        expect(result.metadata.value).not.toContain("\uFFFD")
        expect(result.metadata.truncated).toBe(true)
      }),
  )
}

it.instance("memory lists omit markdown-named directories without consuming the entry limit", () =>
  Effect.gen(function* () {
    const tool = yield* prepare
    const fs = yield* FSUtil.Service
    const directory = (yield* TestInstance).directory
    LocalMemory.setEntry("listing", "real", "content")
    yield* fs.ensureDir(directory + "/local-memory/listing/a.md")
    const sessions = yield* Session.Service
    const session = yield* sessions.create()
    const result = yield* tool.execute(
      { action: "list_entries", store: "listing" },
      {
        sessionID: session.id,
        messageID: MessageID.ascending(),
        callID: "memory",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      },
    )
    expect(result.metadata.entries).toEqual(["real"])
    expect(LocalMemory.listEntries("listing")).toEqual(["real"])
    expect(LocalMemory.listEntriesBounded("listing", 1)).toEqual({ entries: ["real"], truncated: false })
  }),
)

for (const input of [
  { text: "é", bytes: 1, value: "", truncated: true },
  { text: "中", bytes: 2, value: "", truncated: true },
  { text: "😀", bytes: 3, value: "", truncated: true },
  { text: "中", bytes: 3, value: "中", truncated: false },
  { text: "\uFEFFnote", bytes: 3, value: "\uFEFF", truncated: true },
  { text: "\uFEFFnote", bytes: 7, value: "\uFEFFnote", truncated: false },
]) {
  it.instance(`bounded UTF-8 memory preserves complete text for ${JSON.stringify(input)}`, () =>
    Effect.gen(function* () {
      yield* prepare
      LocalMemory.setEntry("a&b", "entry", input.text)
      expect(LocalMemory.getEntryBounded("a&b", "entry", input.bytes)).toEqual({
        value: input.value,
        truncated: input.truncated,
      })
    }),
  )
}

it.instance("untruncated memory retains replacement behavior for malformed bytes on disk", () =>
  Effect.gen(function* () {
    yield* prepare
    const fs = yield* FSUtil.Service
    const directory = (yield* TestInstance).directory
    yield* fs.writeFile(directory + "/local-memory/a&b/entry.md", new Uint8Array([0x61, 0xe4, 0xb8]))
    expect(LocalMemory.getEntryBounded("a&b", "entry", 100)).toEqual({ value: "a\uFFFD", truncated: false })
  }),
)
