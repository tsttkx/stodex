import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { instances, renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import type { Frame } from "../../../ink/src/core/frame"
import { cellAt } from "../../../ink/src/core/screen"
import { UiSettingsProvider } from "../../src-claude/stodex/ui-settings"

const native = process.argv.includes("--native")
const { Markdown, StreamingMarkdown } = native
  ? await import("../../src-ink/markdown")
  : await import("../../src-claude/components/Markdown")
const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 40, isTTY: true })
const stdin = Object.assign(new PassThrough(), {
  isTTY: true,
  setRawMode: () => stdin,
  ref: () => stdin,
  unref: () => stdin,
})
stdout.resume()
const instance = renderSync(<ThemeProvider initialState="dark"><Markdown>Ready</Markdown></ThemeProvider>, {
  stdout: stdout as unknown as NodeJS.WriteStream,
  stdin: stdin as unknown as NodeJS.ReadStream,
  patchConsole: false,
})
try {
  for (const value of [
    { text: "Hello, how can I help?", marker: "Hello" },
    { text: "你好！有什么需要我帮你处理的吗？", marker: "你好" },
    { text: "# Result\n\n**Done**. Try `status`.\n\n- First\n- Second\n\n> Keep going.", marker: "Keep going." },
    { text: "| Name | State |\n| --- | --- |\n| Agent | Complete |", marker: "Complete" },
    { text: "Streaming reply\n\nNext paragraph", marker: "Next paragraph", streaming: true },
    { text: "Streaming reply\n\nNext paragraph complete", marker: "complete", streaming: true },
    { text: "```typescript\nconst disabled = 1\n```", marker: "const disabled = 1", disabled: true },
  ]) {
    if (native && value.disabled) continue
    instance.rerender(<ThemeProvider initialState="dark"><UiSettingsProvider value={{ syntaxHighlightingDisabled: value.disabled }}>
      {value.streaming ? <StreamingMarkdown>{value.text}</StreamingMarkdown> : <Markdown>{value.text}</Markdown>}
    </UiSettingsProvider></ThemeProvider>)
    await waitFor(() => rows().some(row => row.text.includes(value.marker)))
    assert.deepEqual(Object.keys(require.cache).filter(file => /[\\/]node_modules[\\/](cli-highlight|highlight\.js)[\\/]/.test(file)), [])
  }
  // A nested fence must load the real highlighter on the first code-bearing
  // reply. Later renders cover late fences and streaming-to-complete reuse.
  for (const value of [
    { text: "- Example:\n\n  > ```typescript\n  > const nested = 1\n  > ```", marker: "const nested = 1" },
    { text: `${"Plain introduction. ".repeat(40)}\n\n\`\`\`typescript\nconst late = 2\n\`\`\``, marker: "const late = 2" },
    { text: "```typescript\nconst streamed = 3", marker: "const streamed = 3", streaming: true },
    { text: "```typescript\nconst streamed = 3\n```", marker: "const streamed = 3" },
  ]) {
    instance.rerender(<ThemeProvider initialState="dark">
      {value.streaming ? <StreamingMarkdown>{value.text}</StreamingMarkdown> : <Markdown>{value.text}</Markdown>}
    </ThemeProvider>)
    await waitFor(() => {
      const row = rows().find(row => row.text.includes(value.marker))
      if (!row) return false
      const start = row.text.indexOf("const")
      return row.cells[start]?.styleId !== row.cells[start + 6]?.styleId
    })
    assert(rows().every(row => !row.text.includes("```")))
  }
  if (!native) {
    const { AssistantThinkingMessage } = await import("../../src-claude/components/messages/AssistantThinkingMessage")
    for (const streaming of [true, false]) {
      const first = streaming ? "Live paragraph" : "Saved paragraph"
      instance.rerender(<ThemeProvider initialState="dark">
        <AssistantThinkingMessage streaming={streaming}
          param={{ type: "thinking", thinking: first + " about this file.".repeat(10) + "\n\nSecond paragraph." }}
          addMargin={false} isTranscriptMode verbose />
      </ThemeProvider>)
      await waitFor(() => rows().some(row => row.text.includes(first)))
      const lines = rows().map(row => row.text.trimEnd())
      const start = lines.findIndex(line => line.startsWith("∴ " + first))
      assert(start >= 0)
      assert.match(lines[start + 1]!, /^  \S/)
      assert.equal(lines[start + 2], "")
      assert.equal(lines[start + 3], "  Second paragraph.")
      assert(!lines.some(line => line.includes("Thinking…")))
    }
    const { marked } = await import("marked")
    const original = marked.lexer
    const lengths: number[] = []
    marked.lexer = (...args) => {
      lengths.push(args[0].length)
      return original(...args)
    }
    try {
      const prefix = "# Reasoning audit\r\n\r\n" + "A **settled** paragraph.\r\n\r\n".repeat(80)
      for (let i = 0; i < 12; i++) {
        const marker = `tail-${"x".repeat(i + 1)}.`
        instance.rerender(<ThemeProvider initialState="dark">
          <AssistantThinkingMessage streaming param={{ type: "thinking", thinking: prefix + marker }}
            addMargin={false} isTranscriptMode verbose />
        </ThemeProvider>)
        await waitFor(() => rows().some(row => row.text.includes(marker)))
      }
      assert.equal(lengths.filter(length => length >= prefix.replaceAll("\r", "").length).length, 1, "settled thinking was re-lexed")
      assert(lengths.slice(1).every(length => length < 64), "updates should parse only the tail")
    } finally {
      marked.lexer = original
    }
  }
} finally {
  instance.unmount()
  instance.cleanup()
}
process.stdout.write("MARKDOWN_HIGHLIGHT_OK\n")
process.exit(0)

function rows() {
  const frame = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }).frontFrame
  return Array.from({ length: frame.screen.height }, (_, row) => {
    const cells = Array.from({ length: frame.screen.width }, (_, column) => cellAt(frame.screen, column, row))
    return { cells, text: cells.map(cell => cell?.char ?? " ").join("") }
  })
}

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 4_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Markdown did not render as expected:\n${rows().map(row => row.text).join("\n")}`)
    await Bun.sleep(10)
  }
}
