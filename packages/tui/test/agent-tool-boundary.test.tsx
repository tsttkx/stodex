import { expect, test } from "bun:test"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import { randomUUID } from "node:crypto"
import { PassThrough } from "node:stream"
import React from "react"
import stripAnsi from "strip-ansi"
import { AgentTool, outputSchema } from "../src-claude/tools/AgentTool/AgentTool"
import {
  finalizeAgentTool,
  getAgentNotificationUsage,
  isShellProgressMessage,
} from "../src-claude/tools/AgentTool/agentToolUtils"
import { agentToolResultSchema } from "../src-claude/tools/AgentTool/result"
import { renderToolResultMessage } from "../src-claude/tools/AgentTool/UI"
import {
  createProgressTracker,
  getProgressUpdate,
  updateProgressFromMessage,
} from "../src-claude/tasks/LocalAgentTask/LocalAgentTask"
import type { AssistantMessage, ProgressMessage } from "../src-claude/types/message"
import { SYNTHETIC_MODEL } from "../src-claude/utils/uiMessages"

function assistant(
  usage?: AssistantMessage["message"]["usage"],
  content?: AssistantMessage["message"]["content"],
): AssistantMessage {
  return {
    type: "assistant",
    uuid: randomUUID(),
    message: {
      id: "provider-response",
      model: "test-model",
      usage,
      content: content ?? [{ type: "text", text: "Completed work" }],
    },
  }
}

function finalize(messages: AssistantMessage[]) {
  return finalizeAgentTool(messages, "agent-boundary", {
    prompt: "Inspect fixture",
    resolvedAgentModel: "test-model",
    isBuiltInAgent: false,
    startTime: Date.now() - 100,
    agentType: "general",
    isAsync: false,
  })
}

const usage = {
  input_tokens: 100,
  output_tokens: 20,
  cache_creation_input_tokens: 30,
  cache_read_input_tokens: 40,
  server_tool_use: { web_search_requests: 1, web_fetch_requests: 2 },
  service_tier: "standard",
  cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 20 },
}

test("completed results preserve real usage and the existing final response count", () => {
  const result = finalize([assistant({ input_tokens: 10, output_tokens: 5 }), assistant(usage)])
  expect(result.usage).toEqual(usage)
  expect(result.totalTokens).toBe(190)
  expect(agentToolResultSchema().safeParse(result).success).toBe(true)
})

test("core usage remains valid when a provider does not report optional counters", () => {
  const result = finalize([assistant({ input_tokens: 10, output_tokens: 2 })])
  expect(result.totalTokens).toBe(12)
  expect(result.usage).toEqual({
    input_tokens: 10,
    output_tokens: 2,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    server_tool_use: null,
    service_tier: null,
    cache_creation: null,
  })
})

test.each(
  [
    undefined,
    {},
    { input_tokens: 10 },
    { output_tokens: 2 },
    { input_tokens: "10", output_tokens: 2 },
    { input_tokens: 10, output_tokens: null },
    { input_tokens: NaN, output_tokens: 2 },
    { input_tokens: 10, output_tokens: Infinity },
    { input_tokens: -1, output_tokens: 2 },
  ].map((input) => ({ input })),
)("invalid or incomplete core usage does not fabricate a completed count: %j", (entry) => {
  const result = finalize([assistant(entry.input)])
  expect(result.usage).toBeUndefined()
  expect(result.totalTokens).toBeUndefined()
  expect(result.content).toEqual([{ type: "text", text: "Completed work" }])
  expect(outputSchema().safeParse({ ...result, status: "completed", prompt: "Inspect fixture" }).success).toBe(true)
})

test("malformed optional usage preserves known core counts without inventing cache values", () => {
  const result = finalize([
    assistant({
      ...usage,
      cache_creation_input_tokens: -3,
      cache_read_input_tokens: "bad",
      server_tool_use: { web_search_requests: 1 },
      service_tier: "unknown",
      cache_creation: { ephemeral_1h_input_tokens: Infinity, ephemeral_5m_input_tokens: 20 },
    }),
  ])
  expect(result.usage).toEqual({
    input_tokens: 100,
    output_tokens: 20,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    server_tool_use: null,
    service_tier: null,
    cache_creation: null,
  })
  expect(result.totalTokens).toBeUndefined()
})

