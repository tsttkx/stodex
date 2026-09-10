import path from "node:path"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Location } from "@opencode-ai/core/location"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { GlobTool } from "@opencode-ai/core/tool/glob"
import { GrepTool } from "@opencode-ai/core/tool/grep"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { ToolOutputStore } from "@opencode-ai/core/tool-output-store"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { settleTool, toolIdentity } from "./lib/tool"

const it = testEffect(Layer.empty)

it.live("caps real search results and only reports truncation when more results exist", () =>
  Effect.acquireUseRelease(
    Effect.promise(() => tmpdir()),
    (tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Promise.all(
            Array.from({ length: 101 }, (_, index) =>
              Bun.write(path.join(tmp.path, `${index}.txt`), "match\n".repeat(index === 0 ? 251 : 1)),
            ),
          ),
        )
        const layer = AppNodeBuilder.build(
          LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, GlobTool.node, GrepTool.node]),
          [
            [Location.node, Location.boundNode({ directory: AbsolutePath.make(tmp.path) })],
            [PermissionV2.node, Layer.mock(PermissionV2.Service, { assert: () => Effect.void })],
            [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
          ],
        )
        yield* Effect.gen(function* () {
          const registry = yield* ToolRegistry.Service
          for (const [name, input, expected, truncated] of [
            ["glob", { pattern: "*.txt" }, 100, true],
            ["grep", { pattern: "match", path: "0.txt" }, 250, true],
            ["glob", { pattern: "*.txt", limit: 101 }, 101, false],
            ["grep", { pattern: "match", path: "0.txt", limit: 251 }, 251, false],
          ] as const) {
            const settled = yield* settleTool(registry, {
              ...toolIdentity,
              sessionID: SessionV2.ID.make("ses_search_limits"),
              call: { type: "tool-call", id: `search-${name}-${expected}`, name, input },
            })
            expect(settled.result.type).not.toBe("error")
            expect(settled.output?.structured).toHaveLength(expected)
            const text =
              settled.output?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n") ?? ""
            expect(text.includes("Results are truncated")).toBe(truncated)
          }
        }).pipe(Effect.provide(layer))
      }),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ),
)
