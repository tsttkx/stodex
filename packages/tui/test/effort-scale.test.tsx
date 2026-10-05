import { expect, test } from "bun:test"
import React from "react"
import { PassThrough } from "node:stream"
import { AlternateScreen, Box, instances, renderSync, ThemeProvider } from "@anthropic/ink"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import type { StylePool } from "../../ink/src/core/screen"
import chalk from "chalk"
import { EffortScale } from "../src-claude/components/EffortPanel/EffortPanel"
import { getTheme } from "../src-claude/utils/theme"

test.each([100, 60, 160, 120])("effort scale centers its bar and distinguishes applied and candidate effort at %s columns", async columns => {
  const previous = process.env.CLAUDE_CODE_NO_FLICKER
  const previousColor = chalk.level
  chalk.level = 3
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const stdout = Object.assign(new PassThrough(), { columns, rows: 15, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const levels = [...(columns === 120 ? ["none"] : []), "low", "medium", "high", "xhigh", "max"]
  const view = (selected: string) => <ThemeProvider initialState="dark"><AlternateScreen><Box flexDirection="column" paddingX={1}>
    <EffortScale levels={levels} selected={selected} current="medium" />
  </Box></AlternateScreen></ThemeProvider>
  const instance = renderSync(view("low"), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream)
  const screen = () => {
    const frame = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
    return Array.from({ length: frame.height }, (_, y) => Array.from({ length: frame.width }, (_, x) => cellAt(frame, x, y)?.char ?? "").join(""))
  }
  const checkSelection = (label: string, color: "success" | "suggestion") => {
    const rows = screen()
    const y = rows.findIndex(row => row.includes("medium"))
    const x = rows[y]!.indexOf(label)
    const arrow = rows[y - 1]!.indexOf("▲")
    expect(arrow).toBeGreaterThanOrEqual(x)
    expect(arrow).toBeLessThan(x + label.length)
    expect(rows[y - 1]).toContain("─▲─")
    const renderer = ink as unknown as { frontFrame: Frame; stylePool: StylePool }
    const style = cellAt(renderer.frontFrame.screen, x, y)!.styleId
    expect(renderer.stylePool.get(style).map(value => value.code).join(" ")).toContain(`38;2;${getTheme("dark")[color].slice(4, -1).replaceAll(",", ";")}`)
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
    checkSelection("high", "suggestion")
    const headers = rows.find(row => row.includes("Faster"))!
    expect(Math.abs(headers.indexOf("Faster") - (columns - headers.lastIndexOf("Smarter") - "Smarter".length))).toBeLessThanOrEqual(1)
    expect(rows.find(row => row.includes("medium"))).toContain("high")
    await Bun.write(`../../.tmp/effort-panel/preview-${columns}.txt`, rows.join("\n"))
    instance.rerender(view("max"))
    await Bun.sleep(80)
    checkSelection("max", "suggestion")
    expect(screen().join("\n").match(/▲/g)).toHaveLength(1)
    instance.rerender(view("medium"))
    await Bun.sleep(80)
    checkSelection("medium", "success")
  } finally {
    instance.unmount()
    instance.cleanup()
    chalk.level = previousColor
    if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previous
  }
})
