import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { AlternateScreen, instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import { FullscreenLayout } from "../src-ink/fullscreen-layout"
import type { Session } from "@opencode-ai/sdk/v2"
import React from "react"
import stripAnsi from "strip-ansi"
import figures from "figures"
import { ClaudeResumePanel } from "../src-ink/claude-resume-panel"
import { claudeFirstPromptTitle, claudeSessionDisplayTitle } from "../src-ink/claude-resume"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"

test("Claude resume titles prefer readable session context over generated defaults", () => {
  const generated = session("ses_01J9EJ7WYF4D3A8H8P4XQ9KC1N", "New session - 2026-08-29T10:20:30.000Z")
  expect(claudeSessionDisplayTitle(generated, "Inspect the session renderer")).toBe("Inspect the session renderer")
  expect(claudeSessionDisplayTitle({ ...generated, title: "Renderer review" }, "Ignored prompt")).toBe(
    "Renderer review",
  )
  expect(claudeSessionDisplayTitle({ ...generated, title: generated.id }, "Recover readable legacy title")).toBe(
    "Recover readable legacy title",
  )
  expect(claudeSessionDisplayTitle({ ...generated, title: "ses_01J9EJ7WYF4D3A8H8P4XQ9KC1N" }, "Opaque legacy title")).toBe(
    "Opaque legacy title",
  )
  expect(claudeSessionDisplayTitle(generated)).toBe("")
  expect(claudeFirstPromptTitle(`${"a".repeat(55)}\nsecond line`)).toBe(`${"a".repeat(50)}…`)
})

test("Claude resume panel keeps upstream search, rename, selection, and readable labels", async () => {
  const legacy = session("ses_legacy_opaque", "New session - 2026-08-29T10:20:30.000Z", {
    claudeTag: "review",
  })
  const custom = session("ses_custom_opaque", "Readable custom title")
  const current = session("ses_current_opaque", "Current session")
  const selected: string[] = []
  const renamed: Array<[string, string]> = []
  const harness = renderResume({
    sessions: [legacy, custom, current],
    currentSessionID: current.id,
    loadMetadata: async (value) =>
      value.id === legacy.id
        ? { firstPrompt: "Legacy renderer investigation", messageCount: 7 }
        : { messageCount: 3 },
    onSelect: (sessionID) => selected.push(sessionID),
    onRename: async (sessionID, title) => {
      renamed.push([sessionID, title])
    },
  })
  try {
    const list = await waitForFrame(
      harness,
      (frame) => frame.includes("Resume") && frame.includes("Legacyrendererinvestigation"),
    )
    expect(list).toContain("⌕Search…")
    expect(list).toContain("Readablecustomtitle")
    expect(list).toContain("7messages")
    expect(list).toContain("#review")
    expect(list).not.toContain(legacy.id)
    expect(list).not.toContain("Newsession-2026")
    expect(list).not.toContain("Currentsession")
    expect(list).toContain(`${figures.pointer}Legacyrendererinvestigation`)
    await Bun.sleep(80)
    harness.stdin.write("\u001b[B")
    const next = await waitForFrame(harness, frame => frame.includes(`${figures.pointer}Readablecustomtitle`))
    expect(next).not.toContain(`${figures.pointer}Legacyrendererinvestigation`)
    await Bun.sleep(80)
    harness.stdin.write("\u001b[A")
    await waitForFrame(harness, frame => frame.includes(`${figures.pointer}Legacyrendererinvestigation`))

    for (const character of "legacy") harness.stdin.write(character)
    const search = await waitForFrame(
      harness,
      (frame) => frame.includes("TypetoSearch") && frame.includes("Legacyrendererinvestigation"),
    )
    expect(search).not.toContain("Readablecustomtitle")

    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Readablecustomtitle") && frame.includes("Ctrl+Rtorename"))

    harness.stdin.write("\u0012")
    await waitForFrame(harness, (frame) => frame.includes("Renamesession:") && frame.includes("Entertosave"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Ctrl+Rtorename"))
    expect(renamed).toEqual([])

    harness.stdin.write("\r")
    await waitFor(() => selected.length === 1)
    expect(selected).toEqual([legacy.id])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("one unreadable resume session does not leave the whole panel loading", async () => {
  const visible = session("ses_visible", "Readable surviving session")
  const broken = session("ses_broken", "New session - 2026-08-29T10:20:30.000Z")
  const harness = renderResume({
    sessions: [broken, visible],
    loadMetadata: async (value) => {
      if (value.id === broken.id) throw new Error("session missing")
      return { messageCount: 2 }
    },
  })
  try {
    const frame = await waitForFrame(harness, (value) => value.includes("Readablesurvivingsession"))
    expect(frame).not.toContain("Loadingconversations")
    expect(frame).not.toContain(broken.id)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Claude resume panel finishes immediately when no conversations can be resumed", async () => {
  const current = session("ses_current_only", "Current session")
  const completed: Array<string | undefined> = []
  const harness = renderResume({
    sessions: [current],
    currentSessionID: current.id,
    loadMetadata: async () => ({ messageCount: 0 }),
    onDone: (message) => completed.push(message),
  })
  try {
    await waitFor(() => completed.length === 1)
    expect(completed).toEqual(["No conversations found to resume"])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each([100, 60])("resume list, search and rename share the modal frame at %s columns", async columns => {
  const previous = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const harness = renderResume({
    columns,
    modal: true,
    sessions: Array.from({ length: 38 }, (_, index) => session(`ses_${index}`, `Session ${index}`)),
    loadMetadata: async () => ({ messageCount: 7 }),
  })
  const checkFrame = () => {
    const ink = instances.get(harness.stdout as unknown as NodeJS.WriteStream)
    const screen = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
    const rows = Array.from({ length: screen.height }, (_, y) => Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? "").join(""))
    expect(rows.filter(row => /^[─▔]+$/.test(row.trim()))).toEqual(["▔".repeat(columns)])
    return rows.join("\n")
  }
  try {
    await waitForFrame(harness, frame => frame.includes("Ctrl+Rtorename"))
    expect(checkFrame()).toContain(`${figures.pointer} Session 0`)
    await Bun.sleep(80)
    harness.stdin.write("1")
    await waitForFrame(harness, frame => frame.includes("TypetoSearch"))
    checkFrame()
    harness.stdin.write("\u001b")
    await waitForFrame(harness, frame => frame.includes("Ctrl+Rtorename"))
    harness.stdin.write("\u0012")
    await waitForFrame(harness, frame => frame.includes("Entertosave"))
    expect(checkFrame()).toContain("Rename session:")
    harness.stdin.write("\u001b")
    await waitForFrame(harness, frame => frame.includes("Ctrl+Rtorename"))
    checkFrame()
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previous
  }
})

function renderResume({
  columns = 100,
  modal = false,
  sessions,
  currentSessionID,
  loadMetadata,
  onSelect = () => {},
  onRename = async () => {},
  onDone = () => {},
}: {
  columns?: number
  modal?: boolean
  sessions: Session[]
  currentSessionID?: string
  loadMetadata: (session: Session) => Promise<{ firstPrompt?: string; messageCount: number }>
  onSelect?: (sessionID: string) => void
  onRename?: (sessionID: string, title: string) => Promise<void>
  onDone?: (message?: string) => void
}) {
  const stdout = Object.assign(new PassThrough(), { columns, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const panel = <ClaudeResumePanel sessions={sessions} currentSessionID={currentSessionID} loadMetadata={loadMetadata} onRename={onRename} onSelect={onSelect} onDone={onDone} />
  const instance = renderSync(
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={() => () => {}}>
      <ThemeProvider initialState="dark">
        <ClaudeAppStateProvider>
          {modal ? <AlternateScreen><FullscreenLayout scrollRef={React.createRef<ScrollBoxHandle>()} scrollable={null} bottom={null} modal={panel} /></AlternateScreen> : panel}
        </ClaudeAppStateProvider>
      </ThemeProvider>
    </KeybindingSetup>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  return { chunks, stdin, stdout, instance }
}

const loadBindings = () => ({
  bindings: parseBindings([
    {
      context: "Select",
      bindings: {
        up: "select:previous",
        down: "select:next",
        enter: "select:accept",
        escape: "select:cancel",
      },
    },
  ]),
  warnings: [],
})

function session(id: string, title: string, metadata?: Record<string, unknown>): Session {
  return {
    id,
    slug: id,
    projectID: "project",
    directory: "D:\\techCode",
    title,
    version: "1",
    metadata,
    time: { created: Date.now() - 10_000, updated: Date.now() - 1_000 },
  }
}

async function currentFrame(harness: ReturnType<typeof renderResume>) {
  await Bun.sleep(10)
  const startedAt = harness.chunks.length
  instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
  await waitFor(() => harness.chunks.length > startedAt)
  return stripAnsi(harness.chunks.slice(startedAt).join("")).replace(/\s/g, "")
}

async function waitForFrame(harness: ReturnType<typeof renderResume>, check: (value: string) => boolean) {
  let lastFrame = ""
  for (let waited = 0; waited < 4_000; waited += 50) {
    lastFrame = await currentFrame(harness)
    if (check(lastFrame)) return lastFrame
    await Bun.sleep(50)
  }
  throw new Error(`Timed out waiting for resume frame\nLast frame:\n${lastFrame}`)
}

async function waitFor(check: () => boolean) {
  for (let waited = 0; waited < 3_000; waited += 25) {
    if (check()) return
    await Bun.sleep(25)
  }
  throw new Error("Timed out waiting for resume panel")
}
