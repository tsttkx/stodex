import { expect, test } from "bun:test"
import React from "react"
import { PassThrough } from "node:stream"
import { AlternateScreen, Box, instances, renderSync, ThemeProvider } from "@anthropic/ink"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import { EffortScale } from "../src-claude/components/EffortPanel/EffortPanel"

test.each([100, 60])("effort scale keeps the selected arrow aligned at %s columns", async columns => {
  const previous = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const stdout = Object.assign(new PassThrough(), { columns, rows: 15, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const levels = ["low", "medium", "high", "xhigh", "max"]
  const view = (selected: string) => <ThemeProvider initialState="dark"><AlternateScreen><Box paddingX={1}>
    <EffortScale levels={levels} selected={selected} />
  </Box></AlternateScreen></ThemeProvider>
  const instance = renderSync(view("low"), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream)
  const screen = () => {
    const frame = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
    return Array.from({ length: frame.height }, (_, y) => Array.from({ length: frame.width }, (_, x) => cellAt(frame, x, y)?.char ?? "").join(""))
  }
  try {
    ink?.setAltScreenActive(true)
    instance.rerender(view("high"))
    await Bun.sleep(80)
    const rows = screen()
    expect(rows.join("\n")).toContain("Faster")
    expect(rows.join("\n")).toContain("Smarter")
    expect(rows.join("\n")).toContain("ultracode")
    expect(rows.join("\n")).toContain("xhigh + workflows")
    expect(rows.find(row => row.includes("▲"))?.indexOf("▲")).toBe(23)
    expect(rows.find(row => row.includes("medium"))).toContain("high")
    await Bun.write(`../../.tmp/effort-panel/preview-${columns}.txt`, rows.join("\n"))
    instance.rerender(view("max"))
    await Bun.sleep(80)
    expect(screen().find(row => row.includes("▲"))?.indexOf("▲")).toBe(41)
    expect(screen().join("\n").match(/▲/g)).toHaveLength(1)
  } finally {
    instance.unmount()
    instance.cleanup()
    if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previous
  }
})
