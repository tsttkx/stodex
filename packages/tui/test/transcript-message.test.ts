import { describe, expect, test } from "bun:test"
import type { MessageBundle } from "../src-ink/state"
import {
  messagesAfterCompactionBoundary,
  messagesForAgentTranscript,
} from "../src-ink/transcript"
import { collapseReadSearchBundles, prepareTranscriptMessages } from "../src-ink/claude/messageTransforms"
import { adaptMessageBundles } from "../src-claude/stodex/message-adapter"
import { presentationToolName, presentationToolsFor } from "../src-claude/stodex/presentation-tools"

function message(id: string, type?: "compaction"): MessageBundle {
  return { info: { id, role: "assistant" } as MessageBundle["info"], parts: type ? [{ id: `${id}:part`, type }] as MessageBundle["parts"] : [] }
}

function toolMessage(id: string, tool: string): MessageBundle {
  return {
    info: {
      id,
      role: "assistant",
      time: { created: 1, completed: 2 },
      finish: "tool-calls",
    } as MessageBundle["info"],
    parts: [{
      id: `${id}:part`,
      type: "tool",
      tool,
      callID: `${id}:call`,
      state: { status: "completed", input: {}, output: "", time: { start: 1, end: 2 } },
    }] as MessageBundle["parts"],
  }
}

