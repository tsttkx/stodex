import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import type { Model, SessionContextRequest } from "@stodex-ai/sdk/v2"
import React from "react"
import stripAnsi from "strip-ansi"
import { ContextVisualization } from "../src-ink/context/ContextVisualization"
import { analyzeContext, estimateContextMessages } from "../src-ink/context/data"
import { contextUsageMessage } from "../src-ink/context-progress"
import type { MessageBundle } from "../src-ink/state"
import { MessageResponse } from "../src-ink/message-response"
import { adaptSessionMessages } from "../src-ink/state"

test("the rendered context report distinguishes measured usage, retained input and a provider overflow", async () => {
  const boundary = adaptSessionMessages([{
    type: "compaction", id: "compact", reason: "auto", summary: "Preserve the task", recent: "",
    time: { created: 1 }, tokenEstimate: { before: 175900, after: 21000, decision: {
      trigger: "overflow", source: "usage-delta", threshold: 231200, previousInput: 175785, projectedInput: 175900,
    } },
  }], undefined)
  const data = await analyzeContext({
    messages: boundary, model: model(272000), modelName: "Current", agents: [], memoryFiles: [], skills: [], tools: [],
  })
  const text = render(<ContextVisualization data={data} />, 145).replace(/\s/g, "")
  expect(text).toContain("~21k/272ktokens(8%)")
  expect(text).toContain("Lastauto-compact:providerreportedcontextoverflow")
  expect(text).toContain("Nextinputestimate:175,900·threshold231,200")
  expect(text).toContain("Previousinput:175,785·change+115")
})

test("context UI keeps the current model budget while using the request snapshot for usage", async () => {
  const input = {
    messages: [assistantMessage("session", 50_000, 0)],
    model: { ...model(200_000), autoCompactTokens: 160_000 },
    modelName: "Configured model", agents: [], memoryFiles: [], skills: [], tools: [],
    compaction: { auto: true, reserved: 60_000 },
  }
  const configured = await analyzeContext(input)
  expect(configured.autoCompactThreshold).toBe(160_000)
  expect(configured.percentage).toBe(25)
  expect(configured.categories.find((item) => item.name === "Autocompact buffer")?.tokens).toBe(40_000)
  const snapshot = await analyzeContext({ ...input, request: {
    model: { providerID: "old", modelID: "old", context: 100_000, input: 80_000, output: 10_000, autoCompactTokens: 70_000 },
    system: [], messages: [], tools: [], availableTools: [],
  } })
  expect(snapshot.autoCompactThreshold).toBe(160_000)
  expect(snapshot.rawMaxTokens).toBe(200_000)
  expect((await analyzeContext({ ...input, compaction: { auto: false } })).categories.some((item) => item.name === "Autocompact buffer")).toBe(false)
})

test.each(["config", "endpoint", "catalog", "fallback"] as const)("context UI explains the %s capacity source", async (source) => {
  const data = await analyzeContext({
    messages: [], model: model(65_536), modelName: "Custom model",
    agents: [], memoryFiles: [], skills: [], tools: [], terminalWidth: 120,
  })
  const output = render(<ContextVisualization data={{ ...data, contextInfo: { source } }} />, 120)
  expect(output.replace(/\s/g, "")).toContain(source === "fallback"
    ? "Localbudget"
    : `Contextlimitsource:${source}`)
  if (source === "fallback") expect(output.replace(/\s/g, "")).toContain("Modelcontextlimitunknown")
})

test("unknown context capacity stays readable in a narrow terminal", async () => {
  const data = await analyzeContext({
    messages: [], model: model(65_536), modelName: "Custom model",
    agents: [], memoryFiles: [], skills: [], tools: [], terminalWidth: 40,
  })
  const output = render(<ContextVisualization data={{ ...data, contextInfo: { source: "fallback" } }} />, 40)
  expect(output.replace(/\s/g, "")).toContain("Modelcontextlimitunknown")
  expect(output.replace(/\r/g, "").split("\n").every(line => line.length <= 40)).toBe(true)
})

