import { expect, test } from "bun:test"
import { analyzeContext } from "../src/session/context-analysis"

function input(): Parameters<typeof analyzeContext>[0] {
  return {
    messages: [
      {
        info: {
          id: "msg-fixture",
          sessionID: "session-fixture",
          role: "assistant",
          parentID: "msg-user-fixture",
          providerID: "deepseek",
          modelID: "deepseek-flash",
          mode: "general",
          agent: "general",
          path: { cwd: "/fixture", root: "/fixture" },
          cost: 0,
          tokens: { input: 14_797, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 2 },
        },
        parts: [],
      },
    ],
    request: {
      model: { providerID: "deepseek", modelID: "deepseek-flash", context: 65_536, output: 4096 },
      system: ["Synthetic system instructions"],
      messages: [{ role: "user", content: [{ type: "text", text: "Synthetic previous request" }] }],
      tools: [],
      availableTools: [],
    },
    model: { id: "deepseek-flash", limit: { context: 1_048_576, output: 393_216 } },
    modelName: "Current DeepSeek",
    modelID: "deepseek-flash",
    agents: [],
    memoryFiles: [],
    skills: [],
    tools: [],
  }
}

test("same-model catalog refresh replaces the old request window without changing measured usage", async () => {
  const data = await analyzeContext(input())
  expect(data.rawMaxTokens).toBe(1_048_576)
  expect(data.maxTokens).toBe(1_048_576)
  expect(data.totalTokens).toBe(14_797)
  expect(data.percentage).toBe(1)
  expect(data.autoCompactThreshold).toBe(891_290)
})

test("a selected model supplies context limits while the previous request remains token evidence", async () => {
  const fixture = input()
  const previous = structuredClone(fixture.request)
  const historical = await analyzeContext({ ...fixture, model: undefined })
  const current = await analyzeContext({
    ...fixture,
    model: {
      id: "another-model",
      limit: { context: 200_000, input: 180_000, output: 16_000 },
      autoCompactTokens: 160_000,
    },
    modelName: "Selected model",
    modelID: "another-model",
  })
  expect(current.rawMaxTokens).toBe(200_000)
  expect(current.autoCompactThreshold).toBe(160_000)
  expect(current.model).toBe("Selected model")
  expect(current.modelID).toBe("another-model")
  expect(current.messageBreakdown).toEqual(historical.messageBreakdown)
  expect(current.totalTokens).toBe(historical.totalTokens)
  expect(current.apiUsage).toEqual(historical.apiUsage)
  expect(current.previousUsageModel).toBe("deepseek/deepseek-flash")
  expect(fixture.request).toEqual(previous)
})

test("a request snapshot supplies all limits when the current model is unavailable", async () => {
  const fixture = input()
  const data = await analyzeContext({
    ...fixture,
    model: undefined,
    request: {
      ...fixture.request!,
      model: { ...fixture.request!.model, input: 60_000, autoCompactTokens: 50_000 },
    },
  })
  expect(data.rawMaxTokens).toBe(65_536)
  expect(data.percentage).toBe(23)
  expect(data.autoCompactThreshold).toBe(50_000)
})

test("unset current input and compaction limits do not inherit stale snapshot overrides", async () => {
  const fixture = input()
  const data = await analyzeContext({
    ...fixture,
    model: { id: "deepseek-flash", limit: { context: 200_000 } },
    request: {
      ...fixture.request!,
      model: { ...fixture.request!.model, input: 32_000, autoCompactTokens: 12_000 },
    },
  })
  expect(data.autoCompactThreshold).toBe(170_000)
})

test("current input limits and explicit compaction thresholds retain their existing precedence", async () => {
  const fixture = input()
  const limited = await analyzeContext({
    ...fixture,
    model: { id: "deepseek-flash", limit: { context: 200_000, input: 120_000 } },
  })
  expect(limited.autoCompactThreshold).toBe(120_000)
  const configured = await analyzeContext({
    ...fixture,
    model: { id: "deepseek-flash", limit: { context: 200_000 }, autoCompactTokens: 160_000 },
    compaction: { auto: true, reserved: 60_000 },
  })
  expect(configured.autoCompactThreshold).toBe(160_000)
  expect(configured.categories.find((category) => category.name === "Autocompact buffer")?.tokens).toBe(40_000)
})

test("an explicitly unknown current window does not become the previous model's known window", async () => {
  const data = await analyzeContext({ ...input(), model: { id: "unknown-model", limit: { context: 0 } } })
  expect(data.rawMaxTokens).toBe(0)
  expect(data.autoCompactThreshold).toBeUndefined()
})

test("post-compaction metadata-only analysis also uses current model limits", async () => {
  const fixture = input()
  const data = await analyzeContext({ ...fixture, requestMetadataOnly: true })
  expect(data.rawMaxTokens).toBe(1_048_576)
  expect(data.autoCompactThreshold).toBe(891_290)
  expect(data.messageBreakdown?.userMessageTokens).toBe(0)
})

test("the latest durable compaction explains the trigger and reports estimated retained input until the next measured response", async () => {
  const fixture = input()
  const decision = { trigger: "threshold", source: "provider-count", previousInput: 175785, projectedInput: 232000, threshold: 231200 } as const
  const boundary = {
    ...fixture.messages[0]!, contextSummary: "Verified summary",
    contextTokenEstimate: { before: 232000, after: 21000, decision },
  }
  const compacted = await analyzeContext({ ...fixture, messages: [...fixture.messages, boundary] })
  expect(compacted.lastCompaction).toEqual(decision)
  expect(compacted.totalTokens).toBe(21000)
  expect(compacted.apiUsage).toBeNull()
  const continued = await analyzeContext({ ...fixture, messages: [boundary, ...fixture.messages] })
  expect(continued.totalTokens).toBe(14797)
  expect(continued.lastCompaction).toEqual(decision)
  const historical = await analyzeContext({ ...fixture, messages: [boundary, { ...boundary, contextTokenEstimate: undefined }] })
  expect(historical.lastCompaction).toBeUndefined()
})