describe("Claude transcript compaction boundary", () => {
  test("keeps only the latest boundary and following messages", () => {
    const messages = [message("old"), message("boundary", "compaction"), message("new")]
    expect(messagesAfterCompactionBoundary(messages).map((item) => item.info.id)).toEqual(["boundary", "new"])
  })

  test("retains all messages when no boundary exists", () => {
    const messages = [message("one"), message("two")]
    expect(messagesAfterCompactionBoundary(messages)).toBe(messages)
  })

  test("removes the Stodex child admission prompt already shown by the CCB teammate header", () => {
    const prompt = {
      info: { id: "agent-prompt", role: "user" },
      parts: [{ id: "agent-prompt:text", type: "text", text: "Inspect the child session" }],
    } as MessageBundle
    const response = message("agent-response")

    expect(messagesForAgentTranscript([prompt, response], "Inspect the child session")).toEqual([response])
  })

  test("preserves non-prompt parts on the child admission message", () => {
    const prompt = {
      info: { id: "agent-prompt", role: "user" },
      parts: [
        { id: "agent-prompt:text", type: "text", text: "Inspect the child session" },
        { id: "agent-prompt:file", type: "file", mime: "text/plain", filename: "notes.txt", url: "file:///notes.txt" },
      ],
    } as MessageBundle

    expect(messagesForAgentTranscript([prompt], "Inspect the child session")[0]?.parts).toEqual([prompt.parts[1]])
  })

  test("collapses consecutive Claude read/search tool activity in normal view", () => {
    const collapsed = collapseReadSearchBundles([toolMessage("a", "grep"), toolMessage("b", "read")], false)
    expect(collapsed).toHaveLength(1)
    expect(collapsed[0]?.parts[0]).toMatchObject({ type: "text", text: "Searched 1 pattern, Read 1 file" })
  })

  test("collapses a single Claude grep result in normal view", () => {
    const collapsed = collapseReadSearchBundles([toolMessage("single", "grep")], false)
    expect(collapsed).toHaveLength(1)
    expect(collapsed[0]?.parts[0]).toMatchObject({ type: "text", text: "Searched 1 pattern" })
  })

  test("keeps read/search activity in verbose transcript", () => {
    const messages = [toolMessage("a", "grep"), toolMessage("b", "read")]
    expect(prepareTranscriptMessages(messages, true)).toEqual(messages)
  })

  test("adapts Stodex read input to Claude's FileRead UI schema", () => {
    const adapted = adaptMessageBundles([{
      info: {
        id: "read-message",
        role: "assistant",
        time: { created: 1, completed: 2 },
        finish: "tool-calls",
      } as MessageBundle["info"],
      parts: [{
        id: "read-part",
        type: "tool",
        tool: "read",
        callID: "read-call",
        state: {
          status: "completed",
          input: { filePath: "package.json" },
          output: "package contents",
          time: { start: 1, end: 2 },
        },
      }] as MessageBundle["parts"],
    }])
    const message = adapted.messages.find((item) => item.type === "assistant")
    const toolUse = message?.type === "assistant" ? message.message.content[0] : undefined
    expect(toolUse).toMatchObject({
      type: "tool_use",
      name: "Read",
      input: { file_path: "package.json" },
    })
    const read = presentationToolsFor(adapted.toolNames).find((tool) => tool.name === "Read")
    expect(
      toolUse?.type === "tool_use"
        ? read?.renderToolUseMessage(toolUse.input, { theme: "dark", verbose: true, commands: [] })
        : null,
    ).not.toBeNull()
  })

  test("registers presentation fallbacks for custom tool names in the transcript", () => {
    const adapted = adaptMessageBundles([{
      info: {
        id: "custom-message",
        role: "assistant",
        time: { created: 1, completed: 2 },
        finish: "tool-calls",
      } as MessageBundle["info"],
      parts: [{
        id: "custom-part",
        type: "tool",
        tool: "project_lookup",
        callID: "custom-call",
        state: {
          status: "completed",
          input: { query: "needle" },
          output: "found",
          time: { start: 1, end: 2 },
        },
      }] as MessageBundle["parts"],
    }])
    expect(adapted.toolNames).toEqual(["project_lookup"])
    expect(presentationToolsFor(adapted.toolNames).some((tool) => tool.name === "project_lookup")).toBe(true)
  })

  test("maps legacy Search tool parts to CCB's collapsible Grep presentation", () => {
    expect(presentationToolName("search")).toBe("Grep")
    const adapted = adaptMessageBundles([toolMessage("legacy-search", "search")])
    expect(adapted.toolNames).toEqual(["Grep"])
  })

  test("gives MCP tool uses Claude's collapse metadata from the shared allowlist", () => {
    const adapted = adaptMessageBundles([
      toolMessage("mcp-search", "mcp__github__search_code"),
      toolMessage("mcp-read", "mcp__github__get_file_contents"),
      toolMessage("mcp-write", "mcp__github__create_issue"),
    ])
    const tools = presentationToolsFor(adapted.toolNames)
    const search = tools.find((tool) => tool.name === "mcp__github__search_code")
    const read = tools.find((tool) => tool.name === "mcp__github__get_file_contents")
    const write = tools.find((tool) => tool.name === "mcp__github__create_issue")

    // collapseReadSearch keys its MCP branch on `tool.isMcp &&
    // tool.mcpInfo?.serverName`, so without both fields an MCP tool use can
    // never enter a collapse group at all.
    expect(search).toMatchObject({
      isMcp: true,
      mcpInfo: { serverName: "github", toolName: "search_code" },
    })
    expect(read).toMatchObject({
      isMcp: true,
      mcpInfo: { serverName: "github", toolName: "get_file_contents" },
    })

    // Classification must come from Claude's per-tool allowlist rather than the
    // name shape: search verbs collapse as search, get_* as read, and unknown
    // or mutating verbs stay expanded (conservative default).
    expect(search?.isSearchOrReadCommand?.({})).toEqual({ isSearch: true, isRead: false })
    expect(read?.isSearchOrReadCommand?.({})).toEqual({ isSearch: false, isRead: true })
    expect(write?.isSearchOrReadCommand?.({})).toEqual({ isSearch: false, isRead: false })
  })

  test("adapts V2 glob structured metadata to Claude's Grep result schema", () => {
    const adapted = adaptMessageBundles([{
      info: {
        id: "glob-message",
        role: "assistant",
        time: { created: 1, completed: 2 },
        finish: "tool-calls",
      } as MessageBundle["info"],
      parts: [{
        id: "glob-part",
        type: "tool",
        tool: "glob",
        callID: "glob-call",
        state: {
          status: "completed",
          input: { pattern: "**/*.ts" },
          output: "src/index.ts\nsrc/app.ts",
          metadata: { value: "V2 structured output" },
          time: { start: 1, end: 2 },
        },
      }] as MessageBundle["parts"],
    }])
    const result = adapted.messages.find((item) => item.type === "user" && item.toolUseResult !== undefined)
    expect(result?.toolUseResult).toEqual({
      mode: "content",
      numFiles: 0,
      filenames: [],
      content: "src/index.ts\nsrc/app.ts",
      numLines: 2,
    })
  })

  test("adapts V2 Edit, Write, Read, PowerShell, and Question results to CCB schemas", () => {
    const bundles = [
      {
        id: "edit",
        tool: "edit",
        input: { path: "src/demo.ts", oldString: "before", newString: "after" },
        output: "Edited file successfully",
        metadata: {
          filePath: "src/demo.ts",
          oldString: "before",
          newString: "after",
          originalFile: "before\n",
          structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-before", "+after"] }],
          userModified: false,
          replaceAll: false,
        },
      },
      {
        id: "write",
        tool: "write",
        input: { path: "src/new.ts", content: "created\n" },
        output: "Created file successfully",
        metadata: {
          type: "create",
          filePath: "src/new.ts",
          content: "created\n",
          structuredPatch: [],
          originalFile: null,
        },
      },
      {
        id: "read",
        tool: "read",
        input: { path: "src/demo.ts" },
        output: "before\nafter",
        metadata: { content: "before\nafter", encoding: "utf8", mime: "text/plain" },
      },
      {
        id: "powershell",
        tool: "bash",
        input: { command: "Get-ChildItem" },
        output: "one.txt",
        metadata: { stdout: "one.txt", stderr: "", interrupted: false, powershell: true },
      },
      {
        id: "question",
        tool: "question",
        input: {
          questions: [{
            question: "Continue?",
            header: "Decision",
            options: [
              { label: "Yes", description: "Continue" },
              { label: "No", description: "Stop" },
            ],
            multiple: false,
          }],
        },
        output: "User answered",
        metadata: { answers: [["Yes"]], annotations: {} },
      },
    ].map((item) => ({
      info: {
        id: `${item.id}-message`,
        role: "assistant",
        time: { created: 1, completed: 2 },
        finish: "tool-calls",
      } as MessageBundle["info"],
      parts: [{
        id: `${item.id}-part`,
        type: "tool",
        tool: item.tool,
        callID: `${item.id}-call`,
        state: {
          status: "completed",
          input: item.input,
          output: item.output,
          metadata: item.metadata,
          time: { start: 1, end: 2 },
        },
      }] as MessageBundle["parts"],
    }))
    const adapted = adaptMessageBundles(bundles)
    const uses = adapted.messages
      .filter((item) => item.type === "assistant")
      .flatMap((item) => item.type === "assistant" ? item.message.content : [])
      .filter((item) => item.type === "tool_use")
    expect(uses.map((item) => item.name)).toEqual(["Edit", "Write", "Read", "PowerShell", "AskUserQuestion"])
    const results = adapted.messages
      .filter((item) => item.type === "user" && item.toolUseResult !== undefined)
      .map((item) => item.toolUseResult)
    expect(results[0]).toEqual(bundles[0]!.parts[0]!.state.metadata)
    expect(results[1]).toEqual(bundles[1]!.parts[0]!.state.metadata)
    expect(results[2]).toEqual({
      type: "text",
      file: {
        filePath: "src/demo.ts",
        content: "before\nafter",
        numLines: 2,
        startLine: 1,
        totalLines: 2,
      },
    })
    expect(results[3]).toEqual({ stdout: "one.txt", stderr: "", interrupted: false })
    expect(results[4]).toEqual({
      questions: [{
        question: "Continue?",
        header: "Decision",
        options: [
          { label: "Yes", description: "Continue" },
          { label: "No", description: "Stop" },
        ],
        multiple: false,
        multiSelect: false,
      }],
      answers: { "Continue?": "Yes" },
      annotations: {},
    })
  })

  test("preserves Claude message identity while the Stodex bundle is unchanged", () => {
    const bundle = toolMessage("stable", "read")
    const first = adaptMessageBundles([bundle])
    const second = adaptMessageBundles([bundle])

    expect(second.messages[0]).toBe(first.messages[0])
    expect(second.messages[1]).toBe(first.messages[1])
  })

  test("reuses the complete adaptation across Ctrl+O remounts with unchanged state arrays", () => {
    const bundles = [toolMessage("ctrl-o-stable", "read")]
    const hookActivities = []
    const first = adaptMessageBundles(bundles, hookActivities)

    expect(adaptMessageBundles(bundles, hookActivities)).toBe(first)
  })

  test("keeps an unfinished provider turn out of Claude's finalized message list", () => {
    const pending = {
      info: {
        id: "pending-provider-turn",
        role: "assistant",
        time: { created: 1 },
      } as MessageBundle["info"],
      parts: [{
        id: "pending-provider-reasoning",
        type: "reasoning",
        text: "Planning the final answer",
      }] as MessageBundle["parts"],
    } as MessageBundle
    const finalized = {
      ...pending,
      info: {
        ...pending.info,
        time: { created: 1, completed: 2 },
        finish: "stop",
      },
      parts: [
        ...pending.parts,
        { id: "pending-provider-text", type: "text", text: "FINALIZED_PROVIDER_REPLY" },
      ] as MessageBundle["parts"],
    } as MessageBundle

    expect(adaptMessageBundles([pending]).messages).toEqual([])
    expect(adaptMessageBundles([finalized]).messages).toMatchObject([{
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "Planning the final answer" },
          { type: "text", text: "FINALIZED_PROVIDER_REPLY" },
        ],
      },
    }])
  })

  test("keeps a running tool turn out of Claude's finalized list until completion", () => {
    const running = {
      info: { id: "lifecycle", role: "assistant", time: { created: 1 } } as MessageBundle["info"],
      parts: [{
        id: "lifecycle:part",
        type: "tool",
        tool: "TaskOutput",
        callID: "lifecycle:call",
        state: {
          status: "running",
          input: { task_id: "child" },
          title: "Waiting for Agent",
          metadata: { type: "tool_progress" },
          time: { start: 1 },
        },
      }] as MessageBundle["parts"],
    } as MessageBundle
    const completed = {
      ...running,
      info: {
        ...running.info,
        time: { created: 1, completed: 2 },
        finish: "tool-calls",
      },
      parts: [{
        ...running.parts[0],
        state: {
          status: "completed",
          input: { task_id: "child" },
          output: "Agent completed",
          title: "Agent completed",
          metadata: {},
          time: { start: 1, end: 2 },
        },
      }] as MessageBundle["parts"],
    }
    const open = [running]
    const live = adaptMessageBundles(open, undefined, "live")
    expect(live.messages.map(item => item.type)).toEqual(["assistant", "progress"])
    expect(live.inProgressToolUseIDs.size).toBe(1)
    expect(adaptMessageBundles(open).messages).toEqual([])
    expect(adaptMessageBundles(open, undefined, "live")).toBe(live)
    const final = adaptMessageBundles([completed])
    expect(final.messages.map(item => item.type)).toEqual(["assistant", "user"])
    expect(final.messages[0]?.uuid).toBe(live.messages[0]?.uuid)
  })

  test("only replaces Claude messages for the changed Stodex bundle", () => {
    const firstBundle = toolMessage("first", "read")
    const tail = toolMessage("tail", "grep")
    const before = adaptMessageBundles([firstBundle, tail])
    const changedTail = {
      ...tail,
      parts: tail.parts.map((part) => ({ ...part })),
    } as MessageBundle
    const after = adaptMessageBundles([firstBundle, changedTail])

    expect(after.messages[0]).toBe(before.messages[0])
    expect(after.messages.at(-1)).not.toBe(before.messages.at(-1))
  })
})
