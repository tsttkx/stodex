import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createElement, useLayoutEffect } from "react"
import { instances, Text, useApp } from "@anthropic/ink"
import { prepareMessagesForInjection } from "../src-claude/services/PromptSuggestion/speculation"
import { DiagnosticTrackingService } from "../src-claude/services/diagnosticTracking"
import type { Message } from "../src-claude/types/message"
import { deserializeMessagesWithInterruptDetection } from "../src-claude/utils/conversationRecovery"
import { createAssistantMessage, createUserMessage, normalizeMessages } from "../src-claude/utils/messages"
import { toInternalMessages } from "../src-claude/utils/messages/mappers"
import { renderToAnsiString } from "../src-claude/utils/staticRender"

test("injection strips unfinished calls without reading opaque system payloads", () => {
  const system: Message = { type: "system", uuid: randomUUID(), subtype: "local_command", message: null }
  const messages = toInternalMessages([
    {
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "Private", signature: "signed" },
          { type: "text", text: "Retained reply" },
          { type: "tool_use", id: "done", name: "Read", input: {} },
          { type: "tool_use", id: "pending", name: "Read", input: {} },
        ],
      },
    },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "done", content: "Complete" }] } },
  ])
  const result = prepareMessagesForInjection([system, ...messages])
  expect(result[0]).toBe(system)
  expect(result.slice(1)).toMatchObject([
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Retained reply" },
          { type: "tool_use", id: "done" },
        ],
      },
    },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "done" }] } },
  ])
  expect(messages[0]?.type === "assistant" && messages[0].message.content).toHaveLength(4)
})

test.each([null, {}, [], 3, false, "unknown-mode"].map((mode) => ({ mode })))(
  "resume strips invalid permission mode %j",
  ({ mode }) => {
    const user = { ...createUserMessage({ content: "Question" }), permissionMode: mode }
    const result = deserializeMessagesWithInterruptDetection([user, createAssistantMessage({ content: "Answer" })])
    expect(result.messages).toHaveLength(2)
    expect(result.messages[0]?.permissionMode).toBeUndefined()
    expect(result.turnInterruptionState.kind).toBe("none")
  },
)

test("resume preserves a valid permission mode and visible content", () => {
  const result = deserializeMessagesWithInterruptDetection([
    createUserMessage({ content: "Question", permissionMode: "acceptEdits" }),
    createAssistantMessage({ content: "Answer" }),
  ])
  expect(result.messages[0]?.permissionMode).toBe("acceptEdits")
  expect(result.messages[1]).toMatchObject({ message: { content: [{ type: "text", text: "Answer" }] } })
})

test("normalizing compatible provider transcript extensions retains their content", () => {
  const messages = toInternalMessages([
    {
      type: "assistant",
      message: {
        content: [
          { type: "connector_text", connector_text: "Connector", signature: "signed" },
          { type: "server_tool_use", id: "advisor", name: "advisor", input: {} },
          {
            type: "advisor_tool_result",
            tool_use_id: "advisor",
            content: { type: "advisor_result", text: "Reviewed" },
          },
        ],
      },
    },
  ])
  expect(
    normalizeMessages(messages).map((message) => message.type === "assistant" && message.message.content[0]),
  ).toEqual(messages[0]?.type === "assistant" ? messages[0].message.content : [])
})

test("diagnostic transcript summaries retain location, severity, code and source", () => {
  const diagnostic = {
    message: "Type mismatch",
    severity: "Error" as const,
    code: "TS2322",
    source: "typescript",
    range: { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } },
  }
  const summary = DiagnosticTrackingService.formatDiagnosticsSummary([
    { uri: "file:///project/app.ts", diagnostics: [diagnostic] },
  ])
  expect(summary).toContain("app.ts:")
  expect(summary).toContain("[Line 3:5] Type mismatch [TS2322] (typescript)")
  expect(summary).toContain(DiagnosticTrackingService.getSeveritySymbol("Error"))
  expect(DiagnosticTrackingService.formatDiagnosticsSummary([])).toBe("")
  const long = DiagnosticTrackingService.formatDiagnosticsSummary([
    { uri: "file:///project/app.ts", diagnostics: [{ ...diagnostic, message: "x".repeat(5000) }] },
  ])
  expect(long).toHaveLength(4000)
  expect(long).toEndWith("…[truncated]")
})

