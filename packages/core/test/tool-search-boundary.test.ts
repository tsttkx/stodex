import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Location } from "../src/location"
import { PermissionV2 } from "../src/permission"
import { AbsolutePath } from "../src/schema"
import { SessionSchema } from "../src/session/schema"
import { ToolOutputStore } from "../src/tool-output-store"
import { GlobTool } from "../src/tool/glob"
import { GrepTool } from "../src/tool/grep"
import { ToolRegistry } from "../src/tool/registry"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool, toolIdentity } from "./lib/tool"

for (const name of ["glob", "grep"]) {
  test.each(["relative-escape", "linked-escape", "absolute-denied", "absolute-approved", "internal-prefix", "missing"])(
    `${name} enforces real filesystem search boundaries: %s`,
    async (scenario) => {
      await using directory = await tmpdir()
      const active = path.join(directory.path, "active")
      const outside = path.join(directory.path, "outside")
      const inside = path.join(active, "..inside")
      await fs.mkdir(inside, { recursive: true })
      await fs.mkdir(outside)
      await Bun.write(path.join(outside, "outside.txt"), "needle outside")
      await Bun.write(path.join(inside, "inside.txt"), "needle inside")
      if (scenario === "linked-escape")
        await fs.symlink(outside, path.join(active, "linked"), process.platform === "win32" ? "junction" : "dir")
      const requests: PermissionV2.AssertInput[] = []
      const layer = AppNodeBuilder.build(LayerNode.group([ToolRegistry.node, GlobTool.node, GrepTool.node]), [
        [Location.node, Location.boundNode({ directory: AbsolutePath.make(active) })],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
        [
          PermissionV2.node,
          Layer.mock(PermissionV2.Service, {
            assert: (request) =>
              Effect.sync(() => requests.push(request)).pipe(
                Effect.andThen(
                  request.action === "external_directory" && scenario !== "absolute-approved"
                    ? Effect.fail(new PermissionV2.BlockedError({ rules: [] }))
                    : Effect.void,
                ),
              ),
          }),
        ],
      ])
      const target =
        scenario === "relative-escape"
          ? "../outside"
          : scenario === "linked-escape"
            ? "linked"
            : scenario === "internal-prefix"
              ? "..inside"
              : scenario === "missing"
                ? "missing-dir"
                : outside
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const registry = yield* ToolRegistry.Service
          return yield* settleTool(registry, {
            ...toolIdentity,
            sessionID: SessionSchema.ID.make("ses_search_boundary"),
            call: {
              type: "tool-call",
              id: `search-${name}`,
              name,
              input: { pattern: name === "glob" ? "*.txt" : "needle", path: target },
            },
          })
        }).pipe(Effect.provide(layer)),
      )
      if (scenario === "absolute-approved" || scenario === "internal-prefix") {
        expect(result.result.type).toBe("text")
        expect(result.output?.structured).toHaveLength(1)
        expect(requests.map((request) => request.action)).toEqual(
          scenario === "absolute-approved" ? ["external_directory", name] : [name],
        )
        return
      }
      expect(result.result.type).toBe("error")
      expect(result.result).not.toMatchObject({ value: expect.stringContaining("needle outside") })
      if (scenario === "absolute-denied") {
        expect(requests.map((request) => request.action)).toEqual(["external_directory"])
        expect(result.output?.structured).toMatchObject({ kind: "permission_denied", source: "policy" })
      }
    },
    30_000,
  )
}
