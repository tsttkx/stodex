import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import type { ToolPermissionContext } from "../src-ccb/Tool"
import { selectCompactTools, selectToolsByName } from "../src-ccb/utils/toolSelection"
import { buildToolIndex, clearToolIndexCache, getToolIndex } from "../src-ccb/services/searchExtraTools/toolIndex"
import { extractQueryFromMessages } from "../src-ccb/services/searchExtraTools/queryText"
import "../src-claude/stodex/runtime"

function permissions(): ToolPermissionContext {
  return {
    mode: "default",
    additionalWorkingDirectories: new Map(),
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    isBypassPermissionsModeAvailable: false,
  }
}

test("named selection preserves registered objects and requested order without adding missing tools", () => {
  const bash = Object.freeze({ name: "Bash", fixture: "registered-bash" })
  const read = Object.freeze({ name: "Read", fixture: "registered-read" })
  const registered = Object.freeze([read, bash])
  const selected = selectToolsByName(registered, ["Bash", "Missing", "Read"])
  expect(selected).toEqual([bash, read])
  expect(selected[0]).toBe(bash)
  expect(selected[1]).toBe(read)
  expect(registered).toEqual([read, bash])
})

test("compact uses only registered Read, SearchExtraTools and MCP objects in the original priority order", () => {
  const read = Object.freeze({ name: "Read", fixture: "registered-read" })
  const search = Object.freeze({ name: "SearchExtraTools", fixture: "registered-search" })
  const mcp = Object.freeze({ name: "mcp__fixture__lookup", isMcp: true, fixture: "registered-mcp" })
  const duplicate = Object.freeze({ ...mcp, fixture: "duplicate-mcp" })
  const registered = Object.freeze([mcp, { name: "Bash" }, search, read, duplicate])
  expect(selectCompactTools(registered, false)).toEqual([read])
  const selected = selectCompactTools(registered, true)
  expect(selected).toEqual([read, search, mcp])
  expect(selected[0]).toBe(read)
  expect(selected[1]).toBe(search)
  expect(selected[2]).toBe(mcp)
  expect(selectCompactTools([mcp], false)).toEqual([])
  expect(selectCompactTools([mcp], true)).toEqual([mcp])
  expect(selectCompactTools([], true)).toEqual([])
})

test("actual simple registry keeps Bash Read Edit order, identity and blanket deny filtering", async () => {
  const registry = await import("../src-ccb/tools")
  const previous = process.env.CLAUDE_CODE_SIMPLE
  process.env.CLAUDE_CODE_SIMPLE = "1"
  try {
    const registered = registry.getAllBaseTools()
    const selected = registry.getTools(permissions())
    expect(selected.map((tool) => tool.name)).toEqual(["Bash", "Read", "Edit"])
    selected.forEach((tool) => expect(tool).toBe(registered.find((candidate) => candidate.name === tool.name)))
    const denied = permissions()
    denied.alwaysDenyRules = { session: ["Read", "Bash(git *)"] }
    expect(registry.getTools(denied).map((tool) => tool.name)).toEqual(["Bash", "Edit"])
    expect(selectCompactTools(registry.getTools(denied), false)).toEqual([])
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_SIMPLE
    else process.env.CLAUDE_CODE_SIMPLE = previous
  }
})

test("ordinary registry remains populated and retains its deny and enabled-tool filtering", async () => {
  const registry = await import("../src-ccb/tools")
  const previous = process.env.CLAUDE_CODE_SIMPLE
  delete process.env.CLAUDE_CODE_SIMPLE
  try {
    const selected = registry.getTools(permissions())
    expect(selected.length).toBeGreaterThan(3)
    expect(selected.map((tool) => tool.name)).toContain("Read")
    expect(selected.every((tool) => tool.isEnabled())).toBe(true)
    const denied = permissions()
    denied.alwaysDenyRules = { session: ["Read"] }
    expect(registry.getTools(denied).map((tool) => tool.name)).toEqual(
      selected.filter((tool) => tool.name !== "Read").map((tool) => tool.name),
    )
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_SIMPLE
    else process.env.CLAUDE_CODE_SIMPLE = previous
  }
})

