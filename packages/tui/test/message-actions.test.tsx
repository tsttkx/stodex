import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import stripAnsi from "strip-ansi"
import { MessageSelector } from "../src-ink/MessageSelector"
import { MessageActionsBar, copyTextOf, isExpandableMessage, isNavigableMessage, selectableUserMessage } from "../src-ink/message-actions"
import type { MessageBundle } from "../src-ink/state"

test("native system message copying falls back when optional content is absent", async () => {
  const { copyTextOf } = await import("../src-claude/components/messageActions")
  const message = { type: "system" as const, subtype: "agents_killed" as const,
    uuid: "00000000-0000-4000-8000-000000000001" as const }
  expect(copyTextOf(message)).toBe("agents_killed")
  expect(copyTextOf({ ...message, content: undefined })).toBe("agents_killed")
  expect(copyTextOf({ ...message, content: "Stopped" })).toBe("Stopped")
  expect(copyTextOf({ ...message, content: "" })).toBe("")
})

test("message actions preserve Claude copy and navigation predicates", () => {
  const user = bundle("user", "Inspect this file")
  const assistant = bundle("assistant", "Done")
  expect(selectableUserMessage(user)).toBe(true)
  expect(isNavigableMessage(user)).toBe(true)
  expect(isNavigableMessage(assistant)).toBe(true)
  expect(copyTextOf(user)).toBe("Inspect this file")
  expect(copyTextOf(assistant)).toBe("Done")
})

test("message actions bar exposes Claude action affordances", async () => {
  const output = await renderText(<MessageActionsBar cursor={{ uuid: "u", msgType: "user", expanded: false, expandable: false }} />)
  expect(output).toContain("edit")
  expect(output).toContain("copy")
  expect(output).toContain("navigate")
  expect(output).toContain("escback")
})

test("the compact boundary remains navigable without offering inline expansion", () => {
  const message = bundle("assistant", "")
  message.parts = [{ id: "boundary", sessionID: message.info.sessionID, messageID: message.info.id, type: "compaction", auto: true }]
  expect(isNavigableMessage(message)).toBe(true)
  expect(isExpandableMessage(message)).toBe(false)
})

test("rewind selector keeps a current sentinel and confirms the selected prompt", async () => {
  const user = bundle("user", "Restore this point")
  const restored: string[] = []
  const output = await renderInteractive(
    <MessageSelector
      messages={[user]}
      onPreRestore={() => {}}
      onRestoreMessage={async (message) => {
        restored.push(message.info.id)
      }}
      onClose={() => {}}
    />,
  )
  expect(output.text()).toContain("current")
  expect(output.text()).toContain("Restoreandforktheconversation")
  output.stdin.write("k")
  await Bun.sleep(50)
  output.stdin.write("\r")
  await Bun.sleep(50)
  expect(restored).toEqual([user.info.id])
  output.instance.unmount()
  output.instance.cleanup()
})

function bundle(role: "user" | "assistant", text: string): MessageBundle {
  const id = `${role}-message`
  return {
    info: { id, sessionID: "session", role },
    parts: [{ id: `${id}-part`, sessionID: "session", messageID: id, type: "text", text }],
  } as MessageBundle
}

async function renderText(node: React.ReactNode) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(<ThemeProvider initialState="dark">{node}</ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  await Bun.sleep(20)
  const result = stripAnsi(chunks.join("")).replace(/\s/g, "")
  instance.unmount()
  instance.cleanup()
  return result
}

async function renderInteractive(node: React.ReactNode) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <KeybindingSetup
        loadBindings={() => ({
          bindings: parseBindings([
            { context: "Confirmation", bindings: { escape: "confirm:no", enter: "confirm:yes" } },
            { context: "MessageSelector", bindings: { up: "messageSelector:up", down: "messageSelector:down", k: "messageSelector:up", j: "messageSelector:down", enter: "messageSelector:select" } },
          ]),
          warnings: [],
        })}
        subscribeToChanges={() => () => {}}
      >
        {node}
      </KeybindingSetup>
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  await Bun.sleep(20)
  return { stdin, instance, cleanup: () => chunks.join(""), text: () => stripAnsi(chunks.join("")).replace(/\s/g, "") }
}
