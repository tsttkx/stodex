import { expect, spyOn, test } from "bun:test"
import chalk from "chalk"
import { PassThrough } from "node:stream"
import React from "react"
import { renderSync } from "../../index.js"
import type { Frame } from "../../core/frame.js"
import instances from "../../core/instances.js"
import Output from "../../core/output.js"
import { cellAt } from "../../core/screen.js"
import Box from "../Box.js"
import ScrollBox from "../ScrollBox.js"
import Text from "../Text.js"

test("consecutive row selections clear the previous full-width background without a forced redraw", async () => {
  const chalkLevel = chalk.level
  chalk.level = 1
  const stdout = Object.assign(new PassThrough(), { columns: 20, rows: 6, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const rows = (selected: number) => (
    <ScrollBox width={20} height={3} flexDirection="column">
      {["first", "second", "third"].map((label, index) => (
        <Box key={label} width={20} height={1} backgroundColor={index === selected ? "ansi:blue" : undefined}>
          <Text>{label}</Text>
        </Box>
      ))}
    </ScrollBox>
  )
  const instance = renderSync(rows(0), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })

  try {
    await Bun.sleep(20)
    instances.get(stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    await Bun.sleep(20)
    instance.rerender(rows(1))
    await Bun.sleep(100)
    const selectedSecond = (
      instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as {
        frontFrame: Frame
      }
    ).frontFrame.screen
    expect(cellAt(selectedSecond, 19, 1)?.styleId).not.toBe(cellAt(selectedSecond, 19, 0)?.styleId)
    chunks.length = 0
    instance.rerender(rows(2))
    await Bun.sleep(100)

    const screen = (
      instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as {
        frontFrame: Frame
      }
    ).frontFrame.screen
    const styles = [0, 1, 2].map((row) => cellAt(screen, 0, row)?.styleId)
    expect(screen.damage?.width).toBeGreaterThanOrEqual(20)
    expect(styles[0]).toBe(styles[1])
    expect(styles[2]).not.toBe(styles[1])
    const output = chunks.join("")
    const second = output.indexOf("second")
    const third = output.indexOf("third", second)
    expect(second).toBeGreaterThanOrEqual(0)
    expect(third).toBeGreaterThan(second)
    expect(output.slice(second + "second".length, third)).toMatch(/(?: {14}|\x1b\[K)/)
  } finally {
    chalk.level = chalkLevel
    instance.unmount()
    instance.cleanup()
  }
})

test("ancestor background transitions repaint cached descendants while unrelated siblings still blit", async () => {
  const level = chalk.level
  chalk.level = 1
  const stdout = Object.assign(new PassThrough(), { columns: 40, rows: 8, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const descendant = (
    <Box>
      <Box>
        <Text>cached text</Text>
      </Box>
    </Box>
  )
  const sibling = (
    <Box width={20} height={2} overflow="hidden">
      <Text>stable sibling</Text>
    </Box>
  )
  const view = (backgroundColor?: "ansi:blue" | "ansi:red") => (
    <Box>
      <Box width={20} height={2} backgroundColor={backgroundColor} overflow="hidden">
        {descendant}
      </Box>
      {sibling}
    </Box>
  )
  const instance = renderSync(view(), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const blit = spyOn(Output.prototype, "blit")
  const screen = () =>
    (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }).frontFrame.screen
  try {
    await Bun.sleep(50)
    instances.get(stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    await Bun.sleep(50)
    const normal = cellAt(screen(), 0, 0)?.styleId
    instance.rerender(view("ansi:blue"))
    await Bun.sleep(50)
    const blue = cellAt(screen(), 0, 0)?.styleId
    expect(blue).not.toBe(normal)
    instance.rerender(view("ansi:red"))
    await Bun.sleep(50)
    expect(cellAt(screen(), 0, 0)?.styleId).not.toBe(blue)
    blit.mockClear()
    instance.rerender(view())
    await Bun.sleep(50)
    expect(cellAt(screen(), 0, 0)?.styleId).toBe(normal)
    expect(cellAt(screen(), 19, 0)?.styleId).toBe(normal)
    expect(cellAt(screen(), 20, 0)?.char).toBe("s")
    expect(blit.mock.calls.some((call) => call[1] === 20 && call[2] === 0 && call[3] === 20)).toBe(true)
  } finally {
    blit.mockRestore()
    instance.unmount()
    instance.cleanup()
    chalk.level = level
  }
})