test("tool indexing passes its exact registered array to real prompt callbacks and tolerates prompt failures", async () => {
  type FixtureTool = {
    name: string
    inputJSONSchema?: object
    prompt(options: { tools: readonly FixtureTool[] }): Promise<string>
  }
  const schema = { type: "object", properties: { query: { type: "string" } } }
  const registered: readonly FixtureTool[] = Object.freeze([
    {
      name: "mcp__fixture__lookup",
      inputJSONSchema: schema,
      async prompt(options) {
        expect(options.tools).toBe(registered)
        return "Find fixture documents by query"
      },
    },
    {
      name: "mcp__fixture__broken",
      async prompt() {
        throw new Error("Fixture prompt unavailable")
      },
    },
    {
      name: "Read",
      async prompt() {
        throw new Error("Core tool should not be indexed")
      },
    },
  ])
  const index = await buildToolIndex(registered)
  expect(index.map((entry) => entry.name)).toEqual(["mcp__fixture__lookup", "mcp__fixture__broken"])
  expect(index[0]?.description).toBe("Find fixture documents by query")
  expect(index[0]?.inputSchema).toBe(schema)
  expect(index[1]?.description).toBe("")
})

test("mirror registry tools remain indexable through the actual prefetch consumer", async () => {
  const registry = await import("../src-ccb/tools")
  const prefetch = await import("../src-ccb/services/searchExtraTools/prefetch")
  const tools = registry.getAllBaseTools().filter((tool) => ["SendMessage", "TeamDelete"].includes(tool.name))
  clearToolIndexCache()
  prefetch.clearSearchExtraToolsPrefetchResults()
  try {
    const index = await getToolIndex(tools)
    expect(index.map((entry) => entry.name).sort()).toEqual(["SendMessage", "TeamDelete"])
    expect(index.every((entry) => entry.description.length > 0)).toBe(true)
    const attachments = await prefetch.startSearchExtraToolsPrefetch(tools, [
      {
        type: "user",
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "send a message to teammate" },
      },
    ])
    expect(attachments.map((attachment) => attachment.type)).toEqual(["tool_discovery"])
    expect(prefetch.getSearchExtraToolsPrefetchSnapshot().map((tool) => tool.name)).toContain("SendMessage")
    expect(await prefetch.getTurnZeroSearchExtraToolsPrefetch("send message", tools)).toBeNull()
  } finally {
    clearToolIndexCache()
    prefetch.clearSearchExtraToolsPrefetchResults()
  }
})

test("query extraction finds the latest real user text past tool results and malformed or empty messages", () => {
  const messages = [
    { type: "user", content: "legacy text" },
    { type: "user", message: { content: [{ type: "text", text: "latest user request" }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "assistant summary" }] } },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", content: [{ type: "text", text: "tool output" }], text: "wrong field" }],
      },
    },
    {
      type: "user",
      message: {
        content: [
          null,
          12,
          { type: "image", text: "image metadata" },
          { type: "text", text: 4 },
          { type: "text", text: " " },
        ],
      },
    },
    { type: "user", message: { content: "  " } },
    { type: "user", message: { content: {} } },
    null,
  ]
  expect(extractQueryFromMessages(null, messages)).toBe("latest user request")
  expect(extractQueryFromMessages("explicit input", messages)).toBe("explicit input latest user request")
  expect(
    extractQueryFromMessages(null, [
      { type: "user", message: { content: "nested text" }, content: "stale flattened text" },
    ]),
  ).toBe("nested text")
})

test("query extraction preserves legacy content, first text block and the existing 500 character limit", () => {
  expect(extractQueryFromMessages(null, [{ type: "user", content: "legacy string" }])).toBe("legacy string")
  expect(
    extractQueryFromMessages(null, [
      { type: "user", content: [{ text: "legacy block" }, { type: "text", text: "later block" }] },
    ]),
  ).toBe("legacy block")
  expect(extractQueryFromMessages(null, [{ type: "user", message: { content: "x".repeat(600) } }])).toBe(
    "x".repeat(500),
  )
  expect(extractQueryFromMessages(null, [])).toBe("")
  expect(
    extractQueryFromMessages(null, [{ type: "assistant", message: { content: "summary" } }, { type: "user" }, false]),
  ).toBe("")
  expect(extractQueryFromMessages("input only", [])).toBe("input only")
})
