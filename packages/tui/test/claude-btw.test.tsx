import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { instances, renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import stripAnsi from "strip-ansi"
import type { Frame } from "../../ink/src/core/frame.js"
import { INITIAL_STATE, parseMultipleKeypresses } from "../../ink/src/core/parse-keypress.js"
import type { ParsedKey } from "../../ink/src/core/parse-keypress.js"
import { cellAt } from "../../ink/src/core/screen.js"
import { ClaudeBtwPanel } from "../src-ink/claude-btw-panel"

async function waitFor(check: () => boolean, timeoutMs = 2_000) {
  for (let waited = 0; waited < timeoutMs; waited += 20) {
    if (check()) return
    await Bun.sleep(20)
  }
  throw new Error(`Timed out after ${timeoutMs}ms`)
}

test("Claude /btw shows the question, loading state, and Markdown answer", async () => {
  const answer = Promise.withResolvers<string | null>()
  const harness = renderPanel(() => answer.promise)
  try {
    await waitFor(() => output(harness).includes("/btwquickquestion") && output(harness).includes("Answering..."))
    answer.resolve("**Side answer**")
    await waitFor(() => output(harness).includes("Sideanswer"))

    expect(output(harness)).toContain("↑/↓toscroll·Space,Enter,orEscapetodismiss")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

for (const dismiss of [
  { name: "Escape", input: "\u001b" },
  { name: "Enter", input: "\r" },
  { name: "Space", input: " " },
  { name: "Ctrl+C", input: "\u0003" },
  { name: "Ctrl+D", input: "\u0004" },
]) {
  test(`Claude /btw dismisses with ${dismiss.name}`, async () => {
    let dismissed = 0
    const harness = renderPanel(async () => "Side answer", () => dismissed++)
    try {
      await waitFor(() => output(harness).includes("Sideanswer"))
      dispatchInput(harness, dismiss.input)
      await waitFor(() => dismissed === 1)
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  })
}

test("Claude /btw scrolls three lines with arrows and Ctrl+P/Ctrl+N", async () => {
  let dismissed = 0
  const response = Array.from({ length: 20 }, (_, index) => `Line ${String(index + 1).padStart(2, "0")} content`).join("\n")
  const harness = renderPanel(async () => response, () => dismissed++, 15)
  try {
    await waitFor(() => output(harness).includes("Line20content"))
    const initial = frontScreen(harness)
    dispatchInput(harness, "\u001b[A")
    await waitFor(() => frontScreen(harness) !== initial)
    const afterUp = frontScreen(harness)
    dispatchInput(harness, "\u0010")
    await waitFor(() => frontScreen(harness) !== afterUp)
    const afterCtrlP = frontScreen(harness)
    dispatchInput(harness, "\u001b[B")
    await waitFor(() => frontScreen(harness) !== afterCtrlP)
    const afterDown = frontScreen(harness)
    dispatchInput(harness, "\u000e")
    await waitFor(() => frontScreen(harness) !== afterDown)

    expect(dismissed).toBe(0)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

function renderPanel(
  ask: (question: string, signal?: AbortSignal) => Promise<string | null>,
  onDone = () => {},
  rows = 30,
) {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <ClaudeBtwPanel question="quick question" ask={ask} onDone={onDone} />
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  return { chunks, stdin, stdout, instance }
}

function output(harness: ReturnType<typeof renderPanel>) {
  return stripAnsi(harness.chunks.join("")).replace(/\s/g, "")
}

function dispatchInput(harness: ReturnType<typeof renderPanel>, input: string) {
  const state = { ...INITIAL_STATE }
  const first = parseMultipleKeypresses(state, input)
  const flushed = parseMultipleKeypresses(first[1], null)
  const instance = instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
    dispatchKeyboardEvent: (key: ParsedKey) => void
  }
  for (const parsed of [...first[0], ...flushed[0]]) {
    if (parsed.kind === "key") instance.dispatchKeyboardEvent(parsed)
  }
}

function frontScreen(harness: ReturnType<typeof renderPanel>) {
  const screen = (
    instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
      frontFrame: Frame
    }
  ).frontFrame.screen
  return Array.from({ length: screen.height }, (_, row) =>
    Array.from({ length: screen.width }, (_, column) => cellAt(screen, column, row)?.char ?? " ").join(""),
  ).join("\n")
}
