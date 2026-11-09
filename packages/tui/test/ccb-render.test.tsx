import { expect, test } from "bun:test"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import type { SessionMessage, ToolPart } from "@stodex-ai/sdk/v2"
import chalk from "chalk"
import figures from "figures"
import React from "react"
import stripAnsi from "strip-ansi"
import { ContextProgress } from "../src-ink/context-progress"
import { Markdown } from "../src-ink/markdown"
import { SelectList } from "../src-ink/select-list"
import { StructuredDiff } from "../src-ink/structured-diff"
import { ColorDiff } from "../src-ink/claude/color-diff"
import { adaptSessionMessages } from "../src-ink/state"
import { isToolResultTruncated, ToolMessage } from "../src-ink/tool-message"
import { renderToolResultMessage as renderQuestionResult } from "../src-claude/tools/AskUserQuestionTool/UI"
import { getAgentTypeDisplayName } from "../src-claude/components/agents/utils"

function render(node: React.ReactNode, columns = 80, isTTY = true) {
  return stripAnsi(renderRaw(node, columns, isTTY))
}

function renderRaw(node: React.ReactNode, columns = 80, isTTY = true) {
  const stdout = Object.assign(new PassThrough(), {
    columns,
    rows: 24,
    isTTY,
    getColorDepth: () => 24,
    hasColors: () => true,
  })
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
  const output = chunks.join("")
  instance.unmount()
  instance.cleanup()
  return output
}

test("AskUserQuestion result uses Stodex branding", () => {
  const output = render(renderQuestionResult({ answers: { "Continue?": "Yes" } }))
  const compact = output.replace(/\s/g, "")
  expect(compact).toContain("UseransweredStodex'squestions:")
  expect(compact).not.toContain("UseransweredClaude'squestions:")
})

test("built-in guide agent keeps its internal ID out of the UI", () => {
  expect(getAgentTypeDisplayName("claude-code-guide")).toBe("stodex-guide")
  expect(getAgentTypeDisplayName("general-purpose")).toBe("general-purpose")
})

test("ported CCB Markdown renders headings, emphasis and list items", () => {
  const out = render(<Markdown>{"# Stodex\n\nrendered by **ccb**\n\n- alpha\n- beta\n"}</Markdown>)
  expect(out).toContain("Stodex")
  expect(out).toContain("ccb")
  expect(out).toContain("alpha")
  expect(out).toContain("beta")
})

test("ported CCB Markdown table uses a grid when wide and key-value rows when narrow", () => {
  const table = [
    "| 项目 | 修改前 | 修改后（IC 风格） |",
    "|---|---|---|",
    "| 标题行 | ## **1. B ASCII码综合运算 容易 4527** | ## 1. B ASCII码综合运算 容易 4527（半角空格、无加粗） |",
    "| 题干 | 题 2/3/7/17 带\"题目描述：\"前缀 | 删除前缀（与 IC 卷一致） |",
    "| 代码风格 | 混用 K&R（int main() {）与 Allman | 统一 Allman（int main() 换行 {）+ 4 空格缩进 |",
    "| 循环写法 | 题 13 单行 for、题 15/19 单行分支 | 花括号多行 |",
    "| 选项排版 | A/B 间大量缺空行、题 1/2 间 3 个空行 | 全部统一空行 |",
    "| 代码选项 | 题 2/3/17 行尾残留空格 | 已清理、缩进统一 |",
  ].join("\n")
  const wide = render(<Markdown>{table}</Markdown>, 180)
  const narrow = render(<Markdown>{table}</Markdown>, 40)
  const compactNarrow = narrow.replace(/\s/g, "")

  expect(wide).toContain("┌")
  expect(wide).toContain("┬")
  expect(wide).toContain("ASCII码综合运算")
  expect(wide).not.toContain("|---|---|---|")
  expect(narrow).not.toContain("┌")
  expect(compactNarrow).toContain("项目:标题行")
  expect(compactNarrow).toContain("修改前:##1.BASCII码综合运算容易4527")
  expect(compactNarrow).toContain("修改后（IC风格）:##1.BASCII码综合运算容易4527")
})

