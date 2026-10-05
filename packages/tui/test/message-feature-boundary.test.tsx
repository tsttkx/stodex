import { expect, test } from "bun:test"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import { randomUUID } from "node:crypto"
import { PassThrough } from "node:stream"
import React from "react"
import stripAnsi from "strip-ansi"
import { Message } from "../src-claude/components/Message"
import { UserTextMessage } from "../src-claude/components/messages/UserTextMessage"
import { ClaudeAppStateProvider, Messages } from "../src-claude/stodex/runtime"
import type { SystemMessage } from "../src-claude/types/message"
import { createAssistantMessage, createUserMessage } from "../src-claude/utils/messages"
import { EMPTY_LOOKUPS } from "../src-claude/utils/uiMessages"

test.each([
  "Ordinary user text",
  "<github-webhook-activity>Review the webhook payload</github-webhook-activity>",
  "<fork-boilerplate>Explain this quoted tag</fork-boilerplate>",
  '<cross-session-message session="example">Keep this user text</cross-session-message>',
])("Stodex user text remains visible without internal message services: %s", async (text) => {
  const output = await renderText(
    <UserTextMessage param={{ type: "text", text }} addMargin={false} verbose={false} />,
    text.replace(/\s/g, ""),
  )
  expect(output).toContain(text.replace(/\s/g, ""))
})

test("the real compaction marker still renders through Message", async () => {
  const message: SystemMessage = {
    type: "system",
    subtype: "compact_boundary",
    uuid: randomUUID(),
    content: "Context compacted",
  }
  const output = await renderText(
    <Message
      message={message}
      lookups={EMPTY_LOOKUPS}
      addMargin={false}
      tools={[]}
      commands={[]}
      verbose={false}
      inProgressToolUseIDs={new Set()}
      progressMessagesForMessage={[]}
      shouldAnimate={false}
      shouldShowDot={false}
      isTranscriptMode={false}
      isStatic
    />,
    "Conversationcompacted",
  )
  expect(output).toContain("✻Conversationcompacted")
})

test.each(["prompt", "transcript"] as const)(
  "Stodex %s keeps normal replies and system warnings when internal Brief tools are unavailable",
  async (screen) => {
    const system: SystemMessage = {
      type: "system",
      subtype: "informational",
      uuid: randomUUID(),
      content: "SYSTEM_FEEDBACK",
      level: "warning",
    }
    const output = await renderText(
      <ClaudeAppStateProvider>
        <Messages
          messages={[
            createUserMessage({ content: "USER_REQUEST" }),
            createAssistantMessage({ content: "ASSISTANT_REPLY" }),
            system,
          ]}
          commands={[]}
          verbose={false}
          toolJSX={null}
          toolUseConfirmQueue={[]}
          inProgressToolUseIDs={new Set()}
          isMessageSelectorVisible={false}
          conversationId="message-boundary"
          screen={screen}
          streamingToolUses={[]}
          isLoading={false}
          isBriefOnly
          hideLogo
        />
      </ClaudeAppStateProvider>,
      "SYSTEM_FEEDBACK",
    )
    expect(output).toContain("USER_REQUEST")
    expect(output).toContain("ASSISTANT_REPLY")
    expect(output).toContain("SYSTEM_FEEDBACK")
  },
)

async function renderText(node: React.ReactNode, expected: string) {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "0"
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  const ready = Promise.withResolvers<string>()
  stdout.on("data", (chunk) => {
    chunks.push(chunk.toString())
    const text = stripAnsi(chunks.join("")).replace(/\s/g, "")
    if (text.includes(expected)) ready.resolve(text)
  })
  const instance = renderSync(<ThemeProvider initialState="dark">{node}</ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const timeout = setTimeout(() => ready.reject(new Error(`Missing rendered content: ${expected}`)), 3_000)
  try {
    return await ready.promise
  } finally {
    clearTimeout(timeout)
    instance.unmount()
    instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}
