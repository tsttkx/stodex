import { scrollWheelBy } from "../src-claude/components/ScrollKeybindingHandler"
import { expect, test } from "bun:test"
import { createRef } from "react"
import { PassThrough } from "node:stream"
import { Box, Text, ScrollBox, renderSync, instances, useTerminalSize, type ScrollBoxHandle } from "@anthropic/ink"
import { cellAt } from "../../ink/src/core/screen"
import type { Frame } from "../../ink/src/core/frame"
import { useVirtualScroll, type VirtualScrollResult } from "../src-claude/hooks/useVirtualScroll"

test("resize keeps the visible message through repeated narrow/wide round trips", async () => {
  const h = harness()
  try {
    await h.settle()
    await h.seek(35)
    const before = h.visible()
    for (const columns of [140, 50, 110, 80, 140, 80]) {
      await h.resize(columns, 20)
      await h.waitForPosition(before)
      expect(h.visible()).toEqual(before)
      expect(h.scroll.current!.isSticky()).toBe(false)
      expect(h.mounted()).toBeLessThan(300)
    }
  } finally {
    h.cleanup()
  }
}, 15_000)

test("resize preserves an intra-message row with a wrapped prefix before the list", async () => {
  const h = harness({ prefix: true })
  try {
    await h.settle()
    await h.seek(40, 1)
    const before = h.visible()
    await h.resize(140, 28)
    await h.waitForPosition(before)
    expect(h.visible()).toEqual(before)
    await h.resize(80, 20)
    await h.waitForPosition(before)
    expect(h.visible()).toEqual(before)
  } finally {
    h.cleanup()
  }
})

test("height-only resize retains the reading position", async () => {
  const h = harness()
  try {
    await h.settle()
    await h.seek(25)
    const before = h.visible()
    await h.resize(80, 35)
    expect(h.visible()).toEqual(before)
    await h.resize(80, 12)
    expect(h.visible()).toEqual(before)
  } finally {
    h.cleanup()
  }
})

test("narrowing near the tail does not mistake reflow for bottom following", async () => {
  const h = harness()
  try {
    await h.settle()
    await h.seek(980)
    const before = h.visible()
    expect(h.scroll.current!.isSticky()).toBe(false)
    await h.resize(50, 15)
    expect(h.scroll.current!.isSticky()).toBe(false)
    expect(h.visible()).toEqual(before)
  } finally {
    h.cleanup()
  }
})

test("resize keeps the top and follows the bottom only when already sticky", async () => {
  const h = harness()
  try {
    await h.settle()
    expect(h.scroll.current!.isSticky()).toBe(true)
    await h.resize(140, 28)
    expect(h.scroll.current!.getScrollTop()).toBe(
      h.scroll.current!.getScrollHeight() - h.scroll.current!.getViewportHeight(),
    )
    expect(h.screen()).toContain("message-999")
    h.scroll.current!.scrollTo(0)
    await h.settle()
    await h.resize(50, 16)
    expect(h.visible()).toEqual({ key: "message-000", offset: 0 })
  } finally {
    h.cleanup()
  }
})

test("manual scrolling and jump-to-bottom override resize anchoring", async () => {
  const h = harness()
  try {
    await h.settle()
    await h.seek(35)
    await h.resize(140, 20)
    h.scroll.current!.scrollBy(10)
    await h.settle()
    expect(h.visible().key).not.toBe("message-035")
    h.scroll.current!.scrollToBottom()
    await h.settle()
    expect(h.scroll.current!.isSticky()).toBe(true)
    expect(h.screen()).toContain("message-999")
  } finally {
    h.cleanup()
  }
})

