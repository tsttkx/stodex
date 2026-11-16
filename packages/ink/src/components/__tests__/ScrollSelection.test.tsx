import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import React, { createRef } from "react"
import { isSynchronizedOutputSupported, renderSync } from "../../index.js"
import instances from "../../core/instances.js"
import type { Frame } from "../../core/frame.js"
import { cellAt } from "../../core/screen.js"
import { finishSelection, getSelectedText, startSelection, updateSelection } from "../../core/selection.js"
import Box from "../Box.js"
import ScrollBox, { type ScrollBoxHandle } from "../ScrollBox.js"
import Text from "../Text.js"

function harness(count = 80, wrapped = false) {
  const stdout = Object.assign(new PassThrough(), { columns: 40, rows: 10, isTTY: true })
  stdout.resume()
  const scroll = createRef<ScrollBoxHandle>()
  const chunks: string[] = []
  const times: number[] = []
  let renders = 0
  function Content() {
    renders++
    return <>{Array.from({ length: count }, (_, index) => <Text key={index}>{`row-${String(index).padStart(4, "0")} alpha 中文 tail${wrapped ? " mixed words 中文 👩‍💻 repeated content ".repeat(4) : ""}`}</Text>)}</>
  }
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(
    <Box flexDirection="column">
      <Text>fixed header</Text>
      <ScrollBox ref={scroll} height={6} width={40} flexDirection="column"><Content /></ScrollBox>
      <Text>fixed footer</Text>
    </Box>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false,
      onFrame: (frame) => times.push(frame.durationMs) },
  )
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream)!
  const screen = () => (ink as unknown as { frontFrame: Frame }).frontFrame.screen
  return { scroll, ink, chunks, times, screen, renders: () => renders,
    selected: () => getSelectedText(ink.selection, screen()),
    select(anchorRow = 2, focusRow = 4, anchorCol = 3, focusCol = 12) {
      startSelection(ink.selection, anchorCol, anchorRow)
      updateSelection(ink.selection, focusCol, focusRow)
      finishSelection(ink.selection)
      ink.onRender()
    },
    cleanup() { instance.unmount(); instance.cleanup() },
  }
}

async function settle(view: ReturnType<typeof harness>, position: number) {
  for (let retry = 0; retry < 100; retry++) {
    if (view.scroll.current?.getScrollTop() === position && view.scroll.current.getPendingDelta() === 0) {
      await Bun.sleep(20)
      return
    }
    await Bun.sleep(20)
  }
  throw new Error(`Scroll did not reach ${position}: ${view.scroll.current?.getScrollTop()}`)
}

test.each([false, true])("wheel drain preserves copy and exact columns after an offscreen round trip (reverse=%s)", async (reverse) => {
  const view = harness()
  try {
    await Bun.sleep(30)
    view.ink.setAltScreenActive(true)
    view.scroll.current!.scrollTo(20)
    await settle(view, 20)
    view.select(reverse ? 4 : 2, reverse ? 2 : 4, reverse ? 12 : 3, reverse ? 3 : 12)
    const expected = view.selected()
    const initial = { anchor: view.ink.selection.anchor, focus: view.ink.selection.focus }
    expect(expected).toContain("中文")
    view.scroll.current!.scrollBy(2)
    await settle(view, 22)
    expect(view.selected()).toBe(expected)
    view.scroll.current!.scrollBy(18)
    await settle(view, 40)
    expect(view.ink.hasTextSelection()).toBe(true)
    expect(view.selected()).toBe(expected)
    expect((view.ink as unknown as { prevFrameContaminated: boolean }).prevFrameContaminated).toBe(false)
    expect(view.ink.selection.scrolledOffAbove).toHaveLength(3)
    view.scroll.current!.scrollBy(-20)
    await settle(view, 20)
    expect(view.selected()).toBe(expected)
    expect(view.ink.selection.anchor).toEqual(initial.anchor)
    expect(view.ink.selection.focus).toEqual(initial.focus)
    expect(view.ink.selection.scrolledOffAbove).toHaveLength(0)
    view.scroll.current!.scrollBy(-15)
    await settle(view, 5)
    expect(view.selected()).toBe(expected)
    expect(view.ink.selection.scrolledOffBelow).toHaveLength(3)
    view.scroll.current!.scrollBy(15)
    await settle(view, 20)
    expect(view.selected()).toBe(expected)
    expect(view.ink.selection.scrolledOffBelow).toHaveLength(0)
    expect(view.ink.selection.anchor).toEqual(initial.anchor)
    expect(view.renders()).toBe(1)
    view.ink.clearTextSelection()
    expect(view.selected()).toBe("")
  } finally { view.cleanup() }
}, 15000)

