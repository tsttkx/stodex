import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import React, { useState } from "react"
import stripAnsi from "strip-ansi"
import { PromptInput } from "../src-ink/prompt"

test("CCB long paste is collapsed in the input and expanded on submit", async () => {
  const pasted = ["PASTE_HEAD", "line 2", "line 3", "line 4", "PASTE_TAIL"].join("\n")
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  let submitted = ""
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))

  function Harness() {
    const [value, setValue] = useState("")
    return (
      <PromptInput
        value={value}
        active
        busy={false}
        commands={[]}
        footer={null}
        searchFiles={async () => []}
        onChange={setValue}
        onSubmit={(text) => {
          submitted = text
          setValue("")
        }}
        onExit={() => {}}
        onInterrupt={() => {}}
        onCyclePermissionMode={() => {}}
      />
    )
  }

  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <Harness />
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  try {
    stdin.write("\u001b[200~" + pasted + "\u001b[201~")
    await waitFor(() => compact(chunks).includes("#1+4lines]"))
    expect(compact(chunks)).not.toContain("PASTE_TAIL")

    stdin.write("\r")
    await waitFor(() => submitted.length > 0)
    expect(submitted).toBe(pasted)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
}, 20_000)

test("CCB local commands receive arguments without sending them to the model", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  let args: string | undefined
  let submitted = ""

  function Harness() {
    const [value, setValue] = useState("/context all")
    return (
      <PromptInput
        value={value}
        active
        busy={false}
        commands={[{ name: "context", argumentHint: "all", run: (value) => (args = value) }]}
        footer={null}
        searchFiles={async () => []}
        onChange={setValue}
        onSubmit={(text) => (submitted = text)}
        onExit={() => {}}
        onInterrupt={() => {}}
        onCyclePermissionMode={() => {}}
      />
    )
  }

  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <Harness />
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  try {
    stdin.write("\r")
    await waitFor(() => args !== undefined)
    expect(args).toBe("all")
    expect(submitted).toBe("")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

function compact(chunks: string[]) {
  return stripAnsi(chunks.join("")).replace(/\s/g, "")
}

async function waitFor(check: () => boolean, timeoutMs = 4_000) {
  for (let waited = 0; waited < timeoutMs; waited += 50) {
    if (check()) return
    await Bun.sleep(50)
  }
  throw new Error("Timed out after " + timeoutMs + "ms")
}
