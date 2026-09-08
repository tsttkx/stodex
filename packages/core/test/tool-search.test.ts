import { describe, expect } from "bun:test"
import { Effect, Schema } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV2 } from "@opencode-ai/core/session"
import { Tool } from "@opencode-ai/core/tool/tool"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { ToolSearchTool } from "@opencode-ai/core/tool/tool-search"
import { ToolOutputStore } from "@opencode-ai/core/tool-output-store"
import { testEffect } from "./lib/effect"
import { settleTool, toolIdentity } from "./lib/tool"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, ToolSearchTool.node]), [
    [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
  ]),
)

const sessionID = SessionV2.ID.make("ses_tool_search_test")
const make = (description: string, options: { isMcp?: boolean; shouldDefer?: boolean; searchHint?: string }) =>
  Tool.make({
    description,
    ...options,
    input: Schema.Struct({}),
    output: Schema.Struct({}),
    execute: () => Effect.succeed({}),
  })

const setup = Effect.gen(function* () {
  const registry = yield* ToolRegistry.Service
  yield* registry.register({
    mcp__slack__send_message: make("Send a message to a Slack channel", {
      isMcp: true,
      searchHint: "slack messaging communication",
    }),
    mcp__github__create_issue: make("Create an issue in a GitHub repository", {
      isMcp: true,
      searchHint: "github issue tracker",
    }),
    NotebookRead: make("Read cells from a Jupyter notebook", {
      shouldDefer: true,
      searchHint: "notebook jupyter cells",
    }),
    Edit: make("Edit a file", {}),
  })
  return registry
})

const search = (registry: ToolRegistry.Interface, query: string, maxResults?: number) =>
  settleTool(registry, {
    sessionID,
    ...toolIdentity,
    call: {
      type: "tool-call",
      id: `call-${query}`,
      name: ToolSearchTool.name,
      input: maxResults === undefined ? { query } : { query, max_results: maxResults },
    },
  })

describe("ToolSearchTool", () => {
  it.effect("directly selects one or multiple tools by case-insensitive exact name", () =>
    Effect.gen(function* () {
      const registry = yield* setup

      expect((yield* search(registry, "select:notebookread")).result).toEqual({
        type: "content",
        value: [{ type: "tool-reference", name: "NotebookRead" }],
      })
      expect((yield* search(registry, "select:Edit,NotebookRead,missing,Edit")).result).toEqual({
        type: "content",
        value: [
          { type: "tool-reference", name: "Edit" },
          { type: "tool-reference", name: "NotebookRead" },
        ],
      })
    }),
  )

  it.effect("uses exact-name and MCP-prefix fast paths", () =>
    Effect.gen(function* () {
      const registry = yield* setup

      expect((yield* search(registry, "Edit")).result).toEqual({
        type: "content",
        value: [{ type: "tool-reference", name: "Edit" }],
      })
      expect((yield* search(registry, "mcp__slack")).result).toEqual({
        type: "content",
        value: [{ type: "tool-reference", name: "mcp__slack__send_message" }],
      })
    }),
  )

  it.effect("ranks names, search hints, and descriptions using the source weights", () =>
    Effect.gen(function* () {
      const registry = yield* setup
      const settlement = yield* search(registry, "notebook jupyter")

      expect(settlement.result).toEqual({
        type: "content",
        value: [{ type: "tool-reference", name: "NotebookRead" }],
      })
      expect(settlement.output?.structured).toEqual({
        matches: ["NotebookRead"],
        query: "notebook jupyter",
        total_deferred_tools: 3,
      })
    }),
  )

  it.effect("requires every +term and respects max_results", () =>
    Effect.gen(function* () {
      const registry = yield* setup

      expect((yield* search(registry, "+slack send")).result).toEqual({
        type: "content",
        value: [{ type: "tool-reference", name: "mcp__slack__send_message" }],
      })
      expect((yield* search(registry, "create issue message", 1)).output?.structured).toMatchObject({
        matches: ["mcp__github__create_issue"],
      })
    }),
  )

  it.effect("returns the fixed no-match text", () =>
    Effect.gen(function* () {
      const registry = yield* setup

      expect((yield* search(registry, "+linear deploy")).result).toEqual({
        type: "text",
        value: "No matching deferred tools found",
      })
    }),
  )
})
