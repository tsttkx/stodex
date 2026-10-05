import { expect, test } from "bun:test"
import { renderSync } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React, { useLayoutEffect } from "react"
import type { UseInputBufferResult } from "../src-claude/hooks/useInputBuffer"

const implementations = [
  { name: "claude", module: await import("../src-claude/hooks/useInputBuffer") },
  { name: "ccb", module: await import("../src-ccb/hooks/useInputBuffer") },
]

for (const implementation of implementations) {
  test(`${implementation.name}: first edit can be undone exactly once`, async () => {
    const harness = renderBuffer(implementation.module.useInputBuffer)
    try {
      await harness.push("", 0)
      await harness.waitForCanUndo(true)
      expect(harness.current.canUndo).toBe(true)
      expect(harness.current.undo()?.text).toBe("")
      await harness.waitForCanUndo(false)
      expect(harness.current.canUndo).toBe(false)
      expect(harness.current.undo()).toBeUndefined()
    } finally {
      harness.close()
    }
  })

  test(`${implementation.name}: undo restores each pre-edit snapshot without skipping or repeating`, async () => {
    const harness = renderBuffer(implementation.module.useInputBuffer)
    try {
      await harness.push("one", 1)
      await harness.push("two", 2)
      await harness.push("three", 3)
      expect(harness.current.undo()).toMatchObject({ text: "three", cursorOffset: 3 })
      await Bun.sleep(20)
      expect(harness.current.undo()).toMatchObject({ text: "two", cursorOffset: 2 })
      await Bun.sleep(20)
      expect(harness.current.undo()).toMatchObject({ text: "one", cursorOffset: 1 })
      await Bun.sleep(20)
      expect(harness.current.undo()).toBeUndefined()
    } finally {
      harness.close()
    }
  })

  test(`${implementation.name}: duplicate pushes cannot corrupt undo position`, async () => {
    const harness = renderBuffer(implementation.module.useInputBuffer)
    try {
      await harness.push("one", 1)
      await harness.push("two", 2)
      await harness.push("two", 2)
      expect(harness.current.undo()?.text).toBe("two")
      await Bun.sleep(20)
      expect(harness.current.undo()?.text).toBe("one")
      await Bun.sleep(20)
      expect(harness.current.undo()).toBeUndefined()
    } finally {
      harness.close()
    }
  })

  test(`${implementation.name}: editing after fully undoing starts a new branch`, async () => {
    const harness = renderBuffer(implementation.module.useInputBuffer)
    try {
      await harness.push("old", 3)
      harness.current.undo()
      await Bun.sleep(20)
      await harness.push("new", 2)
      expect(harness.current.undo()?.text).toBe("new")
      await Bun.sleep(20)
      expect(harness.current.undo()).toBeUndefined()
    } finally {
      harness.close()
    }
  })

  test(`${implementation.name}: undo consumes a pending snapshot and cancels its timer`, async () => {
    const harness = renderBuffer(implementation.module.useInputBuffer, 120)
    try {
      await harness.push("one", 1)
      await harness.push("two", 2)
      expect(harness.current.undo()?.text).toBe("two")
      await Bun.sleep(180)
      expect(harness.current.undo()?.text).toBe("one")
      await Bun.sleep(20)
      expect(harness.current.undo()).toBeUndefined()
    } finally {
      harness.close()
    }
  })

  test(`${implementation.name}: snapshot retains pasted contents and bounded history`, async () => {
    const harness = renderBuffer(implementation.module.useInputBuffer, 0, 2)
    try {
      await harness.push("discarded", 0)
      await harness.push("second", 2)
      const pasted = { 1: { id: 1, type: "text" as const, content: "first\nsecond\nthird" } }
      harness.current.pushToBuffer("[Pasted text #1]", 4, pasted)
      await Bun.sleep(20)
      expect(harness.current.undo()).toMatchObject({
        text: "[Pasted text #1]",
        cursorOffset: 4,
        pastedContents: pasted,
      })
      await Bun.sleep(20)
      expect(harness.current.undo()?.text).toBe("second")
      await Bun.sleep(20)
      expect(harness.current.undo()).toBeUndefined()
    } finally {
      harness.close()
    }
  })

  test(`${implementation.name}: clear cancels delayed snapshots`, async () => {
    const harness = renderBuffer(implementation.module.useInputBuffer, 120)
    try {
      await harness.push("one", 1)
      await harness.push("two", 2)
      harness.current.clearBuffer()
      await Bun.sleep(180)
      expect(harness.current.canUndo).toBe(false)
      expect(harness.current.undo()).toBeUndefined()
    } finally {
      harness.close()
    }
  })
}

function renderBuffer(
  useBuffer: (typeof implementations)[number]["module"]["useInputBuffer"],
  debounceMs = 0,
  maxBufferSize = 50,
) {
  const current = {} as { value: UseInputBufferResult }
  const committed = new Set<() => void>()
  function Input() {
    current.value = useBuffer({ maxBufferSize, debounceMs })
    useLayoutEffect(() => {
      committed.forEach((check) => check())
    })
    return null
  }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const instance = renderSync(<Input />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  return {
    get current() {
      return current.value
    },
    waitForCanUndo(expected: boolean) {
      if (current.value.canUndo === expected) return Promise.resolve()
      return new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          committed.delete(check)
          reject(new Error(`Undo state did not commit: expected ${expected}, received ${current.value.canUndo}`))
        }, 1000)
        const check = () => {
          if (current.value.canUndo !== expected) return
          committed.delete(check)
          clearTimeout(timeout)
          resolve()
        }
        committed.add(check)
      })
    },
    push: async (text: string, cursorOffset: number) => {
      await Bun.sleep(20)
      current.value.pushToBuffer(text, cursorOffset)
      await Bun.sleep(20)
    },
    close: () => {
      instance.unmount()
      instance.cleanup()
    },
  }
}
