import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import React from "react"
import { Box, Text, renderSync, useInput, useTerminalFocus } from "../../index.js"
import instances from "../../core/instances.js"

test("focus changes do not repaint fullscreen content without a focus consumer", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 30, rows: 6, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))

  function FocusProbe() {
    useInput(() => {})
    return (
      <Box width={30} height={6}>
        <Text>FOCUS_REPAINT_SENTINEL</Text>
      </Box>
    )
  }

  const instance = renderSync(<FocusProbe />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })

  try {
    await Bun.sleep(20)
    instances.get(stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    instance.rerender(<FocusProbe />)
    await Bun.sleep(20)
    chunks.length = 0

    stdin.write("\u001b[O")
    stdin.write("\u001b[I")
    await Bun.sleep(20)

    expect(chunks.join("")).toBe("")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("focus changes update terminal focus consumers", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 30, rows: 6, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))

  function FocusProbe() {
    useInput(() => {})
    const focused = useTerminalFocus()
    return (
      <Box width={30} height={6}>
        <Text>{focused ? "FOCUSED" : "BLURRED"}</Text>
      </Box>
    )
  }

  const instance = renderSync(<FocusProbe />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })

  try {
    await Bun.sleep(20)
    chunks.length = 0

    stdin.write("\u001b[O")
    await Bun.sleep(20)
    expect(chunks.join("")).toContain("BLURRED")

    chunks.length = 0
    stdin.write("\u001b[I")
    await Bun.sleep(20)
    expect(chunks.join("")).toContain("FOCUSED")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
