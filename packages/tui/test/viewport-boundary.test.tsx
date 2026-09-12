import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import React from "react"
import { Box, Text, ThemeProvider, instances, renderSync } from "@anthropic/ink"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import { OffscreenFreeze } from "../src-claude/components/OffscreenFreeze"
import { InVirtualListContext } from "../src-claude/components/messageActions"

test.each([false, true])("offscreen content uses the host viewport and respects virtual-list updates (%s)", async (virtual) => {
  const stdout = Object.assign(new PassThrough(), { columns: 60, rows: 10, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  stdout.resume()
  const rendered: string[] = []
  function Content({ value }: { value: string }) {
    rendered.push(value)
    return <Text>{value}</Text>
  }
  const view = (value: string, overflow = true) => <ThemeProvider initialState="dark">
    <InVirtualListContext.Provider value={virtual}>
      <Box flexDirection="column">
        <OffscreenFreeze><Content value={value} /></OffscreenFreeze>
        {overflow && <Text>{Array.from({ length: 20 }, (_, index) => `filler-${index}`).join("\n")}</Text>}
        <Text>{`marker-${value}`}</Text>
      </Box>
    </InVirtualListContext.Provider>
  </ThemeProvider>
  const instance = renderSync(view("first"), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const frame = () => {
    const screen = (instances.get(stdout) as unknown as { frontFrame: Frame }).frontFrame.screen
    return Array.from({ length: screen.height }, (_, y) => Array.from({ length: screen.width }, (_, x) =>
      cellAt(screen, x, y)?.char ?? " ").join("")).join("\n")
  }
  const displayed = async (value: string) => {
    for (let waited = 0; waited < 3000 && !frame().includes(`marker-${value}`); waited += 20) await Bun.sleep(20)
    expect(frame()).toContain(`marker-${value}`)
  }
  try {
    await displayed("first")
    instance.rerender(view("measured"))
    await displayed("measured")
    instance.rerender(view("offscreen-update"))
    await displayed("offscreen-update")
    expect(rendered.includes("offscreen-update")).toBe(virtual)

    // Layout measurements settle on the next render after the viewport changes.
    instance.rerender(view("shorter", false))
    await displayed("shorter")
    instance.rerender(view("visible-measured", false))
    await displayed("visible-measured")
    instance.rerender(view("visible-update", false))
    await displayed("visible-update")
    expect(rendered).toContain("visible-update")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
