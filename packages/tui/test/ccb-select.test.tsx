import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import { Select } from "../src-ink/ccb/CustomSelect/index.js"

test("CCB Select handles arrow navigation before Enter", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  let selected: string | undefined
  const instance = renderSync(
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={subscribeToChanges}>
      <ThemeProvider initialState="dark">
        <Select
          options={[
            { type: "text", label: "One", value: "One" },
            { type: "text", label: "Two", value: "Two" },
          ]}
          onChange={(value) => (selected = value)}
        />
      </ThemeProvider>
    </KeybindingSetup>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  try {
    await Bun.sleep(50)
    stdin.write("\u001b[B")
    await Bun.sleep(50)
    stdin.write("\r")
    for (let waited = 0; !selected && waited < 1000; waited += 25) await Bun.sleep(25)
    expect(selected).toBe("Two")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

const loadBindings = () => ({
  bindings: parseBindings([
    {
      context: "Select",
      bindings: {
        up: "select:previous",
        down: "select:next",
        j: "select:next",
        k: "select:previous",
        "ctrl+n": "select:next",
        "ctrl+p": "select:previous",
        enter: "select:accept",
        escape: "select:cancel",
      },
    },
  ]),
  warnings: [],
})

const subscribeToChanges = () => () => {}