test("ported CCB StructuredDiff renders added and removed lines", () => {
  const out = render(
    <StructuredDiff
      patch={{
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 2,
        lines: ["-const before = 1", "+const after = 2", "+const extra = 3"],
      }}
      dim={false}
      filePath="demo.ts"
      firstLine={null}
      width={72}
    />,
  )
  expect(out).toContain("before")
  expect(out).toContain("after")
  expect(out).toContain("extra")
})

test("context progress keeps dotted partial cells and the current grayscale palette", () => {
  const previousLevel = chalk.level
  chalk.level = 3
  const twoPercent = renderRaw(<ContextProgress used={2_000} limit={100_000} />)
  const fortyThreePercent = renderRaw(<ContextProgress used={43_000} limit={100_000} />)
  chalk.level = previousLevel

  expect(stripAnsi(twoPercent)).toContain(`${"░".repeat(10)} 2%`)
  expect(twoPercent).toContain("\u001b[38;2;105;105;105m")
  expect(twoPercent).toContain("\u001b[38;2;84;84;84m")
  expect(stripAnsi(fortyThreePercent)).toContain(`▓▓▓▓${"░".repeat(6)} 43%`)
  expect(fortyThreePercent).toContain("\u001b[38;2;126;126;126m")
  expect(fortyThreePercent).not.toMatch(/[▏▎▍▌▋▊▉█]/)
})

test("context progress identifies a fallback window as a local budget", () => {
  const unknown = stripAnsi(renderRaw(<ContextProgress limit={100_000} />))
  expect(unknown).toContain("—")
  expect(unknown).not.toContain("0%")
  const output = stripAnsi(renderRaw(<ContextProgress used={32_768} limit={65_536} localBudget />))
  expect(output.replace(/\s/g, "")).toContain("50%localbudget")
  expect(stripAnsi(renderRaw(<ContextProgress used={32_768} limit={65_536} />)).replace(/\s/g, "")).not.toContain("localbudget")
})

test("Edit tool renders success color and muted red-green word diff", () => {
  const previous = process.env.COLORTERM
  const previousLevel = chalk.level
  process.env.COLORTERM = "truecolor"
  chalk.level = 3
  const raw = renderRaw(
    <ToolMessage
      part={toolPart(
        "edit",
        {
          path: "src/demo.ts",
          oldString: "const value = 1",
          newString: "const value = 2",
        },
        {
          files: [
            {
              file: "src/demo.ts",
              additions: 1,
              deletions: 1,
              patch: [
                "Index: src/demo.ts",
                "===================================================================",
                "--- src/demo.ts",
                "+++ src/demo.ts",
                "@@ -1,1 +1,1 @@",
                "-const value = 1",
                "+const value = 2",
              ].join("\n"),
            },
          ],
        },
      )}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
    100,
  )
  if (previous === undefined) delete process.env.COLORTERM
  else process.env.COLORTERM = previous
  chalk.level = previousLevel

  const plain = stripAnsi(raw)
  const compact = plain.replace(/\s/g, "")
  expect(compact).toContain(`Update(${join("src", "demo.ts")})`.replace(/\s/g, ""))
  expect(compact).toContain("Added1line,removed1line")
  expect(raw).toContain("\u001b[38;2;78;186;101m")
  expect(raw).toContain("\u001b[48;2;28;48;34m")
  expect(raw).toContain("\u001b[48;2;58;30;32m")
  expect(raw).toContain("\u001b[48;2;40;72;47m")
  expect(raw).toContain("\u001b[48;2;85;40;43m")
})

