import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import React, { useLayoutEffect } from "react"
import { Box, renderSync, Text } from "../../index.js"
import type { DOMElement } from "../dom.js"
import instances from "../instances.js"

test.each(["before", "after"] as const)("exit waiting settles when registered %s unmount", async (timing) => {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: false })
  const stdin = Object.assign(new PassThrough(), { isTTY: false })
  const instance = renderSync(<Text>Finished</Text>, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
    exitOnCtrlC: false,
  })
  try {
    const pending = timing === "before" ? instance.waitUntilExit() : undefined
    instance.unmount()
    await Promise.race([
      pending ?? instance.waitUntilExit(),
      Bun.sleep(1000).then(() => {
        throw new Error("Exit waiter did not settle")
      }),
    ])
    await instance.waitUntilExit()
    expect(instances.has(stdout as unknown as NodeJS.WriteStream)).toBe(false)
  } finally {
    instance.unmount()
    instance.cleanup()
    stdout.destroy()
    stdin.destroy()
  }
})

class FailedOutput extends PassThrough {
  columns = 80
  rows = 24
  isTTY = false
  failure?: Error

  override _write(chunk: Buffer, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.failure) throw this.failure
    super._write(chunk, encoding, callback)
  }
}

test.each([
  { timing: "before", original: false },
  { timing: "after", original: false },
  { timing: "before", original: true },
  { timing: "after", original: true },
] as const)(
  "output failure releases the tree and settles $timing waiters (original error: $original)",
  async ({ timing, original }) => {
    const stdout = new FailedOutput()
    const stdin = Object.assign(new PassThrough(), { isTTY: false })
    const nodes: DOMElement[] = []
    const cleaned: boolean[] = []
    function Content() {
      useLayoutEffect(
        () => () => {
          cleaned.push(true)
        },
        [],
      )
      return (
        <Box
          ref={(node) => {
            if (node) nodes.push(node)
          }}
        >
          <Text>Final output</Text>
        </Box>
      )
    }
    const instance = renderSync(<Content />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      exitOnCtrlC: false,
    })
    const ink = instances.get(stdout as unknown as NodeJS.WriteStream)
    const root = nodes[0]?.parentNode
    if (!ink || !root) throw new Error("Expected a mounted Ink tree")
    const outputError = new Error("Output closed during unmount")
    const originalError = original ? new Error("Original render error") : undefined
    try {
      const pending = timing === "before" ? instance.waitUntilExit().catch((error) => error) : undefined
      stdout.failure = outputError
      ink.unmount(originalError)
      expect(await (pending ?? instance.waitUntilExit().catch((error) => error))).toBe(originalError ?? outputError)
      await expect(instance.waitUntilExit()).rejects.toBe(originalError ?? outputError)
      expect(instances.has(stdout as unknown as NodeJS.WriteStream)).toBe(false)
      expect(cleaned).toEqual([true])
      expect(nodes[0]?.yogaNode).toBeUndefined()
      expect(root.yogaNode).toBeUndefined()
      instance.unmount()
      expect(cleaned).toEqual([true])
    } finally {
      stdout.failure = undefined
      instance.unmount()
      instance.cleanup()
      stdout.destroy()
      stdin.destroy()
    }
  },
)

test("a waiter registered from a cleanup callback waits for the final exit result", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: false })
  const stdin = Object.assign(new PassThrough(), { isTTY: false })
  const duringCleanup: Promise<unknown>[] = []
  function Content() {
    useLayoutEffect(
      () => () => {
        duringCleanup.push(instance.waitUntilExit().catch((error) => error))
      },
      [],
    )
    return <Text>Cleanup waiter</Text>
  }
  const instance = renderSync(<Content />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
    exitOnCtrlC: false,
  })
  const error = new Error("Original error")
  try {
    instances.get(stdout as unknown as NodeJS.WriteStream)?.unmount(error)
    expect(duringCleanup).toHaveLength(1)
    expect(await duringCleanup[0]).toBe(error)
    await expect(instance.waitUntilExit()).rejects.toBe(error)
  } finally {
    instance.unmount()
    instance.cleanup()
    stdout.destroy()
    stdin.destroy()
  }
})

test.each([false, true])(
  "React cleanup exceptions settle exit and retain an original error when present: %j",
  async (original) => {
    const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: false })
    const stdin = Object.assign(new PassThrough(), { isTTY: false })
    const cleanupError = new Error("Component cleanup failed")
    const originalError = original ? new Error("Render failed first") : undefined
    const nodes: DOMElement[] = []
    function Content() {
      useLayoutEffect(
        () => () => {
          throw cleanupError
        },
        [],
      )
      return (
        <Box
          ref={(node) => {
            if (node) nodes.push(node)
          }}
        >
          <Text>Cleanup exception</Text>
        </Box>
      )
    }
    const instance = renderSync(<Content />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      exitOnCtrlC: false,
    })
    const root = nodes[0]?.parentNode
    try {
      const pending = instance.waitUntilExit().catch((error) => error)
      instances.get(stdout as unknown as NodeJS.WriteStream)?.unmount(originalError)
      expect(await pending).toBe(originalError ?? cleanupError)
      await expect(instance.waitUntilExit()).rejects.toBe(originalError ?? cleanupError)
      expect(instances.has(stdout as unknown as NodeJS.WriteStream)).toBe(false)
      expect(nodes[0]?.yogaNode).toBeUndefined()
      expect(root?.yogaNode).toBeUndefined()
    } finally {
      instance.unmount()
      instance.cleanup()
      stdout.destroy()
      stdin.destroy()
    }
  },
)

test("an error before the first exit waiter is still reported to every caller", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: false })
  const stdin = Object.assign(new PassThrough(), { isTTY: false })
  const instance = renderSync(<Text>Render failed</Text>, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
    exitOnCtrlC: false,
  })
  const error = new Error("First commit failed")
  try {
    instances.get(stdout as unknown as NodeJS.WriteStream)?.unmount(error)
    await expect(instance.waitUntilExit()).rejects.toBe(error)
    await expect(instance.waitUntilExit()).rejects.toBe(error)
  } finally {
    instance.unmount()
    instance.cleanup()
    stdout.destroy()
    stdin.destroy()
  }
})
