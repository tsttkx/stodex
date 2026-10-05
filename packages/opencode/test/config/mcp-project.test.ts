import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ConfigMcpProject } from "../../src/config/mcp-project"
import { tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node, CrossSpawnSpawner.node])))

it.live("loads prototype-named project MCP servers and their origins as own entries", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const file = path.join(directory, ".mcp.json")
    yield* Effect.promise(() =>
      Bun.write(
        file,
        '{"mcpServers":{"__proto__":{"command":"proto-server"},"constructor":{"command":"constructor-server"}}}',
      ),
    )
    const result = yield* ConfigMcpProject.load(directory)
    expect(result.errors).toEqual([])
    expect(Object.keys(result.mcp).sort()).toEqual(["__proto__", "constructor"])
    expect(Object.keys(result.origins).sort()).toEqual(["__proto__", "constructor"])
    expect(result.mcp.__proto__).toMatchObject({ type: "local", command: ["proto-server"] })
    expect(result.origins.__proto__).toBe(file)
    expect("type" in result.mcp).toBe(false)
  }),
)
