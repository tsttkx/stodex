import { expect, test } from "bun:test"
import chalk from "chalk"
import { PassThrough } from "node:stream"
import React from "react"
import { ScrollBox, ThemeProvider, renderSync } from "../../ink/src/index"
import instances from "../../ink/src/core/instances"
import { cellAt } from "../../ink/src/core/screen"
import type { Frame } from "../../ink/src/core/frame"
import { AssistantTextMessage } from "../src-claude/components/messages/AssistantTextMessage"
import { MessageActionsSelectedContext } from "../src-claude/components/messageActions"

test("actual assistant messages remove old highlight after two selection moves", async () => {
  const level = chalk.level
  chalk.level = 1
  const stdout = Object.assign(new PassThrough(), { columns: 40, rows: 10, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const view = (selected: number) => (
    <ThemeProvider initialState="dark">
      <ScrollBox width={40} height={3} flexDirection="column">
        {["first", "second", "third"].map((text, index) => (
          <MessageActionsSelectedContext.Provider key={text} value={selected === index}>
            <AssistantTextMessage param={{ type: "text", text }} addMargin={false} shouldShowDot={false} verbose />
          </MessageActionsSelectedContext.Provider>
        ))}
      </ScrollBox>
    </ThemeProvider>
  )
  const instance = renderSync(view(0), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  try {
    await Bun.sleep(50)
    instances.get(stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    await Bun.sleep(50)
    instance.rerender(view(1))
    await Bun.sleep(100)
    instance.rerender(view(2))
    await Bun.sleep(100)
    const frame = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame })
      .frontFrame
    const rows = [0, 1, 2].map((row) => ({
      text: Array.from({ length: 8 }, (_, col) => cellAt(frame.screen, col, row)?.char).join(""),
      style: cellAt(frame.screen, 0, row)?.styleId,
    }))

    expect(rows[1]?.style).toBe(rows[0]?.style)
    expect(rows[2]?.style).not.toBe(rows[0]?.style)
  } finally {
    instance.unmount()
    instance.cleanup()
    chalk.level = level
  }
}, 30000)