test("an idle resize restores the viewport without unrelated React updates", async () => {
  const h = harness()
  try {
    await h.settle()
    await h.seek(35, 1)
    const before = h.visible()
    h.dimensions(140, 30)
    await Bun.sleep(100)
    expect(h.visible()).toEqual(before)
    expect(h.screen()).toContain("message-036")
    await h.settle()
    expect(h.visible()).toEqual(before)
    h.dimensions(50, 15)
    h.scroll.current!.scrollToBottom()
    await Bun.sleep(100)
    await h.settle()
    expect(h.scroll.current!.isSticky()).toBe(true)
    expect(h.screen()).toContain("message-999")
  } finally {
    h.cleanup()
  }
})

test("a message taller than the viewport remains visible after its height shrinks", async () => {
  const h = harness({ long: true })
  try {
    await h.settle()
    await h.seek(35, 50)
    expect(h.visible().key).toBe("message-035")
    await h.resize(200, 30)
    expect(h.visible().key).toBe("message-035")
    expect(h.screen().trim()).not.toBe("")
    expect(h.scroll.current!.isSticky()).toBe(false)
  } finally {
    h.cleanup()
  }
})

test("continuous wheel scrolling crosses unmeasured tall messages without skipping visible lines", async () => {
  const h = harness({ numbered: true })
  try {
    await h.settle()
    const firstLine = () => Number(/^row-(\d+)/.exec(h.screen())?.[1])
    const initial = firstLine()
    expect(Number.isFinite(initial)).toBe(true)
    let expected = initial
    for (const delta of [-6, 6]) {
      const painted: number[] = []
      h.observe(() => painted.push(firstLine()))
      for (let tick = 0; tick < 90; tick++) {
        h.scroll.current!.scrollBy(delta)
        expected += delta
        if (tick % 5 === 4) {
          for (let frame = 0; frame < 50 && firstLine() !== expected; frame++) await Bun.sleep(10)
          expect(firstLine()).toBe(expected)
        }
        await Bun.sleep(8)
      }
      expect(painted.length).toBeGreaterThan(10)
      expect(painted.every((row, i) => Number.isFinite(row) && (!i || (row - painted[i - 1]!) * delta >= 0))).toBe(true)
    }
  } finally {
    h.cleanup()
  }
}, 20_000)

test("a batched wheel gesture paints intermediate rows at both edges and immediately reverses", async () => {
  const h = harness({ numbered: true })
  try {
    await h.settle()
    const scroll = h.scroll.current!
    const line = () => Number(/^row-(\d+)/.exec(h.screen())?.[1])
    const bottom = line()
    // Queue within one input dispatch, before Ink can repaint.
    for (let i = 0; i < 80; i++) scrollWheelBy(scroll, -1)
    expect(scroll.getPendingDelta()).toBe(-80)
    scrollWheelBy(scroll, 1)
    expect(scroll.getPendingDelta()).toBe(0)
    expect(scroll.isSticky()).toBe(true)

    for (let i = 0; i < 80; i++) scrollWheelBy(scroll, -1)
    for (let i = 0; i < 100 && line() !== bottom - 80; i++) await Bun.sleep(15)
    expect(line()).toBe(bottom - 80)
    const painted = [line()]
    h.observe(() => painted.push(line()))
    for (let i = 0; i < 100; i++) scrollWheelBy(scroll, 1)
    expect(scroll.getPendingDelta()).toBe(80)
    expect(scroll.isSticky()).toBe(false)
    for (let i = 0; i < 120 && line() !== bottom; i++) await Bun.sleep(15)
    expect(line()).toBe(bottom)
    expect(scroll.isSticky()).toBe(true)
    expect(painted.every((row, i) => !i || (row >= painted[i - 1]! && row - painted[i - 1]! <= Math.ceil(scroll.getViewportHeight() / 3)))).toBe(true)
    scroll.scrollTo(45)
    await h.settle()
    for (let i = 0; i < 100; i++) scrollWheelBy(scroll, -1)
    expect(scroll.getScrollTop()).toBe(45)
    expect(scroll.getPendingDelta()).toBe(-45)
    scrollWheelBy(scroll, 1)
    expect(scroll.getPendingDelta()).toBe(1)
  } finally {
    h.cleanup()
  }
}, 10000)

