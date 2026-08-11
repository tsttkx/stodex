import { expect, test } from "bun:test"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import chalk from "chalk"
import React from "react"
import stripAnsi from "strip-ansi"
import { ContextProgress } from "../src-ink/context-progress"
import { Markdown } from "../src-ink/markdown"
import { SelectList } from "../src-ink/select-list"
import { StructuredDiff } from "../src-ink/structured-diff"
import { ToolMessage } from "../src-ink/tool-message"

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

test("ported CCB Markdown renders headings, emphasis and list items", () => {
  const out = render(<Markdown>{"# Stodex\n\nrendered by **ccb**\n\n- alpha\n- beta\n"}</Markdown>)
  expect(out).toContain("Stodex")
  expect(out).toContain("ccb")
  expect(out).toContain("alpha")
  expect(out).toContain("beta")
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

test("context progress keeps one dotted glyph while increasing its CCB theme color", () => {
  const previousLevel = chalk.level
  chalk.level = 3
  const twoPercent = renderRaw(<ContextProgress used={2_000} limit={100_000} />)
  const fortyThreePercent = renderRaw(<ContextProgress used={43_000} limit={100_000} />)
  chalk.level = previousLevel

  expect(stripAnsi(twoPercent)).toContain(`${"░".repeat(10)} 2%`)
  expect(twoPercent).toContain("\u001b[38;2;99;103;139m")
  expect(twoPercent).toContain("\u001b[38;2;80;83;112m")
  expect(stripAnsi(fortyThreePercent)).toContain(`▓▓▓▓${"░".repeat(6)} 43%`)
  expect(fortyThreePercent).toContain("\u001b[38;2;119;124;167m")
  expect(fortyThreePercent).not.toMatch(/[▏▎▍▌▋▊▉█]/)
})

test("CCB Edit tool renders success color and full red-green word diff", () => {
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
  expect(raw).toContain("\u001b[48;2;2;40;0m")
  expect(raw).toContain("\u001b[48;2;61;1;0m")
  expect(raw).toContain("\u001b[48;2;4;71;0m")
  expect(raw).toContain("\u001b[48;2;92;2;0m")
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

  expect(lines.some((line) => line.startsWith("  [ ] 只写任务说明书"))).toBe(true)
  expect(lines.some((line) => line.startsWith("      minm 文件夹里写一份"))).toBe(true)
  expect(lines.some((line) => line.startsWith("  [ ] 直接实现应用代码"))).toBe(true)
  expect(lines.some((line) => line.startsWith("      minm 文件夹里直接实现"))).toBe(true)
})

function toolPart(
  tool: string,
  input: Record<string, unknown>,
  metadata: Record<string, unknown>,
  status: "running" | "completed" = "completed",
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
        : { status, input, output: "", title: tool, metadata, time: { start: 1, end: 2 } },
  }
}
