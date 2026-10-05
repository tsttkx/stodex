import { expect, spyOn, test } from "bun:test"
import { PassThrough } from "node:stream"
import React from "react"
import { renderSync } from "../../index.js"
import Box from "../../components/Box.js"
import Text from "../../components/Text.js"
import ScrollBox from "../../components/ScrollBox.js"
import type { Frame } from "../frame.js"
import instances from "../instances.js"
import Output from "../output.js"
import { cellAt } from "../screen.js"

test.each([false, true])("shrinking and moving an opaque overlay restores the unchanged background (scroll=%s)", async (scroll) => {
  const stdout = Object.assign(new PassThrough(), { columns: 40, rows: 12, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const lines = Array.from({ length: 12 }, (_, row) => <Text key={row}>{`History row ${row}`}</Text>)
  const background = scroll
    ? <ScrollBox flexDirection="column" width={40} height={12} flexShrink={0}>{lines}</ScrollBox>
    : <Box flexDirection="column" width={40} height={12} flexShrink={0} overflow="hidden">{lines}</Box>
  const view = (top: number, height: number, text = "Overlay", left = 0, width = 40, parentTop = 0) => <Box width={40} height={12} flexDirection="column">
    {background}
    <Box width={40} height={1} flexShrink={0} marginTop={parentTop - 12}>
      <Box position="absolute" top={top} left={left} width={width} height={height} opaque><Text>{text}</Text></Box>
    </Box>
  </Box>
  const instance = renderSync(view(2, 10), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }
  const row = (y: number) => Array.from({ length: 40 }, (_, x) => cellAt(ink.frontFrame.screen, x, y)?.char ?? "").join("").trim()
  const blit = spyOn(Output.prototype, "blit")
  try {
    await Bun.sleep(40)
    expect(row(2)).toBe("Overlay")
    instance.rerender(view(2, 4))
    await Bun.sleep(40)
    expect(row(2)).toBe("Overlay")
    expect(row(7)).toBe("History row 7")
    instance.rerender(view(8, 4))
    await Bun.sleep(40)
    expect(row(2)).toBe("History row 2")
    expect(row(7)).toBe("History row 7")
    expect(row(8)).toBe("Overlay")
    instance.rerender(view(1, 4))
    await Bun.sleep(40)
    expect(row(8)).toBe("History row 8")
    expect(row(1)).toBe("Overlay")
    blit.mockClear()
    instance.rerender(view(1, 4, "Tick"))
    await Bun.sleep(40)
    expect(row(8)).toBe("History row 8")
    expect(row(1)).toBe("Tick")
    expect(blit.mock.calls.some(call => call[1] === 0 && call[2] === 0 && call[3] === 40 && call[4] === 12)).toBe(true)
    instance.rerender(view(1, 4, "Overlay", 20, 20))
    await Bun.sleep(40)
    expect(row(1)).toBe("History row 1       Overlay")
    instance.rerender(view(1, 4, "Overlay", 20, 20, 3))
    await Bun.sleep(40)
    expect(row(1)).toBe("History row 1")
    expect(row(4)).toBe("History row 4       Overlay")
  } finally {
    blit.mockRestore()
    instance.unmount()
    instance.cleanup()
  }
})

test.each(["hidden", "removed", "ancestor-hidden", "ancestor-removed"])("opaque overlay %s and return preserve the underlying history", async (mode) => {
  const stdout = Object.assign(new PassThrough(), { columns: 40, rows: 12, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const background = <Box flexDirection="column" width={40} height={12}>
    {Array.from({ length: 12 }, (_, row) => <Text key={row}>{`History row ${row}`}</Text>)}
  </Box>
  const view = (visible: boolean) => {
    const overlay = <Box position="absolute" top={2} left={mode.startsWith("ancestor-") ? -40 : 0} width={40} height={8} opaque display={mode === "hidden" && !visible ? "none" : "flex"}>
      <Text>Restore progress</Text>
    </Box>
    return <Box width={40} height={12}>
      {background}
      {(mode === "hidden" || mode === "ancestor-hidden" || visible) && (mode.startsWith("ancestor-")
        ? <Box display={mode === "ancestor-hidden" && !visible ? "none" : "flex"}>{overlay}</Box>
        : overlay)}
    </Box>
  }
  const instance = renderSync(view(true), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }
  const row = (y: number) => Array.from({ length: 40 }, (_, x) => cellAt(ink.frontFrame.screen, x, y)?.char ?? "").join("").trim()
  try {
    await Bun.sleep(40)
    expect(row(2)).toBe("Restore progress")
    for (let attempt = 0; attempt < 3; attempt++) {
      instance.rerender(view(false))
      await Bun.sleep(40)
      expect(row(2)).toBe("History row 2")
      expect(row(7)).toBe("History row 7")
      instance.rerender(view(true))
      await Bun.sleep(40)
      expect(row(2)).toBe("Restore progress")
      expect(row(7)).toBe("")
    }
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test.each([false, true])("updating content inside a transparent overlay preserves the uncovered history (scroll=%s)", async (scroll) => {
  const stdout = Object.assign(new PassThrough(), { columns: 40, rows: 12, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const lines = Array.from({ length: 12 }, (_, row) => <Text key={row}>{"0123456789".repeat(4)}</Text>)
  const background = scroll
    ? <ScrollBox flexDirection="column" width={40} height={12}>{lines}</ScrollBox>
    : <Box flexDirection="column" width={40} height={12} overflow="hidden">{lines}</Box>
  const view = (text: string, visible = true, footer = "Tick") => <Box width={40} height={12}>
    {background}
    <Box position="absolute" top={2} left={0} width={40} height={1} justifyContent="center" display={visible ? "flex" : "none"}>
      <Box opaque><Text>{text}</Text></Box>
    </Box>
    <Box position="absolute" top={11} left={0} width={40} height={1} opaque><Text>{footer}</Text></Box>
  </Box>
  const instance = renderSync(view("Restore progress"), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }
  const row = (y: number) => Array.from({ length: 40 }, (_, x) => cellAt(ink.frontFrame.screen, x, y)?.char ?? "").join("")
  const blit = spyOn(Output.prototype, "blit")
  try {
    await Bun.sleep(40)
    expect(row(2)).toBe("012345678901Restore progress890123456789")
    instance.rerender(view("Done"))
    await Bun.sleep(40)
    expect(row(2)).toBe("012345678901234567Done234567890123456789")
    expect(row(3)).toBe("0123456789".repeat(4))
    instance.rerender(view("Wait"))
    await Bun.sleep(40)
    expect(row(2)).toBe("012345678901234567Wait234567890123456789")
    instance.rerender(view("Restore progress"))
    await Bun.sleep(40)
    expect(row(2)).toBe("012345678901Restore progress890123456789")
    instance.rerender(view("Restore progress", false))
    await Bun.sleep(40)
    expect(row(2)).toBe("0123456789".repeat(4))
    blit.mockClear()
    instance.rerender(view("Restore progress", false, "Tock"))
    await Bun.sleep(40)
    expect(row(2)).toBe("0123456789".repeat(4))
    expect(row(11).trim()).toBe("Tock")
    expect(blit.mock.calls.some(call => call[1] === 0 && call[2] === 0 && call[3] === 40 && call[4] === 12)).toBe(true)
  } finally {
    blit.mockRestore()
    instance.unmount()
    instance.cleanup()
  }
})
