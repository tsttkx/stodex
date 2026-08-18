import { describe, expect, test } from "bun:test"
import type { TerminalNotification } from "@anthropic/ink"
import type { Session, SessionStatus } from "@opencode-ai/sdk/v2"
import { collectAttentionNotifications } from "../src-ink/attention-notifications"
import { sendNotification } from "../src-ink/permission-notification"

const sessions: Session[] = [
  session("main", "Main session"),
  session("child", "Worker session", "main"),
]

describe("CCB attention notifications", () => {
  test("ignores no-op idle and emits one blurred main-session completion", () => {
    const active = new Set<string>()
    expect(collect(active, { main: { type: "idle" } })).toEqual([])
    expect(collect(active, { main: { type: "busy" } })).toEqual([])
    expect(collect(active, { main: { type: "idle" } })).toEqual([
      { title: "Main session", message: "Session done", sound: true },
    ])
    expect(collect(active, { main: { type: "idle" } })).toEqual([])
  })

  test("uses sound-only completion for subagents and focused main sessions", () => {
    const child = new Set(["child"])
    expect(collect(child, { child: { type: "idle" } })).toEqual([
      { title: "Worker session", message: "Session done", notification: false, sound: true },
    ])

    const main = new Set(["main"])
    expect(collect(main, { main: { type: "idle" } }, { focused: true })).toEqual([
      { title: "Main session", message: "Session done", notification: false, sound: true },
    ])
  })

  test("honors explicit attention disablement", () => {
    const active = new Set(["main"])
    expect(collect(active, { main: { type: "idle" } }, { enabled: false })).toEqual([])
    expect(active.size).toBe(0)
  })

  test("sanitizes terminal notification title and message", () => {
    const calls: Array<{ title: string; message: string }> = []
    const terminal = {
      notifyGhostty(input: { title: string; message: string }) {
        calls.push(input)
      },
      notifyKitty() {},
      notifyITerm2() {},
      notifyBell() {},
    } as unknown as TerminalNotification
    const previous = process.env.TERM_PROGRAM
    process.env.TERM_PROGRAM = "ghostty"
    try {
      expect(sendNotification({ title: "\u001b[31mTitle\u001b[0m", message: "Line 1\nLine\u0000 2" }, terminal)).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.TERM_PROGRAM
      else process.env.TERM_PROGRAM = previous
    }
    expect(calls).toEqual([{ title: "Title", message: "Line 1 Line 2" }])
  })
})

function collect(
  active: Set<string>,
  statuses: Record<string, SessionStatus>,
  options: Partial<{ enabled: boolean; notifications: boolean; sound: boolean; focused: boolean }> = {},
) {
  return collectAttentionNotifications({
    active,
    sessions,
    statuses,
    focused: options.focused ?? false,
    config: {
      enabled: options.enabled ?? true,
      notifications: options.notifications ?? true,
      sound: options.sound ?? true,
    },
  })
}

function session(id: string, title: string, parentID?: string): Session {
  return {
    id,
    title,
    slug: id,
    projectID: "project",
    directory: "D:\\techCode",
    ...(parentID ? { parentID } : {}),
    version: "test",
    time: { created: 0, updated: 0 },
  }
}
