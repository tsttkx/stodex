import { expect, test } from "bun:test"
import chalk from "chalk"
import { PassThrough } from "node:stream"
import React from "react"
import { renderSync } from "../../index.js"
import Box from "../../components/Box.js"
import Text from "../../components/Text.js"
import { Ansi } from "../Ansi.js"
import type { DOMElement } from "../dom.js"
import type { Frame } from "../frame.js"
import instances from "../instances.js"
import { cellAt, type StylePool } from "../screen.js"

test("indented tool output fills the measured rows up to the following message", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 84, rows: 140, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const content = "abcdefghij".repeat(240) + "\r\n    warnings.warn("
  const view = (width: number) => (
    <Box flexDirection="column" width={width} paddingRight={5}>
      <Box overflowY="hidden">
        <Box flexShrink={0}><Text>{"  ⎿  "}</Text></Box>
        <Box flexShrink={1} flexGrow={1}><Text>{content}</Text></Box>
      </Box>
      <Text>FOLLOWING</Text>
    </Box>
  )
  const instance = renderSync(view(64), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }
  try {
    for (const width of [64, 40, 80]) {
      instance.rerender(view(width))
      await Bun.sleep(50)
      const screen = ink.frontFrame.screen
      const lines = Array.from({ length: screen.height }, (_, y) =>
        Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? "").join("").trimEnd(),
      )
      const last = lines.findIndex(line => line.includes("warnings.warn("))
      expect(last).toBeGreaterThan(30)
      expect(lines[last + 1]?.trim()).toBe("FOLLOWING")
      expect(lines.slice(0, last).every(line => line.trim() && line.length <= width - 5)).toBe(true)
      expect(lines.slice(0, last).map(line => line.slice(5)).join("")).toBe("abcdefghij".repeat(240))
    }
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("dim ANSI merges equivalent emphasis and refreshes text, color and wrapping after movement", async () => {
  const level = chalk.level
  chalk.level = 1
  const stdout = Object.assign(new PassThrough(), { columns: 40, rows: 10, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const content = Array.from({ length: 400 }, () => "plain \u001b[1m中文\u001b[22m ").join("")
  const view = (text: string, width: number, top: number) => <Box width={width} paddingTop={top}><Ansi dimColor>{text}</Ansi></Box>
  const instance = renderSync(view(content, 40, 0), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame; rootNode: DOMElement; stylePool: StylePool }
  const row = (y: number) => Array.from({ length: 40 }, (_, x) => cellAt(ink.frontFrame.screen, x, y)?.char ?? "").join("")
  const count = (node: DOMElement): number => 1 + node.childNodes.reduce((sum, child) => sum + (child.nodeName === "#text" ? 1 : count(child)), 0)
  try {
    await Bun.sleep(40)
    expect(count(ink.rootNode)).toBeLessThan(20)
    expect(row(0)).toContain("plain 中文")
    instance.rerender(view(content, 40, 1))
    await Bun.sleep(40)
    expect(row(1)).toContain("plain 中文")
    instance.rerender(view("\u001b[31mUPDATED\u001b[39m 中文 wrap end", 12, 1))
    await Bun.sleep(40)
    expect(row(1)).toContain("UPDATED")
    expect(row(2)).toContain("wrap end")
    const styled = cellAt(ink.frontFrame.screen, 0, 1)!
    expect(ink.stylePool.get(styled.styleId).map(style => style.code).join("")).toContain("\u001b[31m")
    expect(ink.stylePool.get(styled.styleId).map(style => style.code).join("")).toContain("\u001b[2m")
    instance.rerender(view("final", 40, 0))
    await Bun.sleep(40)
    expect(row(0).trim()).toBe("final")
  } finally {
    chalk.level = level
    instance.unmount()
    instance.cleanup()
  }
})
