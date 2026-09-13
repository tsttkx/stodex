import { expect, test } from "bun:test"
import type { EventSessionNextStepEnded } from "@opencode-ai/sdk/v2"
import { claudeRunResult, createRunUsage } from "../../../src/cli/run-result"

const sessionID = "ses_accounting"
function ended(
  id: string,
  overrides: Partial<EventSessionNextStepEnded["properties"]> = {},
): EventSessionNextStepEnded {
  return {
    id: `event_ended_${id}`,
    type: "session.next.step.ended",
    properties: {
      sessionID,
      timestamp: 200,
      assistantMessageID: id,
      finish: "stop",
      cost: 0.125,
      usageKnown: true,
      costKnown: true,
      tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 5, write: 3 } },
      ...overrides,
    },
  }
}
function started(usage: ReturnType<typeof createRunUsage>, id: string, model = "model-a") {
  usage.observe({
    id: `event_started_${id}`,
    type: "session.next.step.started",
    properties: {
      sessionID,
      timestamp: 100,
      assistantMessageID: id,
      agent: "build",
      model: { id: model, providerID: "test" },
    },
  })
}

test("result aggregates real turns, cache and reasoning once across legacy mirrors and event replay", () => {
  const usage = createRunUsage(sessionID)
  started(usage, "one")
  usage.observe(ended("one"))
  usage.observe(ended("one"))
  usage.observe({
    id: "event_legacy",
    type: "message.part.updated",
    properties: {
      sessionID,
      time: 200,
      part: {
        id: "part_one",
        messageID: "one",
        sessionID,
        type: "step-finish",
        reason: "stop",
        cost: 999,
        tokens: { input: 999, output: 999, reasoning: 999, cache: { read: 999, write: 999 } },
      },
    },
  })
  usage.observe(ended("foreign", { sessionID: "ses_other" }))
  started(usage, "two", "model-b")
  usage.observe(ended("two", { cost: 0.25 }))
  const result = claudeRunResult({
    sessionID,
    text: "done",
    turns: usage.turns(),
    durationMs: 8700,
    accounting: usage.summary(),
  })
  expect(result).toMatchObject({
    duration_ms: 8700,
    num_turns: 2,
    usage: { input_tokens: 20, output_tokens: 12, cache_read_input_tokens: 10, cache_creation_input_tokens: 6 },
    modelUsage: {
      "model-a": {
        inputTokens: 10,
        outputTokens: 6,
        cacheReadInputTokens: 5,
        cacheCreationInputTokens: 3,
        costUSD: 0.125,
      },
      "model-b": {
        inputTokens: 10,
        outputTokens: 6,
        cacheReadInputTokens: 5,
        cacheCreationInputTokens: 3,
        costUSD: 0.25,
      },
    },
  })
  expect(result).not.toHaveProperty("duration_api_ms")
  expect(result).not.toHaveProperty("total_cost_usd")
  expect(result).not.toHaveProperty("usage.server_tool_use")
  expect(result).not.toHaveProperty("modelUsage.model-a.contextWindow")
})

test("unknown totals are omitted, while explicitly reported zero and zero price remain", () => {
  const usage = createRunUsage(sessionID)
  expect(usage.summary()).toEqual({})
  started(usage, "one")
  usage.observe(ended("one", { cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }))
  expect(usage.summary()).toMatchObject({
    modelUsage: { "model-a": { costUSD: 0 } },
    usage: { input_tokens: 0, output_tokens: 0 },
  })
  usage.observe(ended("one", { usageKnown: false }))
  expect(usage.summary()).toEqual({})
  usage.observe(ended("one", { usageKnown: undefined }))
  expect(usage.summary()).toEqual({})
  usage.observe(ended("one", { costKnown: false }))
  expect(usage.summary()).toHaveProperty("usage.input_tokens", 10)
  expect(usage.summary()).not.toHaveProperty("total_cost_usd")
  expect(usage.summary()).not.toHaveProperty("modelUsage.model-a.costUSD")
})

test("unsettled or failed turns never present a partial sum as the invocation total", () => {
  const usage = createRunUsage(sessionID)
  started(usage, "one")
  usage.observe(ended("one"))
  started(usage, "two", "model-b")
  usage.observe({
    id: "event_failed",
    type: "session.next.step.failed",
    properties: {
      sessionID,
      timestamp: 300,
      assistantMessageID: "two",
      error: { type: "unknown", message: "failed" },
    },
  })
  expect(usage.summary()).not.toHaveProperty("usage")
  expect(usage.summary()).not.toHaveProperty("total_cost_usd")
  expect(usage.summary()).toHaveProperty("modelUsage.model-a.costUSD", 0.125)
  expect(usage.summary()).not.toHaveProperty("modelUsage.model-b")
  expect(usage.turns()).toBe(1)
  const result = claudeRunResult({
    sessionID,
    text: "",
    turns: 1,
    durationMs: 4200,
    error: "failed",
    accounting: usage.summary(true),
  })
  expect(result).toMatchObject({
    subtype: "error_during_execution",
    is_error: true,
    errors: ["failed"],
    duration_ms: 4200,
  })
  expect(result).not.toHaveProperty("total_cost_usd")
  expect(result).not.toHaveProperty("duration_api_ms")
})

test("malformed counters and costs cannot become valid result totals", () => {
  for (const value of [-1, Infinity, NaN]) {
    const usage = createRunUsage(sessionID)
    started(usage, "one")
    usage.observe(ended("one", { tokens: { input: value, output: 4, reasoning: 2, cache: { read: 5, write: 3 } } }))
    expect(usage.summary()).toEqual({})
    usage.observe(ended("one", { cost: value }))
    expect(usage.summary()).toHaveProperty("usage.input_tokens", 10)
    expect(usage.summary()).not.toHaveProperty("total_cost_usd")
    expect(usage.summary()).not.toHaveProperty("modelUsage.model-a.costUSD")
  }
})

test("formatter never exposes unverified invocation totals or treats an incomplete stream as complete", () => {
  const usage = createRunUsage(sessionID)
  started(usage, "one")
  usage.observe(ended("one"))
  expect(usage.summary(true)).not.toHaveProperty("usage")
  expect(usage.summary(true)).toHaveProperty("modelUsage.model-a.costUSD", 0.125)
  const accounting = { ...usage.summary(), total_cost_usd: 999, duration_api_ms: 100 }
  const result = claudeRunResult({ sessionID, text: "done", turns: usage.turns(), durationMs: 8700, accounting })
  expect(result).not.toHaveProperty("total_cost_usd")
  expect(result).not.toHaveProperty("duration_api_ms")
  expect(result).toHaveProperty("modelUsage.model-a.costUSD", 0.125)
})
