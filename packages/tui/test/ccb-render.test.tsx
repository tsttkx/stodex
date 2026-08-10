import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import stripAnsi from "strip-ansi"
import { Markdown } from "../src-ink/markdown"
import { SelectList } from "../src-ink/select-list"
import { StructuredDiff } from "../src-ink/structured-diff"

function render(node: React.ReactNode, columns = 80, isTTY = true) {
  const stdout = Object.assign(new PassThrough(), { columns, rows: 24, isTTY })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      {node}
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  const output = stripAnsi(chunks.join(""))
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
