import { expect, test } from "bun:test"
import type { BetaContentBlock } from "@anthropic-ai/sdk/resources/beta/messages/messages.mjs"
import { AlternateScreen, Box, instances, RawAnsi, renderSync, ScrollBox, Text, ThemeProvider } from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import type { SessionMessage } from "@opencode-ai/sdk/v2"
import chalk from "chalk"
import { Buffer } from "node:buffer"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import React from "react"
import stripAnsi from "strip-ansi"
import type { Frame, FrameEvent } from "../../ink/src/core/frame.js"
import { cellAt } from "../../ink/src/core/screen.js"
import { ClaudeAppStateProvider, Messages, presentationTools } from "../src-claude/stodex/runtime"
import { computeWheelStep, initWheelAccel, scrollUp } from "../src-claude/components/ScrollKeybindingHandler"
import { adaptMessageBundles } from "../src-claude/stodex/message-adapter"
import { createAssistantMessage, createUserMessage } from "../src-claude/utils/messages"
import { UserChannelMessage } from "../src-ink/messages/UserChannelMessage"
import { UserTeammateMessage } from "../src-ink/messages/UserTeammateMessage"
import { adaptSessionMessages } from "../src-ink/state"

test.each(["Bash", "Grep", "Glob", "PowerShell"])("Claude %s groups expand and collapse on click in the prompt timeline", async (name) => {
  const frameEvents: FrameEvent[] = []
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const scrollRef = React.createRef<ScrollBoxHandle>()
  const content = Array.from({ length: 3000 }, (_, index) => (name === "Bash" || name === "PowerShell")
    ? `\u001b[31mRESULT_${index}\u001b[0m \u001b]8;;https://example.com/${index}\u0007link_${index}\u001b]8;;\u0007`
    : `RESULT_${index} src/file-${index}.ts: matching content ${"long 搜索结果 ".repeat(16)}`,
  ).join("\n")
  const assistant = createAssistantMessage({
    content: [{
      type: "tool_use",
      id: "long-result",
      name,
      input: (name === "Bash" || name === "PowerShell") ? { command: "printf colored-output" } : { pattern: "RESULT", output_mode: "content" },
    }] as BetaContentBlock[],
  })
  const result = createUserMessage({
    content: [{ type: "tool_result", tool_use_id: "long-result", content }],
    toolUseResult: (name === "Bash" || name === "PowerShell")
      ? { stdout: content, stderr: "", interrupted: false }
      : { mode: "content", numFiles: 0, filenames: [], content, numLines: 3000 },
    sourceToolAssistantUUID: assistant.uuid,
  })
  const collapsedLabel = (name === "Bash" || name === "PowerShell") ? "Ran 1 shell command" : "Searched for 1 pattern"
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <ClaudeAppStateProvider>
        <AlternateScreen>
          <ScrollBox ref={scrollRef} flexGrow={1} flexDirection="column">
            <Messages
              messages={[assistant, result]}
              tools={presentationTools}
              commands={[]}
              verbose={false}
              toolJSX={null}
              toolUseConfirmQueue={[]}
              inProgressToolUseIDs={new Set()}
              isMessageSelectorVisible={false}
              conversationId={`long-${name}`}
              screen="prompt"
              streamingToolUses={[]}
              isLoading={false}
              hideLogo
              scrollRef={scrollRef}
            />
          </ScrollBox>
        </AlternateScreen>
      </ClaudeAppStateProvider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false, onFrame: event => frameEvents.push(event) },
  )
  try {
    const ink = instances.get(stdout as unknown as NodeJS.WriteStream)
    ink?.setAltScreenActive(true)
    scrollRef.current?.scrollTo(0)
    const collapsed = await waitForScreen(stdout, screen => screen.includes(collapsedLabel))
    expect(collapsed).not.toContain("RESULT_0")
    const row = collapsed.split("\n").findIndex(line => line.includes(collapsedLabel))
    expect(ink?.dispatchClick(collapsed.split("\n")[row]!.indexOf(collapsedLabel), row)).toBe(true)
    const expanded = await waitForScreen(stdout, screen => /RESULT_\d+/.test(screen))
    const resultRow = expanded.split("\n").findIndex(line => /RESULT_\d+/.test(line))
    expect(ink?.dispatchClick(expanded.split("\n")[resultRow]!.indexOf("RESULT_"), resultRow)).toBe(true)
    const afterCollapse = await waitForScreen(stdout, screen => screen.includes(collapsedLabel))
    expect(afterCollapse).not.toContain("RESULT_")
  } finally {
    instance.unmount()
    instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 15_000)

async function waitForScreen(
  stdout: NodeJS.WritableStream,
  predicate: (screen: string) => boolean,
  timeoutMs = 4000,
) {
  let screen = ""
  for (let waited = 0; waited < timeoutMs; waited += 20) {
    const frame = (instances.get(stdout as NodeJS.WriteStream) as unknown as { frontFrame: Frame }).frontFrame.screen
    screen = Array.from({ length: frame.height }, (_, row) =>
      Array.from({ length: frame.width }, (_, column) => cellAt(frame, column, row)?.char ?? "").join(""),
    ).join("\n")
    if (predicate(screen)) return screen
    await Bun.sleep(20)
  }
  throw new Error(`Timed out waiting for screen:\n${screen}`)
}