test("Grok context uses OMP headroom rather than reserving its entire output limit", async () => {
  const data = await analyzeContext({
    messages: [userMessage("session", "hello")],
    model: { ...model(500_000), limit: { context: 500_000, output: 500_000 } },
    modelName: "Grok 4.6", agents: [], memoryFiles: [], skills: [], tools: [],
  })
  expect(data.autoCompactThreshold).toBe(425_000)
  expect(data.categories.find((item) => item.name === "Autocompact buffer")?.tokens).toBe(75_000)
  expect(data.categories.find((item) => item.name === "Free space")?.tokens).toBeGreaterThan(420_000)
})

test("projected compaction counts its summary and discards historical provider usage", async () => {
  const projected = adaptSessionMessages([{
    id: "compact", type: "compaction", summary: "Preserve this compacted task",
    reason: "manual", time: { created: 3 },
  }], undefined)
  const data = await analyzeContext({
    messages: [assistantMessage("session", 400_000, 0), ...projected],
    model: model(500_000), modelName: "Grok 4.6", agents: [], memoryFiles: [], skills: [], tools: [],
  })
  expect(data.apiUsage).toBeNull()
  expect(data.totalTokens).toBeGreaterThan(0)
  expect(data.totalTokens).toBeLessThan(100)
})

test.each([false, true])("old compaction estimates all retained context with cached request=%s", async (cached) => {
  const recent = JSON.stringify({ type: "session-memory-recent-v1", messages: [{
    role: "user", content: [{ type: "text", text: "r".repeat(75_716) }],
  }] })
  const messages = [assistantMessage("session", 400_000, 0), ...adaptSessionMessages([{
    id: "compact", type: "compaction", summary: "s".repeat(10_370), recent, reason: "manual", time: { created: 3 },
  }, {
    id: "restored-attachment", type: "synthetic", sessionID: "session", time: { created: 4 }, text: "attachment".repeat(1000),
    metadata: { modelVisible: true },
  }, {
    id: "hidden-notification", type: "synthetic", sessionID: "session", time: { created: 5 }, text: "not-in-model-context".repeat(100_000),
    metadata: { modelVisible: false },
  }], undefined)]
  const retained = estimateContextMessages(messages)
  expect(messages[1]?.contextRecent).toBe(recent)
  expect(retained).toBeGreaterThan(24_000)
  expect(retained).toBeLessThan(26_000)
  const data = await analyzeContext({
    messages, model: model(272_000), modelName: "Model", agents: [], memoryFiles: [], skills: [],
    tools: [{ id: "read", description: "Tool description".repeat(1000), parameters: { type: "object" } }],
    requestMetadataOnly: true,
    ...(cached ? { request: {
      model: { providerID: "old", modelID: "old", context: 272_000, input: 272_000, output: 8000 },
      system: ["system instructions".repeat(1000)],
      messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "stale pre-compact request".repeat(100_000) }] }],
      tools: [{ name: "read", description: "Tool description".repeat(1000), inputSchema: { type: "object" } }],
      availableTools: [],
    } } : {}),
  })
  expect(data.apiUsage).toBeNull()
  expect(data.totalTokens).toBeGreaterThan(retained + 3000)
  expect(data.totalTokens).toBeLessThan(40_000)
  expect(data.categories.find(category => category.name === "System tools")?.tokens).toBeGreaterThan(3000)
})

test("context analysis uses the status-line provider total and counts tool inputs and results", async () => {
  const data = await analyzeContext({
    messages: [
      userMessage("session", "Review the implementation"),
      assistantMessage("session", 4_000, 500, "result".repeat(4_000)),
    ],
    model: model(128_000),
    modelName: "Test model",
    agents: [],
    memoryFiles: [],
    skills: [],
    tools: [],
    compaction: { auto: true },
    terminalWidth: 100,
  })

  expect(data.totalTokens).toBe(4_500)
  expect(data.percentage).toBe(4)
  expect(data.messageBreakdown?.toolCallTokens).toBeGreaterThan(0)
  expect(data.messageBreakdown?.toolResultTokens).toBeGreaterThan(0)
  expect(
    data.categories
      .filter((category) => category.name !== "Free space" && category.name !== "Autocompact buffer")
      .reduce((sum, category) => sum + category.tokens, 0),
  ).toBe(4_500)
  expect(data.gridRows).toHaveLength(10)
  expect(data.gridRows.every((row) => row.length === 10)).toBe(true)

  const output = render(<ContextVisualization data={data} />, 100)
  const compact = output.replace(/\s/g, "")
  expect(compact).toContain("ContextUsage")
  expect(compact).toContain("Testmodel")
  expect(compact).toContain("4.5k/128ktokens(4%)")
  expect(compact).toContain("Estimatedusagebycategory")
  expect(output).toContain("⛝")
  expectGridRowsContiguous(output, data.gridRows.length)
})

