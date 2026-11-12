import { expect } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { MCP } from "../../src/mcp"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(MCP.node))

it.instance("desktop control starts disabled and changes the available tools for the project", () =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    const name = "computer-control"
    if (!["darwin", "win32"].includes(process.platform)) {
      expect((yield* mcp.status())[name]).toBeUndefined()
      return
    }
    expect((yield* mcp.status())[name]?.status).toBe("disabled")
    yield* mcp.setEnabled(name, true)
    expect((yield* mcp.status())[name]?.status).toBe("connected")
    expect(Object.values(yield* mcp.tools()).filter((tool) => tool.server === name)).toHaveLength(5)
    yield* mcp.setEnabled(name, false)
    expect((yield* mcp.status())[name]?.status).toBe("disabled")
    expect(Object.values(yield* mcp.tools()).filter((tool) => tool.server === name)).toHaveLength(0)
  }),
)
