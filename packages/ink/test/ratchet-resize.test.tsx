import { expect, test } from "bun:test"
import { createRef } from "react"
import { PassThrough } from "node:stream"
import { Box, Ratchet, Text, measureElement, renderSync } from "../src/index"
import type { DOMElement } from "../src/core/dom"

test("Ratchet caps retained blank space to the resized terminal and still grows for content", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 60, rows: 20, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const wrapper = createRef<DOMElement>()
  const content = (lines: number) => (
    <Box ref={wrapper}>
      <Ratchet>
        <Text>{Array.from({ length: lines }, (_, i) => `row ${i}`).join("\n")}</Text>
      </Ratchet>
    </Box>
  )
  const instance = renderSync(content(15), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  try {
    await Bun.sleep(30)
    expect(measureElement(wrapper.current!).height).toBe(15)
    instance.rerender(content(2))
    await Bun.sleep(30)
    expect(measureElement(wrapper.current!).height).toBe(15)
    stdout.rows = 8
    stdout.emit("resize")
    await Bun.sleep(80)
    expect(measureElement(wrapper.current!).height).toBe(8)
    instance.rerender(content(12))
    await Bun.sleep(30)
    expect(measureElement(wrapper.current!).height).toBe(12)
    instance.rerender(content(2))
    await Bun.sleep(30)
    expect(measureElement(wrapper.current!).height).toBe(8)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
