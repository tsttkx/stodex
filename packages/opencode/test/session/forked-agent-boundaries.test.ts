import { describe, expect, test } from "bun:test"
import { LLMEvent } from "@opencode-ai/llm"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ForkedAgent } from "@/session/forked-agent"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, SessionID } from "@/session/schema"

function params(stream: ForkedAgent.ToolUseContext["stream"]): ForkedAgent.ForkedAgentParams {
  const model: ForkedAgent.ToolUseContext["model"] = {
    id: ModelV2.ID.make("fork-boundary"),
    providerID: ProviderV2.ID.make("test"),
    api: { id: "fork-boundary", url: "https://unused.invalid", npm: "@ai-sdk/openai" },
    name: "Fork boundary",
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: false,
      toolcall: true,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 1, output: 2, cache: { read: 0.25, write: 1.25 } },
    limit: { context: 100_000, output: 10_000 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2026-01-01",
  }
  const sessionID = SessionID.make("ses_fork_boundaries")
  const context: ForkedAgent.ToolUseContext = {
    session: {
      id: sessionID,
      projectID: ProjectV2.ID.make("fork-project"),
      slug: "fork-boundary",
      directory: process.cwd(),
      title: "Fork boundary",
      version: "test",
      time: { created: 1, updated: 1 },
    },
    user: {
      id: MessageID.make("msg_fork_parent"),
      sessionID,
      role: "user",
      time: { created: 1 },
      agent: "general",
      model: { modelID: model.id, providerID: model.providerID },
    },
    agent: { name: "general", mode: "subagent", options: {}, permission: [] },
    model,
    tools: {},
    abortController: new AbortController(),
    toModelMessages: (messages) => Promise.resolve(MessageV2.toModelMessages(messages, model)),
    resolveTools: async () => ({}),
    stream,
  }
  const cacheSafeParams = ForkedAgent.createCacheSafeParams({
    system: ["Keep the request prefix"],
    toolUseContext: context,
    forkContextMessages: [],
  })
  return {
    cacheSafeParams,
    promptMessages: [ForkedAgent.createUserMessage({ content: "Update memory", cacheSafeParams })],
    canUseTool: async () => ({ behavior: "deny", message: "No tools in this fixture" }),
    querySource: "boundary-test",
    forkLabel: "boundary-test",
    skipTranscript: true,
  }
}

function turn(tool: boolean) {
  return [
    ...(tool
      ? [
          LLMEvent.toolCall({ id: "call-memory", name: "edit", input: { filePath: "memory.md" } }),
          LLMEvent.toolResult({ id: "call-memory", name: "edit", result: { type: "text", value: "updated" } }),
        ]
      : [
          LLMEvent.textStart({ id: "text" }),
          LLMEvent.textDelta({ id: "text", text: "done" }),
          LLMEvent.textEnd({ id: "text" }),
        ]),
    LLMEvent.stepFinish({
      index: 0,
      reason: tool ? "tool-calls" : "stop",
      usage: {
        inputTokens: 100,
        outputTokens: 30,
        reasoningTokens: 10,
        cacheReadInputTokens: 20,
        cacheWriteInputTokens: 10,
      },
    }),
    LLMEvent.finish({ reason: tool ? "tool-calls" : "stop" }),
  ]
}

describe("forked agent request boundaries", () => {
  test("accumulates usage across provider turns and preserves the parent request prefix", async () => {
    const requests: Parameters<ForkedAgent.ToolUseContext["stream"]>[0][] = []
    const input = params(async (request) => {
      requests.push(request)
      return turn(requests.length === 1)
    })
    const original = structuredClone(input.promptMessages)
    const result = await ForkedAgent.runForkedAgent(input)
    expect(requests).toHaveLength(2)
    expect(result.messages).toHaveLength(2)
    expect(result.totalUsage.tokens).toEqual({
      input: 140,
      output: 40,
      reasoning: 20,
      cache: { read: 40, write: 20 },
    })
    expect(result.totalUsage.cost).toBeCloseTo(0.000295, 10)
    expect(requests[0].system).toBe(input.cacheSafeParams.system)
    expect(requests[1].model).toBe(input.cacheSafeParams.toolUseContext.model)
    expect(requests[1].messages.slice(0, requests[0].messages.length)).toEqual(requests[0].messages)
    expect(requests[1].messages.some((message) => message.role === "tool")).toBe(true)
    expect(input.promptMessages).toEqual(original)
    expect(input.cacheSafeParams.forkContextMessages).toEqual([])
  })

  test("honors an explicit turn allowance even if every response calls a tool", async () => {
    const requests: Parameters<ForkedAgent.ToolUseContext["stream"]>[0][] = []
    const input = params(async (request) => {
      requests.push(request)
      if (requests.length > 3) throw new Error("Exceeded the explicit turn allowance")
      return turn(true)
    })
    const result = await ForkedAgent.runForkedAgent({ ...input, maxTurns: 3 })
    expect(requests).toHaveLength(3)
    expect(result.messages).toHaveLength(3)
    expect(result.totalUsage.tokens.input).toBe(210)
  })

  test("a pre-aborted parent prevents the first request", async () => {
    const requests: unknown[] = []
    const input = params(async (request) => {
      requests.push(request)
      return turn(false)
    })
    input.cacheSafeParams.toolUseContext.abortController.abort("parent cancelled")
    const result = await ForkedAgent.runForkedAgent(input).catch((error: unknown) => error)
    expect(result).toMatchObject({ name: "AbortError" })
    expect(requests).toHaveLength(0)
  })

  test("parent cancellation reaches an active request and prevents its continuation", async () => {
    const requests: AbortSignal[] = []
    const input = params(async (request) => {
      if (!request.abort) throw new Error("Forked request must carry its cancellation signal")
      requests.push(request.abort)
      input.cacheSafeParams.toolUseContext.abortController.abort("parent cancelled")
      expect(request.abort.aborted).toBe(true)
      expect(request.abort.reason).toBe("parent cancelled")
      return turn(true)
    })
    const result = await ForkedAgent.runForkedAgent(input).catch((error: unknown) => error)
    expect(result).toMatchObject({ name: "AbortError" })
    expect(requests).toHaveLength(1)
  })

  test("an explicit background controller remains independent and owns its cancellation", async () => {
    const controller = new AbortController()
    const input = params(async (request) => {
      if (!request.abort) throw new Error("Background request must carry its cancellation signal")
      expect(request.abort).toBe(controller.signal)
      input.cacheSafeParams.toolUseContext.abortController.abort("foreground cancelled")
      expect(request.abort.aborted).toBe(false)
      controller.abort("background cancelled")
      return turn(true)
    })
    const result = await ForkedAgent.runForkedAgent({ ...input, overrides: { abortController: controller } }).catch(
      (error: unknown) => error,
    )
    expect(result).toMatchObject({ name: "AbortError" })
    expect(controller.signal.reason).toBe("background cancelled")
    expect(input.cacheSafeParams.toolUseContext.abortController.signal.reason).toBe("foreground cancelled")
  })

  test("child mutable session state and cancellation do not change the parent", () => {
    const input = params(async () => turn(false))
    const parent = input.cacheSafeParams.toolUseContext
    const child = ForkedAgent.createSubagentContext(parent)
    child.session.title = "child title"
    child.user.time.created = 2
    child.abortController.abort("child cancelled")
    expect(parent.session.title).toBe("Fork boundary")
    expect(parent.user.time.created).toBe(1)
    expect(parent.abortController.signal.aborted).toBe(false)
    expect(child.tools).toBe(parent.tools)
    expect(child.model).toBe(parent.model)
  })
})