test("render clamps and boundary jumps move selection only by painted rows", async () => {
  const view = harness()
  try {
    await Bun.sleep(30)
    view.ink.setAltScreenActive(true)
    view.scroll.current!.scrollTo(20)
    await settle(view, 20)
    view.select()
    const expected = view.selected()
    view.scroll.current!.setClampBounds(20, 20)
    view.scroll.current!.scrollBy(8)
    await settle(view, 28)
    expect(view.ink.selection.anchor?.row).toBe(2)
    expect(view.selected()).toBe(expected)
    view.scroll.current!.setClampBounds(0, 74)
    view.ink.onRender()
    expect(view.ink.selection.anchor?.row).toBe(-6)
    expect(view.selected()).toBe(expected)
    view.scroll.current!.scrollTo(0)
    await settle(view, 0)
    expect(view.selected()).toBe(expected)
    view.scroll.current!.scrollToBottom()
    await settle(view, 74)
    expect(view.selected()).toBe(expected)
  } finally { view.cleanup() }
}, 15000)

test("scrolling leaves static footer selection in place", async () => {
  const view = harness()
  try {
    await Bun.sleep(30)
    view.ink.setAltScreenActive(true)
    view.select(7, 7, 0, 5)
    const expected = view.selected()
    view.scroll.current!.scrollBy(12)
    await settle(view, 12)
    expect(view.selected()).toBe(expected)
    expect(view.ink.selection.anchor).toEqual({ col: 0, row: 7 })
    expect(view.ink.selection.scrollViewport).toBeUndefined()
    expect(cellAt(view.screen(), 0, 7)?.char).toBe("f")
  } finally { view.cleanup() }
}, 15000)

test("wrapped Unicode text and drag-to-scroll remain copyable after wheel reversal", async () => {
  const view = harness(30, true)
  try {
    await Bun.sleep(30)
    view.ink.setAltScreenActive(true)
    view.scroll.current!.scrollTo(15)
    await settle(view, 15)
    view.select(2, 5, 0, 22)
    const expected = view.selected()
    view.scroll.current!.scrollBy(-4)
    await settle(view, 11)
    expect(view.selected()).toBe(expected)
    view.scroll.current!.scrollBy(4)
    await settle(view, 15)
    expect(view.selected()).toBe(expected)
    startSelection(view.ink.selection, 0, 2)
    updateSelection(view.ink.selection, 20, 5)
    view.scroll.current!.scrollBy(2)
    await settle(view, 17)
    expect(view.ink.selection.anchor?.row).toBe(0)
    expect(view.ink.selection.focus?.row).toBe(5)
    finishSelection(view.ink.selection)
    const dragged = view.selected()
    view.scroll.current!.scrollBy(10)
    await settle(view, 27)
    expect(view.selected()).toBe(dragged)
    view.scroll.current!.scrollBy(-10)
    await settle(view, 17)
    expect(view.selected()).toBe(dragged)
  } finally { view.cleanup() }
}, 15000)

test("offscreen selection keeps scroll caching and bounded storage across 5000 lines", async () => {
  const view = harness(5000)
  try {
    await Bun.sleep(50)
    view.ink.setAltScreenActive(true)
    view.scroll.current!.scrollTo(20)
    await settle(view, 20)
    view.select()
    const expected = view.selected()
    view.scroll.current!.scrollBy(20)
    await settle(view, 40)
    const captured = view.ink.selection.scrolledOffAbove
    view.chunks.length = 0
    view.times.length = 0
    for (let index = 0; index < 100; index++) {
      view.scroll.current!.scrollBy(3)
      view.ink.onRender()
    }
    const selectedTimes = view.times.slice(10).sort((a, b) => a - b)
    expect(view.selected()).toBe(expected)
    expect(view.ink.selection.scrolledOffAbove).toBe(captured)
    expect(captured).toHaveLength(3)
    expect(view.renders()).toBe(1)
    expect((view.ink as unknown as { prevFrameContaminated: boolean }).prevFrameContaminated).toBe(false)
    expect(/\x1b\[\d+;\d+r/.test(view.chunks.join(""))).toBe(isSynchronizedOutputSupported())
    expect(view.chunks.join("")).not.toContain("\x1b[2J")
    view.ink.clearTextSelection()
    view.times.length = 0
    for (let index = 0; index < 100; index++) {
      view.scroll.current!.scrollBy(3)
      view.ink.onRender()
    }
    const plainTimes = view.times.slice(10).sort((a, b) => a - b)
    console.log(JSON.stringify({ lines: 5000, framesPerCase: 100, renders: view.renders(),
      offscreenSelectionMedianMs: selectedTimes[Math.floor(selectedTimes.length / 2)],
      noSelectionMedianMs: plainTimes[Math.floor(plainTimes.length / 2)] }))
  } finally { view.cleanup() }
}, 20000)