test.each(["todowrite", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate"])("%s hides successful updates but shows failures", (name) => {
  const failed = render(
    <ToolMessage
      part={toolPart(name, { todos: [] }, {}, "error", "Unable to update todos")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  )
  expect(failed.replace(/\s/g, "")).toContain("Unabletoupdatetodos")
  expect(render(
    <ToolMessage
      part={toolPart(name, { todos: [] }, {}, "completed", "updated")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  )).not.toContain("updated")
})

test("Windows Terminal diff keeps muted truecolor without COLORTERM", () => {
  const previous = { colorterm: process.env.COLORTERM, session: process.env.WT_SESSION }
  delete process.env.COLORTERM
  process.env.WT_SESSION = "diff-test"
  try {
    const diff = new ColorDiff({ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] }, null, "test.txt", null)
    const raw = diff.render("dark", 40, false)!.join("\n")
    expect(raw).toContain("\u001b[48;2;28;48;34m")
    expect(raw).toContain("\u001b[48;2;58;30;32m")
    expect(raw).not.toContain("\u001b[48;5;22m")
    const ansi = diff.render("dark-ansi", 40, false)!.join("\n")
    expect(ansi).not.toContain("\u001b[48;2;")
    expect(stripAnsi(ansi)).toBe(stripAnsi(raw))
  } finally {
    if (previous.colorterm === undefined) delete process.env.COLORTERM
    else process.env.COLORTERM = previous.colorterm
    if (previous.session === undefined) delete process.env.WT_SESSION
    else process.env.WT_SESSION = previous.session
  }
})

test("CCB Bash tool uses the Bash header and running response style", () => {
  const out = render(
    <ToolMessage
      part={toolPart("bash", { command: "bun typecheck" }, {}, "running")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  )
  expect(out.replace(/\s/g, "")).toContain("Bash(buntypecheck)")
  expect(out).toContain("Running…")
})

test("CCB Bash progress renders the Claude output tail, line count, timing, timeout, and bytes", () => {
  const out = render(
    <ToolMessage
      part={toolPart(
        "bash",
        { command: "bun test" },
        {
          toolUseID: "bash-progress-0",
          type: "bash_progress",
          output: "three\nfour\nfive\nsix\nseven",
          fullOutput: "one\ntwo\nthree\nfour\nfive\nsix\nseven",
          elapsedTimeSeconds: 2,
          totalLines: 20,
          totalBytes: 2048,
          timeoutMs: 10_000,
        },
        "running",
      )}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  )
  const compact = out.replace(/\s/g, "")

  expect(out).not.toContain("one")
  expect(out).toContain("three")
  expect(out).toContain("seven")
  expect(compact).toContain("~20lines")
  expect(compact).toContain("(2s·timeout10s)")
  expect(compact).toContain("2KB")
})

test("CCB permission failures render the durable rejected and denied states", () => {
  const rejected = render(
    <ToolMessage
      part={toolPart(
        "bash",
        { command: "bun test" },
        {},
        "error",
        "The user rejected permission to use this specific tool call.",
      )}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  )
  const denied = render(
    <ToolMessage
      part={toolPart(
        "bash",
        { command: "bun test" },
        { permissionDecision: "denied" },
        "error",
        "The user has specified a rule which prevents you from using this specific tool call.",
      )}
      contentExpanded
      suppressExpandHint
    />,
  )

  expect(rejected).toContain("Tooluserejected")
  expect(rejected).not.toContain("Theuserrejectedpermission")
  expect(denied).toContain("Toolusedenied")
  expect(denied).not.toContain("Theuserhasspecifiedarule")
})

test("V2 interrupted tool results use Claude's interruption affordance", () => {
  const out = render(
    <ToolMessage
      part={toolPart("bash", { command: "sleep" }, {}, "error", "Tool execution interrupted")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  )
  const compact = out.replace(/\s/g, "")
  expect(compact).toContain("Interrupted·WhatshouldStodexdoinstead?")
  expect(compact).not.toContain("Toolexecutioninterrupted")
})

test("V2 completed tool content projects text instead of a JSON content array", () => {
  const messages = adaptSessionMessages(
    [
      {
        type: "assistant",
        id: "msg_v2_tool_text",
        time: { created: 1, completed: 2 },
        agent: "general",
        model: { providerID: "openai", id: "gpt-5.6" },
        content: [
          {
            type: "tool",
            id: "call_v2_tool_text",
            name: "bash",
            state: {
              status: "completed",
              input: { command: "Write-Output hello" },
              content: [
                { type: "text", text: "hello" },
                { type: "text", text: "Command exited with code 0." },
              ],
              structured: { exit: 0, truncated: false },
            },
            time: { created: 1, completed: 2 },
          },
        ],
      } satisfies SessionMessage,
    ],
    undefined,
  )
  const part = messages[0]?.parts[0]
  if (part?.type !== "tool" || part.state.status !== "completed") throw new Error("expected completed tool")

  expect(part.state.output).toBe("hello\nCommand exited with code 0.")
  expect(part.state.output).not.toContain('"type":"text"')
})

test("CCB Search result follows the transcript collapse and expansion state", () => {
  const part = toolPart(
    "grep",
    { pattern: "难度标注错误" },
    {},
    "completed",
    "Line 29: 类型转换\nSEARCH_2\nSEARCH_3\nSEARCH_4\nSEARCH_5\nSEARCH_TAIL",
  )
  const main = render(
    <ToolMessage part={part} contentExpanded={false} suppressExpandHint={false} />,
  ).replace(/\s/g, "")
  const detail = render(
    <ToolMessage part={part} contentExpanded={false} suppressExpandHint={true} />,
  ).replace(/\s/g, "")
  const expanded = render(
    <ToolMessage part={part} contentExpanded={true} suppressExpandHint={true} />,
  ).replace(/\s/g, "")

  expect(main).toContain("(ctrl+otoexpand)")
  expect(detail).toContain("…+")
  expect(detail).not.toContain("ctrl+otoexpand")
  expect(detail).not.toContain("SEARCH_TAIL")
  expect(expanded).toContain("SEARCH_TAIL")
})

test("CCB Write click expansion uses the same ten-line truncation boundary", () => {
  const tenLines = Array.from({ length: 10 }, (_, index) => `LINE_${index + 1}`).join("\n")
  const elevenLines = Array.from({ length: 11 }, (_, index) => `LINE_${index + 1}`).join("\n")

  expect(isToolResultTruncated(toolPart("write", { file_path: "review.md", content: tenLines }, {}))).toBe(false)
  expect(
    isToolResultTruncated(toolPart("write", { file_path: "review.md", content: `${tenLines}\n` }, {})),
  ).toBe(false)
  expect(isToolResultTruncated(toolPart("write", { file_path: "review.md", content: elevenLines }, {}))).toBe(true)
})

test("CCB WebFetch and WebSearch render real Stodex result boundaries", () => {
  const fetch = render(
    <ToolMessage
      part={toolPart("webfetch", { url: "https://example.com" }, {}, "completed", "hello")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  ).replace(/\s/g, "")
  const search = render(
    <ToolMessage
      part={toolPart("websearch", { query: "stodex" }, { provider: "exa" }, "completed", "results")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  ).replace(/\s/g, "")

  expect(fetch).toContain("Fetch(https://example.com)")
  expect(fetch).toContain("Received5B")
  expect(fetch).not.toContain("200")
  expect(search).toContain('WebSearch("stodex")')
  expect(search).toContain("Did1searchin1ms")
  expect(search).not.toContain("results")
})

test.each([
  { label: "missing duration", metadata: { provider: "exa" }, start: undefined, end: 1000, summary: "Did1search" },
  { label: "infinite duration", metadata: { provider: "exa", durationSeconds: Infinity }, start: 500, end: 1000, summary: "Did1searchin500ms" },
  { label: "native groups", metadata: { results: [{ tool_use_id: "a", content: [] }, { tool_use_id: "b", content: [] }], durationSeconds: 2 }, start: 500, end: 1000, summary: "Did2searchesin2s" },
])("WebSearch fallback shares Claude's summary for $label", (value) => {
  const part = toolPart("websearch", { query: "stodex" }, value.metadata, "completed", "Search results")
  const output = render(<ToolMessage part={{ ...part, state: { ...part.state, time: { start: value.start, end: value.end } } } as ToolPart}
    contentExpanded={false} suppressExpandHint={false} />).replace(/\s/g, "")
  expect(output).toContain(value.summary)
  expect(output).not.toMatch(/NaN|Infinity/)
  if (value.summary === "Did1search") expect(output).not.toContain("Did1searchin")
})

test("CCB Skill and Question render dedicated completion messages", () => {
  const skill = render(
    <ToolMessage
      part={toolPart("skill", { name: "review" }, { name: "review", dir: "skills/review" }, "completed", "raw skill")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  ).replace(/\s/g, "")
  const question = render(
    <ToolMessage
      part={toolPart(
        "question",
        { questions: [{ question: "Proceed?" }] },
        { answers: [["Yes"]] },
        "completed",
        "raw answer envelope",
      )}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  ).replace(/\s/g, "")

  expect(skill).toContain("Skill(review)")
  expect(skill).toContain("Successfullyloadedskill")
  expect(skill).not.toContain("rawskill")
  expect(question).toContain("UseransweredStodex'squestions:")
  expect(question).toContain("Proceed?→Yes")
  expect(question).not.toContain("rawanswerenvelope")
})

test("CCB LSP result collapses to counts and expands the real payload", () => {
  const part = toolPart(
    "lsp",
    { operation: "findReferences", filePath: "src/demo.ts", line: 4, character: 2 },
    { result: [{ uri: "file:///demo.ts" }, { uri: "file:///other.ts" }] },
    "completed",
    '[{"uri":"file:///demo.ts"},{"uri":"file:///other.ts"}]',
  )
  const collapsed = render(
    <ToolMessage part={part} contentExpanded={false} suppressExpandHint={false} />,
  ).replace(/\s/g, "")
  const expanded = render(
    <ToolMessage part={part} contentExpanded suppressExpandHint />,
  ).replace(/\s/g, "")

  expect(collapsed).toContain('LSP(operation:"findReferences",file:')
  expect(collapsed).toContain("Found2referencesacross2files(ctrl+otoexpand)")
  expect(collapsed).not.toContain("file:///demo.ts")
  expect(expanded).toContain("file:///demo.ts")
})

test("CCB Agent result distinguishes background launch from foreground completion", () => {
  const background = render(
    <ToolMessage
      part={toolPart(
        "task",
        { subagent_type: "worker", description: "inspect code", prompt: "Read the implementation" },
        { background: true, sessionId: "child" },
        "completed",
        '<task id="child" state="running">\n<summary>Background task started</summary>\n<task_result>\nworking\n</task_result>\n</task>',
      )}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  ).replace(/\s/g, "")
  const completedPart = toolPart(
    "task",
    { subagent_type: "reviewer", description: "review code", prompt: "Review the implementation" },
    { sessionId: "child" },
    "completed",
    '<task id="child" state="completed">\n<task_result>\nReview passed\n</task_result>\n</task>',
  )
  const collapsed = render(
    <ToolMessage part={completedPart} contentExpanded={false} suppressExpandHint={false} />,
  ).replace(/\s/g, "")
  const expanded = render(
    <ToolMessage part={completedPart} contentExpanded suppressExpandHint />,
  ).replace(/\s/g, "")

  expect(background).toContain("Agent(inspectcode)")
  expect(background).toContain("Backgroundedagent(ctrl+otoexpand)")
  expect(collapsed).toContain("Done(1ms)")
  expect(collapsed).toContain("reviewer(reviewcode)")
  expect(collapsed).not.toContain("Reviewpassed")
  expect(expanded).toContain("Reviewtheimplementation")
  expect(expanded).toContain("Reviewpassed")
})

test("CCB Plan, Workflow, CodeMode, and Coordinator use dedicated result views", () => {
  const plan = render(
    <ToolMessage
      part={toolPart("plan_exit", {}, {}, "completed", "approved")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  ).replace(/\s/g, "")
  const workflow = render(
    <ToolMessage
      part={toolPart("workflow", { description: "research" }, { runId: "run-1" }, "completed", "Dynamic Workflow started")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  ).replace(/\s/g, "")
  const execute = render(
    <ToolMessage
      part={toolPart("execute", { code: "return tools.search()" }, { toolCalls: [{ tool: "search", status: "completed" }] }, "completed", "done")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  ).replace(/\s/g, "")
  const coordinator = render(
    <ToolMessage
      part={toolPart("coordinator_status", { action: "status" }, { running: 2 }, "completed", "2 tasks running\nfull details")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  ).replace(/\s/g, "")

  expect(plan).toContain("UserapprovedStodex'splan")
  expect(workflow).toContain("Workflow(research)")
  expect(workflow).toContain("Backgroundedworkflow(ctrl+otoexpand)")
  expect(execute).toContain("Done(1tooluse·1ms)")
  expect(coordinator).toContain("2tasksrunning(ctrl+otoexpand)")
  expect(coordinator).not.toContain("fulldetails")
})

test("CCB MCP fallback keeps compact input values and truncates output", () => {
  const out = render(
    <ToolMessage
      part={toolPart("mcp_search", { query: "q".repeat(100) }, {}, "completed", "MCP_1\nMCP_2\nMCP_3\nMCP_4\nMCP_5\nMCP_TAIL")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  ).replace(/\s/g, "")

  expect(out).toContain("mcp_search(query:")
  expect(out).toContain("…")
  expect(out).toContain("ctrl+otoexpand")
  expect(out).not.toContain("MCP_TAIL")
})

test("CCB MCP fallback renders progress, empty, image, and rich JSON boundaries", () => {
  const running = render(
    <ToolMessage
      part={toolPart("server_search", { query: "stodex" }, {}, "running")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  ).replace(/\s/g, "")
  const empty = render(
    <ToolMessage
      part={toolPart("server_empty", {}, {}, "completed", "")}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  ).replace(/\s/g, "")
  const flat = render(
    <ToolMessage
      part={toolPart("server_status", {}, {}, "completed", '{"status":"ready","count":2}')}
      contentExpanded={false}
      suppressExpandHint={false}
    />,
  ).replace(/\s/g, "")
  const richPart = toolPart("server_image", {}, {}, "completed", "")
  if (richPart.state.status === "completed") {
    richPart.state.attachments = [{
      id: "file-image",
      sessionID: "session",
      messageID: "message",
      type: "file",
      mime: "image/png",
      url: "data:image/png;base64,AA==",
    }]
  }
  const image = render(
    <ToolMessage part={richPart} contentExpanded={false} suppressExpandHint={false} />,
  ).replace(/\s/g, "")

  expect(running).toContain("Running…")
  expect(empty).toContain("(Nocontent)")
  expect(flat).toContain("status:ready")
  expect(flat).toContain("count:2")
  expect(flat).not.toContain('{"status"')
  expect(image).toContain("[Image]")
})

test("CCB question choices align wrapped labels and descriptions", () => {
  const out = render(
    <SelectList
      items={[
        {
          value: "spec",
          prefix: "[ ]",
          label: "只写任务说明书 (推荐)",
          description: "minm 文件夹里写一份完整的任务说明书（需求背景、功能要求、技术约束、验收标准）",
        },
        {
          value: "app",
          prefix: "[ ]",
          label: "直接实现应用代码",
          description: "minm 文件夹里直接实现完整的记账和待办 Web 应用代码，可直接运行",
        },
      ]}
      numbered={false}
      descriptionLayout="below"
      onSelect={() => {}}
      onCancel={() => {}}
    />,
    46,
    false,
  )
  const lines = out.split(/\r?\n/)

  expect(lines.some((line) => line.startsWith(`${figures.pointer} [ ] 只写任务说明书`))).toBe(true)
  expect(lines.some((line) => line.startsWith("      minm 文件夹里写一份"))).toBe(true)
  expect(lines.some((line) => line.startsWith("  [ ] 直接实现应用代码"))).toBe(true)
  expect(lines.some((line) => line.startsWith("      minm 文件夹里直接实现"))).toBe(true)
})

function toolPart(
  tool: string,
  input: Record<string, unknown>,
  metadata: Record<string, unknown>,
  status: "running" | "completed" | "error" = "completed",
  output = "",
): ToolPart {
  return {
    id: `part-${tool}`,
    sessionID: "session",
    messageID: "message",
    type: "tool",
    callID: `call-${tool}`,
    tool,
    state:
      status === "running"
        ? { status, input, metadata, time: { start: 1 } }
        : status === "error"
          ? { status, input, metadata, error: output, time: { start: 1, end: 2 } }
        : { status, input, output, title: tool, metadata, time: { start: 1, end: 2 } },
  }
}