test("context usage preserves a known zero settlement and rejects explicit unknown usage", async () => {
  const old = assistantMessage("session", 50_000, 0)
  const zero = assistantMessage("session", 0, 0)
  const unknown = assistantMessage("session", 90_000, 0)
  zero.info.usageKnown = true
  unknown.info.usageKnown = false
  const messages = [old, zero, unknown]
  const data = await analyzeContext({
    messages,
    model: model(128_000),
    modelName: "Test model",
    agents: [],
    memoryFiles: [],
    skills: [],
    tools: [],
  })

  expect(contextUsageMessage(messages)?.info.id).toBe(zero.info.id)
  expect(data.apiUsage).toEqual({
    input_tokens: 0,
    output_tokens: 1,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  })
  expect(data.totalTokens).toBe(0)
  expect(data.categories.filter((category) => category.name !== "Free space" && category.name !== "Autocompact buffer")
    .reduce((total, category) => total + category.tokens, 0)).toBe(0)
})

test("context analysis keeps the CCB narrow grid dimensions and handles a missing context limit", async () => {
  const narrow = await analyzeContext({
    messages: [],
    model: model(128_000),
    modelName: "Narrow model",
    agents: [],
    memoryFiles: [],
    skills: [],
    tools: [],
    compaction: { auto: true },
    terminalWidth: 79,
  })
  const large = await analyzeContext({
    messages: [],
    model: model(1_000_000),
    modelName: "Large model",
    agents: [],
    memoryFiles: [],
    skills: [],
    tools: [],
    compaction: { auto: true },
    terminalWidth: 79,
  })
  const largeWide = await analyzeContext({
    messages: [],
    model: model(1_000_000),
    modelName: "Large model",
    agents: [],
    memoryFiles: [],
    skills: [],
    tools: [],
    compaction: { auto: true },
    terminalWidth: 100,
  })
  const missing = await analyzeContext({
    messages: [],
    modelName: "No model",
    agents: [],
    memoryFiles: [],
    skills: [],
    tools: [],
    terminalWidth: 40,
  })

  expect(narrow.gridRows).toHaveLength(5)
  expect(narrow.gridRows.every((row) => row.length === 5)).toBe(true)
  expect(large.gridRows).toHaveLength(10)
  expect(large.gridRows.every((row) => row.length === 5)).toBe(true)
  expect(largeWide.gridRows).toHaveLength(10)
  expect(largeWide.gridRows.every((row) => row.length === 20)).toBe(true)
  expect(missing.percentage).toBe(0)
  expect(missing.gridRows.flat()).toHaveLength(25)
  const missingOutput = render(<ContextVisualization data={missing} />, 40)
  expect(missingOutput.replace(/\s/g, "")).toContain("Nomodel")
  expect(missingOutput.replace(/\s/g, "")).toContain("Contextwindow:unknown")
  expectGridRowsContiguous(missingOutput, missing.gridRows.length)
})

