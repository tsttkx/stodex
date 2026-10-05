import { expect, test } from "bun:test"
import { renderSync, Text, ThemeProvider, useInput } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React, { useEffect, useState } from "react"
import { usePasteHandler } from "../src-ink/claude/usePasteHandler"
import TextInput from "../src-ink/claude/TextInput"
import VimTextInput from "../src-ink/claude/VimTextInput"

test("actual input inserts after the composed character and before the existing suffix", async () => {
  const current = { value: "eb", offset: 1 }
  function Input() {
    const [value, setValue] = useState(current.value)
    const [offset, setOffset] = useState(current.offset)
    current.value = value
    current.offset = offset
    return (
      <TextInput
        value={value}
        onChange={setValue}
        cursorOffset={offset}
        onChangeCursorOffset={setOffset}
        columns={80}
        focus
        showCursor
      />
    )
  }
  const harness = renderInput(<Input />)
  try {
    harness.stdin.write("\u0301")
    await waitFor(() => current.value === "éb")
    expect(current.offset).toBe(1)
    harness.stdin.write("x")
    await waitFor(() => current.value.includes("x"))
    expect(current.value).toBe("éxb")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["🙂", "👩‍💻", "e\u0301"])("Vim leaves insert mode on a whole grapheme: %s", async (grapheme) => {
  const current = { value: `${grapheme}b`.normalize("NFC"), offset: grapheme.normalize("NFC").length, mode: "INSERT" }
  function Input() {
    const [value, setValue] = useState(current.value)
    const [offset, setOffset] = useState(current.offset)
    const [mode, setMode] = useState(current.mode)
    current.value = value
    current.offset = offset
    current.mode = mode
    return (
      <VimTextInput
        value={value}
        onChange={setValue}
        cursorOffset={offset}
        onChangeCursorOffset={setOffset}
        onModeChange={setMode}
        columns={80}
        focus
        showCursor
      />
    )
  }
  const harness = renderInput(<Input />)
  try {
    harness.stdin.write("\u001b")
    await waitFor(() => current.mode === "NORMAL")
    expect(current.offset).toBe(0)
    harness.stdin.write("x")
    await waitFor(() => current.value !== `${grapheme}b`.normalize("NFC"))
    expect(current.value).toBe("b")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

const cursors = [
  { name: "claude", module: await import("../src-ink/claude/Cursor") },
  { name: "ccb", module: await import("../src-ink/ccb/Cursor") },
  { name: "migrated", module: await import("../src-claude/utils/Cursor") },
]

for (const implementation of cursors) {
  test.each([
    { text: "eb", offset: 1, insert: "\u0301", expected: "éb", caret: 1, next: "éxb", deleted: "b" },
    { text: "\u1100b", offset: 1, insert: "\u1161", expected: "가b", caret: 1, next: "가xb", deleted: "b" },
    { text: "🙂eb", offset: 3, insert: "\u0301", expected: "🙂éb", caret: 3, next: "🙂éxb", deleted: "🙂b" },
    { text: "ab", offset: 1, insert: "e\u0301", expected: "aéb", caret: 2, next: "aéxb", deleted: "ab" },
    { text: "ab", offset: 1, insert: "👩‍💻", expected: "a👩‍💻b", caret: 6, next: "a👩‍💻xb", deleted: "ab" },
  ])(`${implementation.name} cursor keeps insertion before the suffix: $expected`, (example) => {
    const cursor = implementation.module.Cursor.fromText(example.text, 80, example.offset).insert(example.insert)
    expect(cursor.text).toBe(example.expected)
    expect(cursor.offset).toBe(example.caret)
    expect(cursor.insert("x").text).toBe(example.next)
    expect(cursor.backspace().text).toBe(example.deleted)
  })
}

test.each([false, true])("pending paste is cancelled when input unmounts (strict=%s)", async (strict) => {
  const pasted: string[] = []
  const pending = { value: false }
  function Input() {
    const paste = usePasteHandler({ onPaste: (text) => pasted.push(text), onInput: () => {} })
    useInput(paste.wrappedOnInput)
    useEffect(() => {
      pending.value = paste.isPastePending()
    })
    return <Text>Ready</Text>
  }
  const harness = renderInput(
    strict ? (
      <React.StrictMode>
        <Input />
      </React.StrictMode>
    ) : (
      <Input />
    ),
  )
  try {
    harness.stdin.write("\u001b[200~cancelled text\u001b[201~")
    await waitFor(() => pending.value)
    harness.instance.unmount()
    await Bun.sleep(180)
    expect(pasted).toEqual([])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each([false, true])("paste joins chunks once and accepts later input (strict=%s)", async (strict) => {
  const pasted: string[] = []
  const typed: string[] = []
  function Input() {
    const paste = usePasteHandler({ onPaste: (text) => pasted.push(text), onInput: (text) => typed.push(text) })
    useInput(paste.wrappedOnInput)
    return <Text>Ready</Text>
  }
  const harness = renderInput(
    strict ? (
      <React.StrictMode>
        <Input />
      </React.StrictMode>
    ) : (
      <Input />
    ),
  )
  try {
    harness.stdin.write("\u001b[200~first\u001b[201~\u001b[200~second\u001b[201~")
    await waitFor(() => pasted.length > 0)
    expect(pasted).toEqual(["firstsecond"])
    harness.stdin.write("x")
    await waitFor(() => typed.length > 0)
    expect(typed).toEqual(["x"])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

function renderInput(children: React.ReactNode) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  return {
    stdin,
    instance: renderSync(<ThemeProvider initialState="dark">{children}</ThemeProvider>, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    }),
  }
}

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 3_000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Input did not settle")
    await Bun.sleep(5)
  }
}
