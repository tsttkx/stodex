import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { AlternateScreen, instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import { FullscreenLayout } from "../src-ink/fullscreen-layout"
import type { Session } from "@stodex-ai/sdk/v2"
import React from "react"
import stripAnsi from "strip-ansi"
import figures from "figures"
import { ClaudeResumePanel } from "../src-ink/claude-resume-panel"
import { claudeFirstPromptTitle, claudeSessionDisplayTitle, resumePromptText } from "../src-ink/claude-resume"
import type { ResumeSessionMetadata, ResumeSessionPage, ResumeSessionQuery } from "../src-ink/claude-resume"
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
  expect(
    claudeSessionDisplayTitle({ ...generated, title: "ses_01J9EJ7WYF4D3A8H8P4XQ9KC1N" }, "Opaque legacy title"),
  ).toBe("Opaque legacy title")
  expect(claudeSessionDisplayTitle(generated)).toBe("")
  expect(claudeSessionDisplayTitle({ ...generated, title: "New session" }, "Web greeting")).toBe("Web greeting")
  expect(claudeFirstPromptTitle(`${"a".repeat(55)}\nsecond line`)).toBe(`${"a".repeat(50)}…`)
})

test.each([
  "Start a friendly conversation",
  "Start a new conversation",
  "Awaiting coding task",
  "Start coding session",
  "/exit",
  "hi",
  "你好",
  "Respond to greeting",
])("resume recovers real context for %s without hiding sessions or replacing manual titles", (title) => {
  const value = session("ses_historical", title)
  expect(claudeSessionDisplayTitle(value, "修复网页搜索结果排版")).toBe("修复网页搜索结果排版")
  expect(claudeSessionDisplayTitle(value)).toBe("")
  expect(claudeSessionDisplayTitle({ ...value, metadata: { manualTitle: title } }, "Other task")).toBe(title)
})

test("resume selects real user task text after greetings and command output", () => {
  expect(
    resumePromptText([
      { type: "text", text: "Internal instructions", synthetic: true },
      { type: "text", text: "Ignored", ignored: true },
      { type: "text", text: "/exit" },
      { type: "text", text: "<local-command-stdout>Done</local-command-stdout>" },
      { type: "text", text: "你好！" },
      { type: "text", text: "修复网页搜索结果排版" },
      { type: "text", text: "继续" },
    ]),
  ).toBe("修复网页搜索结果排版")
  expect(resumePromptText([{ type: "text", text: "hello" }])).toBeUndefined()
  expect(resumePromptText([{ type: "text", text: "/exit" }])).toBeUndefined()
})

