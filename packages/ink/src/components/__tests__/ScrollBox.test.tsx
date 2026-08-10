import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import React, { createRef } from "react"
import { renderSync } from "../../index.js"
import instances from "../../core/instances.js"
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

test("full-width scrolling keeps the CCB DECSTBM optimization", async () => {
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
    expect(chunks.join("")).toMatch(/\x1b\[\d+;\d+r/)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