test("context renders the complete CCB MCP, memory, and grouped skill details", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stodex-context-"))
  const emptyMemory = path.join(directory, "EMPTY.md")
  const projectMemory = path.join(directory, "STODEX.md")
  await Promise.all([writeFile(emptyMemory, ""), writeFile(projectMemory, "project instructions")])

  try {
    const data = await analyzeContext({
      messages: [],
      model: model(1_000_000),
      modelName: "Example model",
      modelID: "example-model[1M]",
      agents: [],
      memoryFiles: [
        { path: emptyMemory, type: "Project", exists: true, content: "" },
        { path: projectMemory, type: "Project", exists: true, content: "project instructions" },
      ],
      skills: [
        {
          name: "xlsx",
          description: "Spreadsheet skill",
          location: path.join(directory, ".claude/skills/xlsx/SKILL.md"),
        },
        { name: "docx", description: "Document skill", location: path.join(directory, ".claude/skills/docx/SKILL.md") },
        { name: "run1", description: "Built-in skill", location: "<built-in>" },
        { name: "loop", description: "Built-in skill", location: "<built-in>" },
      ],
      tools: [
        { id: "mcp_alpha_search", description: "Search", parameters: { type: "object" }, server: "alpha" },
        { id: "mcp_alpha_fetch1", description: "Fetch1", parameters: { type: "object" }, server: "alpha" },
      ],
      paths: {
        home: path.dirname(directory),
        config: path.join(path.dirname(directory), ".config/stodex"),
        worktree: directory,
        directory,
      },
      compaction: { auto: true },
      terminalWidth: 140,
    })
    const output = render(<ContextVisualization data={data} />, 140)
    const compact = output.replace(/\s/g, "")
    const summary = render(<ContextVisualization data={data} detailed={false} />, 140).replace(/\s/g, "")
    const wrapped = render(
      <MessageResponse>
        <ContextVisualization data={data} />
      </MessageResponse>,
      140,
    )

    expect(data.gridRows).toHaveLength(10)
    expect(data.gridRows.every((row) => row.length === 20)).toBe(true)
    expect(data.memoryFiles[0]?.tokens).toBe(0)
    expect(compact).toContain("Examplemodel")
    expect(compact).toContain("example-model[1M]")
    expect(compact).toContain("MCPtools·/mcp")
    expect(compact).toContain("├mcp_alpha_search")
    expect(compact).toContain("└mcp_alpha_fetch1")
    expect(compact.match(/mcp_alpha_search/g)).toHaveLength(1)
    expect(compact).toContain("Memoryfiles·/memory")
    expect(compact).toContain("EMPTY.md:0tokens")
    expect(compact).toContain("Skills·/skills")
    expect(compact).toContain("Project")
    expect(compact).toContain("Built-in")
    expect(compact).toMatch(/[├└]xlsx:~\d+tokens/)
    expect(compact).toMatch(/[├└]run1:~\d+tokens/)
    expect(summary).toContain("2tools·")
    expect(summary).toContain("2files·")
    expect(summary).toContain("4skills·")
    expect(summary).toContain("/contextalltoexpand")
    expect(summary).not.toContain("mcp_alpha_search")
    expect(summary).not.toContain("EMPTY.md")
    expect(wrapped).toContain("⎿")
    expectGridRowsContiguous(output, data.gridRows.length)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("context analysis excludes messages before the completed compaction boundary", async () => {
  const old = userMessage("session", "old".repeat(20_000), "old")
  const tail = userMessage("session", "retained tail", "tail")
  const compaction = userMessage("session", "", "compact")
  compaction.parts = [
    {
      id: "part-compact",
      sessionID: "session",
      messageID: compaction.info.id,
      type: "compaction",
      auto: true,
      tail_start_id: tail.info.id,
    },
  ]
  const summary = assistantMessage("session", 0, 0)
  if (summary.info.role === "assistant") {
    summary.info.parentID = compaction.info.id
    summary.info.summary = true
    summary.info.finish = "stop"
  }
  summary.parts = [
    {
      id: "part-summary",
      sessionID: "session",
      messageID: summary.info.id,
      type: "text",
      text: "compacted summary",
    },
  ]

  const data = await analyzeContext({
    messages: [old, assistantMessage("session", 90_000, 0), tail, compaction, summary, userMessage("session", "continue", "continue")],
    model: model(128_000),
    modelName: "Test model",
    agents: [],
    memoryFiles: [],
    skills: [],
    tools: [],
    compaction: { auto: true },
    terminalWidth: 100,
  })

  expect(data.totalTokens).toBeLessThan(100)
  expect(data.messageBreakdown?.userMessageTokens).toBeLessThan(100)
})

test("context analysis uses the final provider request after compaction, replacement, repair, and deferred loading", async () => {
  const request: SessionContextRequest = {
    model: { providerID: "anthropic", modelID: "claude-sonnet", context: 200_000, output: 8_192 },
    system: ["Claude system prompt", "Session Memory preserves the current implementation state."],
    messages: [
      { role: "user", content: [{ type: "text", text: "Compacted summary and preserved recent message" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", id: "call-read", name: "Read", input: { file_path: "src/main.ts" } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "call-read",
            name: "Read",
            resultType: "text",
            result: "[Old tool result content cleared]",
          },
        ],
      },
    ],
    tools: [
      { name: "Read", description: "Read a file", inputSchema: { type: "object" } },
      {
        name: "mcp__search__query",
        description: "Search MCP",
        inputSchema: { type: "object" },
        deferLoading: true,
        isMcp: true,
      },
    ],
    availableTools: [
      { name: "Read", description: "Read a file", inputSchema: { type: "object" } },
      { name: "Grep", description: "Search files", inputSchema: { type: "object" }, deferLoading: true },
      {
        name: "mcp__search__query",
        description: "Search MCP",
        inputSchema: { type: "object" },
        deferLoading: true,
        isMcp: true,
      },
      {
        name: "mcp__fetch__page",
        description: "Fetch MCP",
        inputSchema: { type: "object" },
        deferLoading: true,
        isMcp: true,
      },
    ],
  }
  const data = await analyzeContext({
    messages: [userMessage("session", "stale local history".repeat(10_000), "stale")],
    request,
    model: model(128_000),
    modelName: "Claude Sonnet",
    agents: [],
    memoryFiles: [],
    skills: [],
    tools: [],
    compaction: { auto: true },
  })

  expect(data.rawMaxTokens).toBe(128_000)
  expect(data.messageBreakdown?.userMessageTokens).toBeLessThan(100)
  expect(data.messageBreakdown?.toolCallsByType).toMatchObject([
    { name: "Read", callTokens: expect.any(Number), resultTokens: expect.any(Number) },
  ])
  expect(data.categories.map((category) => [category.name, category.isDeferred])).toEqual(
    expect.arrayContaining([
      ["System prompt", undefined],
      ["System tools", undefined],
      ["MCP tools", undefined],
      ["MCP tools (deferred)", true],
      ["System tools (deferred)", true],
      ["Messages", undefined],
    ]),
  )
  expect(data.mcpTools.map((tool) => [tool.name, tool.serverName, tool.isLoaded])).toEqual([
    ["mcp__search__query", "search", true],
    ["mcp__fetch__page", "fetch", false],
  ])
})

function render(node: React.ReactNode, columns: number) {
  const stdout = Object.assign(new PassThrough(), { columns, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(<ThemeProvider initialState="dark">{node}</ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const output = stripAnsi(chunks.join(""))
  instance.unmount()
  instance.cleanup()
  return output
}

function expectGridRowsContiguous(output: string, rowCount: number) {
  const lines = output.split(/\r?\n/)
  const gridStart = lines.findIndex((line) => /[⛀⛁⛶⛝]/.test(line))
  expect(lines.slice(gridStart, gridStart + rowCount)).toHaveLength(rowCount)
  expect(lines.slice(gridStart, gridStart + rowCount).every((line) => /[⛀⛁⛶⛝]/.test(line))).toBe(true)
}

function model(context: number) {
  return {
    id: "model",
    providerID: "test",
    name: "Test model",
    limit: { context, output: 8_192 },
  } as Model
}

function userMessage(sessionID: string, text: string, suffix = "user") {
  const id = `msg-${suffix}`
  return {
    info: {
      id,
      sessionID,
      role: "user",
      agent: "general",
      model: { providerID: "test", modelID: "model" },
      time: { created: 1 },
    },
    parts: [{ id: `part-${suffix}`, sessionID, messageID: id, type: "text", text }],
  } as MessageBundle
}

function assistantMessage(sessionID: string, input: number, cacheRead: number, toolOutput?: string) {
  const id = `msg-assistant-${input}-${cacheRead}`
  return {
    info: {
      id,
      sessionID,
      role: "assistant",
      parentID: "msg-user",
      providerID: "test",
      modelID: "model",
      mode: "general",
      agent: "general",
      path: { cwd: "D:\\techCode", root: "D:\\techCode" },
      cost: 0,
      tokens: { input, output: 1, reasoning: 0, cache: { read: cacheRead, write: 0 } },
      time: { created: 2 },
    },
    parts: toolOutput
      ? [
          {
            id: "part-tool",
            sessionID,
            messageID: id,
            type: "tool",
            callID: "call-tool",
            tool: "bash",
            state: {
              status: "completed",
              input: { command: "bun test" },
              output: toolOutput,
              title: "Run tests",
              metadata: {},
              time: { start: 1, end: 2 },
            },
          },
        ]
      : [],
  } as MessageBundle
}
