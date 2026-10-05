import { expect, test } from "bun:test"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React, { Profiler } from "react"
import { CollapsedReadSearchMessage } from "../src-ink/messages/CollapsedReadSearchMessage"

test("collapsed search stops its elapsed-time subscription when metadata is removed", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  stdout.on("data", () => {})
  let commits = 0
  const view = (active: boolean) => (
    <ThemeProvider initialState="dark">
      <Profiler
        id="collapsed-search"
        onRender={() => {
          commits++
        }}
      >
        <CollapsedReadSearchMessage
          text="Search activity"
          expanded
          metadata={
            active
              ? {
                  claudeType: "collapsed-read-search",
                  sourceMessageIDs: ["message"],
                  searchCount: 1,
                  readCount: 0,
                  listCount: 0,
                  active: true,
                  startedAt: Date.now() - 10_000,
                }
              : undefined
          }
        />
      </Profiler>
    </ThemeProvider>
  )
  const instance = renderSync(view(true), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  try {
    await Bun.sleep(30)
    instance.rerender(view(false))
    await Bun.sleep(30)
    const settled = commits
    await Bun.sleep(1_250)
    expect(commits).toBe(settled)
    instance.rerender(view(true))
    await Bun.sleep(30)
    const running = commits
    await Bun.sleep(1_250)
    expect(commits).toBeGreaterThan(running)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