test("plain text export tolerates unrelated system message fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-export-boundary-"))
  let phase = "loading"
  let timedOut: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const expire = () => {
    timedOut = phase
    child.kill()
  }
  const child = Bun.spawn(
    [
      process.execPath,
      "--define",
      'MACRO.VERSION:"1.0.0"',
      "--define",
      'MACRO.VERSION_CHANGELOG:""',
      fileURLToPath(new URL("./fixtures/native-export.ts", import.meta.url)),
    ],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        ...process.env,
        USER_TYPE: "external",
        CLAUDE_CONFIG_DIR: directory,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
      ipc(message) {
        if (message === "rendered") phase = "shutdown"
        if (message !== "ready") return
        phase = "rendering"
        clearTimeout(timer)
        timer = setTimeout(expire, 20000)
      },
    },
  )
  // Cold imports dominate this child process. Keep the render/exit deadline
  // independent so a slow module load cannot consume its entire allowance.
  timer = setTimeout(expire, 60000)
  try {
    const [output, error, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ status, error, timedOut }).toEqual({ status: 0, error: "", timedOut: undefined })
    expect(phase).toBe("shutdown")
    expect(output).toContain("Export question")
    expect(output).toContain("Export answer")
  } finally {
    clearTimeout(timer)
    child.kill()
    await rm(directory, { recursive: true, force: true })
  }
}, 85000)

test("static rendering rejects a first-render error instead of waiting forever", async () => {
  const existing = new Set(instances.keys())
  const streams = new Set<NodeJS.WriteStream>()
  const error = new Error("Invalid transcript component")
  function BrokenMessage(): never {
    Array.from(instances.keys())
      .filter((stream) => !existing.has(stream))
      .forEach((stream) => streams.add(stream))
    throw error
  }
  await expect(renderToAnsiString(createElement(BrokenMessage), 80)).rejects.toBe(error)
  expect(streams.size).toBe(1)
  expect(Array.from(streams).every((stream) => stream.destroyed)).toBe(true)
  expect(new Set(instances.keys())).toEqual(existing)
})

test("static rendering propagates component cleanup errors and closes its output stream", async () => {
  const existing = new Set(instances.keys())
  const streams = new Set<NodeJS.WriteStream>()
  const error = new Error("Transcript cleanup failed")
  function BrokenCleanup() {
    useLayoutEffect(() => {
      Array.from(instances.keys())
        .filter((stream) => !existing.has(stream))
        .forEach((stream) => streams.add(stream))
      return () => {
        throw error
      }
    }, [])
    return createElement(Text, null, "Exported message")
  }
  await expect(renderToAnsiString(createElement(BrokenCleanup), 80)).rejects.toBe(error)
  expect(streams.size).toBe(1)
  expect(Array.from(streams).every((stream) => stream.destroyed)).toBe(true)
  expect(new Set(instances.keys())).toEqual(existing)
})

test("static rendering retains the exit error when component cleanup also fails", async () => {
  const existing = new Set(instances.keys())
  const streams = new Set<NodeJS.WriteStream>()
  const original = new Error("Transcript export failed")
  const secondary = new Error("Transcript cleanup also failed")
  function BrokenExit() {
    const { exit } = useApp()
    useLayoutEffect(() => {
      Array.from(instances.keys())
        .filter((stream) => !existing.has(stream))
        .forEach((stream) => streams.add(stream))
      queueMicrotask(() => exit(original))
      return () => {
        throw secondary
      }
    }, [exit])
    return createElement(Text, null, "Export failure")
  }
  await expect(renderToAnsiString(createElement(BrokenExit), 80)).rejects.toBe(original)
  expect(streams.size).toBe(1)
  expect(Array.from(streams).every((stream) => stream.destroyed)).toBe(true)
  expect(new Set(instances.keys())).toEqual(existing)
})

test("sequential static exports retain text and release every temporary root and stream", async () => {
  const existing = new Set(instances.keys())
  const streams = new Set<NodeJS.WriteStream>()
  function Content() {
    useLayoutEffect(() => {
      Array.from(instances.keys())
        .filter((stream) => !existing.has(stream))
        .forEach((stream) => streams.add(stream))
    }, [])
    return createElement(Text, null, "Export complete")
  }
  for (const width of [40, 80, 100]) {
    expect(await renderToAnsiString(createElement(Content), width)).toContain("Export complete")
    expect(new Set(instances.keys())).toEqual(existing)
  }
  expect(streams.size).toBe(3)
  expect(Array.from(streams).every((stream) => stream.destroyed)).toBe(true)
})
