import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { PassThrough } from "node:stream"
import { instances, renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import type { Frame } from "../../../ink/src/core/frame"
import { cellAt } from "../../../ink/src/core/screen"
import { Message } from "../../src-claude/components/Message"
import { ClaudeAppStateProvider, presentationTools } from "../../src-claude/stodex/runtime"
import { buildMessageLookups, createAssistantMessage } from "../../src-claude/utils/uiMessages"
import { enableConfigs } from "../../src-claude/utils/config"
import type { GroupedToolUseMessage, RenderableMessage } from "../../src-claude/types/message"

enableConfigs()
const agent: GroupedToolUseMessage["messages"][number] = {
  type: "assistant", uuid: randomUUID(), message: { content: [{ type: "tool_use", id: "history-agent", name: "Agent", input: { description: "Inspect", prompt: "Inspect", subagent_type: "general-purpose" } }] },
}
const bash = createAssistantMessage({ content: [{ type: "tool_use", id: "history-bash", name: "Bash", input: { command: "echo HISTORY_TOOL" } }] })
const rows: [string, RenderableMessage][] = [
  ["HISTORY_SUMMARY", { type: "user", uuid: randomUUID(), isCompactSummary: true, message: { content: [{ type: "text", text: "HISTORY_SUMMARY" }] } }],
  ["Advising", { type: "assistant", uuid: randomUUID(), message: { content: [{ type: "server_tool_use", id: "history-advisor", name: "advisor", input: {} }] } }],
  ["Thinking", { type: "assistant", uuid: randomUUID(), message: { content: [{ type: "redacted_thinking", data: "hidden" }] } }],
  ["HISTORY_TOOL", bash],
  ["HISTORY_DIAGNOSTIC", { type: "attachment", uuid: randomUUID(), attachment: { type: "diagnostics", files: [{ uri: "file:///history.ts", diagnostics: [{ severity: "Info", message: "HISTORY_DIAGNOSTIC", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }] }] } }],
  ["HISTORY_TOOL", { type: "collapsed_read_search", uuid: randomUUID(), messages: [bash], displayMessage: bash, searchCount: 0, readCount: 0, listCount: 0, replCount: 0, memorySearchCount: 0, memoryReadCount: 0, memoryWriteCount: 0, readFilePaths: [], searchArgs: [] }],
  ["HISTORY_BOUNDARY", { type: "system", uuid: randomUUID(), subtype: "compact_boundary", content: "", compactResult: { id: "compact-history", summary: "HISTORY_BOUNDARY" } }],
  ["agents", { type: "grouped_tool_use", uuid: randomUUID(), toolName: "Agent", messages: [agent], results: [], displayMessage: agent }],
  ["HISTORY_NOTICE", { type: "system", uuid: randomUUID(), subtype: "informational", content: "HISTORY_NOTICE" }],
  ["[Image#7]", { type: "user", uuid: randomUUID(), imagePasteIds: [7], message: { content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }] } }],
  ["HISTORY_RESULT", { type: "user", uuid: randomUUID(), message: { content: [{ type: "tool_result", tool_use_id: "history-bash", content: "HISTORY_RESULT" }] }, toolUseResult: { stdout: "HISTORY_RESULT", stderr: "", interrupted: false } }],
]
const history = rows.map(([, message]) => message)
const lookups = buildMessageLookups(history, history)

const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 32, isTTY: true })
const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
stdout.resume()
const plain = createAssistantMessage({ content: "PLAIN_HISTORY" })
const view = (message: RenderableMessage) => <ThemeProvider initialState="dark"><ClaudeAppStateProvider>
  <Message message={message} lookups={lookups} tools={presentationTools} commands={[]}
    addMargin={false} verbose isTranscriptMode isStatic shouldShowDot
    inProgressToolUseIDs={new Set()} progressMessagesForMessage={[]} shouldAnimate={false} />
</ClaudeAppStateProvider></ThemeProvider>
const instance = renderSync(view(plain), { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false })
try {
  await visible("PLAIN_HISTORY")
  const eager = Object.keys(require.cache).map(file => file.replaceAll("\\", "/")).filter(file =>
    /\/src-claude\/components\/(?:CompactSummary|messages\/(?:AdvisorMessage|AssistantRedactedThinkingMessage|AssistantToolUseMessage|AttachmentMessage|CollapsedReadSearchContent|CompactBoundaryMessage|GroupedToolUseContent|SystemTextMessage|UserImageMessage|UserToolResultMessage\/UserToolResultMessage))\.tsx$/.test(file))
  assert.deepEqual(eager, [], "plain text must render before specialized views are required")
  for (const [expected, message] of rows) {
    instance.rerender(view(message))
    await visible(expected)
  }
} finally {
  instance.unmount()
  instance.cleanup()
}
process.stdout.write("SPECIALIZED_HISTORY_OK\n")
process.exit(0)

async function visible(expected: string) {
  const deadline = Date.now() + 5000
  for (;;) {
    const screen = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }).frontFrame.screen
    const text = Array.from({ length: screen.height }, (_, row) => Array.from({ length: screen.width }, (_, column) => cellAt(screen, column, row)?.char ?? " ").join("")).join("\n")
    if (text.replace(/\s/g, "").includes(expected)) return
    if (Date.now() >= deadline) throw new Error(`Missing ${expected}: ${text}`)
    await Bun.sleep(10)
  }
}
