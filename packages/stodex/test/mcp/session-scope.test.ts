import { expect } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionStore } from "@stodex-ai/core/session/store"
import { InstanceState } from "../../src/effect/instance-state"
import { McpSessionScope } from "../../src/mcp/session-scope"
import { Project } from "../../src/project/project"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([SessionStore.node, Project.node])))

it.instance("MCP path aliases reuse the directory's initialized instance state", () =>
  Effect.gen(function* () {
    const instance = yield* TestInstance
    const context = yield* InstanceState.context
    const projects = yield* Project.Service
    let loads = 0
    const state = yield* InstanceState.make(() => Effect.sync(() => ++loads))
    expect(yield* InstanceState.get(state)).toBe(1)
    const scope = yield* McpSessionScope.make(
      {
        directory: AbsolutePath.make(
          process.platform === "win32"
            ? instance.directory.replaceAll("\\", "/")
            : path.join(instance.directory, "child", ".."),
        ),
        project: { id: context.project.id, directory: AbsolutePath.make(context.project.worktree) },
      },
      projects,
    )
    expect(yield* scope.provide(InstanceState.get(state))).toBe(1)
    expect(yield* scope.provide(InstanceState.get(state))).toBe(1)
    expect(loads).toBe(1)
  }),
)
