import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import React from "react"
import { renderSync, Text } from "@anthropic/ink"
import TerminalFocusContext from "../../ink/src/components/TerminalFocusContext"
import { AnimatedTerminalTitle } from "../src-ink/terminal-title"

test("terminal title keeps animating on blur without rerendering the transcript and stops for approval, idle and opt-out", async () => {
  const previousTitle = process.title
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", chunk => chunks.push(chunk.toString()))
  const title = () => process.platform === "win32" ? process.title
    : [...chunks.join("").matchAll(/\x1b\]0;([^\x07]*)\x07/g)].at(-1)?.[1]
  const waitFor = async (check: () => boolean) => {
    for (let index = 0; index < 120; index++) {
      if (check()) return
      await Bun.sleep(20)
    }
    throw new Error(`Unexpected terminal title: ${title()}`)
  }
  let hostRenders = 0
  function Host({ busy = false, waiting = false, focused = true, disabled = false }) {
    hostRenders++
    return <TerminalFocusContext.Provider value={{ isTerminalFocused: focused, terminalFocusState: focused ? "focused" : "blurred" }}>
      <AnimatedTerminalTitle title="问题解决状态" busy={busy} waiting={waiting} disabled={disabled} />
      <Text>UNCHANGED_TRANSCRIPT</Text>
    </TerminalFocusContext.Provider>
  }
  const instance = renderSync(<Host />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  try {
    await waitFor(() => title() === "✳ 问题解决状态")
    instance.rerender(<Host busy />)
    await waitFor(() => title() === "◐ 问题解决状态")
    const renders = hostRenders
    await waitFor(() => title() === "◓ 问题解决状态")
    expect(hostRenders).toBe(renders)
    instance.rerender(<Host busy waiting />)
    await waitFor(() => title() === "? 问题解决状态")
    await Bun.sleep(1050)
    expect(title()).toBe("? 问题解决状态")
    instance.rerender(<Host busy focused={false} />)
    await waitFor(() => /^[◐◓◑◒] /.test(title() ?? ""))
    const blurred = title()
    const blurredRenders = hostRenders
    await waitFor(() => title() !== blurred)
    expect(hostRenders).toBe(blurredRenders)
    instance.rerender(<Host busy waiting focused={false} />)
    await waitFor(() => title() === "? 问题解决状态")
    await Bun.sleep(1050)
    expect(title()).toBe("? 问题解决状态")
    instance.rerender(<Host busy />)
    await waitFor(() => /^[◐◓◑◒] /.test(title() ?? ""))
    instance.rerender(<Host />)
    await waitFor(() => title() === "✳ 问题解决状态")
    instance.rerender(<Host busy disabled />)
    await Bun.sleep(1050)
    expect(title()).toBe("✳ 问题解决状态")
  } finally {
    instance.unmount()
    instance.cleanup()
    if (process.platform === "win32") process.title = previousTitle
  }
}, 12_000)