function harness(options: { prefix?: boolean; long?: boolean; numbered?: boolean } = {}) {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 20, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  stdout.on("data", () => {})
  const scroll = createRef<ScrollBoxHandle>()
  const keys = Array.from({ length: 1000 }, (_, i) => `message-${i.toString().padStart(3, "0")}`)
  let lineNumber = 0
  const lines = options.numbered ? keys.map((_, i) =>
    Array.from({ length: i % 7 === 0 ? 40 : 1 + i % 10 }, () => `row-${lineNumber++}`).join("\n"),
  ) : undefined
  let observe: (() => void) | undefined
  let virtual: VirtualScrollResult
  function List() {
    const { columns } = useTerminalSize()
    virtual = useVirtualScroll(scroll, keys, columns)
    return (
      <>
        <Box ref={virtual.spacerRef} height={virtual.topSpacer} flexShrink={0} />
        {keys.slice(...virtual.range).map((key) => (
          <Box key={key} ref={virtual.measureRef(key)} flexShrink={0}>
            <Text>{lines?.[Number(key.slice(-3))] ?? `${key}: ${"content ".repeat(options.long && key === "message-035" ? 800 : 24)}`}</Text>
          </Box>
        ))}
        <Box height={virtual.bottomSpacer} flexShrink={0} />
      </>
    )
  }
  function View() {
    const { rows, columns } = useTerminalSize()
    return (
      <Box height={rows} width={columns} flexDirection="column">
        <ScrollBox ref={scroll} height={rows} flexDirection="column" stickyScroll>
          {options.prefix && <Text>{"prefix ".repeat(30)}</Text>}
          <List />
        </ScrollBox>
      </Box>
    )
  }
  const instance = renderSync(<View />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
    onFrame: () => observe?.(),
  })
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      instance.rerender(<View />)
      await Bun.sleep(35)
    }
  }
  const screen = () => {
    const frame = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame })
      .frontFrame.screen
    return Array.from({ length: frame.height }, (_, y) =>
      Array.from({ length: frame.width }, (_, x) => cellAt(frame, x, y)?.char ?? " ").join(""),
    ).join("\n")
  }
  const dimensions = (columns: number, rows: number) => {
    stdout.columns = columns
    stdout.rows = rows
    stdout.emit("resize")
  }
  const visible = () => {
    const top = scroll.current!.getScrollTop()
    const index = keys.findIndex((_, i) => {
      const y = virtual.getItemTop(i)
      const height = virtual.getItemElement(i)?.yogaNode?.getComputedHeight() ?? 0
      return y >= 0 && y <= top && y + height > top
    })
    return { key: keys[index], offset: top - virtual.getItemTop(index) }
  }
  return {
    scroll,
    observe: (listener: () => void) => { observe = listener },
    settle,
    screen,
    dimensions,
    mounted: () => virtual.range[1] - virtual.range[0],
    visible,
    waitForPosition: async (expected: ReturnType<typeof visible>) => {
      // Resize schedules React/Yoga/Ink separately. Await the observable anchor,
      // not a fixed 175ms window that races under concurrent build load.
      for (let i = 0; i < 40; i++) {
        const actual = visible()
        if (actual.key === expected.key && actual.offset === expected.offset) return
        await Bun.sleep(25)
      }
      expect(visible()).toEqual(expected)
    },
    seek: async (index: number, offset = 0) => {
      virtual.scrollToIndex(index)
      await settle()
      scroll.current!.scrollToElement(virtual.getItemElement(index)!, offset)
      await settle()
    },
    resize: async (columns: number, rows: number) => {
      dimensions(columns, rows)
      await settle()
    },
    cleanup: () => {
      instance.unmount()
      instance.cleanup()
    },
  }
}
