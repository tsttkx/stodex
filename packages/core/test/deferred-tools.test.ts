import { afterEach, describe, expect, test } from "bun:test"
import { Message, Model, ToolDefinition } from "@opencode-ai/llm"
import * as AnthropicMessages from "@opencode-ai/llm/protocols/anthropic-messages"
import * as OpenAIChat from "@opencode-ai/llm/protocols/openai-chat"
import { DeferredTools } from "@opencode-ai/core/session/runner/deferred-tools"

const original = {
  ENABLE_TOOL_SEARCH: process.env.ENABLE_TOOL_SEARCH,
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS,
  USER_TYPE: process.env.USER_TYPE,
}

afterEach(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const anthropic = (id = "claude-sonnet-4-5", context = 1_000) =>
  Model.make({
    id,
    provider: "anthropic",
    route: AnthropicMessages.route.with({ limits: { context } }),
  })

const proxy = Model.make({
  id: "claude-sonnet-4-5",
  provider: "anthropic",
  route: AnthropicMessages.route.with({
    endpoint: { baseURL: "https://proxy.example/v1/" },
    limits: { context: 1_000 },
  }),
})

const openai = Model.make({ id: "gpt-5", provider: "openai", route: OpenAIChat.route })
const tool = (name: string, deferLoading = false, description = `${name} description`) =>
  new ToolDefinition({
    name,
    description,
    inputSchema: { type: "object", properties: {} },
    deferLoading: deferLoading || undefined,
  })

const tools = [tool("Read"), tool("ToolSearch"), tool("DeferredA", true), tool("DeferredB", true)]
const discovered = Message.tool({
  id: "call-search",
  name: "ToolSearch",
  resultType: "content",
  result: [{ type: "tool-reference", name: "DeferredA" }],
})

describe("DeferredTools", () => {
  describe("mode selection", () => {
    test("defaults to tst and implements the source environment table", () => {
      delete process.env.ENABLE_TOOL_SEARCH
      delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
      expect(DeferredTools.mode()).toBe("tst")
      process.env.ENABLE_TOOL_SEARCH = "auto"
      expect(DeferredTools.mode()).toBe("tst-auto")
      process.env.ENABLE_TOOL_SEARCH = "auto:0"
      expect(DeferredTools.mode()).toBe("tst")
      process.env.ENABLE_TOOL_SEARCH = "auto:100"
      expect(DeferredTools.mode()).toBe("standard")
      process.env.ENABLE_TOOL_SEARCH = "false"
      expect(DeferredTools.mode()).toBe("standard")
      process.env.ENABLE_TOOL_SEARCH = "true"
      process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = "true"
      expect(DeferredTools.mode()).toBe("standard")
    })
  })

  test("disables unsupported models and protocols", () => {
    process.env.ENABLE_TOOL_SEARCH = "true"
    expect(DeferredTools.enabled(anthropic("claude-haiku-4-5"), tools)).toBe(false)
    expect(DeferredTools.enabled(openai, tools)).toBe(false)
  })

  test("disables third-party Anthropic endpoints by default but honors an explicit override", () => {
    delete process.env.ENABLE_TOOL_SEARCH
    expect(DeferredTools.enabled(proxy, tools)).toBe(false)
    process.env.ENABLE_TOOL_SEARCH = "true"
    expect(DeferredTools.enabled(proxy, tools)).toBe(true)
  })

  test("uses the source auto percentage and character fallback threshold", () => {
    process.env.ENABLE_TOOL_SEARCH = "auto:10"
    expect(DeferredTools.enabled(anthropic("claude-sonnet-4-5", 100), tools)).toBe(true)
    expect(
      DeferredTools.enabled(anthropic("claude-sonnet-4-5", 100_000), [
        tool("ToolSearch"),
        tool("Deferred", true, "short"),
      ]),
    ).toBe(false)
  })

  test("includes only discovered deferred tools while keeping defer_loading", () => {
    process.env.ENABLE_TOOL_SEARCH = "true"
    const prepared = DeferredTools.prepare({ model: anthropic(), tools, messages: [discovered] })

    expect(prepared.enabled).toBe(true)
    expect(prepared.tools.map((item) => [item.name, item.deferLoading])).toEqual([
      ["Read", undefined],
      ["ToolSearch", undefined],
      ["DeferredA", true],
    ])
    expect(DeferredTools.extractDiscoveredToolNames(prepared.messages)).toEqual(new Set(["DeferredA"]))
  })

  test("carries discoveries from compaction metadata", () => {
    const boundary = Message.system("summary")
    const message = Message.make({ ...boundary, metadata: { deferredTools: { discovered: ["DeferredB"] } } })

    expect(DeferredTools.extractDiscoveredToolNames([message])).toEqual(new Set(["DeferredB"]))
  })

  test("inlines all tools and strips stale references when tool search is disabled", () => {
    process.env.ENABLE_TOOL_SEARCH = "false"
    const mixed = Message.tool({
      id: "call-mixed",
      name: "ToolSearch",
      resultType: "content",
      result: [
        { type: "tool-reference", name: "DeferredA" },
        { type: "text", text: "keep" },
      ],
    })
    const prepared = DeferredTools.prepare({ model: anthropic(), tools, messages: [discovered, mixed] })

    expect(prepared.enabled).toBe(false)
    expect(prepared.tools.map((item) => [item.name, item.deferLoading])).toEqual([
      ["Read", undefined],
      ["DeferredA", undefined],
      ["DeferredB", undefined],
    ])
    expect(prepared.messages[0]?.content[0]).toMatchObject({
      result: {
        type: "content",
        value: [{ type: "text", text: DeferredTools.TOOL_REFERENCES_REMOVED }],
      },
    })
    expect(prepared.messages[1]?.content[0]).toMatchObject({
      result: { type: "content", value: [{ type: "text", text: "keep" }] },
    })
  })

  test("reconstructs added and removed deferred-tool deltas", () => {
    const prior = Message.make({
      role: "user",
      content: "delta",
      metadata: {
        deferredToolsDelta: { addedNames: ["DeferredA", "Disconnected"], removedNames: ["DeferredA"] },
      },
    })

    expect(DeferredTools.delta(tools, [prior])).toEqual({
      addedNames: ["DeferredA", "DeferredB"],
      removedNames: ["Disconnected"],
    })
  })

  test("announces the full deferred pool ephemerally and merges the beta header", () => {
    process.env.ENABLE_TOOL_SEARCH = "true"
    const prepared = DeferredTools.prepare({ model: anthropic(), tools, messages: [] })

    expect(prepared.messages[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "<available-deferred-tools>\nDeferredA\nDeferredB\n</available-deferred-tools>" }],
      metadata: { deferredToolsAnnouncement: true },
    })
    expect(DeferredTools.betaHeader(anthropic())).toBe(DeferredTools.TOOL_SEARCH_BETA_HEADER)
  })
})
