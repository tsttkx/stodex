import { afterEach, describe, expect, test } from "bun:test"
import { LLM, Model, SystemPart, ToolDefinition } from "@opencode-ai/llm"
import * as OpenAIChat from "@opencode-ai/llm/protocols/openai-chat"
import { PromptCacheBreak } from "../src/session/runner/prompt-cache-break"

const model = Model.make({ id: "claude-sonnet-4-5", provider: "anthropic", route: OpenAIChat.route })
const tool = (description: string, deferLoading?: boolean) =>
  new ToolDefinition({
    name: "read",
    description,
    inputSchema: { type: "object", properties: {} },
    deferLoading,
  })
const request = (input?: { system?: string; description?: string; deferLoading?: boolean }) =>
  LLM.request({
    model,
    querySource: "repl_main_thread",
    system: [SystemPart.make(input?.system ?? "system")],
    messages: [],
    tools: [tool(input?.description ?? "Read a file", input?.deferLoading)],
  })

afterEach(() => PromptCacheBreak.reset())

describe("PromptCacheBreak", () => {
  test("explains a confirmed cache break using the changed prompt state", async () => {
    PromptCacheBreak.record({ request: request(), querySource: "repl_main_thread", trackingID: "session" })
    expect(
      await PromptCacheBreak.check({
        querySource: "repl_main_thread",
        trackingID: "session",
        cacheReadTokens: 10_000,
        cacheCreationTokens: 1_000,
      }),
    ).toBeUndefined()

    PromptCacheBreak.record({
      request: request({ system: "system changed" }),
      querySource: "repl_main_thread",
      trackingID: "session",
    })
    const detected = await PromptCacheBreak.check({
      querySource: "repl_main_thread",
      trackingID: "session",
      cacheReadTokens: 5_000,
      cacheCreationTokens: 6_000,
    })

    expect(detected?.reason).toContain("system prompt changed")
    expect(detected?.summary).toContain("cache read: 10000 → 5000")
  })

  test("does not report small cache-read variation", async () => {
    PromptCacheBreak.record({ request: request(), querySource: "repl_main_thread", trackingID: "session" })
    await PromptCacheBreak.check({
      querySource: "repl_main_thread",
      trackingID: "session",
      cacheReadTokens: 10_000,
      cacheCreationTokens: 0,
    })
    PromptCacheBreak.record({ request: request(), querySource: "repl_main_thread", trackingID: "session" })

    expect(
      await PromptCacheBreak.check({
        querySource: "repl_main_thread",
        trackingID: "session",
        cacheReadTokens: 9_700,
        cacheCreationTokens: 0,
      }),
    ).toBeUndefined()
  })

  test("excludes deferred tool schemas from the effective cache prefix", async () => {
    PromptCacheBreak.record({
      request: request({ description: "first", deferLoading: true }),
      querySource: "repl_main_thread",
      trackingID: "session",
    })
    await PromptCacheBreak.check({
      querySource: "repl_main_thread",
      trackingID: "session",
      cacheReadTokens: 10_000,
      cacheCreationTokens: 0,
    })
    PromptCacheBreak.record({
      request: request({ description: "changed", deferLoading: true }),
      querySource: "repl_main_thread",
      trackingID: "session",
    })
    const detected = await PromptCacheBreak.check({
      querySource: "repl_main_thread",
      trackingID: "session",
      cacheReadTokens: 5_000,
      cacheCreationTokens: 0,
      lastAssistantTime: Date.now(),
    })

    expect(detected?.reason).toBe("likely server-side (prompt unchanged, <5min gap)")
  })

  test("resets the comparison baseline after compaction", async () => {
    PromptCacheBreak.record({ request: request(), querySource: "repl_main_thread", trackingID: "session" })
    await PromptCacheBreak.check({
      querySource: "repl_main_thread",
      trackingID: "session",
      cacheReadTokens: 10_000,
      cacheCreationTokens: 0,
    })
    PromptCacheBreak.notifyCompaction("repl_main_thread", "session")
    PromptCacheBreak.record({ request: request(), querySource: "repl_main_thread", trackingID: "session" })

    expect(
      await PromptCacheBreak.check({
        querySource: "repl_main_thread",
        trackingID: "session",
        cacheReadTokens: 1_000,
        cacheCreationTokens: 0,
      }),
    ).toBeUndefined()
  })
})
