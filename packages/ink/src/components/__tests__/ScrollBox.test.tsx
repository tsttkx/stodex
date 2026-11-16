import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import React, { createRef } from "react"
import type { Frame } from "../../core/frame.js"
import { isSynchronizedOutputSupported, renderSync } from "../../index.js"
import instances from "../../core/instances.js"
import { cellAt } from "../../core/screen.js"
import { setAppCallbacks } from "../App.js"
import Box from "../Box.js"
import ScrollBox, { type ScrollBoxHandle } from "../ScrollBox.js"
import Text from "../Text.js"

test("containsPoint uses the rendered viewport bounds", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 20, rows: 10, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const scrollRef = createRef<ScrollBoxHandle>()
  const instance = renderSync(
    <Box width={20} height={10} paddingLeft={3} paddingTop={2}>
      <Box width={10} height={2} overflow="hidden">
        <ScrollBox ref={scrollRef} width={10} height={3} flexDirection="column">
          <Box height={8} />
        </ScrollBox>
      </Box>
    </Box>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )

  try {
    await Bun.sleep(10)
    expect(scrollRef.current?.containsPoint(3, 2)).toBe(true)
    expect(scrollRef.current?.containsPoint(12, 3)).toBe(true)
    expect(scrollRef.current?.containsPoint(2, 2)).toBe(false)
    expect(scrollRef.current?.containsPoint(13, 3)).toBe(false)
    expect(scrollRef.current?.containsPoint(3, 4)).toBe(false)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("partial-width scrolling does not emit a full-row DECSTBM scroll", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 20, rows: 10, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  const scrollRef = createRef<ScrollBoxHandle>()
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(
    <Box width={20} height={10} flexDirection="row">
      <Box width={8} height={4} flexDirection="column">
        {Array.from({ length: 4 }, (_, index) => (
          <Text key={index}>left-{index}</Text>
        ))}
      </Box>
      <ScrollBox ref={scrollRef} width={12} height={4} flexDirection="column">
        {Array.from({ length: 8 }, (_, index) => (
          <Text key={index}>right-{index}</Text>
        ))}
      </ScrollBox>
    </Box>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )

  try {
    await Bun.sleep(20)
    instances.get(stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    await Bun.sleep(20)
    chunks.length = 0
    scrollRef.current?.scrollBy(1)
    await Bun.sleep(100)
    expect(chunks.join("")).not.toMatch(/\x1b\[\d+;\d+r/)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("full-width scrolling uses DECSTBM only on terminals with synchronized output", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 20, rows: 10, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  const scrollRef = createRef<ScrollBoxHandle>()
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(
    <ScrollBox ref={scrollRef} width={20} height={4} flexDirection="column">
      {Array.from({ length: 8 }, (_, index) => (
        <Text key={index}>line-{index}</Text>
      ))}
    </ScrollBox>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )

  try {
    await Bun.sleep(20)
    instances.get(stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    await Bun.sleep(20)
    chunks.length = 0
    scrollRef.current?.scrollBy(1)
    await Bun.sleep(100)
    expect(/\x1b\[\d+;\d+r/.test(chunks.join(""))).toBe(isSynchronizedOutputSupported())
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("scroll mutations mark scroll activity before the render drain", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 20, rows: 10, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const scrollRef = createRef<ScrollBoxHandle>()
  let activityCount = 0
  setAppCallbacks({ markScrollActivity: () => activityCount++ })
  const instance = renderSync(
    <ScrollBox ref={scrollRef} width={20} height={4} flexDirection="column">
      {Array.from({ length: 8 }, (_, index) => (
        <Text key={index}>line-{index}</Text>
      ))}
    </ScrollBox>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )

  try {
    await Bun.sleep(20)
    scrollRef.current?.scrollBy(1)
    expect(activityCount).toBe(1)
  } finally {
    setAppCallbacks({ markScrollActivity: () => {} })
    instance.unmount()
    instance.cleanup()
  }
})

test("scrollToBottom repaints content after jumping to the top", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 20, rows: 10, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const scrollRef = createRef<ScrollBoxHandle>()
  const instance = renderSync(
    <ScrollBox ref={scrollRef} width={20} height={4} flexDirection="column" stickyScroll>
      {Array.from({ length: 80 }, (_, index) => (
        <Text key={index}>line-{index.toString().padStart(2, "0")}</Text>
      ))}
    </ScrollBox>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  const currentScreen = () => {
    const frame = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }).frontFrame
      .screen
    return Array.from({ length: frame.height }, (_, row) =>
      Array.from({ length: frame.width }, (_, column) => cellAt(frame, column, row)?.char ?? "").join(""),
    ).join("\n")
  }
  const waitFor = async (text: string) => {
    for (let waited = 0; waited < 2_000; waited += 20) {
      if (currentScreen().includes(text)) return
      await Bun.sleep(20)
    }
    throw new Error(`Timed out waiting for ${text}:\n${currentScreen()}`)
  }

  try {
    await waitFor("line-79")
    scrollRef.current?.scrollTo(0)
    await waitFor("line-00")
    scrollRef.current?.scrollToBottom()
    await waitFor("line-79")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
