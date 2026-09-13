import { expect, test } from "bun:test"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import { randomUUID } from "node:crypto"
import { PassThrough } from "node:stream"
import React from "react"
import stripAnsi from "strip-ansi"
import type { AssistantMessage } from "../src-claude/types/message"
import { finalizeAgentTool } from "../src-claude/tools/AgentTool/agentToolUtils"
import { agentToolResultSchema, parseAgentUsage } from "../src-claude/tools/AgentTool/result"
import { SYNTHETIC_MODEL } from "../src-claude/utils/uiMessages"
import "../src-claude/stodex/runtime"

const copied = await import("../src-ccb/_packages/builtin-tools/src/tools/AgentTool/agentToolUtils")
const tool = await import("../src-ccb/_packages/builtin-tools/src/tools/AgentTool/AgentTool")
const ui = await import("../src-ccb/_packages/builtin-tools/src/tools/AgentTool/UI")

const usage = {
  input_tokens: 100,
  output_tokens: 20,
  cache_creation_input_tokens: 30,
  cache_read_input_tokens: 40,
  server_tool_use: { web_search_requests: 1, web_fetch_requests: 2 },
  service_tier: "standard",
  cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 20 },
}

test("copied Agent results reuse the exact native schema and validation contract", () => {
  expect(copied.agentToolResultSchema).toBe(agentToolResultSchema)
  expect(parseAgentUsage(usage)).toEqual(usage)
  expect(parseAgentUsage({ input_tokens: 0, output_tokens: 0 })).toMatchObject({ input_tokens: 0, output_tokens: 0 })
})

test.each(
  [
    undefined,
    {},
    { input_tokens: 10 },
    { output_tokens: 2 },
    { input_tokens: "10", output_tokens: 2 },
    { input_tokens: -1, output_tokens: 2 },
    { input_tokens: NaN, output_tokens: 2 },
    { input_tokens: 10, output_tokens: Infinity },
    { input_tokens: 0, output_tokens: 0 },
    { input_tokens: 10, output_tokens: 2 },
    usage,
    { ...usage, cache_read_input_tokens: "invalid" },
    { ...usage, server_tool_use: { web_search_requests: 1 }, service_tier: "invalid" },
    { input_tokens: Number.MAX_VALUE, output_tokens: Number.MAX_VALUE },
  ].map((value) => ({ value })),
)("copied finalization preserves the native known/unknown usage boundary: %j", (entry) => {
  const message = assistant(entry.value)
  const metadata = {
    prompt: "Fixture",
    resolvedAgentModel: "fixture",
    isBuiltInAgent: false,
    startTime: Date.now(),
    agentType: "general",
    isAsync: false,
  }
  const actual = copied.finalizeAgentTool([message], "fixture-agent", metadata)
  const expected = finalizeAgentTool([message], "fixture-agent", metadata)
  expect(actual).toEqual({ ...expected, totalDurationMs: actual.totalDurationMs })
  expect(copied.agentToolResultSchema().safeParse(actual).success).toBe(true)
  expect(tool.outputSchema().safeParse({ ...actual, status: "completed", prompt: "Fixture" }).success).toBe(true)
})

test("copied synthetic completions cannot publish placeholder zero usage", () => {
  const message = assistant({ input_tokens: 0, output_tokens: 0 })
  message.message.model = SYNTHETIC_MODEL
  const result = finalize([message])
  expect(result.usage).toBeUndefined()
  expect(result.totalTokens).toBeUndefined()
})

test.each([undefined, 0, 190])(
  "copied tool trailer and actual completion rendering preserve optional tokens: %j",
  async (totalTokens) => {
    const data = { ...finalize([assistant()]), totalTokens, status: "completed" as const, prompt: "" }
    const trailer = JSON.stringify(tool.AgentTool.mapToolResultToToolResultBlockParam(data, "tool-call"))
    expect(trailer).toContain("tool_uses: 0")
    expect(trailer).toContain("duration_ms:")
    expect(trailer).not.toContain("undefined")
    if (totalTokens === undefined) expect(trailer).not.toContain("total_tokens:")
    if (totalTokens !== undefined) expect(trailer).toContain(`total_tokens: ${totalTokens}`)
    const output = await renderCompleted(data)
    expect(output).toContain("Done(")
    expect(output).not.toMatch(/NaN|undefined|TypeError/)
    if (totalTokens === undefined) expect(output).not.toContain("tokens")
    if (totalTokens !== undefined) expect(output).toContain(`${totalTokens}tokens`)
  },
)

test("copied completion rendering accepts validated partial provider usage", async () => {
  const output = await renderCompleted({
    ...finalize([assistant({ input_tokens: 10, output_tokens: 2 })]),
    status: "completed",
    prompt: "",
  })
  expect(output).toContain("12tokens")
  expect(output).not.toMatch(/NaN|undefined|TypeError/)
})

function assistant(value?: AssistantMessage["message"]["usage"]): AssistantMessage {
  return {
    type: "assistant",
    uuid: randomUUID(),
    message: {
      id: "fixture-response",
      model: "fixture",
      usage: value,
      content: [{ type: "text", text: "Completed fixture" }],
    },
  }
}

function finalize(messages: AssistantMessage[]) {
  return copied.finalizeAgentTool(messages, "fixture-agent", {
    prompt: "Fixture",
    resolvedAgentModel: "fixture",
    isBuiltInAgent: false,
    startTime: Date.now() - 100,
    agentType: "general",
    isAsync: false,
  })
}

async function renderCompleted(data: Parameters<typeof ui.renderToolResultMessage>[0]) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const result = ui.renderToolResultMessage(data, [], {
    tools: [],
    verbose: false,
    theme: "dark",
    isTranscriptMode: true,
  })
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
