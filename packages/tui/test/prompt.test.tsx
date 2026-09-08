import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import React, { useState } from "react"
import stripAnsi from "strip-ansi"
import { PromptInputModeIndicator } from "../src-ink/claude/PromptInputModeIndicator"
import { PromptInput } from "../src-ink/prompt"

test("CCB prompt mode does not render a standalone PROMPT label", () => {
  expect(renderIndicator(<PromptInputModeIndicator mode="prompt" delivery="steer" isLoading={false} />)).toBe("")
  expect(renderIndicator(<PromptInputModeIndicator mode="prompt" delivery="queue" isLoading={false} />)).toContain("QUEUE")
  const bashQueue = renderIndicator(<PromptInputModeIndicator mode="bash" delivery="queue" isLoading={false} />)
  expect(bashQueue).toContain("BASH")
  expect(bashQueue).toContain("QUEUE")
})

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
        commandHandlers={[]}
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

test("CCB question-mark shortcut opens help without entering prompt text", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  let current = ""
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))

  function Harness() {
    const [value, setValue] = useState("")
    current = value
    return (
      <PromptInput
        commandHandlers={[]}
        value={value}
        active
        busy={false}
        commands={[]}
        footer={null}
        searchFiles={async () => []}
        onChange={setValue}
        onSubmit={() => {}}
        onExit={() => {}}
        onInterrupt={() => {}}
        onCyclePermissionMode={() => {}}
      />
    )
  }

  const instance = renderSync(
    <ThemeProvider initialState="dark"><Harness /></ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  try {
    stdin.write("?")
    await waitFor(() => compact(chunks).includes("ctrl+oforverboseoutput"))
    expect(current).toBe("")
    stdin.write("\u001b")
    await Bun.sleep(50)
    expect(current).toBe("")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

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
        commandHandlers={[{ name: "context", run: (value) => (args = value) }]}
        value={value}
        active
        busy={false}
        commands={[{
          type: "local-jsx",
          name: "context",
          description: "Visualize current context usage as a colored grid",
          argumentHint: "all",
          load: async () => ({ call: async () => null }),
        }]}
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

test("PromptInput reports Claude Vim mode transitions to its footer owner", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const modes: Array<"INSERT" | "NORMAL"> = []

  function Harness() {
    const [value, setValue] = useState("")
    return (
      <PromptInput
        commandHandlers={[]}
        value={value}
        active
        busy={false}
        commands={[]}
        footer={null}
        searchFiles={async () => []}
        onChange={setValue}
        onSubmit={() => {}}
        onExit={() => {}}
        onInterrupt={() => {}}
        onCyclePermissionMode={() => {}}
        vimEnabled
        onVimModeChange={(mode) => modes.push(mode)}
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
    await waitFor(() => modes.includes("INSERT"))
    stdin.write("\u001b")
    await waitFor(() => modes.includes("NORMAL"))
    stdin.write("i")
    await waitFor(() => modes.filter((mode) => mode === "INSERT").length >= 2)
    expect(modes).toEqual(["INSERT", "NORMAL", "INSERT"])
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

function compact(chunks: string[]) {
  return stripAnsi(chunks.join("")).replace(/\s/g, "")
}

function renderIndicator(node: React.ReactNode) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(<ThemeProvider initialState="dark">{node}</ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const output = stripAnsi(chunks.join("")).trim()
  instance.unmount()
  instance.cleanup()
  return output
}

async function waitFor(check: () => boolean, timeoutMs = 20_000) {
  for (let waited = 0; waited < timeoutMs; waited += 50) {
    if (check()) return
    await Bun.sleep(50)
  }
  throw new Error("Timed out after " + timeoutMs + "ms")
}