test("genuine zero usage remains distinct from unknown and overflowed totals", () => {
  const result = finalize([assistant({ input_tokens: 0, output_tokens: 0 })])
  expect(result.totalTokens).toBe(0)
  expect(result.usage).toMatchObject({ input_tokens: 0, output_tokens: 0 })
  const overflow = finalize([assistant({ input_tokens: Number.MAX_VALUE, output_tokens: Number.MAX_VALUE })])
  expect(overflow.totalTokens).toBeUndefined()
  expect(overflow.usage).toMatchObject({ input_tokens: Number.MAX_VALUE, output_tokens: Number.MAX_VALUE })
})

test("synthetic completion messages cannot report their placeholder zero as provider usage", () => {
  const message = assistant({ input_tokens: 0, output_tokens: 0 })
  message.message.model = SYNTHETIC_MODEL
  const result = finalize([message])
  expect(result.usage).toBeUndefined()
  expect(result.totalTokens).toBeUndefined()
})

test("finalization still finds prior text and counts tool calls when the final response only calls a tool", () => {
  const result = finalize([
    assistant(usage),
    assistant(undefined, [{ type: "tool_use", id: "call", name: "Read", input: {} }]),
  ])
  expect(result.content).toEqual([{ type: "text", text: "Completed work" }])
  expect(result.totalToolUseCount).toBe(1)
  expect(result.totalTokens).toBeUndefined()
  expect(() => finalize([])).toThrow("No assistant messages found")
})

test("notification counts retain the tracker cumulative outputs and skip malformed later usage", () => {
  const messages = [
    assistant({ input_tokens: 100, output_tokens: 20 }),
    assistant({ input_tokens: 200, output_tokens: 30 }),
    assistant({ input_tokens: "bad", output_tokens: 999 }),
  ]
  const tracker = createProgressTracker()
  messages.forEach((message) => updateProgressFromMessage(tracker, message))
  expect(getProgressUpdate(tracker).tokenCount).toBe(250)
  expect(getAgentNotificationUsage(messages, tracker, { toolUses: 3, durationMs: 100 })).toEqual({
    totalTokens: 250,
    toolUses: 3,
    durationMs: 100,
  })
})

test("notifications omit unknown and synthetic usage while retaining real zero", () => {
  const tracker = createProgressTracker()
  const synthetic = assistant({ input_tokens: 0, output_tokens: 0 })
  synthetic.message.model = SYNTHETIC_MODEL
  expect(getAgentNotificationUsage([assistant(), synthetic], tracker, { toolUses: 1, durationMs: 100 })).toBeUndefined()
  const zero = assistant({ input_tokens: 0, output_tokens: 0 })
  updateProgressFromMessage(tracker, zero)
  expect(getAgentNotificationUsage([zero], tracker, { toolUses: 0, durationMs: 100 })?.totalTokens).toBe(0)
  const overflow = assistant({ input_tokens: Number.MAX_VALUE, output_tokens: Number.MAX_VALUE })
  updateProgressFromMessage(tracker, overflow)
  expect(getAgentNotificationUsage([overflow], tracker, { toolUses: 0, durationMs: 100 })).toBeUndefined()
})

test.each(["bash_progress", "powershell_progress"])(
  "valid %s payloads survive the actual forwarding guard unchanged",
  (type) => {
    const data = {
      type,
      output: "line",
      fullOutput: "all lines",
      taskId: "shell-task",
      elapsedTimeSeconds: 1,
      totalLines: 2,
      totalBytes: 3,
      timeoutMs: 1000,
    }
    const message: ProgressMessage = { type: "progress", uuid: randomUUID(), toolUseID: "tool", data }
    expect(isShellProgressMessage(message)).toBe(true)
    if (!isShellProgressMessage(message)) throw new Error("Expected shell progress")
    expect(message.data).toBe(data)
  },
)

