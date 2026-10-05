import { describe, expect } from "bun:test"
import path from "node:path"
import { Effect, Exit, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Agent } from "../../src/agent/agent"
import { Git } from "../../src/git"
import { Truncate } from "../../src/tool/truncate"
import { GlobTool } from "../../src/tool/glob"
import { GrepTool } from "../../src/tool/grep"
import { Tool } from "../../src/tool/tool"
import { SessionID, MessageID } from "../../src/session/schema"
import { provideInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(
      LayerNode.group([CrossSpawnSpawner.node, FSUtil.node, Ripgrep.node, Truncate.node, Agent.node, Git.node]),
    ),
    testInstanceStoreLayer,
  ),
)

describe("native search prerequisites", () => {
  it.live(
    "searches Unicode paths, distinguishes no matches and enforces permissions",
    () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped({})
        const file = path.join(directory, "source space", "中文.txt")
        yield* Effect.promise(() => Bun.write(file, "alpha 123\nbeta 456\n"))
        yield* Effect.promise(() => Bun.write(path.join(directory, "other.md"), "alpha 999\n"))
        yield* Effect.gen(function* () {
          const globInfo = yield* GlobTool
          const grepInfo = yield* GrepTool
          const glob = yield* globInfo.init()
          const grep = yield* grepInfo.init()
          const requests: Array<Parameters<Tool.Context["ask"]>[0]> = []
          const ctx: Tool.Context = {
            sessionID: SessionID.make("ses_native_search"),
            messageID: MessageID.make("msg_native_search"),
            agent: "build",
            abort: AbortSignal.any([]),
            messages: [],
            metadata: () => Effect.void,
            ask: (request) =>
              Effect.sync(() => {
                requests.push(request)
              }),
          }
          const files = yield* glob.execute({ pattern: "**/*.txt", path: directory }, ctx)
          expect(files.metadata.count).toBe(1)
          expect(files.output.replaceAll("\\", "/")).toContain("source space/中文.txt")
          const missing = yield* glob.execute({ pattern: "**/*.missing", path: directory }, ctx)
          expect(missing.metadata.count).toBe(0)
          const matches = yield* grep.execute({ pattern: "alpha [0-9]+", path: directory, include: "*.txt" }, ctx)
          expect(matches.metadata.matches).toBe(1)
          expect(matches.output).toContain("Line 1: alpha 123")
          expect(matches.output).not.toContain("999")
          const absent = yield* grep.execute({ pattern: "absent-pattern", path: directory }, ctx)
          expect(absent.metadata.matches).toBe(0)
          expect(requests.map((request) => request.permission)).toEqual(["glob", "glob", "grep", "grep"])
          const denied: Tool.Context = { ...ctx, ask: () => Effect.die(new Error("search denied")) }
          expect(Exit.isFailure(yield* glob.execute({ pattern: "**/*" }, denied).pipe(Effect.exit))).toBe(true)
          expect(Exit.isFailure(yield* grep.execute({ pattern: "alpha" }, denied).pipe(Effect.exit))).toBe(true)
          expect(Exit.isFailure(yield* grep.execute({ pattern: "[", path: directory }, ctx).pipe(Effect.exit))).toBe(
            true,
          )
        }).pipe(provideInstance(directory))
      }),
    60_000,
  )
})
