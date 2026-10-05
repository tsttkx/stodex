import { expect, test } from "bun:test"
import { KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React, { useState } from "react"
import { PromptInput } from "../src-ink/prompt"
import { copyTextOf, MESSAGE_ACTIONS } from "../src-ink/message-actions"
import type { MessageBundle } from "../src-ink/state"

test.each(["first\r\nsecond", "first\rsecond", "first\nsecond"])("paste preserves one line break: %j", async (text) => {
  const harness = renderPrompt()
  try {
    await harness.write(`\u001b[200~${text}\u001b[201~`)
    await waitFor(() => Boolean(harness.current.value))
    await harness.write("\r")
    await waitFor(() => harness.current.submitted.length > 0)
    expect(harness.current.submitted).toEqual(["first\nsecond"])
  } finally {
    harness.close()
  }
})

test.each(["echo test", "!echo test"])("stash restores the prompt mode: %s", async (text) => {
  const harness = renderPrompt()
  try {
    await harness.write(`\u001b[200~${text}\u001b[201~`)
    await waitFor(() => harness.current.value === text.replace(/^!/, ""))
    await harness.write("\u0013")
    await waitFor(() => harness.current.value === "")
    await harness.write("\u0013")
    await waitFor(() => harness.current.value !== "")
    await harness.write("\r")
    await waitFor(() => harness.current.submitted.length > 0)
    expect(harness.current.submitted).toEqual([text])
  } finally {
    harness.close()
  }
})

test("pasting after stash restoration retains both collapsed payloads", async () => {
  const first = "first\nsecond\nthird\nfourth"
  const second = "fifth\nsixth\nseventh\neighth"
  const harness = renderPrompt()
  try {
    await harness.write(`\u001b[200~${first}\u001b[201~`)
    await waitFor(() => harness.current.value.includes("#1"))
    const restored = harness.current.value
    await harness.write("\u0013")
    await waitFor(() => harness.current.value === "")
    await harness.write("\u0013")
    await waitFor(() => harness.current.value === restored)
    await harness.write(`\u001b[200~${second}\u001b[201~`)
    await waitFor(() => harness.current.value.length > restored.length)
    await harness.write("\r")
    await waitFor(() => harness.current.submitted.length > 0)
    expect(harness.current.submitted).toEqual([first + second])
  } finally {
    harness.close()
  }
})

test("editing an existing prompt down to a question mark keeps the text", async () => {
  const harness = renderPrompt()
  try {
    await harness.write("a?")
    await waitFor(() => harness.current.value === "a?")
    await harness.write("\u001b[D")
    await Bun.sleep(40)
    await harness.write("\u007f")
    await waitFor(() => harness.current.value !== "a?")
    expect(harness.current.value).toBe("?")
  } finally {
    harness.close()
  }
})

test.each(["constructor", "toString", "__proto__", "read", "custom"])("message copy handles tool names: %s", (name) => {
  const message = {
    info: { id: "message", sessionID: "session", role: "assistant" },
    parts: [
      {
        id: "part",
        sessionID: "session",
        messageID: "message",
        type: "tool",
        callID: "call",
        tool: name,
        state: { status: "running", input: { file_path: "test.ts" }, time: { start: 1 } },
      },
    ],
  } as MessageBundle
  expect(copyTextOf(message)).toBe(name === "read" ? "test.ts" : "")
  const action = MESSAGE_ACTIONS.find((action) => action.key === "p")!
  expect(
    action.applies?.({ uuid: "message", msgType: "assistant", expanded: false, expandable: true, toolName: name }),
  ).toBe(name === "read")
})

test("undo restores the first input edit", async () => {
  const harness = renderPrompt()
  try {
    await harness.write("hello")
    await waitFor(() => harness.current.value === "hello")
    await harness.write("\u001f")
    await waitFor(() => harness.current.value === "")
  } finally {
    harness.close()
  }
})

test("undo restores input after deleting the entire draft", async () => {
  const harness = renderPrompt()
  try {
    await harness.write("hello")
    await waitFor(() => harness.current.value === "hello")
    await harness.write("\u0015")
    await waitFor(() => harness.current.value === "")
    await harness.write("\u001f")
    await waitFor(() => harness.current.value === "hello")
  } finally {
    harness.close()
  }
})

test.each(["echo test", "!echo test"])("undo restores the cursor and input mode: %s", async (text) => {
  const harness = renderPrompt()
  try {
    await harness.write(`\u001b[200~${text}\u001b[201~`)
    await waitFor(() => harness.current.value === "echo test")
    await harness.write("\u001b[D")
    await harness.write("X")
    await waitFor(() => harness.current.value === "echo tesXt")
    await harness.write("\u001f")
    await waitFor(() => harness.current.value === "echo test")
    await harness.write("Y")
    await waitFor(() => harness.current.value === "echo tesYt")
    await harness.write("\r")
    await waitFor(() => harness.current.submitted.length > 0)
    expect(harness.current.submitted).toEqual([text.replace("test", "tesYt")])
  } finally {
    harness.close()
  }
})

test("undo restores a collapsed paste before submission", async () => {
  const content = "first\nsecond\nthird\nfourth"
  const harness = renderPrompt()
  try {
    await harness.write(`\u001b[200~${content}\u001b[201~`)
    await waitFor(() => harness.current.value.includes("#1"))
    const original = harness.current.value
    await harness.write("X")
    await waitFor(() => harness.current.value === original + "X")
    await harness.write("\u001f")
    await waitFor(() => harness.current.value === original)
    await harness.write("\r")
    await waitFor(() => harness.current.submitted.length > 0)
    expect(harness.current.submitted).toEqual([content])
  } finally {
    harness.close()
  }
})

function renderPrompt() {
  const current = { value: "", submitted: [] as string[] }
  function Input() {
    const [value, setValue] = useState("")
    current.value = value
    return (
      <PromptInput
        value={value}
        active
        busy={false}
        commands={[]}
        commandHandlers={[]}
        footer={null}
        searchFiles={async () => []}
        onChange={setValue}
        onSubmit={(value) => {
          current.submitted.push(value)
          setValue("")
        }}
        onExit={() => {}}
        onInterrupt={() => {}}
        onCyclePermissionMode={() => {}}
      />
    )
  }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <KeybindingSetup
        loadBindings={() => ({
          bindings: parseBindings([{ context: "Chat", bindings: { "ctrl+s": "chat:stash", "ctrl+_": "chat:undo" } }]),
          warnings: [],
        })}
        subscribeToChanges={() => () => {}}
      >
        <Input />
      </KeybindingSetup>
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  return {
    write: async (text: string) => {
      await Bun.sleep(40)
      stdin.write(text)
    },
    current,
    close: () => {
      instance.unmount()
      instance.cleanup()
    },
  }
}

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 3_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Prompt did not settle")
    await Bun.sleep(5)
  }
}