test.each(
  [
    null,
    undefined,
    [],
    {},
    { type: "agent_progress" },
    { type: "bash_progress", output: {} },
    { type: "bash_progress", output: "", fullOutput: "", taskId: 1 },
    ...["elapsedTimeSeconds", "totalLines", "totalBytes", "timeoutMs"].flatMap((field) =>
      [-1, NaN, Infinity, "1"].map((value) => ({
        type: "powershell_progress",
        output: "",
        fullOutput: "",
        [field]: value,
      })),
    ),
  ].map((data) => ({ data })),
)("malformed shell progress is rejected before forwarding: %j", (entry) => {
  expect(isShellProgressMessage({ type: "progress", uuid: randomUUID(), toolUseID: "tool", data: entry.data })).toBe(
    false,
  )
})

test("shell progress requires its actual tool call ID", () => {
  expect(
    isShellProgressMessage({
      type: "progress",
      uuid: randomUUID(),
      data: { type: "bash_progress", output: "", fullOutput: "" },
    }),
  ).toBe(false)
  expect(isShellProgressMessage(assistant())).toBe(false)
})

test("public and presentation schemas preserve absence without defaulting token fields", async () => {
  const presentation = await import("../src-claude/tools/AgentTool/presentation")
  const result = { ...finalize([assistant()]), status: "completed", prompt: "Inspect fixture" }
  for (const schema of [outputSchema(), presentation.outputSchema()]) {
    const parsed = schema.parse(result)
    expect(parsed).not.toHaveProperty("totalTokens", 0)
    expect(parsed).not.toHaveProperty("usage", { input_tokens: 0, output_tokens: 0 })
    expect(JSON.stringify(parsed)).not.toMatch(/totalTokens|usage/)
    for (const totalTokens of [-1, NaN, Infinity])
      expect(schema.safeParse({ ...result, totalTokens }).success).toBe(false)
  }
})

test.each([undefined, 0, 190])("tool result trailers only state known total tokens: %j", (totalTokens) => {
  const result = AgentTool.mapToolResultToToolResultBlockParam(
    { ...finalize([assistant()]), totalTokens, status: "completed", prompt: "Inspect fixture" },
    "call",
  )
  const serialized = JSON.stringify(result)
  expect(serialized).toContain("tool_uses: 0")
  expect(serialized).toContain("duration_ms:")
  expect(serialized).not.toContain("undefined")
  if (totalTokens === undefined) expect(serialized).not.toContain("total_tokens:")
  if (totalTokens !== undefined) expect(serialized).toContain(`total_tokens: ${totalTokens}`)
})

test.each([undefined, 0, 190])(
  "completed agent UI renders safely with optional total tokens: %j",
  async (totalTokens) => {
    const output = await renderCompleted({ ...finalize([assistant()]), totalTokens, status: "completed", prompt: "" })
    expect(output).toContain("Done(")
    expect(output).not.toMatch(/NaN|undefined|TypeError/)
    if (totalTokens === undefined) expect(output).not.toContain("tokens")
    if (totalTokens !== undefined) expect(output).toContain(`${totalTokens}tokens`)
  },
)

test.each([
  { usage, tokens: 190 },
  { usage: { input_tokens: 10, output_tokens: 2 }, tokens: 12 },
  { usage: { ...usage, cache_read_input_tokens: "bad" }, tokens: undefined },
])("completed agent UI accepts validated full and partial provider usage: %j", async (entry) => {
  const output = await renderCompleted({ ...finalize([assistant(entry.usage)]), status: "completed", prompt: "" })
  expect(output).toContain("Done(")
  expect(output).not.toMatch(/NaN|undefined|TypeError/)
  if (entry.tokens === undefined) expect(output).not.toContain("tokens")
  if (entry.tokens !== undefined) expect(output).toContain(`${entry.tokens}tokens`)
})

async function renderCompleted(data: Parameters<typeof renderToolResultMessage>[0]) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const result = renderToolResultMessage(data, [], { tools: [], verbose: false, theme: "dark", isTranscriptMode: true })
  const instance = renderSync(<ThemeProvider initialState="dark">{result}</ThemeProvider>, {
    stdout: stdout as NodeJS.WriteStream,
    stdin: stdin as NodeJS.ReadStream,
    patchConsole: false,
  })
  try {
    await Bun.sleep(30)
    return stripAnsi(chunks.join("")).replace(/\s/g, "")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
}
