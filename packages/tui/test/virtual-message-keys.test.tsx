import { expect, spyOn, test } from "bun:test"
import React, { useState } from "react"
import { PassThrough } from "node:stream"
import type { UUID } from "node:crypto"
import { Box, instances, renderSync, ScrollBox, Text, ThemeProvider, type ScrollBoxHandle } from "@anthropic/ink"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import { VirtualMessageList } from "../src-claude/components/VirtualMessageList"
import type { RenderableMessage } from "../src-claude/types/message"

function message(id: string): RenderableMessage {
  return {
    type: "assistant",
    uuid: id as UUID,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: {
      id,
      role: "assistant",
      content: [{ type: "text", text: id }],
      model: "test",
    },
  } as RenderableMessage
}

function Row({ message }: { message: RenderableMessage }) {
  const [mountedAs] = useState(message.uuid)
  return (
    <Text>
      {message.uuid} mounted:{mountedAs}
    </Text>
  )
}
const renderItem = (message: RenderableMessage) => <Row message={message} />

test("virtual message keys follow prompt/transcript expansion and collapse", async () => {
  const user = message("user")
  const final = message("final")
  const collapsed = [user, message("collapsed"), final]
  const expanded = [
    user,
    message("thinking-1"),
    message("tool-1"),
    message("result-1"),
    message("thinking-2"),
    message("tool-2"),
    message("result-2"),
    final,
  ]
  const h = renderList(collapsed)
  try {
    await h.expectRows(collapsed)
    await h.update(expanded)
    await h.expectRows(expanded)
    await h.update(collapsed)
    await h.expectRows(collapsed)
    await h.update(expanded)
    await h.expectRows(expanded)
    expect(h.errors).toEqual([])
  } finally {
    h.cleanup()
  }
})

test("virtual message keys invalidate a same-length middle replacement", async () => {
  const original = [message("first"), message("middle"), message("last")]
  const replacement = [original[0]!, message("new-middle"), original[2]!]
  const h = renderList(original)
  try {
    await h.expectRows(original)
    await h.update(replacement)
    await h.expectRows(replacement)
    expect(h.errors).toEqual([])
  } finally {
    h.cleanup()
  }
})

test("virtual message key cache only allocates new keys for an actual append", async () => {
  const original = [message("first"), message("middle"), message("last")]
  const h = renderList(original)
  try {
    await h.expectRows(original)
    const before = h.keyCalls.length
    await h.update(original)
    expect(h.keyCalls.length).toBe(before)
    h.scroll.current?.scrollBy(1)
    await Bun.sleep(80)
    expect(h.keyCalls.length).toBe(before)
    const appended = [...original, message("appended")]
    await h.update(appended)
    await h.expectRows(appended)
    expect(h.keyCalls.slice(before)).toEqual(["appended"])
    // A streamed update may replace the object while preserving its row key.
    const updated = [...original, { ...appended[3]! }]
    await h.update(updated)
    await h.expectRows(updated)
    expect(h.keyCalls.length - before).toBeLessThanOrEqual(2)
    expect(h.errors).toEqual([])
  } finally {
    h.cleanup()
  }
})

function renderList(initial: RenderableMessage[]) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  stdout.on("data", () => {})
  const scroll = React.createRef<ScrollBoxHandle>()
  const keyCalls: string[] = []
  const errors: unknown[][] = []
  // Capture React's diagnostic channel without mocking the list or rendering pipeline.
  const error = spyOn(console, "error").mockImplementation((...args) => {
    errors.push(args)
  })
  const itemKey = (message: RenderableMessage) => {
    keyCalls.push(message.uuid)
    return message.uuid
  }
  const view = (messages: RenderableMessage[]) => (
    <ThemeProvider initialState="dark">
      <Box height={24} flexDirection="column">
        <ScrollBox ref={scroll} height={24} flexDirection="column">
          <VirtualMessageList
            messages={messages}
            scrollRef={scroll}
            columns={100}
            itemKey={itemKey}
            renderItem={renderItem}
          />
        </ScrollBox>
      </Box>
    </ThemeProvider>
  )
  const instance = renderSync(view(initial), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const screen = () => {
    const frame = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame })
      .frontFrame.screen
    return Array.from({ length: frame.height }, (_, y) =>
      Array.from({ length: frame.width }, (_, x) => cellAt(frame, x, y)?.char ?? " ").join(""),
    ).join("\n")
  }
  return {
    keyCalls,
    errors,
    scroll,
    update: async (messages: RenderableMessage[]) => {
      instance.rerender(view(messages))
      await Bun.sleep(100)
    },
    expectRows: async (messages: RenderableMessage[]) => {
      await Bun.sleep(100)
      const actual = screen()
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
      expect(actual).toEqual(messages.map((message) => `${message.uuid} mounted:${message.uuid}`))
    },
    cleanup: () => {
      instance.unmount()
      instance.cleanup()
      error.mockRestore()
    },
  }
}