test.each([
  {
    title: "Start coding session",
    prompts: ["helo", "helo", "看一下今日 的各大舆论平台的 热搜", "分析一下舆论"],
    task: "看一下今日 的各大舆论平台的 热搜",
  },
  {
    title: "Awaiting coding task",
    prompts: ["i", "看一下 无畏契约 上海冠军赛 分析， 16 强 8 强 4 强 冠军预测", "继续"],
    task: "看一下 无畏契约 上海冠军赛 分析， 16 强 8 强 4 强 冠军预测",
  },
  {
    title: "Start a friendly conversation",
    prompts: ["helo", "请你看一下各大平台的热搜", "分析一下舆论"],
    task: "请你看一下各大平台的热搜",
  },
  { title: "Start a new conversation", prompts: ["helo", "看一下本文件夹的内容"], task: "看一下本文件夹的内容" },
])("resume uses the real recorded request for $title", ({ title, prompts, task }) => {
  const text = resumePromptText(prompts.map((text) => ({ type: "text", text })))
  expect(text).toBe(task)
  expect(claudeSessionDisplayTitle(session("ses_history", title), text)).toBe(task)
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
      value.id === legacy.id ? { firstPrompt: "Legacy renderer investigation", messageCount: 7 } : { messageCount: 3 },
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
    const next = await waitForFrame(harness, (frame) => frame.includes(`${figures.pointer}Readablecustomtitle`))
    expect(next).not.toContain(`${figures.pointer}Legacyrendererinvestigation`)
    await Bun.sleep(80)
    harness.stdin.write("\u001b[A")
    await waitForFrame(harness, (frame) => frame.includes(`${figures.pointer}Legacyrendererinvestigation`))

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

test.each([50, 100])("resume shows transcript sizes at %s columns without fetching history", async (columns) => {
  const metadataRequests: Array<boolean | "title" | undefined> = []
  const harness = renderResume({
    columns,
    sessions: [],
    loadSessions: async () => ({ sessions: [
      { ...session("ses_size_kb", "Small conversation"), fileSize: 39_322 },
      { ...session("ses_size_mb", "Large conversation"), fileSize: 1_468_006 },
      { ...session("ses_size_gb", "Very large conversation"), fileSize: 1_610_612_736 },
      { ...session("ses_size_zero", "Empty transcript"), fileSize: 0 },
      session("ses_size_missing", "Older conversation"),
    ] }),
    loadMetadata: async (_, cachedOnly) => {
      metadataRequests.push(cachedOnly)
      return {}
    },
  })
  try {
    const list = await waitForFrame(harness, (frame) => frame.includes("Olderconversation"))
    expect(list).toContain("38.4KB")
    expect(list).toContain("1.4MB")
    expect(list).toContain("1.5GB")
    expect(list.match(/0bytes/g)).toHaveLength(1)
    expect(list).not.toContain("undefined")
    expect(list).not.toContain("NaN")
    await waitFor(() => metadataRequests.length === 5)
    expect(metadataRequests).toEqual([true, true, true, true, true])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("resume rename reports a failed save and permits a retry", async () => {
  let calls = 0
  const harness = renderResume({
    sessions: [session("ses_rename_error", "Original title")],
    loadMetadata: async () => ({ messageCount: 1 }),
    onRename: async () => {
      if (++calls === 1) throw new Error("Rename storage unavailable")
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Ctrl+Rtorename"))
    await Bun.sleep(80)
    harness.stdin.write("\u0012")
    await waitForFrame(harness, (frame) => frame.includes("Renamesession:"))
    harness.stdin.write("\r")
    const failed = await waitForFrame(harness, (frame) => frame.includes("Renamestorageunavailable"))
    expect(failed).toContain("Renamesession:")
    expect(failed).toContain("Originaltitle")
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Ctrl+Rtorename"))
    expect(calls).toBe(2)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("resume rename submits once and ignores completion after cancelling that edit", async () => {
  const pending = Promise.withResolvers<void>()
  let calls = 0
  const harness = renderResume({
    sessions: [session("ses_rename_late", "Original title")],
    loadMetadata: async () => ({ messageCount: 1 }),
    onRename: () => {
      calls++
      return pending.promise
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Ctrl+Rtorename"))
    await Bun.sleep(80)
    harness.stdin.write("\u0012")
    await waitForFrame(harness, (frame) => frame.includes("Renamesession:"))
    harness.stdin.write("\r")
    await waitFor(() => calls > 0)
    harness.stdin.write("\r")
    await Bun.sleep(30)
    expect(calls).toBe(1)
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Ctrl+Rtorename"))
    harness.stdin.write("\u0012")
    await waitForFrame(harness, (frame) => frame.includes("Renamesession:"))
    pending.resolve()
    await Bun.sleep(30)
    expect(await currentFrame(harness)).toContain("Renamesession:")
  } finally {
    pending.resolve()
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["😀", "👩‍💻", "é"])("resume search edits the complete grapheme %s", async (value) => {
  const harness = renderResume({
    sessions: [session("ses_unicode", `a${value}b`)],
    loadMetadata: async () => ({ messageCount: 1 }),
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Ctrl+Rtorename"))
    harness.stdin.write(`a${value}b`)
    await waitForFrame(harness, (frame) => frame.includes("TypetoSearch"))
    harness.stdin.write("\u001b[D")
    await Bun.sleep(30)
    harness.stdin.write("\u001b[D")
    await Bun.sleep(30)
    expect(await currentFrame(harness)).not.toContain("�")
    harness.stdin.write("\u001b[C")
    await Bun.sleep(30)
    harness.stdin.write("\u007f")
    await waitForFrame(harness, (frame) => frame.includes("⌕ab"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes(`a${value}b`))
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

test("historical greeting titles render and search by their real task in resume", async () => {
  const selected: string[] = []
  const harness = renderResume({
    sessions: [session("ses_old_greeting", "Start a friendly conversation")],
    loadMetadata: async () => ({ firstPrompt: "Repair web search rendering", messageCount: 280 }),
    onSelect: (id) => selected.push(id),
  })
  try {
    const frame = await waitForFrame(harness, (value) => value.includes("Repairwebsearchrendering"))
    expect(frame).not.toContain("Startafriendlyconversation")
    expect(frame).toContain("280messages")
    harness.stdin.write("web")
    await waitForFrame(harness, (value) => value.includes("TypetoSearch") && value.includes("Repairwebsearchrendering"))
    harness.stdin.write("\r")
    await waitFor(() => selected.length === 1)
    expect(selected).toEqual(["ses_old_greeting"])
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

test.each([100, 60])("resume list, search and rename share the modal frame at %s columns", async (columns) => {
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
    const rows = Array.from({ length: screen.height }, (_, y) =>
      Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? "").join(""),
    )
    expect(rows.filter((row) => /^[─▔]+$/.test(row.trim()))).toEqual(["▔".repeat(columns)])
    return rows.join("\n")
  }
  try {
    await waitForFrame(harness, (frame) => frame.includes("Ctrl+Rtorename"))
    expect(checkFrame()).toContain(`${figures.pointer} Session 0`)
    await Bun.sleep(80)
    harness.stdin.write("1")
    await waitForFrame(harness, (frame) => frame.includes("TypetoSearch"))
    checkFrame()
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Ctrl+Rtorename"))
    harness.stdin.write("\u0012")
    await waitForFrame(harness, (frame) => frame.includes("Entertosave"))
    expect(checkFrame()).toContain("Rename session:")
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Ctrl+Rtorename"))
    checkFrame()
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previous
  }
})

test.each(["cancel", "failure"])("resume shows the compact progress panel and handles %s", async (outcome) => {
  const previous = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const pending = Promise.withResolvers<void>()
  const completed: Array<string | undefined> = []
  const harness = renderResume({
    modal: true,
    sessions: [session("ses_compact_resume", "Target session hidden while resuming")],
    loadMetadata: async () => ({ messageCount: 7 }),
    onSelect: () => pending.promise,
    onDone: (message) => completed.push(message),
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Targetsessionhiddenwhileresuming"))
    await Bun.sleep(80)
    harness.stdin.write("\r")
    const frame = await waitForFrame(harness, (value) => value.includes("Resumingconversation…"))
    expect(frame).toContain("Resumesession")
    expect(frame).not.toContain("Read-only")
    expect(frame).not.toContain("Targetsessionhiddenwhileresuming")
    expect(frame).not.toContain("Search")
    expect(frame).not.toContain("Entertoselect")
    const ink = instances.get(harness.stdout as unknown as NodeJS.WriteStream)
    const screen = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
    const divider = Array.from({ length: screen.height }, (_, y) =>
      Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? "").join(""),
    ).findIndex((line) => /^▔+$/.test(line.trim()))
    expect(divider).toBeGreaterThan(20)
    for (const size of [
      { columns: 60, rows: 18 },
      { columns: 120, rows: 36 },
      { columns: 100, rows: 30 },
    ]) {
      Object.assign(harness.stdout, size)
      harness.stdout.emit("resize")
      await waitFor(() => {
        const frame = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
        return frame.width === size.columns && frame.height === size.rows
      })
      const resized = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
      const lines = Array.from({ length: resized.height }, (_, y) =>
        Array.from({ length: resized.width }, (_, x) => cellAt(resized, x, y)?.char ?? "").join(""),
      )
      expect(lines.join("\n")).toContain("Resume session")
      expect(lines.join("\n")).toContain("Resuming conversation…")
      expect(lines.join("\n")).not.toContain("Target session")
      expect(lines.findIndex((line) => /^▔+$/.test(line.trim()))).toBeGreaterThan(size.rows - 10)
    }
    if (outcome === "cancel") {
      harness.stdin.write("\u001b")
      await waitFor(() => completed.length === 1)
      expect(completed).toEqual(["Resume cancelled"])
      pending.resolve()
    }
    if (outcome === "failure") {
      pending.reject(new Error("Cannot restore this session"))
      const failed = await waitForFrame(harness, (value) => value.includes("Cannotrestorethissession"))
      expect(failed).toContain("Targetsessionhiddenwhileresuming")
      expect(failed).not.toContain("Resumingconversation…")
    }
  } finally {
    pending.resolve()
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previous
  }
})

test("resume freshly loads same-directory Web roots outside the active cache and preserves paired pagination", async () => {
  const queries: ResumeSessionQuery[] = []
  const cached: boolean[] = []
  const selected: string[] = []
  const active = session("ses_active_cli", "Active CLI")
  const fresh = session("ses_new_web", "Web project task")
  const older = session("ses_older_web", "Older web task")
  const harness = renderResume({
    sessions: [active],
    currentSessionID: active.id,
    loadSessions: async (query) => {
      queries.push(query)
      return query.cursor === undefined
        ? { sessions: [fresh], next: { cursor: 1000, cursorID: fresh.id } }
        : { sessions: [older] }
    },
    loadMetadata: async (_, cachedOnly) => {
      cached.push(cachedOnly === true)
      throw new Error("Transcript unavailable")
    },
    onSelect: (id) => selected.push(id),
  })
  try {
    const first = await waitForFrame(
      harness,
      (frame) => frame.includes("Webprojecttask") && frame.includes("Loadmoreconversations"),
    )
    expect(first).not.toContain("ActiveCLI")
    expect(first).not.toContain("0messages")
    await Bun.sleep(80)
    harness.stdin.write("\u001b[B")
    await waitForFrame(harness, (frame) => frame.includes(`${figures.pointer}Loadmoreconversations`))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Olderwebtask"))
    expect(queries).toEqual([{ search: undefined }, { search: undefined, cursor: 1000, cursorID: fresh.id }])
    expect(cached.every(Boolean)).toBe(true)
    expect(selected).toEqual([])
    for (const character of "Older") harness.stdin.write(character)
    await waitForFrame(harness, (frame) => frame.includes(`${figures.pointer}Olderwebtask`))
    harness.stdin.write("\r")
    await waitFor(() => selected.length === 1)
    expect(selected).toEqual([older.id])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("resume supplements only visible default Web titles and aborts title reads on close", async () => {
  const titles: { id: string; signal?: AbortSignal }[] = []
  const generated = "New session - 2026-08-29T10:20:30.000Z"
  const sessions = Array.from({ length: 30 }, (_, index) => ({
    ...session(`ses_web_${index}`, generated), time: { created: 1, updated: 1000 - index },
  }))
  sessions[1] = { ...sessions[1]!, id: "ses_manual", metadata: { manualTitle: generated } }
  const harness = renderResume({
    sessions: [],
    loadSessions: async () => ({ sessions }),
    loadMetadata: async (value, mode, signal) => {
      if (mode === true) return {}
      expect(mode).toBe("title")
      titles.push({ id: value.id, signal })
      return { firstPrompt: `Web task ${value.id}` }
    },
  })
  try {
    await waitFor(() => titles.length > 0)
    await waitForFrame(harness, frame => frame.includes("Webtaskses_web_0"))
    expect(titles.map(item => item.id)).toEqual(["ses_web_0", "ses_web_2", "ses_web_3", "ses_web_4", "ses_web_5"])
    for (let index = 0; index < 6; index++) {
      await Bun.sleep(80)
      harness.stdin.write("\u001b[B")
      await waitForFrame(harness, frame => frame.includes(`(${index + 2}of30)`))
    }
    await waitFor(() => titles.some(item => item.id === "ses_web_6"))
    expect(titles.map(item => item.id)).toContain("ses_web_6")
    expect(titles.filter(item => item.id === "ses_web_0")).toHaveLength(1)
    expect(titles.some(item => item.id === "ses_web_29")).toBe(false)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
  expect(titles.every(item => item.signal?.aborted)).toBe(true)
})

test("resume metadata loading supports a real retry and aborts on close without requiring transcripts", async () => {
  const queries: ResumeSessionQuery[] = []
  const signals: AbortSignal[] = []
  const harness = renderResume({
    sessions: [],
    loadMetadata: async () => ({}),
    loadSessions: async (query, signal) => {
      queries.push(query)
      signals.push(signal)
      if (queries.length === 1) throw new Error("History storage unavailable")
      return { sessions: [session("ses_retried_web", "Recovered Web conversation")] }
    },
  })
  try {
    await waitForFrame(
      harness,
      (frame) => frame.includes("Historystorageunavailable") && frame.includes("Retryloadingconversations"),
    )
    await Bun.sleep(80)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("RecoveredWebconversation"))
    expect(queries).toEqual([{ search: undefined }, { search: undefined }])
    expect(signals[0]?.aborted).toBe(true)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
  expect(signals[1]?.aborted).toBe(true)
})

test("resume can cancel a pending fresh history lookup", async () => {
  const pending = Promise.withResolvers<ResumeSessionPage>()
  const requests: AbortSignal[] = []
  const closed: string[] = []
  const harness = renderResume({
    sessions: [],
    loadMetadata: async () => ({}),
    loadSessions: (_, signal) => {
      requests.push(signal)
      return pending.promise
    },
    onDone: (message) => closed.push(message ?? ""),
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Loadingconversations"))
    await Bun.sleep(80)
    harness.stdin.write("\u001b")
    await waitFor(() => closed.length === 1)
    expect(closed).toEqual(["Resume cancelled"])
    expect(requests[0]?.aborted).toBe(true)
    pending.resolve({ sessions: [session("ses_late_web", "Late response")] })
    await Bun.sleep(30)
    expect(await currentFrame(harness)).not.toContain("Lateresponse")
  } finally {
    pending.resolve({ sessions: [] })
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("resume keeps a successful rename in its independently loaded history", async () => {
  const renamed: Array<[string, string]> = []
  const harness = renderResume({
    sessions: [],
    loadMetadata: async () => ({}),
    loadSessions: async () => ({ sessions: [session("ses_global_rename", "Global task")] }),
    onRename: async (id, title) => {
      renamed.push([id, title])
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Globaltask"))
    await Bun.sleep(80)
    harness.stdin.write("\u0012")
    await waitForFrame(harness, (frame) => frame.includes("Renamesession:"))
    harness.stdin.write(" revised")
    await waitForFrame(harness, (frame) => frame.includes("Globaltaskrevised"))
    harness.stdin.write("\r")
    const listed = await waitForFrame(
      harness,
      (frame) => frame.includes("Ctrl+Rtorename") && frame.includes("Globaltaskrevised"),
    )
    expect(listed).not.toContain("Renamesession:")
    expect(renamed).toEqual([["ses_global_rename", "Global task revised"]])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

function renderResume({
  columns = 100,
  modal = false,
  sessions,
  currentSessionID,
  loadMetadata,
  loadSessions,
  onSelect = () => {},
  onRename = async () => {},
  onDone = () => {},
}: {
  columns?: number
  modal?: boolean
  sessions: Session[]
  currentSessionID?: string
  loadMetadata: (session: Session, cachedOnly?: boolean | "title", signal?: AbortSignal) => Promise<ResumeSessionMetadata>
  loadSessions?: (query: ResumeSessionQuery, signal: AbortSignal) => Promise<ResumeSessionPage>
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
  const panel = (
    <ClaudeResumePanel
      sessions={sessions}
      currentSessionID={currentSessionID}
      loadMetadata={loadMetadata}
      loadSessions={loadSessions}
      onRename={onRename}
      onSelect={onSelect}
      onDone={onDone}
    />
  )
  const instance = renderSync(
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={() => () => {}}>
      <ThemeProvider initialState="dark">
        <ClaudeAppStateProvider>
          {modal ? (
            <AlternateScreen>
              <FullscreenLayout
                scrollRef={React.createRef<ScrollBoxHandle>()}
                scrollable={null}
                bottom={null}
                modal={panel}
              />
            </AlternateScreen>
          ) : (
            panel
          )}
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
