import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { getTheme, instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import type { GlobalEvent, SessionMessage } from "@stodex-ai/sdk/v2"
import chalk from "chalk"
import figures from "figures"
import React from "react"
import stripAnsi from "strip-ansi"
import type { Frame, FrameEvent } from "../../ink/src/core/frame.js"
import type { StylePool } from "../../ink/src/core/screen.js"
import { cellAt } from "../../ink/src/core/screen.js"
import { finishSelection, getSelectedText, startSelection, updateSelection } from "../../ink/src/core/selection.js"
import { TuiApp } from "../src-ink/app"
import { TuiRoot } from "../src-ink/index"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"
import { getExternalEditor } from "../src-claude/utils/editor"
import { TuiConfig } from "../src-ink/config"
import { useNotifications } from "../src-ink/notifications"
import { DEFAULT_BINDINGS } from "../src-ink/claude/defaultBindings"
import { AppStateProvider, useAppActions, useAppState } from "../src-ink/state"
import type { AppState } from "../src-ink/state"
import { buildTaskViewModel } from "../src-ink/tasks/model"
import type { PermissionMode } from "../src-ink/permission-mode"
import type { TuiInput } from "../src-ink/types"

async function waitFor(check: () => boolean, timeoutMs = 4000) {
  for (let waited = 0; waited < timeoutMs; waited += 100) {
    if (check()) return
    await Bun.sleep(100)
  }
  throw new Error(`Timed out after ${timeoutMs}ms`)
}

test.each(["relative", "absolute"])("direct export preserves a dotted directory and requested %s path", async (kind) => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-command-export-"))
  const target = join(directory, "reports.v2", "conversation.txt")
  const harness = renderTestApp({ directory, fetch: agentsFetch(), trackState: true })
  try {
    await mkdir(join(directory, "reports.v2"))
    await waitFor(() => harness.appState()?.loading === false)
    harness.stdin.write(`/export ${kind === "absolute" ? target.slice(0, -4) : "reports.v2/conversation"}`)
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitForFrame(harness, frame => frame.includes("Conversationexportedto:") || frame.includes("Failedtoexportconversation:"))
    expect(await Bun.file(target).exists()).toBe(true)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    await rm(directory, { recursive: true, force: true })
  }
})

test("main prompt model default clears the explicit override", async () => {
  const fallback = agentsFetch()
  const harness = renderTestApp({
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      if (new URL(value.url).pathname !== "/config/providers") return fallback(value)
      const result = await (await fallback(value)).json()
      result.providers[0].models.other = { ...result.providers[0].models.model, id: "other", name: "OVERRIDE_MODEL" }
      return Response.json(result)
    },
  })
  try {
    await waitFor(() => harness.appState()?.loading === false)
    harness.stdin.write("/model test/other")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitFor(() => harness.appState()?.modelID === "test/other")
    harness.stdin.write("/model default")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitForFrame(harness, frame => frame.includes("Usingtheconfigureddefaultmodel"))
    expect(harness.appState()?.modelID).toBeUndefined()
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("main prompt model default handles an empty model catalog", async () => {
  const fallback = agentsFetch()
  const harness = renderTestApp({ trackState: true, fetch: async (request, init) => {
    const value = request instanceof Request ? request : new Request(request, init)
    return new URL(value.url).pathname === "/config/providers" ? Response.json({ providers: [], default: {} }) : fallback(value)
  } })
  try {
    await waitFor(() => harness.appState()?.loading === false)
    harness.stdin.write("/model default")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitForFrame(harness, frame => frame.includes("Usingtheconfigureddefaultmodel"))
    expect(harness.appState()?.modelID).toBeUndefined()
    expect(harness.appState()?.variant).toBeUndefined()
  } finally { harness.instance.unmount(); harness.instance.cleanup() }
})

test.each(["permission.v2.replied", "question.v2.replied", "question.v2.rejected", "permission.local", "question.local-reply", "question.local-reject"])(
  "late V2 bootstrap cannot restore a resolved request: %s", async (eventType) => {
    const current = session("request-bootstrap-race", "Request bootstrap")
    const permission = { id: "permission-stale", sessionID: current.id, action: "bash", resources: ["echo test"], save: [], metadata: {}, source: { type: "tool" as const, messageID: "message", callID: "call" } }
    const question = { id: "question-stale", sessionID: current.id, questions: [{ header: "Choice", question: "Continue?", options: [{ label: "Yes", description: "Continue" }] }] }
    const pending = Promise.withResolvers<Response>()
    const fallback = agentsFetch()
    let emit: (event: GlobalEvent) => void = () => {}
    let requested = false
    const kind = eventType.startsWith("permission") ? "permission" : "question"
    const harness = renderTestApp({ args: { sessionID: current.id }, trackState: true, trackActions: true,
      events: { subscribe: async (handler) => { emit = handler; return () => {} } },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}`) return Response.json(current)
        if (pathname === `/api/${kind}/request`) { requested = true; return pending.promise }
        if (pathname.includes(`/${kind}/`) && value.method === "POST") return Response.json({ data: {} })
        if (pathname === `/api/session/${current.id}/message`) return Response.json({ data: [], cursor: {} })
        return fallback(value)
      },
    })
    try {
      await waitFor(() => requested && harness.appState()?.loading === false)
      if (kind === "permission") emit({ directory: "D:\\techCode", payload: { id: "asked", type: "permission.v2.asked", properties: permission } })
      if (kind === "question") emit({ directory: "D:\\techCode", payload: { id: "asked", type: "question.v2.asked", properties: question } })
      await waitFor(() => (kind === "permission" ? harness.appState()?.permissions : harness.appState()?.questions)?.length === 1)
      const properties = { sessionID: current.id, requestID: kind === "permission" ? permission.id : question.id }
      if (eventType === "permission.v2.replied") emit({ directory: "D:\\techCode", payload: { id: "replied", type: eventType, properties: { ...properties, reply: "once" } } })
      if (eventType === "question.v2.replied") emit({ directory: "D:\\techCode", payload: { id: "replied", type: eventType, properties: { ...properties, answers: [["Yes"]] } } })
      if (eventType === "question.v2.rejected") emit({ directory: "D:\\techCode", payload: { id: "rejected", type: eventType, properties } })
      if (eventType === "permission.local") await harness.appActions()!.replyPermission(harness.appState()!.permissions[0]!, "once")
      if (eventType === "question.local-reply") await harness.appActions()!.replyQuestion(harness.appState()!.questions[0]!, [["Yes"]])
      if (eventType === "question.local-reject") await harness.appActions()!.rejectQuestion(harness.appState()!.questions[0]!)
      await waitFor(() => (kind === "permission" ? harness.appState()?.permissions : harness.appState()?.questions)?.length === 0)
      const state = harness.appState()
      pending.resolve(Response.json({ data: [kind === "permission" ? permission : question] }))
      await waitFor(() => harness.appState() !== state)
      await Bun.sleep(100)
      expect(kind === "permission" ? harness.appState()?.permissions : harness.appState()?.questions).toEqual([])
    } finally {
      pending.resolve(Response.json({ data: [] }))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test("main effort command rejects undeclared inherited variants", async () => {
  const harness = renderTestApp({ fetch: agentsFetch(), trackState: true })
  try {
    await waitFor(() => harness.appState()?.loading === false)
    harness.stdin.write("/effort constructor")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitForFrame(harness, frame => frame.includes("Invalidargument:constructor") || frame.includes("Seteffortleveltoconstructor"))
    expect(harness.appState()?.variant).toBeUndefined()
    expect(frontScreen(harness).replace(/\s/g, "")).toContain("Invalidargument:constructor")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each([false, true])(
  "Workflow interaction records and one progress response remain visible after reload without internal notification prompts: live=%s",
  async (live) => {
    const current = session("workflow-interaction-history", "Inventory workflow")
    const fallback = agentsFetch()
    const paths: string[] = []
    const history: SessionMessage[] = [
      {
        type: "synthetic",
        sessionID: current.id,
        id: "interaction-request",
        time: { created: 1 },
        text: "Blueprint approval requested: inventory modules",
        metadata: {
          displayRole: "assistant",
          modelVisible: false,
          workflowInteraction: {
            kind: "question",
            event: "requested",
            requestID: "question-1",
            sourceSessionID: "child",
          },
        },
      },
      {
        type: "user",
        id: "msg_workflow_notification_interaction",
        time: { created: 2 },
        text: "INTERNAL_REPORTING_PROMPT Do not poll; this is the full workflow snapshot",
        metadata: {
          origin: { kind: "task-notification" },
          taskNotification: true,
          workflowNotification: true,
          workflowInteractionNotification: true,
        },
      },
      {
        type: "assistant",
        id: "progress-answer",
        agent: "general",
        model: { providerID: "test", id: "model" },
        content: [
          { type: "text", id: "progress-text", text: "Design is complete. Implementation awaits blueprint approval." },
        ],
        time: { created: 3, completed: 4 },
        tokens: { input: 10, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      {
        type: "synthetic",
        sessionID: current.id,
        id: "interaction-answer",
        time: { created: 5 },
        text: "Blueprint approval: user answered Yes",
        metadata: {
          displayRole: "assistant",
          modelVisible: false,
          workflowInteraction: {
            kind: "question",
            event: "answered",
            requestID: "question-1",
            sourceSessionID: "child",
          },
        },
      },
    ]
    let visible = live ? [] : history
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderTestApp({
      args: { sessionID: current.id },
      rows: 35,
      columns: 120,
      trackState: true,
      trackActions: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        paths.push(pathname)
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}`) return Response.json(current)
        if (pathname === `/api/session/${current.id}/message`) return Response.json({ data: visible, cursor: {} })
        return fallback(value)
      },
    })
    try {
      if (live) {
        await waitFor(() => harness.appState()?.loading === false)
        visible = [history[0]!]
        emit({
          payload: {
            type: "session.next.synthetic",
            properties: {
              sessionID: current.id,
              messageID: "interaction-request",
              timestamp: 1,
              text: "Blueprint approval requested: inventory modules",
            },
          },
        })
        await waitFor(() => frontScreen(harness).includes("Blueprint approval requested: inventory modules"))
        expect(frontScreen(harness)).not.toContain("Design is complete")
        visible = history
        emit({
          payload: {
            type: "session.next.synthetic",
            properties: {
              sessionID: current.id,
              messageID: "interaction-answer",
              timestamp: 5,
              text: "Blueprint approval: user answered Yes",
            },
          },
        })
      }
      await waitFor(() => frontScreen(harness).includes("Blueprint approval: user answered Yes")).catch((error) => {
        throw new Error(
          `${error}\n${frontScreen(harness)}\n${JSON.stringify(harness.appState()?.messages[current.id])}\n${paths.join("\n")}`,
        )
      })
      for (const restored of [false, true]) {
        if (restored) await harness.appActions()!.loadSession(current.id, true)
        const screen = frontScreen(harness)
        expect(screen).toContain("Blueprint approval requested: inventory modules")
        expect(screen).toContain("Design is complete. Implementation awaits blueprint approval.")
        expect(screen).toContain("Blueprint approval: user answered Yes")
        expect(screen).not.toContain("INTERNAL_REPORTING_PROMPT")
        expect(screen.match(/Design is complete/g)).toHaveLength(1)
        expect(harness.appState()?.questions).toEqual([])
        expect(harness.appState()?.permissions).toEqual([])
      }
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test("resumed app terminal tab uses the real task instead of the saved opening title", async () => {
  const previousTitle = process.title
  const previousDisabled = process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE
  delete process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE
  const root = session("terminal-title-history", "Start coding session")
  const fallback = agentsFetch()
  const harness = renderTestApp({
    args: { sessionID: root.id },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([root])
      if (pathname === `/session/${root.id}`) return Response.json(root)
      if (pathname === `/session/${root.id}/message`)
        return Response.json([
          userMessage(root.id, "helo", "greeting"),
          userMessage(root.id, "分析各大平台热搜舆论", "task"),
        ])
      return fallback(value)
    },
  })
  try {
    await waitFor(() =>
      process.platform === "win32"
        ? process.title === "✳ 分析各大平台热搜舆论"
        : harness.chunks.join("").includes("\x1b]0;✳ 分析各大平台热搜舆论\x07"),
    )
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (process.platform === "win32") process.title = previousTitle
    if (previousDisabled === undefined) delete process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE
    else process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = previousDisabled
  }
})

test.each(["needs_input", "completed"])(
  "Agent View %s resolves opening-only titles from history without renaming saved sessions",
  async (status) => {
    const saved = "New session - 2026-09-24T02:57:00.000Z"
    const greeting = session("ses_background_greeting", saved)
    const named = session("ses_background_named", "REAL_BACKGROUND_TITLE")
    const manual = session("ses_background_manual", "Start coding session", undefined, {
      manualTitle: "Start coding session",
    })
    const empty = session("ses_background_empty", saved)
    const roots = [greeting, named, manual, empty]
    const reads: string[] = []
    const writes: string[] = []
    const fallback = agentsFetch()
    const harness = renderTestApp({
      args: { agentView: true },
      columns: 140,
      rows: 32,
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (value.method !== "GET") writes.push(pathname)
        if (pathname === "/session") return Response.json(roots)
        if (pathname === "/api/agent-view")
          return Response.json({
            data: roots.map((root) => ({
              sessionID: root.id,
              title: root.title,
              directory: root.directory,
              sourceDirectory: root.directory,
              status,
              connected: true,
              pinned: false,
              createdAt: 1,
              updatedAt: 1,
            })),
          })
        if (pathname.endsWith("/message")) {
          reads.push(pathname)
          return Response.json(
            pathname.includes(greeting.id) ? [userMessage(greeting.id, status === "needs_input" ? "helo" : "hi")] : [],
          )
        }
        return fallback(value)
      },
    })
    try {
      const frame = await waitForFrame(
        harness,
        (frame) =>
          frame.includes(status === "needs_input" ? "✻helo" : "✻hi") &&
          frame.includes("REAL_BACKGROUND_TITLE") &&
          frame.includes("currentsession"),
      )
      expect(frame).not.toContain("Newsession-")
      expect(frame).not.toContain("2026-09-24")
      expect(frame).toContain("Startcodingsession")
      expect(reads.filter((path) => path.includes(greeting.id))).toHaveLength(2)
      expect(new Set(reads.filter((path) => path.includes(greeting.id))).size).toBe(2)
      expect(reads.some((path) => path.includes(named.id) || path.includes(manual.id))).toBe(false)
      expect(writes).toEqual([])
      const fetched = [...reads]
      await Bun.sleep(2200)
      expect(reads).toEqual(fetched)
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test("Agent View refresh replaces its greeting fallback when a real task arrives", async () => {
  const root = session("ses_background_title_refresh", "New session - 2026-09-24T02:57:00.000Z")
  const messages = [userMessage(root.id, "helo", "greeting")]
  const row = {
    sessionID: root.id,
    title: root.title,
    directory: root.directory,
    sourceDirectory: root.directory,
    status: "completed",
    connected: true,
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
  }
  const fallback = agentsFetch()
  const failures: string[] = []
  let unavailable = true
  const harness = renderTestApp({
    args: { agentView: true },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([root])
      if (pathname === `/session/${root.id}` && value.method === "GET") return Response.json(root)
      if (pathname === "/api/agent-view") return Response.json({ data: [row] })
      if (pathname.endsWith("/message")) {
        if (row.updatedAt === 3 && unavailable) {
          failures.push(pathname)
          return new Response("History temporarily unavailable", { status: 503 })
        }
        return Response.json(messages)
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("✻helo"))
    messages.push(userMessage(root.id, "修复后台会话标题", "task"))
    row.updatedAt = 2
    const frame = await waitForFrame(harness, (frame) => frame.includes("修复后台会话标题"))
    expect(frame).not.toContain("Newsession-")
    expect(root.title).toBe("New session - 2026-09-24T02:57:00.000Z")
    row.updatedAt = 3
    await waitFor(() => failures.length >= 2)
    await Bun.sleep(100)
    expect(frontScreen(harness)).toContain("修复后台会话标题")
    unavailable = false
    messages.splice(0, messages.length, userMessage(root.id, "RECOVERED_TITLE", "recovered"))
    await waitForFrame(harness, (frame) => frame.includes("RECOVERED_TITLE"))
    expect(row.updatedAt).toBe(3)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Agent View title reads publish independently and coalesce changes while another history read is slow", async () => {
  const saved = "New session - 2026-09-24T02:57:00.000Z"
  const slow = session("ses_background_slow_title", saved)
  const fast = session("ses_background_fast_title", saved)
  const roots = [slow, fast]
  const rows = roots.map((root) => ({
    sessionID: root.id,
    title: root.title,
    directory: root.directory,
    sourceDirectory: root.directory,
    status: "completed",
    connected: true,
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
  }))
  const history = {
    [slow.id]: [userMessage(slow.id, "hi", "greeting")],
    [fast.id]: [userMessage(fast.id, "helo", "greeting")],
  }
  const gate = Promise.withResolvers<void>()
  const reads: string[] = []
  const polls: number[] = []
  const fallback = agentsFetch()
  const harness = renderTestApp({
    args: { agentView: true },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json(roots)
      if (pathname === "/api/agent-view") {
        polls.push(rows[0]!.updatedAt)
        return Response.json({ data: rows })
      }
      const root = roots.find((root) => pathname.endsWith(`/${root.id}/message`))
      if (root) {
        reads.push(root.id)
        const snapshot = [...history[root.id]!]
        if (root.id === slow.id) await gate.promise
        return Response.json(snapshot)
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("✻helo"))
    expect(reads.filter((id) => id === slow.id)).toHaveLength(2)
    history[fast.id]!.push(userMessage(fast.id, "FAST_REAL_TASK", "task"))
    rows[1]!.updatedAt = 2
    await waitForFrame(harness, (frame) => frame.includes("FAST_REAL_TASK"))
    expect(reads.filter((id) => id === slow.id)).toHaveLength(2)
    expect(reads.filter((id) => id === fast.id)).toHaveLength(4)
    history[slow.id]!.push(userMessage(slow.id, "SLOW_REAL_TASK", "task"))
    rows[0]!.updatedAt = 2
    await waitFor(() => polls.includes(2))
    await Bun.sleep(100)
    expect(reads.filter((id) => id === slow.id)).toHaveLength(2)
    gate.resolve()
    const frame = await waitForFrame(harness, (frame) => frame.includes("SLOW_REAL_TASK"))
    expect(frame).toContain("FAST_REAL_TASK")
    expect(reads.filter((id) => id === slow.id)).toHaveLength(4)
    expect(reads.filter((id) => id === fast.id)).toHaveLength(4)
  } finally {
    gate.resolve()
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20000)

test("Agent View retries an initially failed title read without a session update", async () => {
  const root = session("ses_initial_title_failure", "New session - 2026-09-24T02:57:00.000Z")
  const fallback = agentsFetch()
  const reads: string[] = []
  let unavailable = true
  const harness = renderTestApp({
    args: { agentView: true },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([root])
      if (pathname === `/session/${root.id}` && value.method === "GET") return Response.json(root)
      if (pathname === "/api/agent-view")
        return Response.json({
          data: [
            {
              sessionID: root.id,
              title: root.title,
              directory: root.directory,
              sourceDirectory: root.directory,
              status: "completed",
              connected: true,
              pinned: false,
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        })
      if (pathname.endsWith(`/${root.id}/message`)) {
        reads.push(pathname)
        return unavailable
          ? new Response("History unavailable", { status: 503 })
          : Response.json([userMessage(root.id, "RECOVERED_FIRST_TITLE")])
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => reads.length === 2)
    await waitForFrame(harness, (frame) => frame.includes("currentsession"))
    unavailable = false
    await waitForFrame(harness, (frame) => frame.includes("RECOVERED_FIRST_TITLE"))
    expect(reads).toHaveLength(4)
    await Bun.sleep(2200)
    expect(reads).toHaveLength(4)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Agent View ignores a delayed fallback title after the session is renamed", async () => {
  const root = session("ses_renamed_during_title_read", "New session - 2026-09-24T02:57:00.000Z")
  const row = {
    sessionID: root.id,
    title: root.title,
    directory: root.directory,
    sourceDirectory: root.directory,
    status: "completed",
    connected: true,
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
  }
  const gate = Promise.withResolvers<void>()
  const reads: string[] = []
  const fallback = agentsFetch()
  const harness = renderTestApp({
    args: { agentView: true },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([root])
      if (pathname === `/session/${root.id}` && value.method === "GET") return Response.json(root)
      if (pathname === "/api/agent-view") return Response.json({ data: [row] })
      if (pathname.endsWith(`/${root.id}/message`)) {
        reads.push(pathname)
        await gate.promise
        return Response.json([userMessage(root.id, "OBSOLETE_FALLBACK_TITLE")])
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => reads.length === 2)
    row.title = "USER_CHOSEN_TITLE"
    row.updatedAt = 2
    await waitForFrame(harness, (frame) => frame.includes("USER_CHOSEN_TITLE"))
    gate.resolve()
    await Bun.sleep(2200)
    expect(frontScreen(harness)).toContain("USER_CHOSEN_TITLE")
    expect(frontScreen(harness)).not.toContain("OBSOLETE_FALLBACK_TITLE")
    expect(reads).toHaveLength(2)
  } finally {
    gate.resolve()
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("an event subscription established after unmount is immediately released", async () => {
  const pending = Promise.withResolvers<() => void>()
  const subscribed = Promise.withResolvers<void>()
  const released: boolean[] = []
  const harness = renderTestApp({
    events: {
      subscribe: async () => {
        subscribed.resolve()
        return pending.promise
      },
    },
  })
  try {
    await subscribed.promise
    harness.instance.unmount()
    pending.resolve(() => released.push(true))
    await waitFor(() => released.length === 1)
    expect(released).toEqual([true])
  } finally {
    pending.resolve(() => released.push(true))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Team footer keeps idle peers while work runs, expands collapsed rows and hides only after the panel is idle", async () => {
  const now = Date.now()
  const root = { ...session("team-idle-root", "IDLE_LEAD"), agent: "general" }
  const children = Array.from({ length: 6 }, (_, i) => ({
    ...session("team-idle-" + i, "TEAM_UNIT_" + i, root.id),
    time: { created: now - 90000, updated: now - 60000 },
  }))
  const team = {
    name: "idle-team",
    leadSessionID: root.id,
    leadAgentId: "lead",
    createdAt: now,
    members: children.map((child, i) => ({
      name: "peer-" + i,
      agentId: "member-" + i,
      agentType: "general",
      sessionID: child.id,
      cwd: "D:/techCode",
      joinedAt: now - 90000,
      status: i === 5 ? ("active" as const) : ("idle" as const),
    })),
  }
  const fallback = agentsFetch()
  const harness = renderTestApp({
    args: { sessionID: root.id },
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/teams") return Response.json([team])
      if (pathname === "/session") return Response.json([root, ...children])
      if (pathname === "/session/status")
        return Response.json({ [root.id]: { type: "idle" }, [children[5]!.id]: { type: "busy" } })
      if (pathname === `/session/${root.id}/message`) return Response.json([userMessage(root.id, "IDLE_ROSTER_TEST")])
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("2idleagents") && frame.includes("peer-5"))
    expect(buildTaskViewModel(harness.appState()!, now, undefined, undefined, undefined, [team]).agents).toHaveLength(6)
    for (let i = 0; i < 6; i++) {
      harness.stdin.write("\x1b[B")
      await Bun.sleep(40)
    }
    await waitForFrame(harness, (frame) => frame.includes("❯2idleagents"))
    harness.stdin.write("\r")
    await waitForFrame(
      harness,
      (frame) => frame.includes("peer-3") && frame.includes("peer-4") && !frame.includes("2idleagents"),
    )
    harness.stdin.write("\x1b")
    await waitForFrame(harness, (frame) => frame.includes("2idleagents"))
    const state = harness.appState()!
    const idle = {
      ...state,
      status: {},
      sessions: state.sessions.map((item) =>
        item.id === children[5]!.id ? { ...item, time: { ...item.time, updated: now } } : item,
      ),
    }
    const roster = { ...team, members: team.members.map((member) => ({ ...member, status: "idle" as const })) }
    expect(buildTaskViewModel(idle, now + 29000, undefined, undefined, undefined, [roster]).agents).toHaveLength(6)
    expect(buildTaskViewModel(idle, now + 31000, undefined, undefined, undefined, [roster]).agents).toHaveLength(0)
    expect(
      buildTaskViewModel(idle, now + 31000, undefined, undefined, children[0]!.id, [roster]).agents.map(
        (item) => item.id,
      ),
    ).toEqual([children[0]!.id])
    expect(
      buildTaskViewModel(state, now, undefined, undefined, undefined, [{ ...team, leadSessionID: "another-root" }])
        .agents,
    ).toHaveLength(0)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20000)

test.each([true, false])(
  "footer x waits for confirmed Team interruption (success=%s)",
  async (success) => {
    const now = Date.now()
    const root = session("stop-team-root", "LEAD")
    const child = {
      ...session("ses_stop_child", "Review files", root.id, undefined, "explore"),
      metadata: { forkTranscript: { querySource: "agent:builtin:explore" } },
    }
    const team = {
      name: "stop-test",
      leadSessionID: root.id,
      leadAgentId: "lead",
      createdAt: now,
      members: [
        {
          name: child.id,
          agentId: "worker",
          agentType: "explore",
          sessionID: child.id,
          cwd: "D:/techCode",
          joinedAt: now,
          status: "active",
        },
      ],
    }
    const reached = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const requests: string[] = []
    const fallback = agentsFetch()
    const harness = renderTestApp({
      args: { sessionID: root.id },
      trackState: true,
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/teams") return Response.json([team])
        if (pathname === "/session") return Response.json([root, child])
        if (pathname === `/session/${root.id}` && value.method === "GET") return Response.json(root)
        if (pathname === `/session/${child.id}` && value.method === "GET") return Response.json(child)
        if (pathname === "/session/status")
          return Response.json({ [root.id]: { type: "idle" }, [child.id]: { type: "busy" } })
        if (pathname === `/session/${root.id}/message`) return Response.json([userMessage(root.id, "STOP_TEAM_TEST")])
        if (pathname.endsWith("/interrupt") || pathname.endsWith("/abort")) {
          requests.push(pathname)
          reached.resolve()
          await release.promise
          return success
            ? new Response(null, { status: 204 })
            : Response.json({ error: "stop rejected" }, { status: 500 })
        }
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("explore") && frame.includes("Reviewfiles"))
      harness.stdin.write("\x1b[B")
      const selection = await waitForFrame(
        harness,
        (frame) => frame.includes("❯●main") || frame.includes("Entertoviewtasks"),
      )
      if (!selection.includes("❯●main")) {
        harness.stdin.write("\x1b[B")
        await waitForFrame(harness, (frame) => frame.includes("❯●main"))
      }
      harness.stdin.write("\x1b[B")
      await waitForFrame(harness, (frame) => frame.includes("xtostop"))
      harness.stdin.write("x")
      await reached.promise
      expect(await currentFrame(harness)).not.toContain("xtoclear")
      release.resolve()
      if (success) {
        await waitForFrame(harness, (frame) => frame.includes("xtoclear") && !frame.includes("backgroundagenttofinish"))
        harness.stdin.write("x")
        await waitForFrame(harness, (frame) => !frame.includes("Reviewfiles"))
      } else {
        await waitForFrame(harness, (frame) => frame.includes("Failedtointerrupt"))
        expect(await currentFrame(harness)).not.toContain("xtoclear")
      }
      expect(requests.every((pathname) => pathname.includes(child.id))).toBe(true)
    } finally {
      release.resolve()
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  20000,
)

test.each([true, false])(
  "a stopped Team member reflects a confirmed continuation (accepted=%s)",
  async (accepted) => {
    const now = Date.now()
    const root = session("resume-team-root", "LEAD")
    const child = session("resume-team-child", "RESUME_TEAM_MEMBER", root.id, undefined, "explore")
    const member = {
      name: "explore",
      agentId: "worker",
      agentType: "explore",
      sessionID: child.id,
      cwd: "D:/techCode",
      joinedAt: now,
      status: "active",
    }
    const team = { name: "resume-team", leadSessionID: root.id, leadAgentId: "lead", createdAt: now, members: [member] }
    const admission = Promise.withResolvers<void>()
    const requested = Promise.withResolvers<void>()
    const fallback = agentsFetch()
    const harness = renderTestApp({
      args: { sessionID: root.id },
      trackState: true,
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/teams") return Response.json([team])
        if (pathname === "/session") return Response.json([root, child])
        if (pathname === `/session/${root.id}` && value.method === "GET") return Response.json(root)
        if (pathname === `/session/${child.id}` && value.method === "GET") return Response.json(child)
        if (pathname === "/session/status")
          return Response.json({
            [root.id]: { type: "idle" },
            [child.id]: { type: member.status === "active" ? "busy" : "idle" },
          })
        if (pathname === `/session/${root.id}/message`) return Response.json([userMessage(root.id, "Resume team")])
        if (pathname === `/session/${child.id}/message`)
          return Response.json([userMessage(child.id, "Original assignment")])
        if (pathname === `/api/session/${child.id}/interrupt`) {
          member.status = "stopped"
          return new Response(null, { status: 204 })
        }
        if (pathname === `/api/session/${child.id}/prompt`) {
          requested.resolve()
          await admission.promise
          if (!accepted) return Response.json({ error: "Continuation rejected" }, { status: 500 })
          member.status = "active"
          return Response.json({ data: { sessionID: child.id, id: "resumed-team-input" } })
        }
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("RESUME_TEAM_MEMBER"))
      instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
      await clickFrameText(harness, "explore  RESUME_TEAM_MEMBER")
      await waitForFrame(harness, (frame) => frame.includes("Originalassignment"))
      harness.stdin.write("\x1b[B")
      await waitForFrame(harness, (frame) => frame.includes("Entertoviewtasks"))
      harness.stdin.write("\x1b[B")
      await waitForFrame(harness, (frame) => frame.includes("❯◯main"))
      harness.stdin.write("\x1b[B")
      await waitForFrame(harness, (frame) => frame.includes("xtostop"))
      harness.stdin.write("x")
      await waitForFrame(harness, (frame) => frame.includes("xtoclear"))
      harness.stdin.write("\x1b")
      await Bun.sleep(100)
      harness.stdin.write("CONTINUE_TEAM_REVIEW")
      harness.stdin.write("\r")
      await requested.promise
      expect(
        buildTaskViewModel(harness.appState()!, Date.now(), undefined, undefined, child.id, [team]).agents[0]?.status,
      ).toBe("killed")
      admission.resolve()
      if (accepted) await waitFor(() => member.status === "active")
      else await waitForFrame(harness, (frame) => frame.includes("Continuationrejected") || frame.includes("500"))
      harness.stdin.write("\x1b[B")
      await waitForFrame(harness, (frame) => frame.includes("Entertoviewtasks"))
      harness.stdin.write("\x1b[B")
      await waitForFrame(harness, (frame) => frame.includes("❯◯main"))
      harness.stdin.write("\x1b[B")
      await waitForFrame(harness, (frame) => frame.includes(accepted ? "xtostop" : "xtoclear"))
    } finally {
      admission.resolve()
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  20000,
)

test("Team panel opens the real member transcript, messages its Session and interrupts only that member", async () => {
  const now = Date.now()
  const root = { ...session("team-ui-root", "TEAM_LEAD"), agent: "general", model: { providerID: "test", id: "model" } }
  const child = {
    ...session("team-ui-child", "TEAM_WORKER", root.id, undefined, "explore"),
    model: { providerID: "test", id: "model" },
    time: { created: now - 60000, updated: now - 60000 },
    permission: [{ permission: "bash", pattern: "rm *", action: "deny" as const }],
    metadata: { teamTaskBinding: { leadSessionID: root.id, teamName: "ui-team", listID: "ui-team" } },
  }
  const historical = ["side_question", "extract_memories", "session_memory", "auto_dream"].map((source) => ({
    ...session(`ses_${source}`, source, root.id),
    metadata: { forkTranscript: { querySource: source } },
  }))
  const idle = {
    ...session("ses_idle_member", "Idle member", root.id, undefined, "plan"),
    time: { created: now - 60000, updated: now - 60000 },
  }
  const team = {
    name: "ui-team",
    leadSessionID: root.id,
    leadAgentId: "lead",
    createdAt: now,
    members: [
      {
        name: "team-lead",
        agentId: "lead",
        agentType: "general",
        sessionID: root.id,
        cwd: "D:/techCode",
        joinedAt: now,
        status: "active",
      },
      {
        name: "evidence-worker",
        agentId: "member",
        agentType: "explore",
        sessionID: child.id,
        cwd: "D:/techCode",
        joinedAt: now - 60000,
        status: "active",
      },
      ...[...historical, idle].map((item) => ({
        name: item.id,
        agentId: item.id,
        sessionID: item.id,
        agentType: "general",
        cwd: "D:/techCode",
        joinedAt: now - 60000,
        status: "idle",
      })),
    ],
  }
  const requests: Request[] = []
  const fallback = agentsFetch()
  const harness = renderTestApp({
    args: { sessionID: root.id },
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      requests.push(value.clone())
      const pathname = new URL(value.url).pathname
      if (pathname === "/teams") return Response.json([team])
      if (pathname === "/session") return Response.json([root, child, ...historical, idle])
      if (pathname === `/session/${root.id}`) return Response.json(root)
      if (pathname === `/session/${root.id}/children`) return Response.json([child, idle])
      if (pathname === "/session/status")
        return Response.json({ [root.id]: { type: "idle" }, [child.id]: { type: "busy" } })
      if (pathname === `/session/${child.id}` && value.method === "PATCH") {
        Object.assign(child, await value.json())
        return Response.json(child)
      }
      if (pathname === `/session/${child.id}`) return Response.json(child)
      if (pathname === `/session/${root.id}/message`)
        return Response.json([userMessage(root.id, "LEAD_ORIGINAL_PROMPT")])
      if (pathname === `/session/${child.id}/message`)
        return Response.json([
          userMessage(child.id, "MEMBER_INITIAL_TASK"),
          assistantMessage(child.id, "TEAM_REAL_TRANSCRIPT", 10, 2, 0),
        ])
      if (pathname === `/api/session/${child.id}/prompt`)
        return Response.json({ data: { sessionID: child.id, id: "msg-team-ui" } })
      if (pathname === `/api/session/${child.id}/interrupt`)
        return Response.json({ cancelled: new URL(value.url).searchParams.getAll("inputIDs") })
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("evidence-worker"))
    harness.stdin.write("/teams")
    await Bun.sleep(120)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("ui-team") && frame.includes("Enteropen"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Entertranscript/message"))
    const roster = await currentFrame(harness)
    expect(roster).toContain("2teammates")
    expect(roster).toContain("@plan")
    expect(roster).not.toContain("@ses_")
    for (const item of historical) expect(roster).not.toContain(item.title)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("TEAM_REAL_TRANSCRIPT"))
    expect(harness.appState()?.sessionID).toBe(root.id)
    await waitForFrame(harness, (frame) => frame.includes("manualmodeon"))
    const rootUpdates = requests.filter(
      (request) => request.method === "PATCH" && request.url.endsWith(`/session/${root.id}`),
    ).length
    harness.stdin.write("\x1b[Z")
    await waitForFrame(harness, (frame) => frame.includes("accepteditson"))
    await waitFor(() =>
      requests.some((request) => request.method === "PATCH" && request.url.endsWith(`/session/${child.id}`)),
    )
    expect(harness.appState()?.permissionMode).toBe("default")
    harness.stdin.write("\x1b[Z")
    await waitForFrame(harness, (frame) => frame.includes("planmodeon"))
    await waitFor(
      () =>
        requests.filter((request) => request.method === "PATCH" && request.url.endsWith(`/session/${child.id}`))
          .length === 2,
    )
    const policy = await requests
      .filter((request) => request.method === "PATCH" && request.url.endsWith(`/session/${child.id}`))
      .at(-1)!
      .json()
    expect(policy.metadata.permissionMode).toBe("plan")
    expect(policy.permission).toContainEqual({ permission: "bash", pattern: "rm *", action: "deny" })
    expect(policy.permission).toContainEqual({ permission: "edit", pattern: "*", action: "deny", origin: "mode" })
    expect(
      requests.filter((request) => request.method === "PATCH" && request.url.endsWith(`/session/${root.id}`)),
    ).toHaveLength(rootUpdates)
    harness.stdin.write("DIRECT_MEMBER_FOLLOWUP")
    await waitForFrame(harness, (frame) => frame.includes("DIRECT_MEMBER_FOLLOWUP"))
    harness.stdin.write("\r")
    await waitFor(() => requests.some((request) => request.url.endsWith(`/api/session/${child.id}/prompt`)))
    const prompt = requests.find((request) => request.url.endsWith(`/api/session/${child.id}/prompt`))!
    const submitted = await prompt.json()
    expect(submitted.prompt.text).toBe("DIRECT_MEMBER_FOLLOWUP")
    expect(
      requests.filter((request) => request.method === "POST" && request.url.endsWith(`/api/session/${root.id}/prompt`)),
    ).toHaveLength(0)
    harness.stdin.write("\x1b")
    await waitFor(() =>
      requests.some((request) => new URL(request.url).pathname === `/api/session/${child.id}/interrupt`),
    )
    const interrupted = requests.find(
      (request) => new URL(request.url).pathname === `/api/session/${child.id}/interrupt`,
    )!
    expect(new URL(interrupted.url).searchParams.getAll("inputIDs")).toEqual([submitted.id])
    await waitFor(() => !harness.appState()?.pendingInputs[child.id]?.length)
    expect(harness.appState()?.error).toBeUndefined()
    expect(
      requests.filter(
        (request) => request.method === "POST" && new URL(request.url).pathname === `/api/session/${root.id}/interrupt`,
      ),
    ).toHaveLength(0)
    harness.stdin.write("\x1b[D")
    await waitForFrame(
      harness,
      (frame) => frame.includes("LEAD_ORIGINAL_PROMPT") && !frame.includes("TEAM_REAL_TRANSCRIPT"),
    )
    harness.stdin.write("\x1b[1;2B")
    await waitForFrame(harness, (frame) => frame.includes("TEAM_REAL_TRANSCRIPT"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20000)

test.each(["/exit", "/quit"])("Agent View command %s exits locally without creating a session", async (command) => {
  const fallback = agentsFetch()
  const posts: string[] = []
  const exits: boolean[] = []
  const harness = renderTestApp({
    args: { agentView: true },
    onExit: () => {
      exits.push(true)
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      if (value.method === "POST") posts.push(new URL(value.url).pathname)
      if (new URL(value.url).pathname === "/api/agent-view") return Response.json({ data: [] })
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Nobackgroundsessions"))
    harness.stdin.write(command)
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitFor(() => exits.length === 1)
    expect(posts).toEqual([])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Agent View command completion supports Tab and Escape and keeps session-only commands out of dispatch", async () => {
  const fallback = agentsFetch()
  const posts: string[] = []
  const exits: boolean[] = []
  const harness = renderTestApp({
    args: { agentView: true },
    onExit: () => {
      exits.push(true)
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      if (value.method === "POST") posts.push(new URL(value.url).pathname)
      if (new URL(value.url).pathname === "/api/agent-view") return Response.json({ data: [] })
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Nobackgroundsessions"))
    harness.stdin.write("/")
    await waitForFrame(harness, (frame) => frame.includes("/add-dir") && frame.includes("/agents"))
    harness.stdin.write("\x1b[B")
    await Bun.sleep(100)
    harness.stdin.write("\t")
    await waitForFrame(harness, (frame) => frame.includes("❯/agents"))
    expect(posts).toEqual([])
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Attachtoasessiontorun/agents"))
    expect(frontScreen(harness)).toContain("/agents")
    harness.stdin.write("\x15")
    await Bun.sleep(100)
    harness.stdin.write("/definitely-unknown-command")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Unknowncommand:/definitely-unknown-command"))
    harness.stdin.write("\x15")
    await Bun.sleep(100)
    harness.stdin.write("/")
    await waitForFrame(harness, (frame) => frame.includes("/add-dir"))
    harness.stdin.write("\x1b")
    await waitForFrame(harness, (frame) => !frame.includes("/add-dir") && frame.includes("spacetoreply"))
    expect(exits).toEqual([])
    expect(posts).toEqual([])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Agent View command model is a dispatch-only override and prompt commands retain retry IDs", async () => {
  const updates: unknown[] = []
  const fallback = agentsFetch(updates)
  const dispatched: { prompt: string; model: { id: string }; sessionID: string; messageID: string }[] = []
  const harness = renderTestApp({
    args: { agentView: true },
    trackState: true,
    trackActions: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/api/agent-view" && value.method === "GET") return Response.json({ data: [] })
      if (pathname === "/config/providers") {
        const result = await (await fallback(value)).json()
        result.providers[0].models.other = {
          ...result.providers[0].models.model,
          id: "other",
          name: "OTHER_DISPATCH_MODEL",
        }
        return Response.json(result)
      }
      if (pathname === "/api/agent-view" && value.method === "POST") {
        const body = await value.json()
        dispatched.push(body)
        if (dispatched.length === 1) throw new TypeError("TEST_SEND_CONNECTION_LOST")
        return Response.json({
          data: {
            sessionID: body.sessionID,
            title: body.prompt,
            directory: process.cwd(),
            sourceDirectory: process.cwd(),
            status: "working",
            connected: true,
            pinned: false,
            createdAt: 1,
            updatedAt: 1,
          },
        })
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("DeepSeek") && frame.includes("spacetoreply"))
    harness.stdin.write("/model test/other")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("OTHER_DISPATCH_MODEL(session)"))
    harness.stdin.write("/init")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("TEST_SEND_CONNECTION_LOST"))
    expect(frontScreen(harness)).toContain("/init")
    harness.appActions()!.setPermissionMode("plan")
    await waitFor(() => harness.appState()?.permissionMode === "plan")
    harness.stdin.write("\r")
    await waitFor(() => dispatched.length === 2)
    expect(dispatched[0]).toEqual(dispatched[1])
    expect(dispatched[1]!.prompt.trim()).toBe("/init")
    expect(dispatched[1]!.model.id).toBe("other")
    await waitForFrame(harness, (frame) => frame.includes("describeataskforanewsession"))
    harness.stdin.write("/model default")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitForFrame(
      harness,
      (frame) => frame.includes("DeepSeek") && !frame.includes("OTHER_DISPATCH_MODEL(session)"),
    )
    harness.stdin.write("NORMAL_BACKGROUND_TASK")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitFor(() => dispatched.length === 3)
    expect(dispatched[2]!.model.id).toBe("model")
    expect(dispatched[2]!.messageID).not.toBe(dispatched[1]!.messageID)
    expect(updates).toEqual([])
    expect(harness.appState()?.model).not.toBe("test/other")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20000)

test.each(["/resume", "/continue"])(
  "Agent View command %s restores an unlisted root to Background without switching conversations",
  async (command) => {
    const fallback = agentsFetch()
    const past = { ...session("ses_background_past", "PAST_BACKGROUND_ROOT"), directory: process.cwd() }
    const listed = { ...session("ses_background_listed", "ALREADY_LISTED_ROOT"), directory: process.cwd() }
    const child = {
      ...session("ses_background_child", "HIDDEN_BACKGROUND_CHILD"),
      directory: process.cwd(),
      parentID: past.id,
    }
    const foreign = { ...session("ses_background_foreign", "OTHER_PROJECT_ROOT"), directory: "D:/other-project" }
    const rows = [
      {
        sessionID: listed.id,
        title: listed.title,
        directory: listed.directory,
        sourceDirectory: listed.directory,
        status: "completed",
        connected: false,
        pinned: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    const backgrounds: string[] = []
    const navigation: string[] = []
    const harness = renderTestApp({
      args: { agentView: true },
      navigateSession: async (id) => {
        navigation.push(id)
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if ((pathname === "/session" || pathname === "/experimental/session")) return Response.json([past, listed, child, foreign])
        if (pathname === `/session/${past.id}` && value.method === "GET") return Response.json(past)
        if (pathname === `/session/${listed.id}` && value.method === "GET") return Response.json(listed)
        if (pathname === `/session/${child.id}` && value.method === "GET") return Response.json(child)
        if (pathname === `/session/${foreign.id}` && value.method === "GET") return Response.json(foreign)
        if (pathname.endsWith("/message")) return Response.json([userMessage(past.id, "PAST_PROMPT")])
        if (pathname === "/api/agent-view") return Response.json({ data: rows })
        if (pathname === `/api/agent-view/${past.id}/background`) {
          backgrounds.push(past.id)
          const item = { ...rows[0]!, sessionID: past.id, title: past.title }
          rows.push(item)
          return Response.json({ data: item })
        }
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("ALREADY_LISTED_ROOT"))
      harness.stdin.write(command)
      await Bun.sleep(100)
      harness.stdin.write("\r")
      const frame = await waitForFrame(harness, (frame) => frame.includes("PAST_BACKGROUND_ROOT"))
      expect(frame).not.toContain("ALREADY_LISTED_ROOT")
      expect(frame).not.toContain("HIDDEN_BACKGROUND_CHILD")
      expect(frame).not.toContain("OTHER_PROJECT_ROOT")
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("spacetoreply") && frame.includes("PAST_BACKGROUND_ROOT"))
      expect(backgrounds).toEqual([past.id])
      expect(navigation).toEqual([])
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test.each([70, 123])(
  "Agent View renders persisted reply previews and screenshot reply layout at %s columns",
  async (columns) => {
    const colorLevel = chalk.level
    chalk.level = 3
    const fallback = agentsFetch()
    const items = [
      {
        sessionID: "ses_preview_wait",
        title: "WAITING_SESSION",
        status: "needs_input",
        preview: "REAL_QUESTION_FROM_SESSION",
      },
      {
        sessionID: "ses_preview_done",
        title: "FINISHED_SESSION",
        status: "completed",
        preview: "REAL_FINAL_REPLY_FROM_OTHER_HOST",
      },
    ].map((item) => ({
      ...item,
      directory: "D:/project",
      sourceDirectory: "D:/project",
      connected: false,
      pinned: false,
      createdAt: 1,
      updatedAt: 20001,
    }))
    const harness = renderTestApp({
      args: { agentView: true },
      columns,
      rows: 32,
      directory: "D:/project",
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/api/agent-view") return Response.json({ data: items })
        if (pathname.endsWith("/peek")) return Response.json({ data: { info: items[1], text: items[1]!.preview } })
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("REAL_FINAL_REPLY_FROM_OTHER_HOST"))
      harness.stdin.write("\x1b[B")
      await waitForFrame(harness, (frame) => frame.includes("entertocollapse"))
      harness.stdin.write("\x1b[B")
      await Bun.sleep(100)
      const lines = frontScreen(harness).split("\n")
      const row = lines.findIndex((line) => line.includes("FINISHED_SESSION"))
      expect(lines[row]).toContain("REAL_FINAL_REPLY_FROM_OTHER_HOST")
      expect(lines[row]).not.toContain("❯")
      expect(lines[row]).not.toContain("completed")
      const heading = lines.findIndex((line) => line.includes("Completed"))
      expect(lines[heading - 1]!.trim()).toBe("")
      const ink = instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
        frontFrame: Frame
        stylePool: StylePool
      }
      const cell = cellAt(ink.frontFrame.screen, lines[row]!.indexOf("FINISHED_SESSION"), row)!
      expect(
        ink.stylePool
          .get(cell.styleId)
          .map((style) => style.code)
          .join(" "),
      ).toContain("48;2;58;58;58")
      harness.stdin.write(" ")
      await waitForFrame(harness, (frame) => frame.includes("spacetoclose") && !frame.includes("Working…"))
      const expanded = frontScreen(harness)
      expect(expanded).toContain("╭")
      expect(expanded).toContain("╰")
      expect(expanded).toContain("reply")
      expect(expanded).not.toContain("reply to")
      expect(expanded.split("\n").filter((line) => line.includes("REAL_FINAL_REPLY_FROM_OTHER_HOST"))).toHaveLength(2)
      expect(
        expanded
          .split("\n")
          .map((line) => line.trimEnd())
          .join("\n"),
      ).toMatchSnapshot(`agent-view-reply-${columns}`)
      harness.stdin.write(" ")
      await waitForFrame(harness, (frame) => frame.includes("spacetoreply"))
      items[1]!.title = "很长的中文会话标题与English".repeat(8)
      items[1]!.preview = "新的审阅结果：已经完成检查，需要修复具体问题。".repeat(50)
      await waitForFrame(harness, (frame) => frame.includes("新的审阅结果"))
      const updated = frontScreen(harness).split("\n")
      const previewRows = updated.filter((line) => line.includes("新的审阅结果"))
      expect(previewRows).toHaveLength(1)
      expect(previewRows[0]).toMatch(/ {2}新的审阅结果/)
      expect(previewRows[0]).toContain("20s")
      expect(updated).toHaveLength(32)
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      chalk.level = colorLevel
    }
  },
)

test("Agent View group selection collapses, expands and deletes only that group; Ctrl+C exits without stopping", async () => {
  const fallback = agentsFetch()
  const items = [
    { sessionID: "ses_group_work", title: "KEEP_WORKING", status: "working" },
    { sessionID: "ses_group_done", title: "DELETE_COMPLETED", status: "completed" },
  ].map((item) => ({
    ...item,
    directory: "D:/project",
    sourceDirectory: "D:/project",
    connected: false,
    pinned: false,
    createdAt: 1,
    updatedAt: 20001,
  }))
  const stopped: string[] = []
  const removed: string[] = []
  const exits: boolean[] = []
  const harness = renderTestApp({
    args: { agentView: true },
    columns: 123,
    rows: 32,
    onExit: () => {
      exits.push(true)
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/api/agent-view")
        return Response.json({ data: items.filter((item) => !removed.includes(item.sessionID)) })
      const item = items.find((item) => pathname.includes(item.sessionID))
      if (item && pathname.endsWith("/stop")) {
        stopped.push(item.sessionID)
        return new Response(null, { status: 204 })
      }
      if (item && value.method === "PATCH") {
        removed.push(item.sessionID)
        return new Response(null, { status: 204 })
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("DELETE_COMPLETED"))
    harness.stdin.write("\x1b[B")
    await waitForFrame(harness, (frame) => frame.includes("entertocollapse"))
    expect(frontScreen(harness)).toContain("enter to collapse · ctrl+x to delete all · ? for shortcuts")
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("entertoexpand") && !frame.includes("DELETE_COMPLETED"))
    expect(frontScreen(harness)).toContain("KEEP_WORKING")
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("entertocollapse") && frame.includes("DELETE_COMPLETED"))
    harness.stdin.write("?")
    await waitForFrame(harness, (frame) => frame.includes("ctrl+tpin"))
    harness.stdin.write("\x1b")
    await waitForFrame(harness, (frame) => !frame.includes("ctrl+tpin"))
    expect(exits).toEqual([])
    harness.stdin.write("\x18")
    await waitForFrame(harness, (frame) => frame.includes("again to delete".replaceAll(" ", "")))
    expect(stopped).toEqual(["ses_group_done"])
    expect(removed).toEqual([])
    harness.stdin.write("\x18")
    await waitFor(() => removed.length === 1)
    expect(removed).toEqual(["ses_group_done"])
    await waitForFrame(harness, (frame) => !frame.includes("Working…") && !frame.includes("DELETE_COMPLETED"))
    await Bun.sleep(100)
    harness.stdin.write("\x03")
    await waitForFrame(harness, (frame) => frame.includes("pressctrl+cagaintoquit"))
    expect(exits).toEqual([])
    harness.stdin.write("\x03")
    await waitFor(() => exits.length === 1)
    expect(stopped).toEqual(["ses_group_done"])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["group-disappears", "moves-into-collapsed-group", "initial-selection-reorders"])(
  "Agent View reconciles refreshed selection: %s",
  async (scenario) => {
    const fallback = agentsFetch()
    const items = [
      { sessionID: "ses_refresh_target", title: "SELECTED_REFRESH_TARGET", status: "working" },
      { sessionID: "ses_refresh_other", title: "OTHER_REFRESH_TARGET", status: "completed" },
    ].map((item) => ({
      ...item,
      directory: "D:/project",
      sourceDirectory: "D:/project",
      connected: false,
      pinned: false,
      createdAt: 1,
      updatedAt: 1,
    }))
    const attached: string[] = []
    const harness = renderTestApp({
      args: { agentView: true },
      navigateSession: async (id) => {
        attached.push(id)
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        if (new URL(value.url).pathname === "/api/agent-view") return Response.json({ data: items })
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("SELECTED_REFRESH_TARGET"))
      if (scenario === "group-disappears") {
        harness.stdin.write("\x1b[A")
        await waitForFrame(harness, (frame) => frame.includes("entertocollapse"))
        items[0]!.status = "completed"
        await waitForFrame(harness, (frame) => frame.includes("0working"))
        harness.stdin.write("\r")
        await waitForFrame(
          harness,
          (frame) =>
            frame.includes("entertoexpand") &&
            !frame.includes("SELECTED_REFRESH_TARGET") &&
            !frame.includes("OTHER_REFRESH_TARGET"),
        )
        expect(attached).toEqual([])
        return
      }
      if (scenario === "moves-into-collapsed-group") {
        harness.stdin.write("\x1b[B")
        await waitForFrame(harness, (frame) => frame.includes("entertocollapse"))
        harness.stdin.write("\r")
        await waitForFrame(
          harness,
          (frame) => frame.includes("entertoexpand") && !frame.includes("OTHER_REFRESH_TARGET"),
        )
        harness.stdin.write("\x1b[A")
        await waitForFrame(harness, (frame) => frame.includes("spacetoreply"))
        items[0]!.status = "completed"
        await waitForFrame(
          harness,
          (frame) =>
            frame.includes("0working") &&
            frame.includes("SELECTED_REFRESH_TARGET") &&
            frame.includes("OTHER_REFRESH_TARGET"),
        )
      }
      if (scenario === "initial-selection-reorders") {
        items[1]!.status = "needs_input"
        await waitForFrame(harness, (frame) => frame.includes("1awaitinginput"))
      }
      harness.stdin.write("\r")
      await waitFor(() => attached.length === 1)
      expect(attached).toEqual(["ses_refresh_target"])
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test.each(["permission", "single", "multiple", "custom"])(
  "Agent View double Ctrl+C exits from the %s request without answering or stopping",
  async (kind) => {
    const fallback = agentsFetch()
    const item = {
      sessionID: "ses_request_quit",
      title: "REQUEST_QUIT_TARGET",
      directory: "D:/project",
      sourceDirectory: "D:/project",
      status: "needs_input",
      connected: true,
      pinned: false,
      createdAt: 1,
      updatedAt: 1,
    }
    const requests = {
      permissions:
        kind === "permission"
          ? [{ id: "permission-quit", sessionID: item.sessionID, action: "Bash", resources: ["git status"] }]
          : [],
      questions:
        kind === "permission"
          ? []
          : [
              {
                id: "question-quit",
                sessionID: item.sessionID,
                questions: [
                  {
                    header: "Choice",
                    question: "REQUEST_QUIT_QUESTION",
                    multiple: kind === "multiple",
                    custom: kind === "custom",
                    options: [{ label: "Continue", description: "Continue task" }],
                  },
                ],
              },
            ],
    }
    const mutations: string[] = []
    const exits: boolean[] = []
    const harness = renderTestApp({
      args: { agentView: true },
      onExit: () => {
        exits.push(true)
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/api/agent-view") return Response.json({ data: [item] })
        if (pathname.endsWith("/peek"))
          return Response.json({ data: { info: item, text: "REQUEST_QUIT_OUTPUT", requests } })
        if (value.method === "POST") mutations.push(pathname)
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes(item.title))
      harness.stdin.write(" ")
      await waitForFrame(
        harness,
        (frame) => frame.includes("tabtoreviewpendingrequests") && !frame.includes("Working…"),
      )
      harness.stdin.write("\t")
      await waitForFrame(harness, (frame) =>
        kind === "permission" ? frame.includes("Allowonce") : frame.includes("Question1of1"),
      )
      if (kind === "custom") {
        harness.stdin.write("\x1b[B")
        await waitForFrame(harness, (frame) => frame.includes("Typeyouranswer"))
        harness.stdin.write("UNSENT_CUSTOM_ANSWER")
        await waitForFrame(harness, (frame) => frame.includes("UNSENT_CUSTOM_ANSWER"))
      }
      harness.stdin.write("\x03")
      await waitForFrame(harness, (frame) => frame.includes("pressctrl+cagaintoquit"))
      expect(exits).toEqual([])
      expect(frontScreen(harness)).toContain(kind === "permission" ? "Allow once" : "Question 1 of 1")
      harness.stdin.write("\x03")
      await waitFor(() => exits.length === 1)
      expect(mutations).toEqual([])
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test.each([false, true])(
  "Agent View hides the Failed / Stopped group without mutating records, mixed=%s",
  async (mixed) => {
    const fallback = agentsFetch()
    const hidden = ["failed", "stopped"].map((status) => ({
      sessionID: `ses_hidden_${status}`,
      title: `HIDDEN_${status.toUpperCase()}`,
      status,
      directory: "D:/project",
      sourceDirectory: "D:/project",
      connected: false,
      pinned: false,
      createdAt: 1,
      updatedAt: 1,
    }))
    const items = [
      ...hidden,
      ...(mixed
        ? [
            { ...hidden[0]!, sessionID: "ses_pinned_failed", title: "PINNED_FAILED", pinned: true },
            { ...hidden[1]!, sessionID: "ses_visible_complete", title: "VISIBLE_COMPLETE", status: "completed" },
          ]
        : []),
    ]
    const initial = structuredClone(items)
    const mutations: string[] = []
    const attached: string[] = []
    const harness = renderTestApp({
      args: { agentView: true },
      navigateSession: async (id) => {
        attached.push(id)
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname.startsWith("/api/agent-view")) {
          if (value.method !== "GET") mutations.push(`${value.method} ${pathname}`)
          return Response.json({ data: items })
        }
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes(mixed ? "VISIBLE_COMPLETE" : "Nobackgroundsessions"))
      expect(frontScreen(harness)).not.toContain("Failed / Stopped")
      expect(frontScreen(harness)).not.toContain("HIDDEN_FAILED")
      expect(frontScreen(harness)).not.toContain("HIDDEN_STOPPED")
      if (mixed) {
        expect(frontScreen(harness)).toContain("Pinned")
        expect(frontScreen(harness)).toContain("PINNED_FAILED")
        for (let step = 0; step < 6; step++) {
          harness.stdin.write("\x1b[B")
          await Bun.sleep(30)
        }
        harness.stdin.write("\r")
        await waitFor(() => attached.length === 1)
        expect(attached).toEqual(["ses_visible_complete"])
      }
      if (!mixed) {
        for (const key of ["\x1b[A", "\x1b[B", "\r", "\x18", "\x18"]) {
          harness.stdin.write(key)
          await Bun.sleep(30)
        }
        expect(attached).toEqual([])
      }
      expect(mutations).toEqual([])
      expect(items).toEqual(initial)
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test.each([50, 100])("Agent View separates status color from host liveness at %s columns", async (columns) => {
  const colorLevel = chalk.level
  chalk.level = 3
  const fallback = agentsFetch()
  const statuses = ["working", "needs_input", "idle", "completed", "failed", "stopped"] as const
  const items = statuses.flatMap((status, index) =>
    [true, false].map((connected) => ({
      sessionID: `ses_indicator_${index}_${connected}`,
      title: `S${index}_${connected ? "LIVE" : "EXIT"}`,
      directory: "D:/project",
      sourceDirectory: "D:/project",
      status,
      connected,
      pinned: status === "failed" || status === "stopped",
      createdAt: 1,
      updatedAt: 1,
    })),
  )
  const harness = renderTestApp({
    args: { agentView: true },
    columns,
    rows: 40,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      if (new URL(value.url).pathname === "/api/agent-view") return Response.json({ data: items })
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => items.every((item) => frame.includes(item.title)))
    if (columns === 100) {
      const screen = frontScreen(harness)
      expect(screen).toContain("Stodex")
      expect(screen).toContain("Needs input")
      expect(screen).toContain("Completed")
      expect(screen).toContain("4 awaiting input")
      expect(screen).toContain("2 working")
      expect(screen).toContain("2 completed")
      expect(screen).toContain("describe a task for a new session")
      expect(screen).toContain("enter to open · space to reply · ctrl+x to delete")
      expect(screen).not.toMatch(/等待输入|执行中|已完成|独立后台会话|预览\/回复|输入新会话的任务/)
    }
    const ink = instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
      frontFrame: Frame
      stylePool: StylePool
    }
    const lines = frontScreen(harness).split("\n")
    for (const item of items) {
      const row = lines.findIndex((line) => line.includes(item.title))
      const column = lines[row]!.search(/[✳✻✽∙]/)
      const cell = cellAt(ink.frontFrame.screen, column, row)!
      const needsInput = item.status === "needs_input" || item.status === "idle"
      expect(needsInput ? ["✻"] : item.connected ? ["✻", "✽"] : ["∙"]).toContain(cell.char)
      const color =
        item.status === "failed"
          ? "error"
          : needsInput
            ? "warning"
            : item.status === "completed"
              ? "success"
              : item.status === "stopped"
                ? "subtle"
                : "text"
      const styles = ink.stylePool.get(cell.styleId).map((style) => style.code)
      if (color !== "text")
        expect(styles.join(" ")).toContain(`38;2;${getTheme("dark")[color].slice(4, -1).replaceAll(",", ";")}`)
    }
    await waitForFrame(harness, (frame) => frame.includes("✻S0_LIVE"))
    await waitForFrame(harness, (frame) => frame.includes("✽S0_LIVE"))
    const frame = await currentFrame(harness)
    for (const item of items.filter((item) => item.status !== "working" || !item.connected))
      expect(frame).toContain(
        `${item.status === "needs_input" || item.status === "idle" ? "✻" : item.connected ? "✻" : "∙"}${item.pinned ? "★" : ""}${item.title}`,
      )
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    chalk.level = colorLevel
  }
})

test.each([80, 140])(
  "Agent View entry remains on the main permission row with context usage at %s columns",
  async (columns) => {
    const current = session("ses_main_entry", "MAIN_ENTRY_TARGET")
    const fallback = agentsFetch()
    const calls: string[] = []
    const item = {
      sessionID: current.id,
      title: current.title,
      directory: current.directory,
      sourceDirectory: current.directory,
      status: "idle",
      connected: true,
      pinned: false,
      createdAt: 1,
      updatedAt: 1,
    }
    const harness = renderTestApp({
      args: { sessionID: current.id },
      columns,
      host: {
        connect: async (id) => {
          calls.push(`connect:${id}`)
          return { url: "http://same-host.invalid", headers: {} }
        },
        release: async (id) => {
          calls.push(`release:${id}`)
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}`) return Response.json(current)
        if (pathname === `/session/${current.id}/message`)
          return Response.json([userMessage(current.id, "MAIN_ENTRY_HISTORY")])
        if (pathname === "/api/agent-view") return Response.json({ data: [item] })
        if (pathname.endsWith("/background")) {
          calls.push("background")
          return Response.json({ data: item })
        }
        if (pathname.endsWith("/runtime/close") || pathname.endsWith("/stop")) calls.push("stop")
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("MAIN_ENTRY_HISTORY") && frame.includes("←1agent"))
      const footer = frontScreen(harness)
        .split("\n")
        .find((line) => line.includes("← 1 agent"))!
      expect(footer).toContain("manual mode on")
      expect(footer).toContain("shift+tab to cycle")
      expect(footer.trimEnd().endsWith("0%")).toBe(true)
      expect(footer).not.toContain("↓ to manage")
      harness.stdin.write("\x1b[D")
      await waitForFrame(harness, (frame) => frame.includes("MAIN_ENTRY_TARGET") && frame.includes("spacetoreply"))
      expect(calls).toContain("background")
      expect(calls).not.toContain(`release:${current.id}`)
      harness.stdin.write("\x1b")
      await waitForFrame(
        harness,
        (frame) => frame.includes("MAIN_ENTRY_HISTORY") && frame.includes("←1agent") && !frame.includes("spacetoreply"),
      )
      expect(calls).toContain(`connect:${current.id}`)
      expect(calls).not.toContain("stop")
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test.each([
  ["shell", "left"],
  ["attached-shell", "left"],
  ["attached-origin", "left"],
  ["attached-shell", "exit"],
  ["attached-origin", "exit"],
] as const)("Agent View returns to its %s destination via %s without stopping work", async (entry, detach) => {
  const current = session("ses_navigation", "NAVIGATION_TARGET")
  const fallback = agentsFetch()
  const calls: string[] = []
  const item = {
    sessionID: current.id,
    title: current.title,
    directory: current.directory,
    sourceDirectory: current.directory,
    status: "working",
    connected: true,
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
  }
  const harness = renderTestApp({
    args:
      entry === "shell"
        ? { agentView: true }
        : {
            sessionID: current.id,
            fromAgentView: true,
            agentViewReturn:
              entry === "attached-origin" ? { sessionID: "ses_origin", directory: "D:/origin" } : "shell",
          },
    onExit: () => {
      calls.push("exit")
    },
    navigateSession: async (id, directory, fromAgentView, prompt, signal, destination) => {
      calls.push(`navigate:${id}:${directory}`)
      if (fromAgentView)
        expect(destination).toEqual(
          entry === "attached-origin" ? { sessionID: "ses_origin", directory: "D:/origin" } : "shell",
        )
    },
    host: {
      connect: async () => ({ url: "http://same-host.invalid", headers: {} }),
      release: async (id) => {
        calls.push(`release:${id}`)
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && (request instanceof Request ? request.method : "GET") === "GET")
        return Response.json(current)
      if (pathname.endsWith("/message")) return Response.json([userMessage(current.id, "ATTACHED_HISTORY")])
      if (pathname === "/api/agent-view") return Response.json({ data: [item] })
      if (pathname.endsWith("/background")) {
        calls.push("background")
        return Response.json({ data: item })
      }
      if (pathname.endsWith("/runtime/close") || pathname.endsWith("/stop")) calls.push("stop")
      return fallback(value)
    },
  })
  try {
    if (entry !== "shell") {
      await waitForFrame(harness, (frame) => frame.includes("ATTACHED_HISTORY"))
      if (detach === "left") harness.stdin.write("\x1b[D")
      if (detach === "exit") {
        harness.stdin.write("/exit")
        await Bun.sleep(50)
        harness.stdin.write("\r")
      }
    }
    await waitForFrame(
      harness,
      (frame) => frame.includes("spacetoreply") && frame.includes("NAVIGATION_TARGET") && !frame.includes("Working…"),
    )
    expect(frontScreen(harness).includes("Your conversation moved to the background")).toBe(entry === "attached-origin")
    harness.stdin.write("\x1b")
    await waitFor(() => calls.includes(entry === "attached-origin" ? "navigate:ses_origin:D:/origin" : "exit"))
    expect(calls).not.toContain("stop")
    expect(calls).not.toContain(`release:${current.id}`)
    if (entry === "attached-origin") expect(calls).not.toContain("exit")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["same-enter", "same-right", "other-enter", "other-right", "connect-error"])(
  "Agent View really opens the selected transcript and closes the list: %s",
  async (scenario) => {
    const current = session("ses_view_root", "CURRENT_CONVERSATION")
    const selected = scenario.startsWith("other") ? session("ses_view_other", "OTHER_CONVERSATION") : current
    const item = {
      sessionID: selected.id,
      title: selected.title,
      directory: selected.directory,
      sourceDirectory: selected.directory,
      status: "completed",
      connected: true,
      pinned: false,
      createdAt: 1,
      updatedAt: 1,
    }
    const fallback = agentsFetch()
    const connections: string[] = []
    const routes: string[] = []
    const fetcher: typeof fetch = async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      routes.push(pathname)
      if (pathname === "/global/event") return new Response("", { headers: { "Content-Type": "text/event-stream" } })
      if (pathname === "/session") return Response.json(selected === current ? [current] : [current, selected])
      if (pathname === `/session/${current.id}`) return Response.json(current)
      if (pathname === `/session/${selected.id}`) return Response.json(selected)
      if (pathname === "/api/agent-view") return Response.json({ data: [item] })
      if (pathname.endsWith("/background")) return Response.json({ data: item })
      if (pathname === `/session/${current.id}/message`)
        return Response.json([userMessage(current.id, "CURRENT_TRANSCRIPT")])
      if (pathname === `/session/${selected.id}/message`)
        return Response.json([userMessage(selected.id, "OTHER_TRANSCRIPT")])
      return fallback(value)
    }
    const server = Bun.serve({ port: 0, fetch: (request) => fetcher(request) })
    const harness = renderTestApp({
      root: true,
      args: { sessionID: current.id, fromAgentView: true, agentViewReturn: "shell" },
      fetch: fetcher,
      host: {
        connect: async (id) => {
          connections.push(id)
          if (scenario === "connect-error" && connections.length === 1) throw new Error("ATTACH_FAILED")
          return { url: server.url.toString(), headers: {} }
        },
        release: async () => {},
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("CURRENT_TRANSCRIPT"))
      // The second attach uses the same provider key, so closing cannot rely on a remount.
      for (let cycle = 0; cycle < 2; cycle++) {
        harness.stdin.write("\x1b[D")
        await waitForFrame(harness, (frame) => frame.includes("spacetoreply") && frame.includes(selected.title))
        harness.stdin.write(scenario.endsWith("right") ? "\x1b[C" : "\r")
        if (scenario === "connect-error" && cycle === 0) {
          await waitForFrame(harness, (frame) => frame.includes("ATTACH_FAILED") && frame.includes("spacetoreply"))
          harness.stdin.write("\r")
        }
        await waitForFrame(
          harness,
          (frame) =>
            frame.includes(selected === current ? "CURRENT_TRANSCRIPT" : "OTHER_TRANSCRIPT") &&
            !frame.includes("spacetoreply"),
        )
      }
      expect(connections).toEqual(Array(scenario === "connect-error" ? 3 : 2).fill(selected.id))
      expect(routes.some((route) => route.endsWith("/stop") || route.endsWith("/runtime/close"))).toBe(false)
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      server.stop(true)
    }
  },
  20_000,
)

test.each([
  [50, 12],
  [100, 12],
  [100, 30],
])(
  "Agent View keyboard owns selection, scrolling, peek, editing, pin and rename at %sx%s",
  async (columns, rows) => {
    const fallback = agentsFetch()
    const items = Array.from({ length: 22 }, (_, i) => ({
      sessionID: `ses_view_${i}`,
      title: `LOCAL_AGENT_${i}`,
      directory: `D:/project-${i}`,
      sourceDirectory: "D:/project",
      status: "working",
      pinned: false,
      connected: true,
      createdAt: 1,
      updatedAt: 1,
    }))
    const replies: Array<{ path: string; body: Record<string, unknown> }> = []
    const attached: string[] = []
    const harness = renderTestApp({
      args: { agentView: true },
      columns,
      rows,
      navigateSession: async (id) => {
        attached.push(id)
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/api/agent-view") return Response.json({ data: items })
        const item = items.find((item) => pathname.includes(item.sessionID + "/") || pathname.endsWith(item.sessionID))
        if (item && pathname.endsWith("/peek"))
          return Response.json({
            data: {
              info: item,
              text: `OUTPUT_${item.sessionID}\n` + Array.from({ length: 30 }, (_, i) => `LINE_${i}`).join("\n"),
            },
          })
        if (item && value.method === "PATCH") {
          Object.assign(item, await value.json())
          return new Response(null, { status: 204 })
        }
        if (pathname.endsWith("/reply")) {
          replies.push({ path: pathname, body: await value.json() })
          return new Response(null, { status: 204 })
        }
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("LOCAL_AGENT_0"))
      for (let i = 0; i < 15; i++) {
        harness.stdin.write("\x1b[B")
        await Bun.sleep(25)
      }
      await waitForFrame(harness, (frame) => /[✻✽]LOCAL_AGENT_15/.test(frame))
      harness.stdin.write(" ")
      await waitForFrame(harness, (frame) => frame.includes("OUTPUT_ses_view_15"))
      harness.stdin.write("\x1b[6~")
      await waitForFrame(
        harness,
        (frame) => frame.includes("LINE_") && !frame.includes("OUTPUT_ses_view_15") && frame.includes("LOCAL_AGENT_15"),
      )
      harness.stdin.write("\x1b[B")
      await waitForFrame(harness, (frame) => frame.includes("OUTPUT_ses_view_16"))
      harness.stdin.write("hello teammate")
      await Bun.sleep(50)
      harness.stdin.write("\r")
      await waitFor(() => replies.length === 1)
      expect(replies[0]!.path).toBe("/api/agent-view/ses_view_16/reply")
      expect(replies[0]!.body.text).toBe("hello teammate")
      await Bun.sleep(100)
      harness.stdin.write(" ")
      await waitForFrame(harness, (frame) => frame.includes("spacetoreply"))
      expect(await currentFrame(harness)).not.toContain("OUTPUT_ses_view_16")
      harness.stdin.write("\x14")
      await waitFor(() => items[16]!.pinned)
      await Bun.sleep(100)
      harness.stdin.write("\x12")
      await waitForFrame(harness, (frame) => frame.includes("entertorename"))
      harness.stdin.write("\x15")
      await Bun.sleep(50)
      harness.stdin.write("RENAMED_AGENT")
      await Bun.sleep(50)
      harness.stdin.write("\r")
      await waitFor(() => items[16]!.title === "RENAMED_AGENT")
      await Bun.sleep(100)
      harness.stdin.write("\r")
      await waitFor(() => attached.length === 1)
      expect(attached).toEqual(["ses_view_16"])
    } finally {
      harness.instance.unmount()
    }
  },
  15000,
)

test("Agent View retries failed dispatch with the same admission and clears recovered refresh errors", async () => {
  const fallback = agentsFetch()
  const dispatches: Array<{ sessionID: string; messageID: string; prompt: string }> = []
  let lists = 0
  const harness = renderTestApp({
    args: { agentView: true },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/api/agent-view" && value.method === "GET") {
        lists++
        return lists === 1
          ? Response.json({ message: "REFRESH_TEMPORARY" }, { status: 500 })
          : Response.json({ data: [] })
      }
      if (pathname === "/api/agent-view" && value.method === "POST") {
        dispatches.push(await value.json())
        if (dispatches.length === 1) return Response.json({ message: "DISPATCH_TEMPORARY" }, { status: 500 })
        return Response.json({ data: { sessionID: dispatches.at(-1)!.sessionID, title: "Started" } })
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("REFRESH_TEMPORARY"))
    await waitForFrame(harness, (frame) => lists > 1 && !frame.includes("REFRESH_TEMPORARY"))
    harness.stdin.write("EXACT_DISPATCH_RETRY")
    await Bun.sleep(80)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("DISPATCH_TEMPORARY"))
    harness.stdin.write("\r")
    await waitFor(() => dispatches.length === 2)
    expect(dispatches[1]).toEqual(dispatches[0])
  } finally {
    harness.instance.unmount()
  }
}, 12000)

test("Agent View pending approvals call the real answer endpoint, while yes remains a normal reply", async () => {
  const fallback = agentsFetch()
  const item = {
    sessionID: "ses_review_root",
    title: "APPROVAL_WORKER",
    directory: "D:/review",
    sourceDirectory: "D:/review",
    status: "needs_input",
    pinned: false,
    connected: true,
    createdAt: 1,
    updatedAt: 1,
  }
  const requests = {
    permissions: [
      {
        id: "permission-child",
        sessionID: "ses_review_child",
        action: "Bash",
        resources: ["git status"],
        save: ["git *"],
      },
    ],
    questions: [
      {
        id: "question-child",
        sessionID: "ses_review_child",
        questions: [
          {
            header: "Parts",
            question: "SELECT_REVIEW_PARTS",
            multiple: true,
            custom: false,
            options: [
              { label: "API", description: "Review API" },
              { label: "UI", description: "Review UI" },
            ],
          },
          {
            header: "Depth",
            question: "SELECT_REVIEW_DEPTH",
            custom: false,
            options: [
              { label: "Thorough", description: "Inspect deeply" },
              { label: "Brief", description: "Summarize" },
            ],
          },
        ],
      },
    ],
  }
  const answered: unknown[] = []
  const replied: unknown[] = []
  const harness = renderTestApp({
    args: { agentView: true },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/api/agent-view") return Response.json({ data: [item] })
      if (pathname.endsWith("/peek")) return Response.json({ data: { info: item, text: "REVIEW_OUTPUT", requests } })
      if (pathname.endsWith("/reply")) {
        replied.push(await value.json())
        return new Response(null, { status: 204 })
      }
      if (pathname.endsWith("/answer")) {
        const body = (await value.json()) as { answer: { kind: string } }
        answered.push(body.answer)
        if (body.answer.kind === "permission") requests.permissions = []
        if (body.answer.kind === "question") requests.questions = []
        return new Response(null, { status: 204 })
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("APPROVAL_WORKER"))
    harness.stdin.write(" ")
    await waitForFrame(harness, (frame) => frame.includes("tabtoreviewpendingrequests"))
    harness.stdin.write("yes")
    await Bun.sleep(70)
    harness.stdin.write("\r")
    await waitFor(() => replied.length === 1)
    expect(answered).toHaveLength(0)
    await Bun.sleep(100)
    harness.stdin.write("\t")
    await waitForFrame(harness, (frame) => frame.includes("Allowonce") && frame.includes("gitstatus"))
    harness.stdin.write("\r")
    await waitFor(() => answered.length === 1)
    expect(answered[0]).toEqual({ kind: "permission", requestID: "permission-child", reply: "once" })
    await Bun.sleep(150)
    harness.stdin.write("\t")
    await waitForFrame(harness, (frame) => frame.includes("Question1of2"))
    harness.stdin.write(" ")
    await Bun.sleep(50)
    harness.stdin.write("\x1b[B")
    await Bun.sleep(50)
    harness.stdin.write(" ")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("SELECT_REVIEW_DEPTH"))
    harness.stdin.write("\r")
    await waitFor(() => answered.length === 2)
    expect(answered[1]).toEqual({
      kind: "question",
      requestID: "question-child",
      answers: [["API", "UI"], ["Thorough"]],
    })
    expect(replied).toHaveLength(1)
  } finally {
    harness.instance.unmount()
  }
}, 15000)

test("Agent View retries a failed stop before arming removal and Escape cancels deletion", async () => {
  const fallback = agentsFetch()
  const item = {
    sessionID: "ses_stop",
    title: "STOP_RETRY_WORKER",
    directory: "D:/review",
    sourceDirectory: "D:/review",
    status: "failed",
    pinned: true,
    connected: false,
    createdAt: 1,
    updatedAt: 1,
  }
  const deleted: unknown[] = []
  let stops = 0
  let exits = 0
  const harness = renderTestApp({
    args: { agentView: true },
    onExit: () => {
      exits++
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/api/agent-view") return Response.json({ data: deleted.length ? [] : [item] })
      if (pathname.endsWith("/stop")) {
        stops++
        if (stops === 1) return Response.json({ message: "STOP_UNAVAILABLE" }, { status: 500 })
        return new Response(null, { status: 204 })
      }
      if (value.method === "PATCH") {
        deleted.push(await value.json())
        return new Response(null, { status: 204 })
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("STOP_RETRY_WORKER"))
    harness.stdin.write("\x18")
    await waitForFrame(harness, (frame) => frame.includes("STOP_UNAVAILABLE") && !frame.includes("Working…"))
    expect(deleted).toHaveLength(0)
    harness.stdin.write("\x18")
    await waitFor(() => stops === 2)
    await waitForFrame(harness, (frame) => frame.includes("pressctrl+xagaintodelete") && !frame.includes("Working…"))
    harness.stdin.write("\x1b")
    await waitForFrame(harness, (frame) => !frame.includes("pressctrl+xagaintodelete"))
    expect(exits).toBe(0)
    expect(deleted).toHaveLength(0)
    harness.stdin.write("\x18")
    await waitForFrame(harness, (frame) => frame.includes("pressctrl+xagaintodelete") && !frame.includes("Working…"))
    harness.stdin.write("\x18")
    await waitFor(() => deleted.length === 1)
    expect(stops).toBe(3)
    expect(deleted).toEqual([{ removed: true }])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["next-row", "only-row", "escape", "navigate", "peek"])(
  "Agent View keeps hidden stopped removal bound to its original target: %s",
  async (scenario) => {
    const fallback = agentsFetch()
    const items = [
      { sessionID: "ses_remove_original", title: "ORIGINAL_TARGET", status: "working" },
      ...(scenario === "only-row" ? [] : [{ sessionID: "ses_remove_keep", title: "KEEP_OTHER", status: "completed" }]),
    ].map((item) => ({
      ...item,
      directory: "D:/review",
      sourceDirectory: "D:/review",
      pinned: false,
      connected: false,
      createdAt: 1,
      updatedAt: 1,
    }))
    const stopped: string[] = []
    const removed: string[] = []
    const exits: boolean[] = []
    const harness = renderTestApp({
      args: { agentView: true },
      onExit: () => {
        exits.push(true)
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/api/agent-view")
          return Response.json({ data: items.filter((item) => !removed.includes(item.sessionID)) })
        const item = items.find((item) => pathname.includes(item.sessionID))
        if (item && pathname.endsWith("/peek"))
          return Response.json({
            data: { info: item, text: "ORIGINAL_PEEK", requests: { questions: [], permissions: [] } },
          })
        if (item && pathname.endsWith("/stop")) {
          stopped.push(item.sessionID)
          item.status = "stopped"
          return new Response(null, { status: 204 })
        }
        if (item && value.method === "PATCH") {
          expect(await value.json()).toEqual({ removed: true })
          removed.push(item.sessionID)
          return new Response(null, { status: 204 })
        }
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("ORIGINAL_TARGET"))
      if (scenario === "peek") {
        harness.stdin.write(" ")
        await waitForFrame(harness, (frame) => frame.includes("ORIGINAL_PEEK") && !frame.includes("Working…"))
      }
      harness.stdin.write("\x18")
      await waitForFrame(harness, (frame) => frame.includes("pressctrl+xagaintodelete") && !frame.includes("Working…"))
      expect(stopped).toEqual(["ses_remove_original"])
      expect(removed).toEqual([])
      expect(frontScreen(harness)).not.toContain("ORIGINAL_TARGET")
      if (scenario === "only-row") expect(frontScreen(harness)).toContain("No background sessions")
      if (scenario === "escape" || scenario === "navigate") {
        harness.stdin.write(scenario === "escape" ? "\x1b" : "\x1b[A")
        await waitForFrame(harness, (frame) => !frame.includes("pressctrl+xagaintodelete"))
        expect(stopped).toEqual(["ses_remove_original"])
        expect(removed).toEqual([])
        expect(exits).toEqual([])
        return
      }
      harness.stdin.write("\x18")
      await waitFor(() => removed.length === 1)
      await waitForFrame(harness, (frame) => !frame.includes("Working…") && !frame.includes("pressctrl+xagaintodelete"))
      expect(removed).toEqual(["ses_remove_original"])
      expect(stopped).toEqual(["ses_remove_original"])
      expect(exits).toEqual([])
      if (scenario === "peek") expect(frontScreen(harness)).not.toContain("ORIGINAL_PEEK")
      if (scenario !== "only-row") expect(frontScreen(harness)).toContain("KEEP_OTHER")
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test("Agent View starts the removal window after a slow stop completes", async () => {
  const fallback = agentsFetch()
  const stopped = Promise.withResolvers<void>()
  const item = {
    sessionID: "ses_slow_stop",
    title: "SLOW_STOP_WORKER",
    directory: "D:/review",
    sourceDirectory: "D:/review",
    status: "working",
    pinned: true,
    connected: true,
    createdAt: 1,
    updatedAt: 1,
  }
  const operations: string[] = []
  const harness = renderTestApp({
    args: { agentView: true },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/api/agent-view") return Response.json({ data: operations.includes("removed") ? [] : [item] })
      if (pathname.endsWith("/stop")) {
        operations.push("stop")
        await stopped.promise
        operations.push("stopped")
        item.status = "stopped"
        return new Response(null, { status: 204 })
      }
      if (value.method === "PATCH") {
        expect(await value.json()).toEqual({ removed: true })
        operations.push("removed")
        return new Response(null, { status: 204 })
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("SLOW_STOP_WORKER"))
    harness.stdin.write("\x18")
    await waitFor(() => operations.length === 1)
    // Exercise the real two-second confirmation lifetime while stop is still pending.
    await Bun.sleep(2200)
    expect(operations).toEqual(["stop"])
    stopped.resolve()
    await waitForFrame(harness, (frame) => frame.includes("pressctrl+xagaintodelete") && !frame.includes("Working…"))
    harness.stdin.write("\x18")
    await waitFor(() => operations.includes("removed"))
    expect(operations).toEqual(["stop", "stopped", "removed"])
  } finally {
    stopped.resolve()
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15000)

test("Agent View new root connect failure retries the same ID without executing on the previous host", async () => {
  const old = session("ses_original_host", "Original host")
  const created = session("ses_new_host", "Created root")
  const fallback = agentsFetch()
  const navigation: string[] = []
  const requests: string[] = []
  let creates = 0
  const harness = renderTestApp({
    args: { sessionID: old.id },
    trackActions: true,
    trackState: true,
    navigateSession: async (id) => {
      navigation.push(id)
      if (navigation.length === 1) throw new Error("CONNECT_RETRY")
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      requests.push(`${value.method} ${pathname}`)
      if (pathname === "/session" && value.method === "POST") {
        creates++
        return Response.json(created)
      }
      if (pathname === "/session") return Response.json([old])
      if (pathname === `/session/${old.id}`) return Response.json(old)
      return fallback(value)
    },
  })
  try {
    await waitFor(() => !!harness.appActions() && !harness.appState()?.loading)
    harness.appActions()!.newSession()
    await harness.appActions()!.send("HOST_RETRY_PROMPT")
    await waitFor(() => harness.appState()?.sessionID === created.id)
    expect(harness.appState()?.sessionID).toBe(created.id)
    await harness.appActions()!.send("HOST_RETRY_PROMPT")
    expect(creates).toBe(1)
    expect(navigation).toEqual([created.id, created.id])
    expect(
      requests.filter((entry) => entry.startsWith("POST ") && entry.includes(`/api/session/${created.id}`)),
    ).toEqual([])
  } finally {
    harness.instance.unmount()
  }
})

test("Agent View new goal uses the target host before navigating", async () => {
  const old = session("ses_goal_old", "Original host")
  const created = session("ses_goal_new", "New goal root")
  const fallback = agentsFetch()
  const targetRequests: string[] = []
  const sourceRequests: string[] = []
  const navigation: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      targetRequests.push(new URL(request.url).pathname)
      if (request.url.endsWith("/goal"))
        return Response.json({ goal: null, message: "Goal admitted", shouldQuery: true, needsConfirmation: false })
      return new Response(null, { status: 204 })
    },
  })
  const harness = renderTestApp({
    args: { sessionID: old.id },
    trackActions: true,
    trackState: true,
    host: { connect: async () => ({ url: server.url.toString(), headers: {} }), release: async () => {} },
    navigateSession: async (id) => {
      navigation.push(id)
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      sourceRequests.push(`${value.method} ${pathname}`)
      if (pathname === "/session" && value.method === "POST") return Response.json(created)
      if (pathname === "/session") return Response.json([old])
      if (pathname === `/session/${old.id}`) return Response.json(old)
      return fallback(value)
    },
  })
  try {
    await waitFor(() => !!harness.appActions() && !harness.appState()?.loading)
    harness.appActions()!.newSession()
    const result = await harness.appActions()!.goalCommand("Implement the requested feature")
    expect(result.message).toBe("Goal admitted")
    expect(targetRequests).toEqual([`/api/session/${created.id}/runtime/open`, `/session/${created.id}/goal`])
    expect(sourceRequests.filter((entry) => entry.startsWith("POST ") && entry.includes(created.id))).toEqual([])
    expect(navigation).toEqual([created.id])
  } finally {
    harness.instance.unmount()
    await server.stop(true)
  }
})

test.each([false, true])("Agent View /stop preserves the actual owner for background=%s", async (background) => {
  const current = session("ses_stop_command", "Stop owner", undefined, { agentView: { background } })
  const fallback = agentsFetch()
  const stopped: string[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}`) return Response.json(current)
      if (pathname.endsWith("/message")) return Response.json([userMessage(current.id, "STOP_OWNER_HISTORY")])
      if (pathname.endsWith("/stop") || pathname.endsWith("/interrupt")) {
        stopped.push(pathname)
        return new Response(null, { status: 204 })
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("STOP_OWNER_HISTORY"))
    for (const character of "/stop") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => stopped.length === 1)
    expect(stopped).toEqual([
      background ? `/api/agent-view/${current.id}/stop` : `/api/session/${current.id}/interrupt`,
    ])
  } finally {
    harness.instance.unmount()
  }
})

test.each(["/fork", "/subtask"])("Agent View %s uses the corresponding native admission", async (command) => {
  const current = session("ses_fork_command", "Fork owner")
  const fallback = agentsFetch()
  const requests: Array<{ path: string; body: unknown }> = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    host: { connect: async () => ({ url: "http://never-connect.invalid", headers: {} }), release: async () => {} },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}`) return Response.json(current)
      if (pathname.endsWith("/message")) return Response.json([userMessage(current.id, "FORK_OWNER_HISTORY")])
      if (pathname.endsWith("/fork") || pathname.endsWith("/prompt")) {
        requests.push({ path: pathname, body: await value.json() })
        return pathname.endsWith("/fork")
          ? Response.json({ data: { sessionID: "ses_copy", title: "Copied task" } })
          : new Response(null, { status: 204 })
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("FORK_OWNER_HISTORY"))
    for (const character of `${command} inspect context`) harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => requests.length === 1)
    if (command === "/fork") {
      expect(requests[0]!.path).toBe(`/api/agent-view/${current.id}/fork`)
      expect(requests[0]!.body).toMatchObject({ prompt: "inspect context" })
    } else {
      expect(requests[0]!.path).toBe(`/api/session/${current.id}/prompt`)
      expect(requests[0]!.body).toMatchObject({
        prompt: {
          execution: { interactive: true },
          subtask: { agent: "fork", prompt: "inspect context", command: "subtask" },
        },
      })
    }
  } finally {
    harness.instance.unmount()
  }
})

test.each(["/bg", "left", "/exit"])(
  "Agent View %s keeps its control connection leased and Escape returns without closing the runtime",
  async (entry) => {
    const current = session("ses_background_owner", "Background owner")
    const item = {
      sessionID: current.id,
      title: current.title,
      directory: current.directory,
      sourceDirectory: current.directory,
      status: "working",
      pinned: false,
      connected: true,
      createdAt: 1,
      updatedAt: 1,
    }
    const fallback = agentsFetch()
    const leases: string[] = []
    const closed: string[] = []
    const harness = renderTestApp({
      args: {
        sessionID: current.id,
        ...(entry === "/exit"
          ? { fromAgentView: true, agentViewReturn: { sessionID: current.id, directory: current.directory } }
          : {}),
      },
      host: {
        connect: async (id) => {
          leases.push(`attach:${id}`)
          return { url: "http://same-host.invalid", headers: {} }
        },
        release: async (id) => {
          leases.push(`detach:${id}`)
        },
      },
      navigateSession: async () => {},
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}`) return Response.json(current)
        if (pathname.endsWith("/message")) return Response.json([userMessage(current.id, "BACKGROUND_OWNER_HISTORY")])
        if (pathname === "/api/agent-view") return Response.json({ data: [item] })
        if (pathname.endsWith("/background")) return Response.json({ data: item })
        if (pathname.endsWith("/runtime/close")) closed.push(pathname)
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("BACKGROUND_OWNER_HISTORY"))
      if (entry === "left") harness.stdin.write("\x1b[D")
      if (entry !== "left") {
        for (const character of entry) harness.stdin.write(character)
        harness.stdin.write("\r")
      }
      await waitForFrame(harness, (frame) => frame.includes("spacetoreply") && frame.includes("Backgroundowner"))
      expect(leases).toEqual([])
      harness.stdin.write("\x1b")
      await waitForFrame(harness, (frame) => frame.includes("BACKGROUND_OWNER_HISTORY"))
      expect(leases).toEqual(entry === "/exit" ? [] : [`attach:${current.id}`])
      expect(closed).toEqual([])
    } finally {
      harness.instance.unmount()
    }
  },
)

test("Agent View held inbound input never starts an optimistic busy turn", async () => {
  const current = session("ses_inbound_hold", "Held input")
  const fallback = agentsFetch()
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}`) return Response.json(current)
      if (pathname.endsWith("/message")) return Response.json([userMessage(current.id, "HELD_INPUT_HISTORY")])
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("HELD_INPUT_HISTORY"))
    emit({
      directory: current.directory,
      payload: {
        type: "session.next.prompt.admitted",
        properties: {
          sessionID: current.id,
          timestamp: Date.now(),
          messageID: "msg_hold_input",
          prompt: { text: "UNAPPROVED_MESSAGE" },
          delivery: "steer",
          held: true,
        },
      },
    })
    await Bun.sleep(100)
    expect(harness.appState()?.pendingInputs[current.id] ?? []).toEqual([])
    expect(harness.appState()?.liveActivity[current.id]).toBeUndefined()
    emit({
      directory: current.directory,
      payload: {
        type: "session.next.prompt.decided",
        properties: {
          sessionID: current.id,
          timestamp: Date.now(),
          messageID: "msg_hold_input",
          decision: "cancel",
        },
      },
    })
    await Bun.sleep(100)
    expect(harness.appState()?.liveActivity[current.id]).toBeUndefined()
  } finally {
    harness.instance.unmount()
  }
})

test("hosted /exit waits for its lease close and never sends a direct runtime close", async () => {
  const current = session("ses_host_exit", "Shared host exit")
  const fallback = agentsFetch()
  const pending = Promise.withResolvers<void>()
  const closed: string[] = []
  const requests: string[] = []
  const exits: string[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    onExit: () => exits.push("exit"),
    host: {
      connect: async () => ({ url: "http://same-host.invalid", headers: {} }),
      release: async () => {},
      close: async (id) => {
        closed.push(id)
        await pending.promise
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      requests.push(pathname)
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && (request instanceof Request ? request.method : "GET") === "GET")
        return Response.json(current)
      if (pathname === `/session/${current.id}/message`)
        return Response.json([userMessage(current.id, "HOST_EXIT_HISTORY")])
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("HOST_EXIT_HISTORY"))
    for (const character of "/exit") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => closed.length === 1)
    expect(closed).toEqual([current.id])
    expect(exits).toEqual([])
    expect(requests.some((route) => route.endsWith("/runtime/close"))).toBe(false)
    pending.resolve()
    await waitFor(() => exits.length === 1)
    expect(exits).toEqual(["exit"])
  } finally {
    pending.resolve()
    harness.instance.unmount()
  }
})

test.each([false, true])(
  "runtime lifecycle: real /exit waits for close and permits retry after failure: %s",
  async (fail) => {
    const current = session("runtime-exit", "Runtime exit")
    const pending = Promise.withResolvers<Response>()
    const fallback = agentsFetch()
    const requests: string[] = []
    const exits: string[] = []
    const closePath = `POST /api/session/${current.id}/runtime/close`
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      onExit: () => exits.push("exit"),
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        requests.push(`${value.method} ${pathname}`)
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}`) return Response.json(current)
        if (pathname === `/session/${current.id}/message`)
          return Response.json([userMessage(current.id, "RUNTIME_EXIT_HISTORY")])
        if (pathname === `/api/session/${current.id}/runtime/open`) return new Response(null, { status: 204 })
        if (pathname === `/api/session/${current.id}/runtime/close`)
          return requests.filter((item) => item === closePath).length === 1
            ? pending.promise
            : new Response(null, { status: 204 })
        return fallback(value)
      },
    })
    const exit = () => {
      for (const character of "/exit") harness.stdin.write(character)
      harness.stdin.write("\r")
    }
    try {
      await waitForFrame(harness, (frame) => frame.includes("RUNTIME_EXIT_HISTORY"))
      expect(requests.filter((item) => item.endsWith("/runtime/open"))).toEqual([
        `POST /api/session/${current.id}/runtime/open`,
      ])
      exit()
      await waitFor(() => requests.includes(closePath))
      expect(exits).toEqual([])
      exit()
      await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
      expect(requests.filter((item) => item === closePath)).toHaveLength(1)
      expect(exits).toEqual([])
      pending.resolve(
        fail
          ? Response.json({ message: "Runtime still settling" }, { status: 503 })
          : new Response(null, { status: 204 }),
      )
      if (fail) {
        await waitForFrame(
          harness,
          (frame) => frame.includes("Failedtocloseagentruntime:") && frame.includes("Runtimestillsettling"),
        )
        expect(exits).toEqual([])
        expect(harness.appState()?.sessionID).toBe(current.id)
        exit()
      }
      await waitFor(() => exits.length === 1)
      expect(requests.filter((item) => item === closePath)).toHaveLength(fail ? 2 : 1)
      expect(requests.filter((item) => item.endsWith("/runtime/open"))).toHaveLength(1)
    } finally {
      pending.resolve(new Response(null, { status: 204 }))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test("runtime lifecycle: the first root prompt opens once before admission and later rendering stays attached", async () => {
  const current = session("runtime-created", "New runtime")
  const pending = Promise.withResolvers<Response>()
  const fallback = agentsFetch()
  const requests: string[] = []
  const harness = renderTestApp({
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      requests.push(`${value.method} ${pathname}`)
      if (pathname === "/session") return Response.json(value.method === "POST" ? current : [])
      if (pathname === `/api/session/${current.id}/runtime/open`) return pending.promise
      if (pathname === `/api/session/${current.id}/prompt`) return new Response(null, { status: 204 })
      return fallback(value)
    },
  })
  const send = (input: string) => {
    for (const character of input) harness.stdin.write(character)
    harness.stdin.write("\r")
  }
  try {
    await waitFor(() => (harness.appState()?.models.length ?? 0) > 0)
    send("FIRST_RUNTIME_PROMPT")
    await waitFor(() => requests.some((item) => item.endsWith("/runtime/open")))
    expect(requests).toContain("POST /session")
    expect(requests.some((item) => item.endsWith("/prompt"))).toBe(false)
    pending.resolve(new Response(null, { status: 204 }))
    await waitFor(() => requests.filter((item) => item.endsWith("/prompt")).length === 1)
    send("SECOND_RUNTIME_PROMPT")
    await waitFor(() => requests.filter((item) => item.endsWith("/prompt")).length === 2)
    harness.stdin.write("UNSENT_RUNTIME_DRAFT")
    await waitForFrame(harness, (frame) => frame.includes("UNSENT_RUNTIME_DRAFT"))
    expect(requests.filter((item) => item === "POST /session")).toHaveLength(1)
    expect(requests.filter((item) => item.endsWith("/runtime/open"))).toEqual([
      `POST /api/session/${current.id}/runtime/open`,
    ])
    expect(requests.filter((item) => item.endsWith("/runtime/close"))).toEqual([])
  } finally {
    pending.resolve(new Response(null, { status: 204 }))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
  expect(requests.filter((item) => item.endsWith("/runtime/close"))).toEqual([])
}, 15_000)

test("a new root overlaps metadata and configuration without admitting its prompt before runtime readiness", async () => {
  const previous = session("new-root-previous", "Previous root")
  const created = session("new-root-created", "Created root")
  const metadata = Promise.withResolvers<void>()
  const runtime = Promise.withResolvers<void>()
  const fallback = agentsFetch()
  const reads: string[] = []
  const prompts: unknown[] = []
  let creates = 0
  const server = Bun.serve({
    port: 0,
    fetch: async request => {
      const pathname = new URL(request.url).pathname
      reads.push(pathname)
      if (pathname === `/session/${created.id}`) {
        await metadata.promise
        return Response.json(created)
      }
      if (pathname === `/api/session/${created.id}/runtime/open`) {
        await runtime.promise
        return new Response(null, { status: 204 })
      }
      if (pathname === `/api/session/${created.id}/prompt`) {
        prompts.push(await request.json())
        return new Response(null, { status: 204 })
      }
      return fallback(request)
    },
  })
  const harness = renderTestApp({
    root: true,
    args: { sessionID: previous.id },
    host: { connect: async () => ({ url: server.url.toString(), headers: {} }), release: async () => {} },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session" && value.method === "POST") {
        creates++
        return Response.json(created)
      }
      if (pathname === "/session") return Response.json([previous])
      if (pathname === `/session/${previous.id}`) return Response.json(previous)
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, frame => frame.includes("MessageStodex") && frame.includes("DeepSeek"))
    for (const character of "/new") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, frame => frame.includes("Tipsforgettingstarted"))
    for (const character of "NEW_ROOT_ONCE") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => reads.includes("/config/providers"))
    expect(reads).toContain(`/session/${created.id}`)
    expect(reads).toContain(`/api/session/${created.id}/runtime/open`)
    expect(prompts).toHaveLength(0)
    metadata.resolve()
    await Bun.sleep(100)
    expect(prompts).toHaveLength(0)
    runtime.resolve()
    await waitFor(() => prompts.length === 1)
    expect(creates).toBe(1)
    expect(prompts[0]).toMatchObject({ delivery: "steer", prompt: { text: "NEW_ROOT_ONCE" } })
  } finally {
    metadata.resolve()
    runtime.resolve()
    harness.instance.unmount()
    harness.instance.cleanup()
    server.stop(true)
  }
}, 15_000)

test("runtime lifecycle: viewing an Agent and returning preserves the resumed root attachment", async () => {
  const requests: string[] = []
  const harness = renderChildAgentApp(1, false, false, { requests })
  try {
    await waitForFrame(harness, (frame) => frame.includes("CHILD_FOOTER_1"))
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    await clickFrameText(harness, "explore  CHILD_FOOTER_1")
    await waitForFrame(harness, (frame) => frame.includes("Childprompt1"))
    expect(harness.appState()?.sessionID).toBe(harness.root.id)
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
    expect(requests.filter((item) => item.endsWith("/runtime/open"))).toEqual([
      `POST /api/session/${harness.root.id}/runtime/open`,
    ])
    expect(requests.filter((item) => item.endsWith("/runtime/close"))).toEqual([])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the real app tree renders the full-width CCB status line and inline slash suggestions", async () => {
  const harness = renderTestApp()
  try {
    await waitFor(() => text(harness.chunks).includes("MessageStodex")).catch((error) => {
      throw new Error(`${error}\noutput: ${text(harness.chunks).slice(-4000)}`)
    })
    expect(harness.chunks.join("")).not.toContain("\u001b[?1049h")
    const initial = text(harness.chunks)
    expect(initial).not.toContain("Main·")
    expect(initial).toContain("manualmodeon(shift+tabtocycle)")
    expect(initial).not.toContain("Defaulton")
    expect(initial).not.toContain("Tabtocycleagent")
    expect(initial).not.toContain("Ctrl+Mtomodels")
    expect(initial).not.toContain("Ctrl+Stosessions")
    expect(initial).not.toContain("Ctrl+Otodetails")
    expect(initial).not.toContain("/helptocommands")
    expect(initial).toContain("░░░░░░░░░░0%")
    expect(
      frontScreen(harness)
        .split("\n")
        .find((line) => line.includes("░░░░░░░░░░ 0%"))
        ?.endsWith("░░░░░░░░░░ 0%"),
    ).toBe(true)

    harness.stdout.columns = 180
    expect(harness.stdout.emit("resize")).toBe(true)
    await waitFor(() => {
      const resizedProgressLine = frontScreen(harness)
        .split("\n")
        .findLast((line) => line.includes("░░░░░░░░░░ 0%"))
      return resizedProgressLine?.indexOf("░░░░░░░░░░ 0%") === 167 && resizedProgressLine.endsWith("░░░░░░░░░░ 0%")
    })
    expect(harness.chunks.join("")).not.toContain("\u001b[?1049h")

    const beforeSuggestions = harness.chunks.length
    harness.stdin.write("/")
    await waitFor(() => text(harness.chunks.slice(beforeSuggestions)).includes("/clear"))
    const slash = text(harness.chunks.slice(beforeSuggestions))
    expect(slash).toContain("/clear")
    expect(slash).not.toContain("/new")
    expect(slash).not.toContain("Searchcommands")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["send", "queue", "command", "help", "switch", "clear"])(
  "temporary footer errors clear on a valid entry: %s",
  async (entry) => {
    const current = session("temporary-error-entry", "Error entry")
    const other = session("temporary-error-other", "Other session")
    const fallback = agentsFetch()
    let emit: (event: GlobalEvent) => void = () => {}
    let submitted = false
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      trackActions: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current, other])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${other.id}` && value.method === "GET") return Response.json(other)
        if (pathname === "/command")
          return Response.json([{ name: "transient-check", template: "Check the task", hints: [] }])
        if (pathname === `/api/session/${current.id}/message`)
          return Response.json({
            data: [
              {
                type: "assistant",
                id: "historical-error",
                agent: "general",
                model: { providerID: "test", id: "model" },
                content: [],
                time: { created: 1, completed: 2 },
                error: { type: "unknown", message: "HISTORICAL_PROVIDER_ERROR" },
              },
            ],
            cursor: {},
          })
        if (
          (pathname === `/api/session/${current.id}/prompt` || pathname === `/session/${current.id}/command`) &&
          value.method === "POST"
        ) {
          submitted = true
          if (entry === "command") expect(value.headers.get("x-stodex-interactive")).toBe("true")
          if (entry === "queue") expect(((await value.json()) as { delivery: string }).delivery).toBe("queue")
          return Response.json({})
        }
        return fallback(value)
      },
    })
    try {
      await waitFor(() => !harness.appState()?.loading && Boolean(harness.appState()?.messages[current.id]?.length))
      emit({
        payload: {
          type: "session.error",
          properties: {
            sessionID: current.id,
            error: { name: "UnknownError", data: { message: "CURRENT_HTTP_503" } },
          },
        },
      })
      await waitForFrame(harness, (frame) => frame.includes("CURRENT_HTTP_503"))
      await harness.appActions()!.send("   ")
      expect(harness.appState()?.error).toBe("CURRENT_HTTP_503")
      if (entry === "queue") await harness.appActions()!.send("A valid queued continuation", undefined, "queue")
      if (entry === "switch") await harness.appActions()!.openSession(other.id)
      if (entry !== "queue" && entry !== "switch") {
        const command =
          entry === "send"
            ? "A valid continuation"
            : entry === "command"
              ? "/transient-check"
              : entry === "help"
                ? "/help"
                : "/clear"
        for (const character of command) harness.stdin.write(character)
        harness.stdin.write("\r")
      }
      if (["send", "queue", "command"].includes(entry)) await waitFor(() => submitted)
      if (entry === "clear") await waitFor(() => harness.appState()?.sessionID === undefined)
      await Bun.sleep(100)
      expect(harness.appState()?.error).toBeUndefined()
      expect(frontScreen(harness)).not.toContain("CURRENT_HTTP_503")
      expect(
        harness.appState()?.messages[current.id]?.find((message) => message.info.id === "historical-error")?.info,
      ).toMatchObject({
        role: "assistant",
        error: { name: "APIError", data: { message: "HISTORICAL_PROVIDER_ERROR" } },
      })
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test.each(
  ["prompt", "command", "compact"].flatMap((operation) =>
    ["send", "switch", "new"].map((replacement) => ({ operation, replacement })),
  ),
)(
  "temporary footer error ignores late $operation failure after $replacement but shows the current failure",
  async ({ operation, replacement }) => {
    const current = session("temporary-error-old", "Old operation")
    const other = session("temporary-error-current", "Current operation")
    const oldResponse = Promise.withResolvers<Response>()
    const currentResponse = Promise.withResolvers<Response>()
    const fallback = agentsFetch()
    let oldStarted = false
    let currentStarted = false
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      trackActions: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json(value.method === "POST" ? other : [current, other])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${other.id}` && value.method === "GET") return Response.json(other)
        if (pathname === "/command")
          return Response.json([{ name: "deferred-command", template: "Run deferred command", hints: [] }])
        if (pathname === `/session/${current.id}/message`)
          return Response.json([userMessage(current.id, "Original task")])
        if (pathname === `/session/${other.id}/message`) return Response.json([userMessage(other.id, "Current task")])
        if (pathname.endsWith("/prompt") && value.method === "POST") {
          const body = (await value.json()) as { prompt: { text: string } }
          if (body.prompt.text === "OLD_REQUEST") {
            oldStarted = true
            return oldResponse.promise
          }
          if (body.prompt.text === "CURRENT_REQUEST") {
            currentStarted = true
            return currentResponse.promise
          }
        }
        if (
          (pathname === `/session/${current.id}/command` || pathname === `/api/session/${current.id}/compact`) &&
          value.method === "POST"
        ) {
          oldStarted = true
          return oldResponse.promise
        }
        return fallback(value)
      },
    })
    try {
      await waitFor(() => !harness.appState()?.loading && Boolean(harness.appState()?.messages[current.id]?.length))
      const oldWork =
        operation === "compact"
          ? harness.appActions()!.compact()
          : harness.appActions()!.send(operation === "command" ? "/deferred-command" : "OLD_REQUEST")
      await waitFor(() => oldStarted)
      if (replacement === "switch") await harness.appActions()!.openSession(other.id)
      if (replacement === "new") harness.appActions()!.newSession()
      await harness.appActions()!.send("CURRENT_REQUEST")
      oldResponse.resolve(Response.json({ message: "OLD_REQUEST_HTTP_503" }, { status: 503 }))
      await oldWork
      await waitFor(() => currentStarted)
      await Bun.sleep(100)
      expect(harness.appState()?.error).toBeUndefined()
      expect(frontScreen(harness)).not.toContain("OLD_REQUEST_HTTP_503")
      expect(harness.appState()?.sessionID).toBe(replacement === "send" ? current.id : other.id)
      currentResponse.resolve(Response.json({ message: "CURRENT_REQUEST_HTTP_503" }, { status: 503 }))
      await waitForFrame(harness, (frame) => frame.includes("CURRENT_REQUEST_HTTP_503"))
      expect(harness.appState()?.error).toContain("CURRENT_REQUEST_HTTP_503")
      emit({
        payload: {
          type: "session.status",
          properties: {
            sessionID: replacement === "send" ? current.id : other.id,
            status: { type: "idle" },
          },
        },
      })
      await Bun.sleep(100)
      expect(harness.appState()?.error).toContain("CURRENT_REQUEST_HTTP_503")
    } finally {
      oldResponse.resolve(Response.json({}))
      currentResponse.resolve(Response.json({}))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test.each(
  ["create", "permission", "variant", "abort"].flatMap((operation) =>
    [false, true].map((switched) => ({ operation, switched })),
  ),
)(
  "temporary footer error scopes $operation failure to its initiating view (switched: $switched)",
  async ({ operation, switched }) => {
    const current = session("temporary-error-settings", "Settings operation")
    const other = session("temporary-error-destination", "Destination session")
    const response = Promise.withResolvers<Response>()
    const fallback = agentsFetch()
    let armed = false
    let requested = false
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderTestApp({
      args: operation === "create" ? undefined : { sessionID: current.id },
      trackState: true,
      trackActions: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (
          armed &&
          ((operation === "create" && pathname === "/session" && value.method === "POST") ||
            (operation === "permission" && pathname === `/session/${current.id}` && value.method === "PATCH") ||
            (operation === "variant" && pathname === `/api/session/${current.id}/model`) ||
            (operation === "abort" && pathname === `/session/${current.id}/abort`))
        ) {
          requested = true
          return response.promise
        }
        if (operation === "abort" && pathname === `/api/session/${current.id}/interrupt`)
          return Response.json({ message: "Native interruption unavailable" }, { status: 503 })
        if (pathname === "/session") return Response.json([current, other])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${other.id}` && value.method === "GET") return Response.json(other)
        if (pathname === `/session/${current.id}/message`)
          return Response.json([userMessage(current.id, "Original task")])
        if (pathname === `/session/${other.id}/message`)
          return Response.json([userMessage(other.id, "Destination task")])
        return fallback(value)
      },
    })
    try {
      await waitFor(() => harness.appState()?.loading === false)
      armed = true
      const work =
        operation === "create"
          ? harness.appActions()!.send("CREATE_REQUEST")
          : operation === "permission"
            ? harness.appActions()!.setPermissionMode("acceptEdits")
            : operation === "variant"
              ? harness.appActions()!.setVariant("high")
              : harness.appActions()!.abort()
      await waitFor(() => requested)
      if (switched) await harness.appActions()!.openSession(other.id)
      response.resolve(Response.json({ message: "SCOPED_OPERATION_HTTP_503" }, { status: 503 }))
      await work
      if (switched) {
        await Bun.sleep(150)
        expect(harness.appState()?.sessionID).toBe(other.id)
        expect(harness.appState()?.error).toBeUndefined()
        expect(frontScreen(harness)).not.toContain("SCOPED_OPERATION_HTTP_503")
      } else {
        await waitForFrame(harness, (frame) => frame.includes("SCOPED_OPERATION_HTTP_503"))
        expect(harness.appState()?.error).toContain("SCOPED_OPERATION_HTTP_503")
        emit({ payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } } } })
        await Bun.sleep(100)
        expect(harness.appState()?.error).toContain("SCOPED_OPERATION_HTTP_503")
      }
    } finally {
      response.resolve(Response.json({}))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test.each(["send", "step"])(
  "temporary footer error ignores a superseded compact failure event after %s",
  async (replacement) => {
    const current = session("temporary-error-compact-event", "Compaction event")
    const fallback = agentsFetch()
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      trackActions: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${current.id}/message`)
          return Response.json([userMessage(current.id, "Original task")])
        return fallback(value)
      },
    })
    const properties = {
      sessionID: current.id,
      messageID: "old-compact-attempt",
      timestamp: Date.now(),
      reason: "auto" as const,
    }
    try {
      await waitFor(() => harness.appState()?.loading === false)
      emit({ payload: { type: "session.next.compaction.started", properties } })
      await waitForFrame(harness, (frame) => frame.includes("Compactingconversation"))
      if (replacement === "send") await harness.appActions()!.send("NEW_REQUEST")
      if (replacement === "step")
        emit({
          payload: {
            type: "session.next.step.started",
            properties: {
              sessionID: current.id,
              assistantMessageID: "new-provider-turn",
              timestamp: properties.timestamp + 1,
              agent: "general",
              model: { providerID: "test", id: "model" },
            },
          },
        })
      emit({
        payload: {
          type: "session.next.compaction.failed",
          properties: { ...properties, error: "OLD_COMPACT_EVENT_503" },
        },
      })
      await Bun.sleep(150)
      expect(harness.appState()?.error).toBeUndefined()
      expect(frontScreen(harness)).not.toContain("OLD_COMPACT_EVENT_503")
      emit({
        payload: {
          type: "session.error",
          properties: {
            sessionID: current.id,
            error: { name: "UnknownError", data: { message: "CURRENT_PRE_PROVIDER_503" } },
          },
        },
      })
      await waitForFrame(harness, (frame) => frame.includes("CURRENT_PRE_PROVIDER_503"))
      expect(harness.appState()?.error).toBe("CURRENT_PRE_PROVIDER_503")
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test.each(["0", "1"])(
  "temporary footer error follows the visible Agent session in fullscreen=%s",
  async (fullscreen) => {
    const previous = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderChildAgentApp(2, true, true, {
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
    })
    const fail = (sessionID: string, message: string) =>
      emit({
        payload: {
          type: "session.error",
          properties: {
            sessionID,
            error: { name: "UnknownError", data: { message } },
          },
        },
      })
    try {
      await waitForFrame(harness, (frame) => frame.includes("exploreCHILD_FOOTER_1"))
      fail(harness.root.id, "PREVIOUS_HOST_503")
      await waitForFrame(harness, (frame) => frame.includes("PREVIOUS_HOST_503"))
      instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
      await clickFrameText(harness, "explore  CHILD_FOOTER_1")
      await waitForFrame(harness, (frame) => frame.includes("Message@explore") && frame.includes("Childprompt1"))
      expect(harness.appState()?.error).toBeUndefined()
      expect(frontScreen(harness)).not.toContain("PREVIOUS_HOST_503")
      fail(harness.root.id, "BACKGROUND_HOST_503")
      fail(harness.children[1]!.id, "BACKGROUND_CHILD_503")
      await Bun.sleep(150)
      expect(harness.appState()?.error).toBeUndefined()
      expect(frontScreen(harness)).not.toMatch(/BACKGROUND_HOST_503|BACKGROUND_CHILD_503/)
      fail(harness.children[0]!.id, "VISIBLE_CHILD_503")
      await waitForFrame(harness, (frame) => frame.includes("VISIBLE_CHILD_503"))
      expect(harness.appState()?.error).toBe("VISIBLE_CHILD_503")
      expect(harness.appState()?.sessionID).toBe(harness.root.id)
      harness.stdin.write("\u001b[D")
      await waitForFrame(harness, (frame) => frame.includes("Startchildwork") && !frame.includes("Message@explore"))
      expect(harness.appState()?.error).toBeUndefined()
      fail(harness.root.id, "CURRENT_HOST_503")
      await waitForFrame(harness, (frame) => frame.includes("CURRENT_HOST_503"))
      expect(harness.appState()?.error).toBe("CURRENT_HOST_503")
      expect(frontScreen(harness)).not.toContain("VISIBLE_CHILD_503")
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previous
    }
  },
  15_000,
)

test("temporary footer error captures each coalesced dynamic Workflow request separately", async () => {
  const current = session("temporary-error-workflow-coalesced", "Workflow refresh")
  const first = Promise.withResolvers<Response>()
  const second = Promise.withResolvers<Response>()
  const fallback = agentsFetch()
  let armed = false
  let reads = 0
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    trackActions: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/experimental/dynamic-workflow/state") {
        if (!armed) return Response.json({ named: [], runs: [] })
        reads++
        return reads === 1 ? first.promise : second.promise
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => harness.appState()?.loading === false)
    await harness.appActions()!.refreshDynamicWorkflow()
    armed = true
    const refresh = harness.appActions()!.refreshDynamicWorkflow()
    await waitFor(() => reads === 1)
    await harness.appActions()!.send("NEW_INTERACTION")
    const pending = harness.appActions()!.refreshDynamicWorkflow()
    expect(reads).toBe(1)
    first.resolve(Response.json({ named: [], runs: [] }))
    await waitFor(() => reads === 2)
    second.resolve(Response.json({ message: "NEW_WORKFLOW_REFRESH_503" }, { status: 503 }))
    await Promise.all([refresh, pending])
    await waitForFrame(harness, (frame) => frame.includes("NEW_WORKFLOW_REFRESH_503"))
    expect(harness.appState()?.error).toBe("NEW_WORKFLOW_REFRESH_503")
    expect(reads).toBe(2)
  } finally {
    first.resolve(Response.json({ named: [], runs: [] }))
    second.resolve(Response.json({ named: [], runs: [] }))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test.each([false, true])(
  "temporary footer error recovery clears only its own dynamic Workflow error (new session error: %s)",
  async (newerError) => {
    const current = session("temporary-error-workflow-recovery", "Workflow recovery")
    const recovered = Promise.withResolvers<Response>()
    const fallback = agentsFetch()
    let armed = false
    let reads = 0
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      trackActions: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === "/experimental/dynamic-workflow/state") {
          if (!armed) return Response.json({ named: [], runs: [] })
          reads++
          if (reads === 1) return Response.json({ message: "WORKFLOW_READ_503" }, { status: 503 })
          return recovered.promise
        }
        return fallback(value)
      },
    })
    try {
      await waitFor(() => harness.appState()?.loading === false)
      await harness.appActions()!.refreshDynamicWorkflow()
      armed = true
      await harness.appActions()!.refreshDynamicWorkflow()
      await waitForFrame(harness, (frame) => frame.includes("WORKFLOW_READ_503"))
      const refresh = harness.appActions()!.refreshDynamicWorkflow()
      await waitFor(() => reads === 2)
      if (newerError) {
        emit({
          payload: {
            type: "session.error",
            properties: {
              sessionID: current.id,
              error: { name: "UnknownError", data: { message: "NEWER_SESSION_503" } },
            },
          },
        })
        await waitForFrame(harness, (frame) => frame.includes("NEWER_SESSION_503"))
      }
      recovered.resolve(Response.json({ named: [], runs: [] }))
      await refresh
      await Bun.sleep(100)
      expect(harness.appState()?.error).toBe(newerError ? "NEWER_SESSION_503" : undefined)
      expect(frontScreen(harness)).not.toContain("WORKFLOW_READ_503")
      expect(frontScreen(harness).includes("NEWER_SESSION_503")).toBe(newerError)
      expect(reads).toBe(2)
    } finally {
      recovered.resolve(Response.json({ named: [], runs: [] }))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test.each(["unknown-new", "known-old"])(
  "temporary footer error identifies compact attempts after completion: %s",
  async (attempt) => {
    const current = session("temporary-error-compact-order", "Compaction ordering")
    const compactResponse = Promise.withResolvers<Response>()
    const fallback = agentsFetch()
    let compactRequested = false
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      trackActions: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${current.id}/message`)
          return Response.json([userMessage(current.id, "Original task")])
        if (pathname === `/api/session/${current.id}/compact`) {
          compactRequested = true
          return compactResponse.promise
        }
        return fallback(value)
      },
    })
    const properties = {
      sessionID: current.id,
      messageID: "attempt-a",
      timestamp: Date.now(),
      reason: "manual" as const,
    }
    try {
      await waitFor(() => harness.appState()?.loading === false)
      emit({ payload: { type: "session.next.compaction.started", properties } })
      if (attempt === "known-old")
        emit({
          payload: {
            type: "session.next.compaction.started",
            properties: {
              ...properties,
              messageID: "attempt-b",
              timestamp: properties.timestamp + 1,
            },
          },
        })
      const completed = attempt === "known-old" ? "attempt-b" : "attempt-a"
      emit({
        payload: {
          type: "session.next.compaction.ended",
          properties: {
            ...properties,
            messageID: completed,
            timestamp: properties.timestamp + 2,
            text: "Completed summary",
            recent: "Retained context",
          },
        },
      })
      emit({ payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } } } })
      await waitFor(() => harness.appState()?.compactionProgress?.[current.id] === undefined)
      const request = attempt === "unknown-new" ? harness.appActions()!.compact() : undefined
      if (attempt === "unknown-new") await waitFor(() => compactRequested)
      emit({
        payload: {
          type: "session.next.compaction.failed",
          properties: {
            ...properties,
            messageID: attempt === "unknown-new" ? "attempt-b" : "attempt-a",
            timestamp: properties.timestamp + 3,
            error: "COMPACT_ATTEMPT_503",
          },
        },
      })
      if (attempt === "unknown-new") {
        await waitForFrame(harness, (frame) => frame.includes("COMPACT_ATTEMPT_503"))
        expect(harness.appState()?.error).toBe("Compaction failed: COMPACT_ATTEMPT_503")
      } else {
        await Bun.sleep(150)
        expect(harness.appState()?.error).toBeUndefined()
        expect(frontScreen(harness)).not.toContain("COMPACT_ATTEMPT_503")
      }
      expect(
        harness
          .appState()
          ?.messages[
            current.id
          ]?.some((bundle) => bundle.info.id === completed && bundle.contextSummary === "Completed summary"),
      ).toBe(true)
      compactResponse.resolve(new Response(null, { status: 204 }))
      await request
    } finally {
      compactResponse.resolve(new Response(null, { status: 204 }))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test.each(["manual", "auto"].flatMap((reason) => ["0", "1"].map((fullscreen) => ({ reason, fullscreen }))))(
  "compact result and context usage survive history reloads for $reason in fullscreen=$fullscreen",
  async ({ reason, fullscreen }) => {
    const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    const current = session("compact-estimate", "Compaction estimate")
    const child = { ...session("compact-estimate-child", "Child estimate"), parentID: current.id }
    const history: Record<string, SessionMessage[]> = {
      [current.id]: [
        {
          type: "assistant",
          id: "before-compact",
          agent: "general",
          model: { providerID: "test", id: "model" },
          content: [{ type: "text", id: "before-text", text: "Previous provider response" }],
          time: { created: 1, completed: 2 },
          tokens: { input: 48_000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      ],
      [child.id]: [],
    }
    const inputs: { context_window: { current_usage: unknown; used_percentage: number | null } }[] = []
    const fallback = agentsFetch()
    let emit: (event: GlobalEvent) => void = () => {}
    let reconnect: (() => void) | undefined
    let historyReads = 0
    let contextReads = 0
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      events: {
        subscribe: async (handler, onReconnect) => {
          emit = handler
          reconnect = onReconnect
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (
          pathname === `/api/session/${current.id}/context` ||
          pathname === `/api/session/${current.id}/context/request`
        )
          contextReads++
        if (pathname === "/session") return Response.json([current, child])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${child.id}` && value.method === "GET") return Response.json(child)
        const target = [current.id, child.id].find((id) => pathname === `/api/session/${id}/message`)
        if (target) {
          historyReads++
          return Response.json({ data: history[target], cursor: {} })
        }
        if (pathname === "/config/statusline") {
          const body = (await value.json()) as { input: (typeof inputs)[number] }
          inputs.push(body.input)
          return Response.json({ configured: true, text: "custom usage" })
        }
        return fallback(value)
      },
    })
    const properties = {
      sessionID: current.id,
      messageID: "compact-summary",
      timestamp: 3,
      reason: reason as "manual" | "auto",
    }
    const compacted: SessionMessage = {
      type: "compaction",
      id: properties.messageID,
      reason: properties.reason,
      summary: "Short summary",
      recent: JSON.stringify({ format: "session-memory-recent-v1", messages: ["Retained context".repeat(2000)] }),
      tokenEstimate: { before: 60_000, after: 32_000 },
      time: { created: properties.timestamp },
    }
    try {
      await waitForFrame(harness, (frame) => frame.includes("38%"))
      await waitFor(() => inputs.at(-1)?.context_window.used_percentage === 38)
      emit({
        payload: {
          type: "session.next.compaction.ended",
          properties: {
            ...properties,
            sessionID: child.id,
            messageID: "child-summary",
            text: "Child summary",
            recent: "",
            tokenEstimate: { before: 40_000, after: 12_000 },
          },
        },
      })
      await waitFor(
        () =>
          harness.appState()?.messages[child.id]?.some((bundle) => bundle.contextTokenEstimate?.after === 12_000) ===
          true,
      )
      expect(frontScreen(harness)).toContain("38%")
      expect(frontScreen(harness)).not.toContain("~12,000")
      emit({ payload: { type: "session.next.compaction.started", properties } })
      emit({
        payload: {
          type: "session.next.compaction.ended",
          properties: {
            ...properties,
            text: compacted.summary,
            recent: compacted.recent,
            tokenEstimate: compacted.tokenEstimate,
          },
        },
      })
      emit({ payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } } } })
      await waitForFrame(harness, (frame) => frame.includes("✻Conversationcompacted") && frame.includes("~25%"))
      expect(frontScreen(harness)).not.toContain("~60,000")
      expect(frontScreen(harness)).not.toContain("38%")
      await waitFor(() => inputs.at(-1)?.context_window.current_usage === null)
      expect(inputs.at(-1)?.context_window.used_percentage).toBeNull()
      history[current.id]!.push(compacted)
      const reads = historyReads
      reconnect?.()
      await waitFor(() => historyReads > reads)
      await waitForFrame(harness, (frame) => frame.includes("~25%"))
      expect(
        harness.appState()?.messages[current.id]?.find((bundle) => bundle.info.id === properties.messageID),
      ).toMatchObject({
        contextSummary: compacted.summary,
        contextTokenEstimate: compacted.tokenEstimate,
      })
      emit({
        payload: {
          type: "session.next.compaction.failed",
          properties: {
            ...properties,
            messageID: "failed-retry",
            timestamp: 4,
            error: "Retry unavailable",
          },
        },
      })
      await waitForFrame(harness, (frame) => frame.includes("Retryunavailable") && frame.includes("~25%"))
      emit({
        payload: {
          type: "session.next.step.started",
          properties: {
            timestamp: 5,
            sessionID: current.id,
            assistantMessageID: "after-compact",
            agent: "general",
            model: { providerID: "test", id: "model" },
          },
        },
      })
      await Bun.sleep(350)
      expect(frontScreen(harness)).toContain("~25%")
      emit({
        payload: {
          type: "session.next.step.ended",
          properties: {
            timestamp: 6,
            sessionID: current.id,
            assistantMessageID: "after-compact",
            finish: "stop",
            cost: 0,
            tokens: { input: 25_600, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        },
      })
      await waitForFrame(harness, (frame) => frame.includes("20%") && !frame.includes("~25%"))
      expect(frontScreen(harness)).not.toContain("~20%")
      await waitFor(() => inputs.at(-1)?.context_window.used_percentage === 20)
      expect(inputs.at(-1)?.context_window.current_usage).toMatchObject({ input_tokens: 25_600, output_tokens: 500 })
      expect(contextReads).toBe(0)
      const scriptCalls = inputs.length
      emit({
        payload: {
          type: "message.part.updated",
          properties: {
            part: {
              type: "text",
              id: "provider-body",
              messageID: "after-compact",
              sessionID: current.id,
              text: "Completed provider reply",
            },
          },
        },
      })
      await Bun.sleep(450)
      expect(inputs).toHaveLength(scriptCalls)
      history[current.id]!.push(
        {
          type: "assistant",
          id: "after-compact",
          agent: "general",
          model: { providerID: "test", id: "model" },
          content: [],
          time: { created: 5, completed: 6 },
          tokens: { input: 25_600, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        {
          type: "compaction",
          id: "old-compact-without-estimate",
          reason: properties.reason,
          summary: "Restored old summary",
          recent: "Restored recent context".repeat(3500),
          time: { created: 7 },
        },
      )
      reconnect?.()
      await waitForFrame(harness, (frame) => /~\d+%/.test(frame) && frame.includes("✻Conversationcompacted"))
      expect(frontScreen(harness)).not.toMatch(/unknown|~25%|20%|38%|0%/)
      await waitFor(() => inputs.at(-1)?.context_window.current_usage === null)
      expect(inputs.at(-1)?.context_window.used_percentage).toBeNull()
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
    }
  },
  15_000,
)

test.each([false, true])(
  "resumed old compaction estimates retained context once without overwriting new usage (race: %s)",
  async (race) => {
    const current = session("resume-old-compact", "Old compact context")
    const child = { ...session("resume-old-compact-child", "Other old compact"), parentID: current.id }
    const compacted: SessionMessage = {
      type: "compaction",
      id: "old-compact",
      reason: "manual",
      summary: "s".repeat(10_370),
      time: { created: 3 },
      recent: JSON.stringify({
        type: "session-memory-recent-v1",
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "r".repeat(75_716) }],
          },
        ],
      }),
    }
    const retained: SessionMessage[] = [
      compacted,
      {
        type: "synthetic",
        id: "restored-file",
        sessionID: current.id,
        time: { created: 4 },
        text: "attachment".repeat(1600),
        metadata: { modelVisible: true },
      },
    ]
    const pending = Promise.withResolvers<Response>()
    const requests: string[] = []
    let reconnect: (() => void) | undefined
    let emit: (event: GlobalEvent) => void = () => {}
    const fallback = agentsFetch()
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      events: {
        subscribe: async (handler, onReconnect) => {
          emit = handler
          reconnect = onReconnect
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        requests.push(pathname)
        if (pathname === "/session") return Response.json([current, child])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${child.id}` && value.method === "GET") return Response.json(child)
        if (pathname === `/api/session/${current.id}/message`)
          return Response.json({
            data: [
              {
                type: "assistant",
                id: "pre-compact-usage",
                agent: "general",
                model: { providerID: "test", id: "model" },
                content: [],
                time: { created: 1, completed: 2 },
                tokens: { input: 48_000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
              },
              compacted,
            ],
            cursor: {},
          })
        if (pathname === `/api/session/${current.id}/context`) return pending.promise
        if (pathname === `/api/session/${current.id}/context/request`)
          return Response.json({
            data: {
              model: { providerID: "test", modelID: "model", context: 128_000, output: 8000 },
              system: ["system instructions".repeat(1000)],
              messages: [
                { role: "user", content: [{ type: "text", text: "STALE PRE-COMPACT REQUEST".repeat(100_000) }] },
              ],
              tools: [{ name: "read", description: "tool definition".repeat(500), inputSchema: { type: "object" } }],
              availableTools: [],
            },
          })
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("~17%") && frame.includes("Conversationcompacted"))
      expect(frontScreen(harness)).not.toMatch(/unknown|38%|~0%/)
      await waitFor(() => requests.includes(`/api/session/${current.id}/context`))
      reconnect?.()
      await Bun.sleep(200)
      expect(requests.filter((path) => path === `/api/session/${current.id}/context`)).toHaveLength(1)
      expect(requests).not.toContain(`/api/session/${child.id}/context`)
      expect(requests).not.toContain(`/api/session/${child.id}/context/request`)
      if (race) {
        emit({
          payload: {
            type: "session.next.step.ended",
            properties: {
              timestamp: 5,
              sessionID: current.id,
              assistantMessageID: "after-resume",
              finish: "stop",
              cost: 0,
              tokens: { input: 25_600, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
            },
          },
        })
        await waitForFrame(harness, (frame) => frame.includes("20%") && !frame.includes("~17%"))
      }
      pending.resolve(Response.json({ data: retained }))
      if (race) {
        await Bun.sleep(250)
        expect(frontScreen(harness)).toContain("20%")
        expect(frontScreen(harness)).not.toContain("~20%")
        expect(harness.appState()?.contextEstimates?.[current.id]).toBeUndefined()
      } else {
        await waitFor(() => (harness.appState()?.contextEstimates?.[current.id]?.tokens ?? 0) > 30_000)
        expect(harness.appState()?.contextEstimates?.[current.id]?.tokens).toBeLessThan(100_000)
        await waitForFrame(harness, (frame) => /~\d+%/.test(frame) && !frame.includes("~17%"))
        reconnect?.()
        await Bun.sleep(200)
        expect(requests.filter((path) => path === `/api/session/${current.id}/context`)).toHaveLength(1)
      }
    } finally {
      pending.resolve(Response.json({ data: retained }))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test.each(["context", "context/request", "tools"])(
  "old context estimate retries a failed %s read only after reconnect",
  async (failedRoute) => {
    const current = session("resume-context-retry", "Context estimate retry")
    const child = { ...session("resume-context-retry-child", "Other child"), parentID: current.id }
    const compacted: SessionMessage = {
      type: "compaction",
      id: "retry-old-compact",
      reason: "manual",
      summary: "s".repeat(10_370),
      time: { created: 3 },
      recent: JSON.stringify({
        type: "session-memory-recent-v1",
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "r".repeat(75_716) }],
          },
        ],
      }),
    }
    const reads = { context: 0, "context/request": 0, tools: 0 }
    let reconnect: (() => void) | undefined
    let emit: (event: GlobalEvent) => void = () => {}
    const fallback = agentsFetch()
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      events: {
        subscribe: async (handler, onReconnect) => {
          emit = handler
          reconnect = onReconnect
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current, child])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${child.id}` && value.method === "GET") return Response.json(child)
        if (pathname === `/api/session/${current.id}/message`) return Response.json({ data: [compacted], cursor: {} })
        const route =
          pathname === `/api/session/${current.id}/context`
            ? "context"
            : pathname === `/api/session/${current.id}/context/request`
              ? "context/request"
              : pathname === "/experimental/tool"
                ? "tools"
                : undefined
        if (route) {
          reads[route]++
          if (route === failedRoute && reads[route] === 1) throw new Error("Temporary daemon disconnect")
          if (route === "tools")
            return Response.json([
              {
                id: "read",
                description: "tool-schema ".repeat(12_000),
                parameters: { type: "object" },
              },
            ])
          if (route === "context")
            return Response.json({
              data: [
                compacted,
                {
                  type: "synthetic",
                  id: "restored-after-reconnect",
                  sessionID: current.id,
                  time: { created: 4 },
                  text: "restored attachment".repeat(1600),
                  metadata: { modelVisible: true },
                },
              ],
            })
          if (failedRoute === "tools") return Response.json({ data: null })
          return Response.json({
            data: {
              model: { providerID: "test", modelID: "model", context: 128_000, output: 8000 },
              system: ["system instructions".repeat(1000)],
              messages: [],
              tools: [{ name: "read", description: "tool definition".repeat(500), inputSchema: { type: "object" } }],
              availableTools: [],
            },
          })
        }
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("~17%"))
      await waitFor(() => reads.context === 1 && reads["context/request"] === 1)
      await Bun.sleep(150)
      expect(harness.appState()?.contextEstimates?.[current.id]).toBeUndefined()
      for (let index = 0; index < 12; index++) {
        emit({ payload: { type: "todo.updated", properties: { sessionID: current.id, todos: [] } } })
        emit({
          payload: {
            type: "session.status",
            properties: {
              sessionID: child.id,
              status: { type: index % 2 ? "idle" : "busy" },
            },
          },
        })
      }
      await Bun.sleep(200)
      expect(reads).toEqual({ context: 1, "context/request": 1, tools: 1 })
      expect(frontScreen(harness)).toContain("~17%")
      reconnect?.()
      await waitFor(() => (harness.appState()?.contextEstimates?.[current.id]?.tokens ?? 0) > 35_000)
      expect(reads).toEqual({ context: 2, "context/request": 2, tools: 2 })
      if (failedRoute === "tools")
        expect(harness.appState()?.contextEstimates?.[current.id]?.tokens).toBeGreaterThan(60_000)
      await waitForFrame(harness, (frame) => /~\d+%/.test(frame) && !frame.includes("~17%"))
      expect(frontScreen(harness)).not.toContain("unknown")
      reconnect?.()
      await Bun.sleep(200)
      expect(reads).toEqual({ context: 2, "context/request": 2, tools: 2 })
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test.each([false, true])(
  "a context request rejected after reconnect consumes only that reconnect (retry fails: %s)",
  async (retryFails) => {
    const current = session("resume-late-context-failure", "Late context failure")
    const compacted: SessionMessage = {
      type: "compaction",
      id: "late-context-boundary",
      reason: "manual",
      summary: "s".repeat(10_370),
      time: { created: 3 },
      recent: JSON.stringify({
        type: "session-memory-recent-v1",
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "r".repeat(75_716) }],
          },
        ],
      }),
    }
    const pending = Promise.withResolvers<Response>()
    const fallback = agentsFetch()
    let reads = 0
    let reconnect: (() => void) | undefined
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      events: {
        subscribe: async (handler, onReconnect) => {
          emit = handler
          reconnect = onReconnect
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/api/session/${current.id}/message`) return Response.json({ data: [compacted], cursor: {} })
        if (pathname === `/api/session/${current.id}/context`) {
          reads++
          if (reads === 1) return pending.promise
          if (reads === 2 && retryFails) throw new Error("Still unavailable after reconnect")
          return Response.json({
            data: [
              compacted,
              {
                type: "synthetic",
                id: "extra-retained-context",
                sessionID: current.id,
                time: { created: 4 },
                text: "restored attachment".repeat(4000),
                metadata: { modelVisible: true },
              },
            ],
          })
        }
        if (pathname === `/api/session/${current.id}/context/request`) return Response.json({ data: null })
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("~17%"))
      await waitFor(() => reads === 1)
      reconnect?.()
      await Bun.sleep(150)
      expect(reads).toBe(1)
      pending.reject(new Error("Old HTTP request observed the disconnect late"))
      await waitFor(() => reads === 2)
      if (retryFails) {
        await Bun.sleep(100)
        for (let index = 0; index < 12; index++)
          emit({ payload: { type: "todo.updated", properties: { sessionID: current.id, todos: [] } } })
        await Bun.sleep(150)
        expect(reads).toBe(2)
        expect(harness.appState()?.contextEstimates?.[current.id]).toBeUndefined()
        expect(frontScreen(harness)).toContain("~17%")
        reconnect?.()
      }
      await waitFor(() => (harness.appState()?.contextEstimates?.[current.id]?.tokens ?? 0) > 40_000)
      expect(reads).toBe(retryFails ? 3 : 2)
      reconnect?.()
      await Bun.sleep(150)
      expect(reads).toBe(retryFails ? 3 : 2)
    } finally {
      pending.resolve(Response.json({ data: [compacted] }))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test("compact shows failures and refreshes history after a successful retry", async () => {
  const current = session("compact-feedback", "Compact feedback")
  const fallback = agentsFetch()
  let attempts = 0
  let historyReads = 0
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === `/session/${current.id}/message` && value.method === "GET") {
        historyReads++
        return Response.json([userMessage(current.id, "Preserve this task")])
      }
      if (pathname === `/api/session/${current.id}/compact` && value.method === "POST") {
        attempts++
        if (attempts === 1)
          return Response.json(
            { _tag: "ServiceUnavailableError", message: "Summary unavailable", service: "session.compact" },
            { status: 503 },
          )
        if (attempts === 2) throw new Error("Connection interrupted")
        return new Response(null, { status: 204 })
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Preservethistask"))
    const initialReads = historyReads
    for (const [index, failure] of ["Summaryunavailable", "Connectioninterrupted"].entries()) {
      for (const character of "/compact") harness.stdin.write(character)
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("Compactionfailed:") && frame.includes(failure))
      expect(attempts).toBe(index + 1)
      expect(historyReads).toBe(initialReads)
      expect(harness.appState()?.messages[current.id]?.[0]?.parts[0]).toMatchObject({ text: "Preserve this task" })
    }
    for (const character of "/compact") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => attempts === 3 && historyReads > initialReads)
    await waitForFrame(harness, (frame) => frame.includes("Preservethistask") && !frame.includes("Compactionfailed:"))
    expect(harness.appState()?.error).toBeUndefined()
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test("compact explains when there is no conversation to compact", async () => {
  const harness = renderTestApp({ fetch: agentsFetch() })
  try {
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
    for (const character of "/compact") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Nomessagestocompact"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("the rename command validates input, reports failures and persists the host session title", async () => {
  const current = session("rename-local-command", "Original session title")
  const fallback = agentsFetch()
  const updates: unknown[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "PATCH") {
        const body: unknown = await value.json()
        if (typeof body !== "object" || body === null || !("title" in body)) return Response.json(current)
        updates.push(body)
        if (updates.length === 1) throw new Error("Title update unavailable")
        return Response.json({ ...current, title: "Reviewed source" })
      }
      if (pathname === `/session/${current.id}`) return Response.json(current)
      return fallback(value)
    },
  })
  const command = (value: string) => {
    for (const character of value) harness.stdin.write(character)
    harness.stdin.write("\r")
  }
  try {
    await waitFor(() => harness.appState()?.sessionID === current.id)
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
    command("/rename")
    await waitForFrame(harness, (frame) => frame.includes("Usage:/rename<name>"))
    expect(updates).toHaveLength(0)
    command("/rename Reviewed source")
    await waitForFrame(
      harness,
      (frame) => frame.includes("Failedtorenamesession:") && frame.includes("Titleupdateunavailable"),
    )
    expect(harness.appState()?.sessions.find((item) => item.id === current.id)?.title).toBe(current.title)
    command("/rename Reviewed source")
    await waitForFrame(harness, (frame) => frame.includes("Sessionrenamedto:Reviewedsource"))
    expect(updates).toEqual([{ title: "Reviewed source" }, { title: "Reviewed source" }])
    expect(harness.appState()?.sessions.find((item) => item.id === current.id)?.title).toBe("Reviewed source")
    expect(harness.appState()?.sessionID).toBe(current.id)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test("the reload-plugins command reports failure then refreshes host commands, skills and agents after retry", async () => {
  const fallback = agentsFetch()
  const requests: string[] = []
  let attempts = 0
  const harness = renderTestApp({
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      requests.push(pathname)
      if (pathname === "/config/reload-plugins" && value.method === "POST") {
        attempts++
        if (attempts === 1) throw new Error("Plugin refresh unavailable")
        return new Response(null, { status: 204 })
      }
      if (attempts === 2 && pathname === "/agent") return Response.json([agent("plugin-reviewer", "subagent", false)])
      if (pathname === "/command")
        return Response.json(attempts === 2 ? [{ name: "plugin-check", template: "Review changes", hints: [] }] : [])
      if (pathname === "/api/skill")
        return Response.json({
          location: {},
          data:
            attempts === 2
              ? [
                  {
                    name: "plugin-skill",
                    description: "Review source",
                    location: "plugin/skill.md",
                    content: "Review source",
                  },
                ]
              : [],
        })
      return fallback(value)
    },
  })
  const command = () => {
    for (const character of "/reload-plugins") harness.stdin.write(character)
    harness.stdin.write("\r")
  }
  try {
    await waitFor(
      () =>
        Boolean(harness.appState()?.agents.length) && requests.includes("/command") && requests.includes("/api/skill"),
    )
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
    const initialAgents = harness.appState()?.agents
    command()
    await waitForFrame(
      harness,
      (frame) => frame.includes("Failedtoreloadplugins:") && frame.includes("Pluginrefreshunavailable"),
    )
    expect(attempts).toBe(1)
    expect(harness.appState()?.agents).toBe(initialAgents)
    command()
    await waitForFrame(harness, (frame) =>
      frame.includes("Reloadedconfiguredpluginsandrefreshedcommands,skills,andagents"),
    )
    expect(attempts).toBe(2)
    expect(harness.appState()?.agents.map((item) => item.name)).toEqual(["plugin-reviewer"])
    expect(harness.appState()?.commands.map((item) => item.name)).toEqual(["plugin-check"])
    expect(harness.appState()?.skills.map((item) => item.name)).toEqual(["plugin-skill"])
    const reload = requests.lastIndexOf("/config/reload-plugins")
    for (const pathname of ["/agent", "/command", "/api/skill"])
      expect(requests.lastIndexOf(pathname)).toBeGreaterThan(reload)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test("the slash picker exposes Claude canonical commands and Stodex-backed command names", async () => {
  const fallback = agentsFetch()
  const current = session("command-catalog", "Command catalog")
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) return Response.json({ data: [], cursor: {} })
      if (pathname === "/command") return Response.json([])
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return fallback(value)
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle")).catch((error) => {
      throw new Error(`${error}\noutput: ${text(harness.chunks).slice(-5000)}`)
    })
    harness.stdin.write("/")
    await waitForFrame(harness, (frame) => frame.includes("/clear"))
    for (const [query, expected] of [
      ["statusl", "/statusline"],
      ["ini", "/init"],
      ["rev", "/review"],
      ["cos", "/cost"],
      ["stat", "/stats"],
    ]) {
      for (const character of query) {
        harness.stdin.write(character)
        await Bun.sleep(20)
      }
      await waitForFrame(harness, (frame) => frame.includes(expected)).catch((error) => {
        throw new Error(`${error}\nquery: ${query}\nexpected: ${expected}`)
      })
      for (const character of query) {
        void character
        harness.stdin.write("\u007f")
        await Bun.sleep(20)
      }
    }
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test("the Claude theme command renders the upstream picker and persists syntax highlighting changes", async () => {
  const syntaxChanges: boolean[] = []
  const harness = renderTestApp({
    saveSyntaxHighlightingDisabled: (disabled) => syntaxChanges.push(disabled),
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
    for (const character of "/theme") harness.stdin.write(character)
    harness.stdin.write("\r")

    const picker = await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Theme") &&
        frame.includes("Choosethetextstylethatlooksbestwithyourterminal") &&
        frame.includes("Darkmode") &&
        frame.includes("Lightmode") &&
        frame.includes("colorblind-friendly") &&
        frame.includes("ANSIcolorsonly") &&
        frame.includes("functiongreet()") &&
        frame.includes('console.log("Hello,Stodex!")') &&
        frame.includes("Entertoselect") &&
        frame.includes("Esctocancel"),
    ).catch((error) => {
      throw new Error(`${error}\noutput:\n${text(harness.chunks).slice(-4000)}`)
    })
    expect(picker).toContain("Syntaxtheme:")

    harness.stdin.write("\u0014")
    await waitFor(() => syntaxChanges.at(-1) === true)
    await waitForFrame(harness, (frame) => frame.includes("Syntaxhighlightingdisabled"))

    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex") && !frame.includes("Choosethetextstyle"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test("the fullscreen model command uses Claude's single modal divider", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const harness = renderTestApp({ fetch: agentsFetch(), columns: 100, rows: 30 })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/model") harness.stdin.write(character)
    harness.stdin.write("\r")

    await waitForFrame(harness, (value) => value.includes("Selectmodel") && value.includes("DeepSeekV4Flash(New)"))
    const frame = frontScreen(harness)
    expect(
      frame
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^[▔─]+$/.test(line)),
    ).toEqual(["▔".repeat(100)])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 20_000)

test.each([
  { source: "Claude fallback", expected: "high", options: {}, providerOptions: {} },
  {
    source: "model metadata",
    expected: "medium",
    options: { reasoningEffort: "medium" },
    providerOptions: { body: { reasoning: { effort: "low" } } },
  },
  {
    source: "provider metadata",
    expected: "low",
    options: {},
    providerOptions: { body: { reasoning: { effort: "low" } } },
  },
])(
  "model confirmation sends the displayed effort from $source without changing global config",
  async ({ expected, options, providerOptions }) => {
    const fullscreen = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = "1"
    const writes: string[] = []
    const fallback = agentsFetch()
    const harness = renderTestApp({
      trackState: true,
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (value.method !== "GET" && pathname !== "/config/statusline") writes.push(`${value.method} ${pathname}`)
        if (pathname === "/config/providers")
          return Response.json({
            providers: [
              {
                id: "test",
                name: "Test",
                options: providerOptions,
                models: {
                  first: {
                    id: "first",
                    name: "Effort First",
                    options,
                    variants: { low: {}, medium: {}, high: {}, xhigh: {} },
                    limit: { context: 10000 },
                  },
                  second: {
                    id: "second",
                    name: "Effort Second",
                    variants: { low: {}, high: { disabled: true } },
                    limit: { context: 10000 },
                  },
                  plain: { id: "plain", name: "Plain Model", variants: {}, limit: { context: 10000 } },
                },
              },
            ],
            default: {},
          })
        return fallback(value)
      },
    })
    const command = (value: string) => {
      for (const character of value) harness.stdin.write(character)
      harness.stdin.write("\r")
    }
    try {
      await waitForFrame(harness, (frame) => frame.includes(`EffortFirst·${expected}`))
      command("/model")
      await waitForFrame(harness, (frame) =>
        frame.includes(`${expected[0]!.toUpperCase()}${expected.slice(1)}effort(default)`),
      )
      harness.stdin.write("\r")
      await waitForFrame(
        harness,
        (frame) => frame.includes(`EffortFirst·${expected}`) && !frame.includes("Selectmodel"),
      )
      expect(harness.appState()?.variant).toBe(expected)
      expect(writes).toEqual([])
      command("/effort current")
      await waitForFrame(harness, (frame) => frame.includes(`Currenteffortlevel:${expected}`))

      command("/effort")
      await waitForFrame(harness, (frame) => frame.includes("Faster") && frame.includes("Smarter"))
      const scale = frontScreen(harness).split("\n")
      const labels = scale.find((line) => line.includes("medium") && line.includes("xhigh"))!
      const arrow = scale.find((line) => line.includes("▲"))!.indexOf("▲")
      expect(arrow).toBeGreaterThanOrEqual(labels.indexOf(expected))
      expect(arrow).toBeLessThan(labels.indexOf(expected) + expected.length)
      expect(frontScreen(harness)).not.toContain("Current effort: auto")
      harness.stdin.write("\u001b")
      await waitForFrame(harness, (frame) => !frame.includes("Faster") && frame.includes(`EffortFirst·${expected}`))
      expect(harness.appState()?.variant).toBe(expected)

      command("/effort high")
      await waitForFrame(harness, (frame) => frame.includes("EffortFirst·high"))
      command("/model")
      await waitForFrame(harness, (frame) => frame.includes("Higheffort"))
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("EffortFirst·high") && !frame.includes("Selectmodel"))
      expect(harness.appState()?.variant).toBe("high")
      command("/effort auto")
      await waitForFrame(
        harness,
        (frame) =>
          frame.includes(`Effortlevelresettomodeldefault:${expected}`) && frame.includes(`EffortFirst·${expected}`),
      )
      expect(harness.appState()?.variant).toBe("default")
      command("/effort high")
      await waitForFrame(harness, (frame) => frame.includes("EffortFirst·high"))

      command("/model")
      await waitForFrame(harness, (frame) => frame.includes("Selectmodel"))
      harness.stdin.write("\u001b[B")
      await waitForFrame(harness, (frame) => frame.includes("Loweffort(default)"))
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("EffortSecond·low") && !frame.includes("Selectmodel"))
      expect(harness.appState()?.variant).toBe("low")
      expect(writes).toEqual([])

      command("/model")
      await waitForFrame(harness, (frame) => frame.includes("Selectmodel"))
      harness.stdin.write("\u001b[B")
      await waitForFrame(harness, (frame) => frame.includes("Effortnotsupported"))
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("PlainModel") && !frame.includes("Selectmodel"))
      const footer = frontScreen(harness)
        .split("\n")
        .find((line) => line.includes("Plain Model"))
      expect(footer).not.toContain("· auto")
      expect(footer).not.toContain("· high")
      command("/effort current")
      await waitForFrame(harness, (frame) => frame.includes("Effortnotsupported"))
      expect(writes).toEqual([])
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (fullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    }
  },
  30_000,
)

test("the Claude config command renders upstream Settings and preserves save and cancel semantics", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const updates: unknown[] = []
  const fallback = agentsFetch()
  const harness = renderTestApp({
    rows: 40,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/global/config" && value.method === "PATCH") {
        updates.push(await value.json())
        return Response.json({})
      }
      if (pathname === "/global/config") {
        return Response.json({
          compaction: { auto: true },
          editorMode: "normal",
          logLevel: "INFO",
          output_style: "default",
          snapshot: true,
        })
      }
      if (pathname === "/config" && value.method === "GET") return Response.json({})
      if (pathname === "/config/output-styles") {
        return Response.json([
          {
            name: "Review",
            description: "Review-focused responses",
            prompt: "Review carefully.",
            source: "project",
          },
        ])
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/config") harness.stdin.write(character)
    harness.stdin.write("\r")

    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("StatusConfigUsage") &&
        frame.includes("Searchsettings") &&
        frame.includes("Auto-compacttrue") &&
        frame.includes("Showtipstrue") &&
        frame.includes("Reducemotionfalse") &&
        frame.includes("Typetofilter") &&
        frame.includes("Enter/↓toselect") &&
        frame.includes("Esctoclear"),
      10_000,
    )

    harness.stdin.write("\r")
    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Spacetochange") &&
        frame.includes("Entertosave") &&
        frame.includes("/tosearch") &&
        frame.includes("Esctocancel"),
    )
    harness.stdin.write(" ")
    await waitFor(() => updates.length === 1)
    expect(updates).toEqual([{ compaction: { auto: false } }])
    await waitForFrame(harness, (frame) => frame.includes("Auto-compactfalse"))

    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Disabledauto-compact") && !frame.includes("Searchsettings"))

    for (const character of "/config") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Searchsettings") && frame.includes("Esctoclear"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Esctocancel") && frame.includes("Auto-compacttrue"))
    harness.stdin.write("\u001b")
    await waitForFrame(
      harness,
      (frame) => frame.includes("Configdialogdismissed") && !frame.includes("StatusConfigUsage"),
    )
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 20_000)

test("the Claude permissions command renders upstream rules from Stodex scopes", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const requested: string[] = []
  const fallback = agentsFetch()
  const harness = renderTestApp({
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      requested.push(pathname)
      if (pathname === "/config" && value.method === "GET") {
        return Response.json({ permission: { webfetch: "ask" } })
      }
      if (pathname === "/global/config") {
        return Response.json({ permission: { bash: { "git *": "allow" } } })
      }
      if (pathname === "/api/permission/saved") {
        return Response.json({
          data: [{ id: "saved-agent", projectID: "project", action: "task", resource: "general" }],
        })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/permissions") harness.stdin.write(character)
    harness.stdin.write("\r")

    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Permissions:") &&
        frame.includes("RecentlydeniedAllowAskDenyWorkspace") &&
        frame.includes("Agent(general)") &&
        frame.includes("Bash(git*)"),
      10_000,
    )
    expect(requested).toContain("/config")
    expect(requested).toContain("/global/config")
    expect(requested).toContain("/api/permission/saved")

    harness.stdin.write("\u001b")
    await waitForFrame(
      harness,
      (frame) => frame.includes("Permissionsdialogdismissed") && !frame.includes("RecentlydeniedAllowAskDenyWorkspace"),
    )
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 20_000)

test("the Claude hooks command renders upstream hooks from Stodex scopes", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const requested: string[] = []
  const hook = { matcher: "Bash", hooks: [{ type: "command", command: "git status" }] }
  const fallback = agentsFetch()
  const harness = renderTestApp({
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      requested.push(pathname)
      if (pathname === "/config" && value.method === "GET") {
        return Response.json({ hooks: { PreToolUse: [hook] } })
      }
      if (pathname === "/global/config") {
        return Response.json({ hooks: { PreToolUse: [hook] } })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/hooks") harness.stdin.write(character)
    harness.stdin.write("\r")

    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Hooks1hookconfigured") &&
        frame.includes("PreToolUse(1)") &&
        frame.includes("Thismenuisread-only"),
      10_000,
    )
    expect(requested).toContain("/config")
    expect(requested).toContain("/global/config")

    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Hooksdialogdismissed") && !frame.includes("PreToolUse(1)"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 20_000)

test("the Claude status command renders upstream Settings with Stodex runtime data", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const current = session("status-session", "Status session")
  const fallback = agentsFetch()
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    version: "9.9.9",
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) return Response.json({ data: [], cursor: {} })
      if (pathname === "/command") return Response.json([])
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      if (pathname === "/mcp/inspect") {
        return Response.json({
          alpha: { status: "connected" },
          beta: { status: "failed", error: "timeout" },
        })
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
    for (const character of "/status") harness.stdin.write(character)
    harness.stdin.write("\r")

    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("StatusConfigUsage") &&
        frame.includes("Version:9.9.9") &&
        frame.includes("Sessionname:Statussession") &&
        frame.includes("SessionID:status-session") &&
        frame.includes("cwd:D:\\techCode\\packages\\tui") &&
        frame.includes("Model:DeepSeekV4Flash(New)") &&
        frame.includes("MCPservers:1connected,1failed·/mcp") &&
        frame.includes("Esctocancel"),
      10_000,
    )

    harness.stdin.write("\u001b")
    await waitForFrame(
      harness,
      (frame) => frame.includes("Statusdialogdismissed") && !frame.includes("StatusConfigUsage"),
    )
    expect(harness.appState()?.notifications.current).toMatchObject({
      key: "immediate-status",
      text: "Status dialog dismissed",
      priority: "immediate",
    })
    await waitFor(() => harness.appState()?.notifications.current === null, 10_000)
    await waitForFrame(harness, (frame) => !frame.includes("Statusdialogdismissed"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 20_000)

test("the non-fullscreen Claude status command keeps the CCB command breadcrumb in scrollback", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "0"
  const harness = renderTestApp({ fetch: agentsFetch(), rows: 30, trackState: true })
  try {
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
    for (const character of "/status") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("StatusConfigUsage"), 10_000)

    harness.stdin.write("\u001b")
    await waitForFrame(
      harness,
      (frame) => frame.includes("❯/status") && frame.includes("Statusdialogdismissed"),
      10_000,
    )
    await waitFor(() => harness.appState()?.notifications.current === null, 10_000)
    await waitForFrame(harness, (frame) => frame.includes("❯/status") && frame.includes("Statusdialogdismissed"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 20_000)

test("the Claude config command uses the upstream model picker with Stodex persistence", async () => {
  const updates: unknown[] = []
  const fallback = agentsFetch()
  const harness = renderTestApp({
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/global/config" && value.method === "PATCH") {
        updates.push(await value.json())
        return Response.json({})
      }
      if (pathname === "/global/config") {
        return Response.json({
          editorMode: "normal",
          logLevel: "INFO",
          output_style: "default",
          snapshot: true,
        })
      }
      if (pathname === "/config" && value.method === "GET") return Response.json({})
      if (pathname === "/config/output-styles") {
        return Response.json([
          {
            name: "Review",
            description: "Review-focused responses",
            prompt: "Review carefully.",
            source: "project",
          },
        ])
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/config") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Searchsettings"))

    for (const character of "model") harness.stdin.write(character)
    await waitForFrame(harness, (frame) => frame.includes("ModelDefault(recommended)"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Spacetochange"))
    harness.stdin.write(" ")
    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Selectmodel") &&
        frame.includes("Default(recommended)") &&
        frame.includes("DeepSeekV4Flash(New)"),
    )
    harness.stdin.write("\u001b[B")
    await waitForFrame(harness, (frame) => frame.includes("❯2.DeepSeekV4Flash(New)"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Modeltest/model") && frame.includes("Entertosave"))
    await waitFor(() => updates.length === 1)
    expect(updates[0]).toEqual({ model: "test/model" })
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Setmodeltotest/model"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test("the Claude config command uses the upstream output style picker with Stodex persistence", async () => {
  const updates: unknown[] = []
  const fallback = agentsFetch()
  const harness = renderTestApp({
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/global/config" && value.method === "PATCH") {
        updates.push(await value.json())
        return Response.json({})
      }
      if (pathname === "/global/config") {
        return Response.json({
          editorMode: "normal",
          logLevel: "INFO",
          output_style: "default",
          snapshot: true,
        })
      }
      if (pathname === "/config" && value.method === "GET") return Response.json({})
      if (pathname === "/config/output-styles") {
        return Response.json([
          {
            name: "Review",
            description: "Review-focused responses",
            prompt: "Review carefully.",
            source: "project",
          },
        ])
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/config") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Searchsettings"))
    for (const character of "output") harness.stdin.write(character)
    await waitForFrame(harness, (frame) => frame.includes("Outputstyledefault"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Spacetochange"))
    harness.stdin.write("\u001b[B")
    await waitForFrame(harness, (frame) => frame.includes("❯Outputstyledefault"))
    harness.stdin.write(" ")
    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Preferredoutputstyle") && frame.includes("Review") && frame.includes("Review-focusedresponses"),
    )
    harness.stdin.write("\u001b[B")
    await waitForFrame(harness, (frame) => frame.includes("❯2.Review"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("OutputstyleReview") && frame.includes("Entertosave"))
    await waitFor(() => updates.length === 1)
    expect(updates[0]).toEqual({ output_style: "Review" })
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("SetoutputstyletoReview"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test("the Claude plan command enables plan mode, reports missing plans, displays plans, and opens the editor", async () => {
  const current = session("plan-command", "Plan command")
  const plans = await mkdtemp(join(tmpdir(), "stodex-plan-command-"))
  const planPath = join(plans, `1-${current.slug}.md`)
  const plan = "# Verified plan\n\n1. Inspect the source."
  const fallback = agentsFetch()
  let planExists = false
  const previousEditor = process.env.EDITOR
  const previousVisual = process.env.VISUAL
  process.env.EDITOR = "cmd /c exit 7"
  delete process.env.VISUAL
  getExternalEditor.cache.clear()
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackPermissionMode: true,
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const url = new URL(value.url)
      if (url.pathname === "/session") return Response.json([current])
      if (url.pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (url.pathname === `/session/${current.id}` && value.method === "PATCH") return Response.json(current)
      if (url.pathname === `/session/${current.id}/todo`) return Response.json([])
      if (url.pathname === `/api/session/${current.id}/message`) return Response.json({ data: [], cursor: {} })
      if (url.pathname === "/path")
        return Response.json({
          home: plans,
          data: plans,
          plans,
          state: join(plans, "state"),
          config: join(plans, "config"),
          worktree: "D:\\techCode",
          directory: "D:\\techCode",
        })
      if (url.pathname === "/file/content") {
        if (!planExists) return new Response("Not found", { status: 404 })
        return Response.json({ type: "text", content: plan })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    await waitFor(() => harness.appState()?.sessionID === current.id)

    for (const character of "/plan") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => harness.permissionMode() === "plan")
    await waitForFrame(harness, (frame) => frame.includes("Enabledplanmode"))

    for (const character of "/plan") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Alreadyinplanmode.Noplanwrittenyet."))

    planExists = true
    await writeFile(planPath, plan)
    for (const character of "/plan") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(
      harness,
      (frame) => frame.includes("CurrentPlan") && frame.includes("Verifiedplan") && frame.includes("Inspectthesource."),
    )

    const inkInstance = instances.get(harness.stdout as unknown as NodeJS.WriteStream)
    if (!inkInstance) throw new Error("Missing test Ink instance")
    instances.set(process.stdout, inkInstance)
    for (const character of "/plan open") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Failedtoopenplanineditor:"))
  } finally {
    instances.delete(process.stdout)
    harness.instance.unmount()
    harness.instance.cleanup()
    await rm(plans, { recursive: true, force: true })
    if (previousEditor === undefined) delete process.env.EDITOR
    else process.env.EDITOR = previousEditor
    if (previousVisual === undefined) delete process.env.VISUAL
    else process.env.VISUAL = previousVisual
    getExternalEditor.cache.clear()
  }
}, 20_000)

test("the Claude stats command renders the upstream tabs and keeps the fullscreen dismissal transient", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const today = new Date()
  today.setHours(12, 0, 0, 0)
  const now = today.getTime()
  const current = {
    ...session("stats-current", "Stats current"),
    time: { created: now - 60 * 60_000, updated: now },
  }
  const previous = {
    ...session("stats-previous", "Stats previous"),
    time: { created: now - 15 * 86_400_000, updated: now - 15 * 86_400_000 + 30 * 60_000 },
  }
  const messages = new Map([
    [
      current.id,
      [
        {
          ...userMessage(current.id, "Current stats prompt"),
          info: {
            ...userMessage(current.id, "Current stats prompt").info,
            time: { created: current.time.created },
          },
        },
        {
          ...assistantMessage(current.id, "Current stats response", 1_200, 300, 100),
          info: {
            ...assistantMessage(current.id, "Current stats response", 1_200, 300, 100).info,
            cost: 0.5,
            modelID: "claude-sonnet-4-6",
            time: { created: current.time.updated, completed: current.time.updated },
          },
        },
      ],
    ],
    [
      previous.id,
      [
        {
          ...userMessage(previous.id, "Previous stats prompt"),
          info: {
            ...userMessage(previous.id, "Previous stats prompt").info,
            time: { created: previous.time.created },
          },
        },
        {
          ...assistantMessage(previous.id, "Previous stats response", 800, 200, 50),
          info: {
            ...assistantMessage(previous.id, "Previous stats response", 800, 200, 50).info,
            cost: 0.25,
            modelID: "claude-haiku-4-5",
            time: { created: previous.time.updated, completed: previous.time.updated },
          },
        },
      ],
    ],
  ])
  const fallback = agentsFetch()
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    rows: 50,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const url = new URL(value.url)
      if (url.pathname === "/session") return Response.json([current, previous])
      if (url.pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (url.pathname === `/session/${previous.id}` && value.method === "GET") return Response.json(previous)
      if (url.pathname === "/experimental/session") return Response.json([current, previous])
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === `/session/${current.id}/todo`) return Response.json([])
      if (url.pathname.startsWith("/api/session/") && url.pathname.endsWith("/message")) {
        return Response.json({ data: [], cursor: {} })
      }
      if (url.pathname.startsWith("/session/") && url.pathname.endsWith("/message")) {
        const sessionID = url.pathname.split("/")[2]
        return Response.json(messages.get(sessionID ?? "") ?? [])
      }
      if (url.pathname === "/path") {
        return Response.json({
          home: "D:\\techCode",
          data: "D:\\techCode\\.stodex",
          plans: "D:\\techCode\\.stodex\\plans",
          state: "D:\\techCode\\.stodex",
          config: "D:\\techCode\\.stodex",
          worktree: "D:\\techCode",
          directory: "D:\\techCode",
        })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => harness.appState()?.sessionID === current.id)
    for (const character of "/stats") harness.stdin.write(character)
    harness.stdin.write("\r")

    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("OverviewModels") &&
        frame.includes("Alltime·Last7days·Last30days") &&
        frame.includes("Favoritemodel:Sonnet4.6") &&
        frame.includes("Totaltokens:2.5k") &&
        frame.includes("Sessions:2") &&
        frame.includes("Activedays:2/16") &&
        frame.includes("Esctocancel·rtocycledates·ctrl+stocopy"),
      10_000,
    )

    harness.stdin.write("\t")
    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("TokensperDay") &&
        frame.includes(new Date().toLocaleDateString("en-US", { month: "short", day: "numeric" }).replace(/\s/g, "")) &&
        frame.includes("Sonnet4.6") &&
        frame.includes("claude-haiku-4-5") &&
        frame.includes("In:1.2k·Out:300"),
    )

    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Sessions:2") && !frame.includes("TokensperDay"))
    harness.stdin.write("r")
    await waitForFrame(harness, (frame) => frame.includes("Sessions:1") && frame.includes("Activedays:1/7"))

    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Statsdialogdismissed") && !frame.includes("rtocycledates"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 20_000)

test("the Claude HelpV2 UI renders general, default, and custom command tabs", async () => {
  const fallback = agentsFetch()
  const harness = renderTestApp({
    version: "9.9.9",
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      if (new URL(value.url).pathname === "/command") {
        return Response.json([
          {
            name: "project-audit",
            description: "Audit this project",
            source: "command",
            template: "Audit this project",
            hints: [],
          },
        ])
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/help") harness.stdin.write(character)
    harness.stdin.write("\r")

    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Stodexv9.9.9") &&
        frame.includes("generalcommandscustom-commands") &&
        frame.includes("Gettingstarted") &&
        frame.includes("Type/committocommitchanges") &&
        frame.includes("shift+tabtoauto-acceptedits"),
    )

    harness.stdin.write("\u001b[C")
    await waitForFrame(
      harness,
      (frame) => frame.includes("Browsedefaultcommands:") && frame.includes("/add-dir") && frame.includes("/agents"),
    )

    harness.stdin.write("\u001b[A")
    await Bun.sleep(30)
    harness.stdin.write("\u001b[C")
    const custom = await waitForFrame(
      harness,
      (frame) => frame.includes("Browsecustomcommands:") && frame.includes("/project-audit"),
    )
    expect(custom).toContain("Auditthisproject(project)")

    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex") && !frame.includes("Browsecustomcommands"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test.each([
  "HTTP 400: Model is unavailable",
  "OpenAI Responses stream ended before a completion event was received.",
  "gateway_concurrency_limit: Concurrency limit exceeded for user, please retry later",
])("V2 provider failures refresh the transcript and render the API error: %s", async (message) => {
  const current = session("provider-error", "Provider error")
  const fallback = agentsFetch()
  let subscribed = false
  let messageLoads = 0
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    events: {
      subscribe: async (handler) => {
        subscribed = true
        emit = handler
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) {
        messageLoads++
        return Response.json({
          data:
            messageLoads === 1
              ? []
              : [
                  {
                    id: "msg_provider_error",
                    type: "assistant",
                    agent: "general",
                    model: { providerID: "test", id: "model" },
                    content: [],
                    finish: "error",
                    error: { type: "unknown", message },
                    time: { created: Date.now(), completed: Date.now() },
                  },
                ],
          cursor: {},
        })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => subscribed && messageLoads === 1)
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "evt_provider_error",
        type: "session.next.step.failed",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          assistantMessageID: "msg_provider_error",
          error: { type: "unknown", message },
        },
      },
    })
    await waitFor(() => messageLoads >= 2)
    await waitFor(() => frontScreen(harness).includes(message))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each([false, true])(
  "model picker switches back to the original model without session update events (reasoning: %s)",
  async (reasoning) => {
    const current = {
      ...session("model-roundtrip", "Model roundtrip"),
      model: { providerID: "test", id: "first", ...(reasoning ? { variant: "high" } : {}) },
    }
    const fallback = agentsFetch()
    const sent: string[] = []
    let selected = "first"
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${current.id}/message`)
          return Response.json([userMessage(current.id, "Model roundtrip")])
        if (pathname === "/config/providers")
          return Response.json({
            providers: [
              {
                id: "test",
                name: "Test",
                models: {
                  first: {
                    id: "first",
                    name: "First Model",
                    variants: reasoning ? { high: {} } : {},
                    limit: { context: 100000 },
                  },
                  second: {
                    id: "second",
                    name: "Second Model",
                    variants: reasoning ? { high: {} } : {},
                    limit: { context: 100000 },
                  },
                },
              },
            ],
            default: {},
          })
        if (pathname === `/api/session/${current.id}/model`) {
          selected = (await value.json()).model.id
          return new Response(null, { status: 204 })
        }
        if (pathname === `/api/session/${current.id}/prompt`) {
          expect((await value.clone().json()).prompt.execution).toMatchObject({ interactive: true })
          sent.push(selected)
          return new Response(null, { status: 204 })
        }
        return fallback(value)
      },
    })
    const command = (value: string) => {
      for (const character of value) harness.stdin.write(character)
      harness.stdin.write("\r")
    }
    try {
      await waitForFrame(harness, (frame) => frame.includes("Modelroundtrip"))
      command("/model")
      await waitForFrame(harness, (frame) => frame.includes("Selectmodel"))
      harness.stdin.write("\u001b[B")
      await Bun.sleep(100)
      harness.stdin.write("\r")
      await waitFor(() => harness.appState()?.modelID === "test/second")
      command("First request")
      await waitFor(() => sent.length === 1)
      command("/model")
      await waitForFrame(harness, (frame) => frame.includes("Selectmodel"))
      harness.stdin.write("\u001b[A")
      await Bun.sleep(100)
      harness.stdin.write("\r")
      await waitFor(() => harness.appState()?.modelID === "test/first")
      command("Second request")
      await waitFor(() => sent.length === 2)
      expect(sent).toEqual(["second", "first"])
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  20_000,
)

test.each([false, true])(
  "compact synchronizes the selected model before execution (switch failure: %s)",
  async (fail) => {
    const current = { ...session("compact-model", "Compact model"), model: { providerID: "test", id: "old" } }
    const fallback = agentsFetch()
    const calls: string[] = []
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${current.id}/message`)
          return Response.json([userMessage(current.id, "Keep the requirements")])
        if (pathname === "/config/providers")
          return Response.json({
            providers: [
              {
                id: "test",
                name: "Test",
                models: {
                  old: { id: "old", name: "Old Model", variants: {}, limit: { context: 100000, output: 8192 } },
                  next: { id: "next", name: "Next Model", variants: {}, limit: { context: 500000, output: 500000 } },
                },
              },
            ],
            default: {},
          })
        if (pathname === `/api/session/${current.id}/model`) {
          expect(await value.json()).toEqual({ model: { providerID: "test", id: "next" } })
          calls.push("model")
          return fail
            ? Response.json({ message: "Model unavailable" }, { status: 503 })
            : new Response(null, { status: 204 })
        }
        if (pathname === `/api/session/${current.id}/compact`) {
          calls.push("compact")
          return new Response(null, { status: 204 })
        }
        return fallback(value)
      },
    })
    const command = (value: string) => {
      for (const character of value) harness.stdin.write(character)
      harness.stdin.write("\r")
    }
    try {
      await waitForFrame(harness, (frame) => frame.includes("Keeptherequirements"))
      command("/model")
      await waitForFrame(harness, (frame) => frame.includes("Selectmodel"))
      harness.stdin.write("\u001b[B")
      await Bun.sleep(100)
      harness.stdin.write("\r")
      await waitFor(() => harness.appState()?.modelID === "test/next")
      command("/compact")
      if (fail) await waitForFrame(harness, (frame) => frame.includes("Compactionfailed:"))
      if (!fail) await waitFor(() => calls.includes("compact"))
      expect(calls).toEqual(fail ? ["model"] : ["model", "compact"])
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test("durable V2 replies are restored across tool and plain-text turns when assistant events are missed", async () => {
  const current = {
    ...session("missed-reply-events", "Missed reply events"),
    agent: "general",
    model: { providerID: "test", id: "model" },
  }
  const fallback = agentsFetch()
  const now = Date.now()
  const admittedIDs: string[] = []
  let messageLoads = 0
  let statusLoadsAfterAdmission = 0
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: { subscribe: async () => () => {} },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") {
        if (admittedIDs.length === 0) return Response.json({})
        statusLoadsAfterAdmission++
        if (statusLoadsAfterAdmission === 2) return Response.json({ [current.id]: { type: "busy" } })
        return Response.json({})
      }
      if (pathname === `/session/${current.id}` && value.method === "PATCH") return Response.json(current)
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/prompt` && value.method === "POST") {
        const body = (await value.clone().json()) as {
          id: string
          prompt: { text: string }
          delivery: "steer" | "queue"
        }
        admittedIDs.push(body.id)
        return Response.json({
          data: {
            admittedSeq: 1,
            id: body.id,
            sessionID: current.id,
            prompt: body.prompt,
            delivery: body.delivery,
            timeCreated: now,
          },
        })
      }
      if (pathname === `/api/session/${current.id}/message`) {
        messageLoads++
        return Response.json({
          data:
            admittedIDs.length > 0
              ? [
                  { id: admittedIDs[0], type: "user", text: "MISSED_EVENT_PROMPT", time: { created: now } },
                  ...(statusLoadsAfterAdmission >= 3
                    ? [
                        {
                          id: "msg_missed_event_synthetic",
                          type: "synthetic",
                          sessionID: current.id,
                          text: "tool activity completed",
                          time: { created: now + 1 },
                        },
                        {
                          id: "msg_missed_event_tool_call",
                          type: "assistant",
                          agent: "general",
                          model: { providerID: "test", id: "model" },
                          content: [],
                          finish: "tool-calls",
                          cost: 0,
                          tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
                          time: { created: now + 2, completed: now + 3 },
                        },
                      ]
                    : []),
                  ...(statusLoadsAfterAdmission >= 4
                    ? [
                        {
                          id: "msg_missed_event_reply",
                          type: "assistant",
                          agent: "general",
                          model: { providerID: "test", id: "model" },
                          content: [{ type: "text", id: "text_missed_event_reply", text: "MISSED_EVENT_REPLY" }],
                          finish: "stop",
                          cost: 0,
                          tokens: { input: 10, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
                          time: { created: now + 4, completed: now + 5 },
                        },
                      ]
                    : []),
                  ...(admittedIDs.length >= 2
                    ? [
                        {
                          id: admittedIDs[1],
                          type: "user",
                          text: "MISSED_EVENT_PLAIN_PROMPT",
                          time: { created: now + 6 },
                        },
                        {
                          id: "msg_missed_event_plain_reply",
                          type: "assistant",
                          agent: "general",
                          model: { providerID: "test", id: "model" },
                          content: [
                            {
                              type: "text",
                              id: "text_missed_event_plain_reply",
                              text: "MISSED_EVENT_PLAIN_REPLY",
                            },
                          ],
                          finish: "stop",
                          cost: 0,
                          tokens: { input: 10, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
                          time: { created: now + 7, completed: now + 8 },
                        },
                      ]
                    : []),
                ]
              : [],
          cursor: {},
        })
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("DeepSeekV4Flash(New)"))
    for (const character of "MISSED_EVENT_PROMPT") harness.stdin.write(character)
    harness.stdin.write("\r")

    await waitFor(
      () => statusLoadsAfterAdmission >= 4 && messageLoads >= 4 && frontScreen(harness).includes("MISSED_EVENT_REPLY"),
      6_000,
    )
    expect(
      harness.appState()?.messages[current.id]?.find((message) => message.info.id === "msg_missed_event_tool_call")
        ?.info.finish,
    ).toBe("tool-calls")
    expect(
      harness
        .appState()
        ?.messages[current.id]?.find((message) => message.info.id === "msg_missed_event_reply")
        ?.parts.some((part) => part.type === "text" && part.text === "MISSED_EVENT_REPLY"),
    ).toBe(true)
    expect(harness.appState()?.pendingInputs[current.id]).toBeUndefined()

    for (const character of "MISSED_EVENT_PLAIN_PROMPT") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => admittedIDs.length === 2)
    await waitForFrame(harness, (frame) => frame.includes("MISSED_EVENT_PLAIN_REPLY"))
    expect(
      harness
        .appState()
        ?.messages[current.id]?.find((message) => message.info.id === "msg_missed_event_plain_reply")
        ?.parts.some((part) => part.type === "text" && part.text === "MISSED_EVENT_PLAIN_REPLY"),
    ).toBe(true)
    expect(harness.appState()?.pendingInputs[current.id]).toBeUndefined()
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 10_000)

test("an idle V2 session supersedes a stuck tool-boundary history refresh", async () => {
  const current = {
    ...session("stuck-tool-history", "Stuck tool history"),
    agent: "general",
    model: { providerID: "test", id: "model" },
  }
  const fallback = agentsFetch()
  const now = Date.now()
  let firstAdmittedID: string | undefined
  let followupAdmittedID: string | undefined
  let finalized = false
  let followupFinalized = false
  let messageLoads = 0
  let resolveStaleLoad: (() => void) | undefined
  let recoveryReleased = false
  const recoveryResolvers: Array<() => void> = []
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") {
        if (!firstAdmittedID) return Response.json({})
        return Response.json({
          [current.id]: {
            type: finalized && (!followupAdmittedID || followupFinalized) ? "idle" : "busy",
          },
        })
      }
      if (pathname === `/session/${current.id}` && value.method === "PATCH") return Response.json(current)
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/prompt` && value.method === "POST") {
        const body = (await value.clone().json()) as {
          id: string
          prompt: { text: string }
          delivery: "steer" | "queue"
        }
        if (firstAdmittedID) followupAdmittedID = body.id
        else firstAdmittedID = body.id
        return Response.json({
          data: {
            admittedSeq: 1,
            id: body.id,
            sessionID: current.id,
            prompt: body.prompt,
            delivery: body.delivery,
            timeCreated: now,
          },
        })
      }
      if (pathname === `/api/session/${current.id}/message`) {
        messageLoads++
        if (messageLoads === 2) {
          return new Promise<Response>((resolve) => {
            resolveStaleLoad = () => resolve(Response.json({ data: [], cursor: {} }))
          })
        }
        if (messageLoads === 4) return new Promise<Response>(() => {})
        const response = {
          data:
            messageLoads >= 3 && firstAdmittedID
              ? [
                  { id: firstAdmittedID, type: "user", text: "STUCK_TOOL_PROMPT", time: { created: now } },
                  {
                    id: "msg_stuck_tool_call",
                    type: "assistant",
                    agent: "general",
                    model: { providerID: "test", id: "model" },
                    content: [],
                    finish: "tool-calls",
                    cost: 0,
                    tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
                    time: { created: now + 1, completed: now + 2 },
                  },
                  {
                    id: "msg_stuck_nested_memory",
                    type: "synthetic",
                    sessionID: current.id,
                    text: "",
                    metadata: {
                      modelVisible: false,
                      nestedMemory: { processedTriggerIDs: ["call_one", "call_two"] },
                    },
                    time: { created: now + 3 },
                  },
                  {
                    id: "msg_stuck_tool_reply",
                    type: "assistant",
                    agent: "general",
                    model: { providerID: "test", id: "model" },
                    content: [{ type: "text", id: "text_stuck_tool_reply", text: "STUCK_TOOL_REPLY" }],
                    finish: "stop",
                    cost: 0,
                    tokens: { input: 10, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
                    time: { created: now + 4, completed: now + 5 },
                  },
                  ...(followupAdmittedID
                    ? [
                        {
                          id: followupAdmittedID,
                          type: "user",
                          text: "AFTER_TOOL_PROMPT",
                          time: { created: now + 6 },
                        },
                        ...(followupFinalized
                          ? [
                              {
                                id: "msg_after_tool_reply",
                                type: "assistant",
                                agent: "general",
                                model: { providerID: "test", id: "model" },
                                content: [{ type: "text", id: "text_after_tool_reply", text: "AFTER_TOOL_REPLY" }],
                                finish: "stop",
                                cost: 0,
                                tokens: { input: 10, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
                                time: { created: now + 7, completed: now + 8 },
                              },
                            ]
                          : []),
                      ]
                    : []),
                ]
              : [],
          cursor: {},
        }
        if (messageLoads >= 3 && !recoveryReleased) {
          return new Promise<Response>((resolve) => {
            recoveryResolvers.push(() => resolve(Response.json(response)))
          })
        }
        return Response.json(response)
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return fallback(value)
    },
  })
  try {
    await waitFor(() => subscribed && messageLoads === 1)
    for (const character of "STUCK_TOOL_PROMPT") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => firstAdmittedID !== undefined)

    emit({
      directory: "D:\\techCode",
      payload: {
        id: "evt_stuck_tool_step",
        type: "session.next.step.ended",
        properties: {
          timestamp: now + 2,
          sessionID: current.id,
          assistantMessageID: "msg_stuck_tool_call",
          finish: "tool-calls",
          cost: 0,
          tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "evt_stuck_nested_memory",
        type: "session.next.synthetic",
        properties: {
          timestamp: now + 3,
          sessionID: current.id,
          messageID: "msg_stuck_nested_memory",
          text: "",
          metadata: {
            modelVisible: false,
            nestedMemory: { processedTriggerIDs: ["call_one", "call_two"] },
          },
        },
      },
    })
    await waitFor(() => messageLoads === 2)
    finalized = true

    await waitFor(() => messageLoads === 3)
    for (let index = 0; index < 3; index++) {
      emit({
        directory: "D:\\techCode",
        payload: {
          type: "session.status",
          properties: { sessionID: current.id, status: { type: "idle" } },
        },
      })
    }
    await Bun.sleep(150)
    expect(messageLoads).toBe(3)
    recoveryReleased = true
    recoveryResolvers.forEach((resolve) => resolve())

    await waitFor(() => messageLoads >= 3 && frontScreen(harness).includes("STUCK_TOOL_REPLY"), 6_000)
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "session.next.synthetic",
        properties: {
          timestamp: now + 6,
          sessionID: current.id,
          messageID: "msg_stuck_followup_boundary",
          text: "",
          metadata: { modelVisible: false },
        },
      },
    })
    await waitFor(() => messageLoads === 4)

    for (const character of "AFTER_TOOL_PROMPT") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => followupAdmittedID !== undefined)
    followupFinalized = true
    await waitFor(() => frontScreen(harness).includes("AFTER_TOOL_REPLY"), 6_000)
    resolveStaleLoad?.()
    await Bun.sleep(150)
    expect(frontScreen(harness)).toContain("AFTER_TOOL_REPLY")
    expect(harness.appState()?.pendingInputs[current.id]).toBeUndefined()
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("idle reconciliation replaces a stalled same-prompt recovery after tool events are missed", async () => {
  const current = {
    ...session("stalled-final-recovery", "Stalled final recovery"),
    agent: "general",
    model: { providerID: "test", id: "model" },
  }
  const fallback = agentsFetch()
  const now = Date.now()
  let admittedID: string | undefined
  let finalized = false
  let messageLoads = 0
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") {
        if (!admittedID) return Response.json({})
        return Response.json({ [current.id]: { type: finalized ? "idle" : "busy" } })
      }
      if (pathname === `/session/${current.id}` && value.method === "PATCH") return Response.json(current)
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/prompt` && value.method === "POST") {
        const body = (await value.clone().json()) as {
          id: string
          prompt: { text: string }
          delivery: "steer" | "queue"
        }
        admittedID = body.id
        return Response.json({
          data: {
            admittedSeq: 1,
            id: body.id,
            sessionID: current.id,
            prompt: body.prompt,
            delivery: body.delivery,
            timeCreated: now,
          },
        })
      }
      if (pathname === `/api/session/${current.id}/message`) {
        messageLoads++
        if (messageLoads === 1) return Response.json({ data: [], cursor: {} })
        if (messageLoads <= 3) return new Promise<Response>(() => {})
        return Response.json({
          data: admittedID
            ? [
                { id: admittedID, type: "user", text: "STALL_FINAL_PROMPT", time: { created: now } },
                {
                  id: "msg_stalled_tool_call",
                  type: "assistant",
                  agent: "general",
                  model: { providerID: "test", id: "model" },
                  content: [],
                  finish: "tool-calls",
                  cost: 0,
                  tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
                  time: { created: now + 1, completed: now + 2 },
                },
                {
                  id: "msg_stalled_final_reply",
                  type: "assistant",
                  agent: "general",
                  model: { providerID: "test", id: "model" },
                  content: [{ type: "text", id: "text_stalled_final_reply", text: "STALL_FINAL_REPLY" }],
                  finish: "stop",
                  cost: 0,
                  tokens: { input: 10, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
                  time: { created: now + 3, completed: now + 4 },
                },
              ]
            : [],
          cursor: {},
        })
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return fallback(value)
    },
  })
  try {
    await waitFor(() => subscribed && messageLoads === 1)
    for (const character of "STALL_FINAL_PROMPT") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => admittedID !== undefined)

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "session.next.step.ended",
        properties: {
          timestamp: now + 2,
          sessionID: current.id,
          assistantMessageID: "msg_stalled_tool_call",
          finish: "tool-calls",
          cost: 0,
          tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    })
    await waitFor(() => messageLoads === 2)
    finalized = true
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "session.status",
        properties: { sessionID: current.id, status: { type: "idle" } },
      },
    })

    await waitFor(() => messageLoads === 3)
    await waitFor(() => messageLoads >= 4 && frontScreen(harness).includes("STALL_FINAL_REPLY"), 4_000)
    expect(harness.appState()?.pendingInputs[current.id]).toBeUndefined()
    await Bun.sleep(1_250)
    expect(messageLoads).toBe(4)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 8_000)

test("an admitted V2 prompt keeps the Claude spinner through transient idle snapshots", async () => {
  const current = {
    ...session("pending-prompt-spinner", "Pending prompt spinner"),
    agent: "general",
    model: { providerID: "test", id: "model" },
  }
  const fallback = agentsFetch()
  let statusLoads = 0
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: { subscribe: async () => () => {} },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") {
        statusLoads++
        return Response.json({ [current.id]: { type: "idle" } })
      }
      if (pathname === `/session/${current.id}` && value.method === "PATCH") return Response.json(current)
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) return Response.json({ data: [], cursor: {} })
      if (pathname === `/api/session/${current.id}/prompt` && value.method === "POST") {
        const body = (await value.clone().json()) as {
          id: string
          prompt: { text: string }
          delivery: "steer" | "queue"
        }
        return Response.json({
          data: {
            admittedSeq: 1,
            id: body.id,
            sessionID: current.id,
            prompt: body.prompt,
            delivery: body.delivery,
            timeCreated: Date.now(),
          },
        })
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("DeepSeekV4Flash(New)"))
    const statusLoadsBeforePrompt = statusLoads
    for (const character of "KEEP_SPINNER_VISIBLE") harness.stdin.write(character)
    harness.stdin.write("\r")

    await waitForFrame(harness, (frame) => frame.includes("esctointerrupt"))
    await waitFor(() => statusLoads >= statusLoadsBeforePrompt + 2)
    expect(harness.appState()?.pendingInputs[current.id]).toHaveLength(1)
    for (let waited = 0; waited < 500; waited += 50) {
      expect(frontScreen(harness).replace(/\s/g, "")).toContain("esctointerrupt")
      await Bun.sleep(50)
    }
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("trusted Agent progress appears after Prompted while the parent is still thinking", async () => {
  const current = session("ordinary-progress-live", "Ordinary progress live")
  const fallback = agentsFetch()
  const metadata = {
    ordinaryTaskProgress: true,
    origin: {
      kind: "agent-message",
      taskID: "task_backend",
      sessionID: "ses_backend",
      assistantMessageID: "msg_backend",
      toolCallID: "call_progress",
    },
  }
  const progress = {
    type: "user" as const,
    id: "msg_agent_progress_live",
    time: { created: 2 },
    metadata,
    text: `<agent-message>\n${JSON.stringify({ from: { agentId: "ses_backend", taskID: "task_backend", name: "backend" }, summary: "Backend ready", message: "Backend implementation is complete" })}\n</agent-message>`,
  }
  let messages: SessionMessage[] = [
    { type: "user", id: "user-progress-live", text: "Build the platform", time: { created: 1 } },
  ]
  let loads = 0
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    trackActions: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({ [current.id]: { type: "busy" } })
      if (pathname === `/api/session/${current.id}/message`) {
        loads++
        return Response.json({ data: messages, cursor: {} })
      }
      return fallback(value)
    },
  })
  const publish = (type: string, properties: Record<string, unknown>) =>
    emit({
      payload: {
        type,
        properties: { timestamp: Date.now(), sessionID: current.id, ...properties },
      },
    } as GlobalEvent)
  try {
    await waitFor(() => harness.appState()?.loading === false && loads === 1)
    publish("session.next.step.started", {
      assistantMessageID: "parent-thinking",
      agent: "general",
      model: { providerID: "test", id: "model" },
    })
    publish("session.next.reasoning.started", {
      assistantMessageID: "parent-thinking",
      reasoningID: "parent-reasoning",
    })
    publish("session.next.reasoning.delta", {
      assistantMessageID: "parent-thinking",
      reasoningID: "parent-reasoning",
      delta: "Reviewing the platform",
    })
    messages = [...messages, progress]
    publish("session.next.prompted", {
      messageID: progress.id,
      prompt: { text: progress.text },
      delivery: "steer",
      metadata,
    })
    await waitFor(() => frontScreen(harness).includes("Backend ready")).catch((error) => {
      throw new Error(`${error}\n${frontScreen(harness)}`)
    })
    expect(frontScreen(harness)).toContain(`@backend${figures.pointer}`)
    expect(frontScreen(harness)).not.toMatch(/task_backend|ses_backend|agent-message/)
    expect(harness.appState()?.liveActivity[current.id]?.mode).toBe("thinking")
    expect(loads).toBe(2)
    for (let index = 0; index < 50; index++)
      publish("session.next.reasoning.delta", {
        assistantMessageID: "parent-thinking",
        reasoningID: "parent-reasoning",
        delta: " continuing",
      })
    await Bun.sleep(100)
    expect(loads).toBe(2)
    await harness.appActions()!.loadSession(current.id, true)
    expect(harness.appState()?.messages[current.id]?.filter((message) => message.info.id === progress.id)).toHaveLength(
      1,
    )
    expect(frontScreen(harness).match(/@backend/g)).toHaveLength(1)
    const typed = {
      ...progress,
      id: "user-typed-envelope",
      metadata: undefined,
      time: { created: 3 },
      text: progress.text.replace('"backend"', '"pretender"'),
    }
    messages = [...messages, typed]
    const before = loads
    publish("session.next.prompted", { messageID: typed.id, prompt: { text: typed.text }, delivery: "steer" })
    await Bun.sleep(100)
    expect(loads).toBe(before)
    await harness.appActions()!.loadSession(current.id, true)
    await waitFor(() => frontScreen(harness).includes("pretender"))
    expect(frontScreen(harness)).not.toContain(`@pretender${figures.pointer}`)
    expect(harness.appState()?.liveActivity[current.id]?.mode).toBe("thinking")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("V2 text deltas stay in Claude live activity without reloading history", async () => {
  const current = session("v2-text", "V2 text")
  const fallback = agentsFetch()
  let subscribed = false
  let messageLoads = 0
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/api/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) {
        messageLoads++
        return Response.json({
          data:
            messageLoads === 1
              ? []
              : [
                  {
                    id: "message-v2-text",
                    type: "assistant",
                    agent: "general",
                    model: { providerID: "test", id: "model" },
                    content: [{ type: "text", id: "text-v2", text: "V2 assistant response" }],
                    time: { created: Date.now(), completed: Date.now() },
                  },
                ],
          cursor: {},
        })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => subscribed && messageLoads === 1)
    emit({
      payload: {
        id: "event-v2-text",
        type: "session.next.text.delta",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          assistantMessageID: "message-v2-text",
          textID: "text-v2",
          delta: "V2 assistant response",
        },
      },
    })
    await waitFor(() => harness.appState()?.liveActivity[current.id]?.fragmentLengths.get("text:text-v2") === 21)
    expect(harness.appState()?.messages[current.id]?.some((message) => message.info.id === "message-v2-text")).toBe(
      false,
    )
    await Bun.sleep(200)
    expect(messageLoads).toBe(1)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("concurrent V2 text deltas stay live-only instead of reloading message history", async () => {
  const current = session("v2-delta-coalesce", "V2 delta coalesce")
  const fallback = agentsFetch()
  let subscribed = false
  let messageLoads = 0
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) {
        messageLoads++
        return Response.json({ data: [], cursor: {} })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => subscribed && messageLoads === 1)
    for (let index = 0; index < 50; index++) {
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `event-v2-delta-${index}`,
          type: "session.next.text.delta",
          properties: {
            timestamp: Date.now(),
            sessionID: current.id,
            assistantMessageID: "message-v2-delta",
            textID: "text-v2-delta",
            delta: "x",
          },
        },
      })
    }
    await waitFor(() => harness.appState()?.liveActivity[current.id]?.fragmentLengths.get("text:text-v2-delta") === 50)
    expect(harness.appState()?.messages[current.id]?.some((message) => message.info.id === "message-v2-delta")).toBe(
      false,
    )
    await Bun.sleep(200)
    expect(messageLoads).toBe(1)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("a new session accepts input after its first plain reply without loading syntax highlighting", async () => {
  const current = session("first-plain-reply", "First reply")
  const fallback = agentsFetch()
  const prompts: { id: string; prompt: { text: string } }[] = []
  const recap = Promise.withResolvers<Response>()
  let created = false
  let recapRequested = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session" && value.method === "POST") {
        created = true
        return Response.json(current)
      }
      if (pathname === "/session") return Response.json(created ? [current] : [])
      if (pathname === "/global/config") return Response.json({ showRecaps: true, showTurnDuration: true })
      if (pathname === `/api/session/${current.id}/prompt`) {
        prompts.push(await value.json())
        return new Response(null, { status: 204 })
      }
      if (pathname.endsWith("/btw")) {
        recapRequested = true
        return recap.promise
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => harness.appState()?.loading === false)
    const loadedHighlighters = Object.keys(require.cache).filter((file) =>
      /[\\/]node_modules[\\/](cli-highlight|highlight\.js)[\\/]/.test(file),
    )
    for (const character of "hello") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => prompts.length === 1)
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "first-prompted",
        type: "session.next.prompted",
        properties: { timestamp: Date.now(), sessionID: current.id, messageID: prompts[0]!.id, text: "hello" },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "first-step",
        type: "session.next.step.started",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          assistantMessageID: "first-assistant",
          agent: "general",
          model: { providerID: "test", id: "model" },
        },
      },
    })
    await waitFor(() => harness.appState()?.liveActivity[current.id]?.mode === "requesting")
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "first-text",
        type: "session.next.text.ended",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          assistantMessageID: "first-assistant",
          textID: "greeting",
          text: "你好！有什么需要我帮你处理的吗？",
        },
      },
    })
    const completed = performance.now()
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "first-ended",
        type: "session.next.step.ended",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          assistantMessageID: "first-assistant",
          finish: "stop",
          cost: 0,
          tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } } },
    })
    harness.stdin.write("NEXT_INPUT")
    await waitForFrame(
      harness,
      (frame) => frame.includes("NEXT_INPUT") && frame.includes("你好！有什么需要我帮你处理的吗？"),
    )
    const inputLatency = performance.now() - completed
    await waitFor(() => recapRequested)
    await waitForFrame(harness, (frame) => frame.includes("Workedfor"))
    recap.resolve(Response.json("Ready for your next task."))
    await waitForFrame(harness, (frame) => frame.includes("recap:Readyforyournexttask."))
    // The parent starts this case in a fresh process: a warmed module cache
    // would hide the synchronous language-registry initialization regression.
    if (process.env.STODEX_TEST_COLD_REPLY === "1") {
      expect(loadedHighlighters.some((file) => file.includes("cli-highlight"))).toBe(false)
      expect(
        Object.keys(require.cache).filter((file) =>
          /[\\/]node_modules[\\/](cli-highlight|highlight\.js)[\\/]/.test(file),
        ),
      ).toEqual(loadedHighlighters)
      console.log(`FIRST_REPLY_OK input=${Math.round(inputLatency)}ms`)
    }
    harness.stdin.write("\r")
    await waitFor(() => prompts.length === 2)
    expect(prompts[1]!.prompt.text).toBe("NEXT_INPUT")
  } finally {
    recap.resolve(Response.json(""))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("V2 step completion finalizes text after an empty projection at text start", async () => {
  const current = session("v2-text-completion", "V2 text completion")
  const userMessageID = "message-v2-user"
  const fallback = agentsFetch()
  let subscribed = false
  let messageLoads = 0
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/api/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) {
        messageLoads++
        return Response.json({
          data:
            messageLoads === 1
              ? []
              : [
                  {
                    id: userMessageID,
                    type: "user",
                    text: "helo",
                    time: { created: Date.now() - 1 },
                  },
                  {
                    id: "message-v2-text-completion",
                    type: "assistant",
                    agent: "general",
                    model: { providerID: "test", id: "model" },
                    content: [
                      {
                        type: "text",
                        id: "text-v2-completion",
                        text: "你好！有什么需要我帮你处理的吗？",
                      },
                    ],
                    time: {
                      created: Date.now(),
                      completed: Date.now(),
                    },
                  },
                ],
          cursor: {},
        })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => subscribed && messageLoads === 1)
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "message.updated",
        properties: {
          info: {
            id: userMessageID,
            sessionID: current.id,
            role: "user",
            time: { created: Date.now() - 1 },
            agent: "general",
            model: { providerID: "test", modelID: "model" },
          },
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "message.part.updated",
        properties: {
          part: {
            id: "optimistic-user-part",
            sessionID: current.id,
            messageID: userMessageID,
            type: "text",
            text: "helo",
          },
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-text-started",
        type: "session.next.text.started",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          assistantMessageID: "message-v2-text-completion",
          textID: "text-v2-completion",
        },
      },
    })
    await waitFor(() => harness.appState()?.liveActivity[current.id]?.mode === "responding")
    expect(
      harness.appState()?.messages[current.id]?.some((message) => message.info.id === "message-v2-text-completion"),
    ).toBe(false)
    expect(messageLoads).toBe(1)
    expect(
      harness.appState()?.messages[current.id]?.find((message) => message.info.id === userMessageID)?.parts,
    ).toHaveLength(1)
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-text-ended",
        type: "session.next.text.ended",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          assistantMessageID: "message-v2-text-completion",
          textID: "text-v2-completion",
          text: "你好！有什么需要我帮你处理的吗？",
        },
      },
    })
    await waitFor(
      () =>
        harness
          .appState()
          ?.messages[
            current.id
          ]?.some((message) => message.info.id === "message-v2-text-completion" && message.parts.some((part) => part.type === "text" && part.text === "你好！有什么需要我帮你处理的吗？")) ===
        true,
    )
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-text-step-ended",
        type: "session.next.step.ended",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          assistantMessageID: "message-v2-text-completion",
          finish: "stop",
          cost: 0,
          tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    })
    await waitForFrame(harness, (frame) => frame.includes("你好！有什么需要我帮你处理的吗？"))
    expect(messageLoads).toBeGreaterThanOrEqual(2)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("V2 completed message survives a stale history refresh at step completion", async () => {
  const current = session("v2-stale-step-history", "V2 stale step history")
  const assistantMessageID = "message-v2-stale-step-history"
  const textID = "text-v2-stale-step-history"
  const toolPartID = "tool-v2-stale-step-history"
  const durableCompletedAt = Date.now() + 10_000
  const fallback = agentsFetch()
  let subscribed = false
  let messageLoads = 0
  let projection: "empty" | "stale" | "complete" = "empty"
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}`) return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) {
        messageLoads++
        if (projection === "empty") return Response.json({ data: [], cursor: {} })
        return Response.json({
          data: [
            {
              id: assistantMessageID,
              type: "assistant",
              agent: "general",
              model: { providerID: "test", id: "model" },
              content: [
                {
                  type: "text",
                  id: textID,
                  text: projection === "complete" ? "The completed assistant reply" : "",
                },
              ],
              time: {
                created: Date.now() - 1,
                ...(projection === "complete" ? { completed: durableCompletedAt } : {}),
              },
              ...(projection === "complete" ? { finish: "stop" } : {}),
            },
          ],
          cursor: {},
        })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => subscribed && messageLoads > 0 && harness.appState()?.loading === false)
    const initialLoads = messageLoads
    projection = "stale"
    const timestamp = Date.now()
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-stale-step-started",
        type: "session.next.step.started",
        properties: {
          timestamp,
          sessionID: current.id,
          assistantMessageID,
          agent: "general",
          model: { providerID: "test", id: "model" },
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-stale-text-started",
        type: "session.next.text.started",
        properties: { timestamp: timestamp + 1, sessionID: current.id, assistantMessageID, textID },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-stale-text-ended",
        type: "session.next.text.ended",
        properties: {
          timestamp: timestamp + 2,
          sessionID: current.id,
          assistantMessageID,
          textID,
          text: "The completed assistant reply",
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "message.part.updated",
        properties: {
          part: {
            id: toolPartID,
            sessionID: current.id,
            messageID: assistantMessageID,
            type: "tool",
            callID: "call-v2-stale-step-history",
            tool: "Read",
            state: {
              status: "completed",
              input: { file_path: "package.json" },
              output: "package contents",
              title: "package.json",
              metadata: {},
              time: { start: timestamp + 1, end: timestamp + 2 },
            },
          },
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-stale-step-ended",
        type: "session.next.step.ended",
        properties: {
          timestamp: timestamp + 3,
          sessionID: current.id,
          assistantMessageID,
          finish: "tool-calls",
          cost: 0,
          tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    })
    await waitFor(() => messageLoads > initialLoads)
    expect(messageLoads - initialLoads).toBe(1)
    // The later status reconciliation can retry while the durable projection
    // is stale. Both the initial refresh and that retry must preserve live data.
    await Bun.sleep(350)
    expect(
      harness
        .appState()
        ?.messages[current.id]?.find((message) => message.info.id === assistantMessageID)
        ?.parts.find((part) => part.type === "text")?.text,
    ).toBe("The completed assistant reply")
    expect(
      harness
        .appState()
        ?.messages[current.id]?.find((message) => message.info.id === assistantMessageID)
        ?.parts.find((part) => part.id === toolPartID),
    ).toMatchObject({ type: "tool", state: { status: "completed", output: "package contents" } })
    await waitForFrame(harness, (frame) => frame.includes("Thecompletedassistantreply"))
    projection = "complete"
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "session.status",
        properties: { sessionID: current.id, status: { type: "idle" } },
      },
    })
    await waitFor(
      () =>
        harness.appState()?.messages[current.id]?.find((message) => message.info.id === assistantMessageID)?.info.time
          .completed === durableCompletedAt,
    )
    expect(
      harness
        .appState()
        ?.messages[current.id]?.find((message) => message.info.id === assistantMessageID)
        ?.parts.some((part) => part.id === toolPartID),
    ).toBe(false)
    await waitForFrame(harness, (frame) => frame.includes("Thecompletedassistantreply"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("V2 activity sequence clears the Claude spinner from authoritative status when the idle event is lost", async () => {
  const current = session("v2-live-activity", "V2 live activity")
  const fallback = agentsFetch()
  const assistantMessageID = "message-v2-live-activity"
  let subscribed = false
  let projection: "empty" | "reasoning" | "text" | "tool-running" | "tool-completed" = "empty"
  let messageLoads = 0
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) {
        messageLoads++
        if (projection === "empty") return Response.json({ data: [], cursor: {} })
        return Response.json({
          data: [
            {
              id: assistantMessageID,
              type: "assistant",
              agent: "general",
              model: { providerID: "test", id: "model" },
              content: [
                {
                  type: "reasoning",
                  id: "reasoning-v2-live-activity",
                  text: "r".repeat(240),
                },
                ...(projection === "reasoning"
                  ? []
                  : [
                      {
                        type: "text",
                        id: "text-v2-live-activity",
                        text: "V2 live assistant response",
                      },
                    ]),
                ...(projection === "tool-running" || projection === "tool-completed"
                  ? [
                      {
                        type: "tool",
                        id: "call-v2-live-activity",
                        name: "read",
                        state:
                          projection === "tool-running"
                            ? {
                                status: "running",
                                input: { filePath: "package.json" },
                                structured: {},
                              }
                            : {
                                status: "completed",
                                input: { filePath: "package.json" },
                                structured: {},
                                content: [],
                                result: "package contents",
                              },
                        time: {
                          created: Date.now(),
                          ...(projection === "tool-completed" ? { completed: Date.now() } : {}),
                        },
                      },
                    ]
                  : []),
              ],
              time: { created: Date.now() },
            },
          ],
          cursor: {},
        })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => subscribed && messageLoads === 1)
    const timestamp = Date.now() - 5_000
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-busy",
        type: "session.status",
        properties: { sessionID: current.id, status: { type: "busy" } },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-step-started",
        type: "session.next.step.started",
        properties: {
          timestamp,
          sessionID: current.id,
          assistantMessageID,
          agent: "general",
          model: { providerID: "test", id: "model" },
        },
      },
    })
    await waitFor(() => harness.appState()?.liveActivity[current.id]?.mode === "requesting")
    const anchoredTimer = await waitForFrame(harness, (frame) => /\([4-9]s(?:·|\))/.test(frame))
    expect(spinnerSeconds(anchoredTimer)).toBeGreaterThanOrEqual(4)

    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-reasoning-started",
        type: "session.next.reasoning.started",
        properties: {
          timestamp: timestamp + 1,
          sessionID: current.id,
          assistantMessageID,
          reasoningID: "reasoning-v2-live-activity",
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-reasoning-delta",
        type: "session.next.reasoning.delta",
        properties: {
          timestamp: timestamp + 2,
          sessionID: current.id,
          assistantMessageID,
          reasoningID: "reasoning-v2-live-activity",
          delta: "r".repeat(240),
        },
      },
    })
    await waitFor(() => harness.appState()?.liveActivity[current.id]?.mode === "thinking")
    await waitForFrame(harness, (frame) => frame.includes("thinking"))

    projection = "reasoning"
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-reasoning-ended",
        type: "session.next.reasoning.ended",
        properties: {
          timestamp: timestamp + 3,
          sessionID: current.id,
          assistantMessageID,
          reasoningID: "reasoning-v2-live-activity",
          text: "r".repeat(240),
        },
      },
    })

    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-text-started",
        type: "session.next.text.started",
        properties: {
          timestamp: timestamp + 4,
          sessionID: current.id,
          assistantMessageID,
          textID: "text-v2-live-activity",
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-text-delta",
        type: "session.next.text.delta",
        properties: {
          timestamp: timestamp + 5,
          sessionID: current.id,
          assistantMessageID,
          textID: "text-v2-live-activity",
          delta: "t".repeat(240),
        },
      },
    })
    await waitFor(() => harness.appState()?.liveActivity[current.id]?.mode === "responding")
    await waitForFrame(harness, (frame) => frame.includes("tokens") && frame.includes("esctointerrupt"))

    projection = "text"
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-text-ended",
        type: "session.next.text.ended",
        properties: {
          timestamp: timestamp + 6,
          sessionID: current.id,
          assistantMessageID,
          textID: "text-v2-live-activity",
          text: "V2 live assistant response",
        },
      },
    })
    await waitFor(
      () =>
        harness
          .appState()
          ?.messages[current.id]?.find((message) => message.info.id === assistantMessageID)
          ?.parts.some((part) => part.type === "text" && part.text === "V2 live assistant response") === true,
    )

    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-tool-input-started",
        type: "session.next.tool.input.started",
        properties: {
          timestamp: timestamp + 7,
          sessionID: current.id,
          assistantMessageID,
          callID: "call-v2-live-activity",
          name: "read",
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-tool-input-delta",
        type: "session.next.tool.input.delta",
        properties: {
          timestamp: timestamp + 8,
          sessionID: current.id,
          assistantMessageID,
          callID: "call-v2-live-activity",
          delta: JSON.stringify({ filePath: "package.json" }),
        },
      },
    })
    projection = "tool-running"
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-tool-called",
        type: "session.next.tool.called",
        properties: {
          timestamp: timestamp + 9,
          sessionID: current.id,
          assistantMessageID,
          callID: "call-v2-live-activity",
          tool: "read",
          input: { filePath: "package.json" },
          provider: { executed: false },
        },
      },
    })
    await waitFor(
      () => harness.appState()?.liveActivity[current.id]?.activeTools.get("call-v2-live-activity") === "read",
    )
    const toolFrame = await waitForFrame(
      harness,
      (frame) => frame.includes("tokens") && frame.includes("esctointerrupt"),
    )
    expect(toolFrame).not.toContain("readingread")

    projection = "tool-completed"
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-tool-success",
        type: "session.next.tool.success",
        properties: {
          timestamp: timestamp + 10,
          sessionID: current.id,
          assistantMessageID,
          callID: "call-v2-live-activity",
          structured: {},
          content: [],
          result: "package contents",
          provider: { executed: false },
        },
      },
    })
    await waitFor(() => harness.appState()?.liveActivity[current.id]?.activeTools.size === 0)

    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-step-ended",
        type: "session.next.step.ended",
        properties: {
          timestamp: timestamp + 11,
          sessionID: current.id,
          assistantMessageID,
          finish: "stop",
          cost: 0,
          tokens: { input: 100, output: 20, reasoning: 10, cache: { read: 0, write: 0 } },
        },
      },
    })
    await waitFor(() => harness.appState()?.liveActivity[current.id] === undefined)
    await waitForFrame(
      harness,
      (frame) => frame.includes("V2liveassistantresponse") && !frame.includes("esctointerrupt"),
    )
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["main", "child"])(
  "tool input progress replaces completed read activity in the %s transcript",
  async (view) => {
    const current = session("tool-input-progress", "Tool input progress")
    const target = view === "child" ? "footer-child-0" : current.id
    const parent = view === "child" ? "footer-root" : "unrelated-tool-input-parent"
    const timestamp = Date.now() - 1000
    const model = { providerID: "test", id: "model" }
    const tokens = { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } }
    const reads = [
      { name: "glob", input: { pattern: "*.tsx", path: "." } },
      ...Array.from({ length: 5 }, (_, index) => ({
        name: "read",
        input: { filePath: `D:\\techCode\\file-${index}.tsx` },
      })),
    ]
    const initial: SessionMessage[] = [
      {
        id: "tool-input-read-turn",
        type: "assistant",
        agent: "general",
        model,
        content: reads.map((tool, index) => ({
          type: "tool",
          id: `read-call-${index}`,
          name: tool.name,
          state: {
            status: "completed",
            input: tool.input,
            structured: {},
            content: [{ type: "text", text: "File contents" }],
            result: "File contents",
          },
          time: { created: timestamp, completed: timestamp + 1 },
        })),
        time: { created: timestamp, completed: timestamp + 2 },
        finish: "tool-calls",
        cost: 0,
        tokens,
      },
    ]
    let projection = initial
    let busy = true
    let emit: (event: GlobalEvent) => void = () => {}
    const events = {
      subscribe: async (handler: (event: GlobalEvent) => void) => {
        emit = handler
        return () => {}
      },
    }
    const fallback = agentsFetch()
    const harness =
      view === "child"
        ? renderChildAgentApp(1, true, true, {
            events,
            history: async () => Response.json({ data: projection, cursor: {} }),
          })
        : renderTestApp({
            args: { sessionID: target },
            trackState: true,
            events,
            columns: 120,
            fetch: async (request, init) => {
              const value = request instanceof Request ? request : new Request(request, init)
              const pathname = new URL(value.url).pathname
              if (pathname === "/session") return Response.json([current])
              if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
              if (pathname === "/session/status") return Response.json(busy ? { [target]: { type: "busy" } } : {})
              if (pathname === `/api/session/${target}/message`) return Response.json({ data: projection, cursor: {} })
              return fallback(value)
            },
          })
    const publish = (type: string, properties: Record<string, unknown>, sessionID = target) =>
      emit({
        directory: "D:\\techCode",
        payload: { type, properties: { timestamp: Date.now(), sessionID, ...properties } },
      } as GlobalEvent)
    const assistantMessageID = "tool-input-patch-turn"
    const callID = "tool-input-patch-call"
    const frame = () => frontScreen(harness).replace(/\s/g, "")
    try {
      await waitFor(() => harness.appState()?.loading === false)
      if (view === "child") {
        instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
        await waitFor(() => frontScreen(harness).includes("CHILD_FOOTER_1"))
        clickFrameText(harness, "explore  CHILD_FOOTER_1")
      }
      await waitFor(() => frame().includes("Searchingfor1pattern,reading5files")).catch((error) => {
        throw new Error(`${error}\n${frontScreen(harness)}`)
      })
      for (const [index] of reads.entries())
        publish("session.next.tool.success", {
          assistantMessageID: "tool-input-read-turn",
          callID: `read-call-${index}`,
          structured: {},
          content: [{ type: "text", text: "File contents" }],
          result: "File contents",
          provider: { executed: false },
        })
      publish("session.next.step.ended", {
        assistantMessageID: "tool-input-read-turn",
        finish: "tool-calls",
        cost: 0,
        tokens,
      })
      publish("session.next.step.started", { assistantMessageID, agent: "general", model })
      publish("session.next.reasoning.started", { assistantMessageID, reasoningID: "patch-reasoning" })
      publish("session.next.reasoning.delta", {
        assistantMessageID,
        reasoningID: "patch-reasoning",
        delta: "Plan the patch",
      })
      publish("session.next.reasoning.ended", {
        assistantMessageID,
        reasoningID: "patch-reasoning",
        text: "Plan the patch",
      })
      await waitFor(
        () =>
          harness
            .appState()
            ?.messages[
              target
            ]?.some((message) => message.info.id === assistantMessageID && message.parts.some((part) => part.type === "reasoning" && part.text === "Plan the patch")) ===
          true,
      )
      publish("session.next.tool.input.started", { assistantMessageID, callID, name: "apply_patch" })
      await waitFor(() => frame().includes("Preparingapply_patch…")).catch((error) => {
        throw new Error(`${error}\n${frontScreen(harness)}`)
      })
      expect(frame()).toContain("Searchedfor1pattern,read5files")
      expect(frame()).not.toContain("Searchingfor1pattern")
      expect(
        frontScreen(harness)
          .split("\n")
          .some((line) => /^[\s]*[○●⏺][\s]*$/.test(line)),
      ).toBe(false)
      const messages = harness.appState()!.messages[target]
      const activity = harness.appState()!.liveActivity[target]
      const input = `*** Begin Patch\n${"+patch content\n".repeat(4000)}*** End Patch`
      for (let index = 0; index < input.length; index += 1000) {
        publish("session.next.tool.input.delta", {
          assistantMessageID,
          callID,
          delta: input.slice(index, index + 1000),
        })
      }
      expect(harness.appState()!.liveActivity[target]).toBe(activity)
      expect(activity?.responseLengthRef.current).toBe("Plan the patch".length + input.length)
      expect(harness.appState()!.messages[target]).toBe(messages)
      publish(
        "session.next.tool.input.started",
        { assistantMessageID: "parent-turn", callID: "parent-call", name: "shell" },
        parent,
      )
      await Bun.sleep(100)
      expect(frame()).toContain("Preparingapply_patch…")
      expect(frame()).not.toContain("Preparingshell")
      publish("session.next.tool.input.ended", { assistantMessageID, callID, text: input })
      publish("session.next.tool.called", {
        assistantMessageID,
        callID,
        tool: "apply_patch",
        input: { patchText: input },
        provider: { executed: false },
      })
      await waitFor(() => !frame().includes("Preparingapply_patch"))
      expect(frame()).not.toContain("Searchingfor1pattern")
      projection = [
        ...initial,
        {
          id: assistantMessageID,
          type: "assistant",
          agent: "general",
          model,
          content: [
            {
              type: "tool",
              id: callID,
              name: "apply_patch",
              state: {
                status: "completed",
                input: {
                  patchText: "*** Begin Patch\n*** Add File: patched.ts\n+export const patched = true\n*** End Patch",
                },
                structured: {
                  files: [
                    {
                      file: "patched.ts",
                      patch: "--- /dev/null\n+++ patched.ts\n@@ -0,0 +1 @@\n+export const patched = true\n",
                    },
                  ],
                },
                content: [{ type: "text", text: "Patch applied" }],
                result: "Patch applied",
              },
              time: { created: timestamp + 3, completed: Date.now() },
            },
          ],
          time: { created: timestamp + 3, completed: Date.now() },
          finish: "tool-calls",
          cost: 0,
          tokens,
        },
      ]
      publish("session.next.tool.success", {
        assistantMessageID,
        callID,
        structured: {},
        content: [{ type: "text", text: "Patch applied" }],
        result: "Patch applied",
        provider: { executed: false },
      })
      publish("session.next.step.ended", { assistantMessageID, finish: "tool-calls", cost: 0, tokens })
      await waitFor(() => frame().includes("patched.ts")).catch((error) => {
        throw new Error(
          `${error}\n${frontScreen(harness)}\n${JSON.stringify(harness.appState()?.messages[target]?.at(-1))}`,
        )
      })
      expect(frame()).not.toContain("Searchingfor1pattern")
      expect(frame()).not.toContain("Preparingapply_patch")
      publish("session.next.tool.input.started", {
        assistantMessageID: "tool-input-next-turn",
        callID: "unknown-call",
        name: "",
      })
      await waitFor(() => frame().includes("Preparingtoolcall…"))
      expect(
        frontScreen(harness)
          .split("\n")
          .some((line) => /^[\s]*[○●⏺][\s]*$/.test(line)),
      ).toBe(false)
      if (view === "child") {
        clickFrameText(harness, "main")
        await waitFor(() => frame().includes("Preparingshell…")).catch((error) => {
          throw new Error(`${error}\n${frontScreen(harness)}`)
        })
        expect(frame()).not.toContain("Preparingtoolcall")
      }
      busy = false
      publish("session.status", { status: { type: "idle" } })
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test("V2 activity reconciliation keeps the Claude spinner while the session remains busy", async () => {
  const current = session("v2-live-activity-busy", "V2 live activity busy")
  const fallback = agentsFetch()
  const assistantMessageID = "message-v2-live-activity-busy"
  let subscribed = false
  let busy = false
  let statusLoads = 0
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") {
        statusLoads++
        return Response.json(busy ? { [current.id]: { type: "busy" } } : {})
      }
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) return Response.json({ data: [], cursor: {} })
      return fallback(value)
    },
  })
  try {
    await waitFor(() => subscribed && statusLoads >= 2)
    busy = true
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-busy-reconcile",
        type: "session.status",
        properties: { sessionID: current.id, status: { type: "busy" } },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-busy-step-started",
        type: "session.next.step.started",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          assistantMessageID,
          agent: "general",
          model: { providerID: "test", id: "model" },
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-busy-step-ended",
        type: "session.next.step.ended",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          assistantMessageID,
          finish: "stop",
          cost: 0,
          tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    })
    await waitForFrame(harness, (frame) => frame.replace(/\s/g, "").includes("esctointerrupt"))
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-live-transient-idle",
        type: "session.status",
        properties: { sessionID: current.id, status: { type: "idle" } },
      },
    })
    const beforeReconciliation = statusLoads
    for (let waited = 0; waited < 500; waited += 25) {
      expect(frontScreen(harness).replace(/\s/g, "")).toContain("esctointerrupt")
      await Bun.sleep(25)
    }
    await waitFor(() => statusLoads > beforeReconciliation)
    expect(harness.appState()?.liveActivity[current.id]).toBeDefined()

    busy = false
    await waitFor(() => harness.appState()?.liveActivity[current.id] === undefined, 4_000)
    await waitForFrame(harness, (frame) => !frame.replace(/\s/g, "").includes("esctointerrupt"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Agent owner snapshots preserve old queued input without retaining orphan running tasks and ignore failed or stale reads", async () => {
  const current = session("owner-snapshot-root", "Owner snapshot")
  const child = session("owner-snapshot-child", "Interrupted task", current.id, {
    forkTranscript: { querySource: "agent:builtin:general" },
  })
  const fallback = agentsFetch()
  const pendingStatus = Promise.withResolvers<Response>()
  let mode: "idle" | "busy" | "failed" | "pending" = "idle"
  let statusReads = 0
  let reconnect: () => void = () => {}
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler, onReconnect) => {
        emit = handler
        reconnect = () => {
          onReconnect?.()
        }
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current, child])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === `/session/${child.id}` && value.method === "GET") return Response.json(child)
      if (pathname === "/session/status") {
        statusReads++
        if (mode === "pending") return pendingStatus.promise
        if (mode === "failed") return Response.json({ message: "OFFLINE" }, { status: 503 })
        return Response.json(mode === "busy" ? { [child.id]: { type: "busy" } } : {})
      }
      if (pathname === `/session/${current.id}/message`)
        return Response.json([
          {
            info: { ...assistantMessage(current.id, "", 0, 0, 0).info, id: "old-task-admission" },
            parts: [
              {
                type: "tool",
                id: "old-task-part",
                sessionID: current.id,
                messageID: "old-task-admission",
                callID: "old-task-call",
                tool: "Task",
                state: {
                  status: "completed",
                  input: { description: child.title, subagent_type: "general" },
                  title: child.title,
                  output: "",
                  metadata: { agentId: child.id, status: "async_launched", taskID: "old-job" },
                  time: { start: Date.now(), end: Date.now() },
                },
              },
            ],
          },
        ])
      return fallback(value)
    },
  })
  const admit = (id: string) =>
    emit({
      payload: {
        type: "session.next.prompt.admitted",
        properties: {
          sessionID: child.id,
          messageID: id,
          timestamp: Date.now(),
          delivery: "queue",
        },
      },
    })
  try {
    await waitFor(() => !harness.appState()?.loading && Boolean(harness.appState()?.messages[current.id]?.length))
    expect(harness.appState()?.inactiveSessions?.[child.id]).toBe(true)
    expect(buildTaskViewModel(harness.appState()!, Date.now()).agents).toEqual([])

    admit("queued-before-reconnect")
    await waitFor(() => harness.appState()?.inactiveSessions?.[child.id] === false)
    mode = "failed"
    const beforeFailure = statusReads
    reconnect()
    await waitFor(() => statusReads > beforeFailure)
    await Bun.sleep(100)
    expect(harness.appState()?.inactiveSessions?.[child.id]).toBe(false)
    expect(buildTaskViewModel(harness.appState()!, Date.now()).agents).toMatchObject([
      { id: child.id, status: "running" },
    ])

    mode = "pending"
    const beforePending = statusReads
    reconnect()
    await waitFor(() => statusReads > beforePending)
    admit("queued-after-snapshot-start")
    pendingStatus.resolve(Response.json({}))
    await Bun.sleep(100)
    expect(harness.appState()?.inactiveSessions?.[child.id]).toBe(false)

    mode = "idle"
    reconnect()
    await waitFor(() => harness.appState()?.inactiveSessions?.[child.id] === true)
    expect(harness.appState()?.pendingInputs[child.id]?.map((input) => input.id)).toEqual([
      "queued-before-reconnect",
      "queued-after-snapshot-start",
    ])
    expect(buildTaskViewModel(harness.appState()!, Date.now()).agents).toEqual([])
    for (const event of [
      permissionAsked("new-owner-permission", child.id, "bun typecheck"),
      {
        payload: {
          type: "question.asked",
          properties: {
            id: "new-owner-question",
            sessionID: child.id,
            questions: [
              {
                header: "Continue",
                question: "Continue the task?",
                options: [{ label: "Continue", description: "Continue work" }],
              },
            ],
          },
        },
      } as GlobalEvent,
    ]) {
      emit(event)
      await waitFor(() => harness.appState()?.inactiveSessions?.[child.id] === false)
      expect(buildTaskViewModel(harness.appState()!, Date.now()).agents).toMatchObject([
        { id: child.id, status: "running" },
      ])
      reconnect()
      await waitFor(() => harness.appState()?.inactiveSessions?.[child.id] === true)
    }
    emit({
      payload: {
        type: "session.status",
        properties: {
          sessionID: child.id,
          status: { type: "retry", attempt: 1, message: "Retrying", next: Date.now() + 1_000 },
        },
      },
    })
    await waitFor(() => harness.appState()?.inactiveSessions?.[child.id] === false)
    expect(buildTaskViewModel(harness.appState()!, Date.now()).agents).toMatchObject([
      { id: child.id, status: "running" },
    ])
  } finally {
    pendingStatus.resolve(Response.json({}))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("an in-flight owner snapshot cannot invalidate a new local queue or newly created child", async () => {
  const current = session("owner-race-root", "Owner race")
  const child = session("owner-race-child", "Existing child", current.id)
  const created = session("owner-race-created", "New child", current.id, {
    forkTranscript: { querySource: "agent:builtin:general" },
  })
  const fallback = agentsFetch()
  const status = Promise.withResolvers<Response>()
  const prompt = Promise.withResolvers<Response>()
  let pending = false
  let requested = false
  let reconnect: () => void = () => {}
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    trackActions: true,
    events: {
      subscribe: async (handler, onReconnect) => {
        emit = handler
        reconnect = () => {
          onReconnect?.()
        }
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current, child])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === `/session/${child.id}` && value.method === "GET") return Response.json(child)
      if (pathname === "/session/status") {
        if (!pending) return Response.json({})
        requested = true
        return status.promise
      }
      if (pathname.endsWith("/prompt")) return prompt.promise
      return fallback(value)
    },
  })
  try {
    await waitFor(() => !harness.appState()?.loading && harness.appState()?.inactiveSessions?.[child.id] === true)
    pending = true
    reconnect()
    await waitFor(() => requested)
    const sent = harness.appActions()!.send("A new queued continuation", child.id, "queue")
    await waitFor(() => Boolean(harness.appState()?.pendingInputs[child.id]?.length))
    emit({ directory: "D:\\techCode", payload: { type: "session.created", properties: { info: created } } })
    emit({
      directory: "D:\\techCode",
      payload: { type: "session.status", properties: { sessionID: created.id, status: { type: "busy" } } },
    })
    status.resolve(Response.json({}))
    await Bun.sleep(100)
    expect(harness.appState()?.inactiveSessions?.[child.id]).toBe(false)
    expect(harness.appState()?.pendingInputs[child.id]).toHaveLength(1)
    expect(harness.appState()?.inactiveSessions?.[created.id]).not.toBe(true)
    expect(buildTaskViewModel(harness.appState()!, Date.now()).agents).toMatchObject([
      { id: created.id, status: "running" },
    ])
    prompt.resolve(Response.json({}))
    await sent
  } finally {
    status.resolve(Response.json({}))
    prompt.resolve(Response.json({}))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["reconcile", "bootstrap"] as const)(
  "a delayed %s idle snapshot cannot replace a newer busy owner snapshot without SSE",
  async (source) => {
    const current = session("owner-order-root", "Owner ordering")
    const child = session("owner-order-child", "Child owner", current.id)
    const older = Promise.withResolvers<Response>()
    const fallback = agentsFetch()
    let mode: "idle" | "older" | "newer" = source === "bootstrap" ? "older" : "idle"
    let reads = 0
    let reconnect: () => void = () => {}
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      trackActions: true,
      events: {
        subscribe: async (_handler, onReconnect) => {
          reconnect = () => {
            onReconnect?.()
          }
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current, child])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${child.id}` && value.method === "GET") return Response.json(child)
        if (pathname === "/session/status") {
          reads++
          if (mode === "older") return older.promise.then((response) => response.clone())
          return Response.json(mode === "newer" ? { [child.id]: { type: "busy" } } : {})
        }
        if (pathname.endsWith("/interrupt")) return new Response(null, { status: 204 })
        return fallback(value)
      },
    })
    try {
      if (source === "bootstrap") await waitFor(() => reads >= 2)
      else {
        await waitFor(() => !harness.appState()?.loading && harness.appState()?.inactiveSessions?.[child.id] === true)
        mode = "older"
        const before = reads
        reconnect()
        await waitFor(() => reads > before)
      }
      mode = "newer"
      await harness.appActions()!.abortSession(child.id)
      await waitFor(() => harness.appState()?.status[child.id]?.type === "busy")
      older.resolve(Response.json({}))
      await waitFor(() => !harness.appState()?.loading)
      await Bun.sleep(100)
      expect(harness.appState()?.status[child.id]).toEqual({ type: "busy" })
      expect(harness.appState()?.inactiveSessions?.[child.id]).toBe(false)
    } finally {
      older.resolve(Response.json({}))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test("HTTP SSE reconnect restores messages completed while the terminal was disconnected", async () => {
  const current = session("http-reconnect-history", "Reconnect history")
  const fallback = agentsFetch()
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  let connections = 0
  let missed = false
  let reads = 0
  const harness = renderTestApp({
    args: { sessionID: current.id }, events: null, trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/global/event") {
        connections++
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
          stream = controller
          controller.enqueue(new TextEncoder().encode('data: {"payload":{"type":"server.connected","properties":{}}}\n\n'))
        } }), { headers: { "content-type": "text/event-stream" } })
      }
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === `/session/${current.id}/message`) {
        reads++
        return Response.json(missed ? [assistantMessage(current.id, "OFFLINE_REPLY_RESTORED", 10, 20, 0)] : [])
      }
      if (pathname === `/api/session/${current.id}/message`) return Response.json({ data: [], cursor: {} })
      return fallback(value)
    },
  })
  try {
    await waitFor(() => connections === 1 && reads > 0 && !harness.appState()?.loading)
    missed = true
    stream!.close()
    await waitFor(() => connections >= 2)
    await waitForFrame(harness, frame => frame.includes("OFFLINE_REPLY_RESTORED"))
    expect(harness.appState()?.messages[current.id]?.filter(message => message.parts.some(part =>
      part.type === "text" && part.text === "OFFLINE_REPLY_RESTORED"))).toHaveLength(1)
  } finally { harness.instance.unmount(); harness.instance.cleanup() }
}, 10_000)

test("an unavailable background session stops polling a durable completion boundary", async () => {
  const current = session("missing-history-root", "Missing history root")
  const absent = "ses_missing_background"
  const fallback = agentsFetch()
  let reads = 0
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id }, trackState: true,
    events: { subscribe: async handler => { emit = handler; return () => {} } },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === `/session/${absent}/message`) return new Response(null, { status: 404 })
      if (pathname === `/api/session/${absent}/message`) {
        reads++
        return Response.json({ _tag: "SessionNotFoundError", sessionID: absent, message: `Session not found: ${absent}` }, { status: 404 })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => !harness.appState()?.loading)
    emit({ directory: current.directory, payload: { type: "session.next.step.ended", properties: {
      sessionID: absent, assistantMessageID: "missing-assistant", step: 1, finish: "stop", timestamp: Date.now(),
    } } })
    emit({ directory: current.directory, payload: { type: "session.status", properties: {
      sessionID: absent, status: { type: "idle" },
    } } })
    await waitFor(() => reads > 0)
    const initialReads = reads
    // Cross the actual status-reconciliation retry interval.
    await Bun.sleep(1_600)
    expect(reads).toBe(initialReads)
  } finally { harness.instance.unmount(); harness.instance.cleanup() }
})

test("HTTP SSE reconnects and reconciles authoritative session status after the stream closes", async () => {
  const current = session("v2-http-sse-reconnect", "V2 HTTP SSE reconnect")
  const fallback = agentsFetch()
  let eventLoads = 0
  let statusLoads = 0
  const harness = renderTestApp({
    args: { sessionID: current.id },
    events: null,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/global/event") {
        eventLoads++
        return new Response("", { headers: { "content-type": "text/event-stream" } })
      }
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") {
        statusLoads++
        return Response.json({})
      }
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) return Response.json({ data: [], cursor: {} })
      return fallback(value)
    },
  })
  try {
    await waitFor(() => eventLoads >= 2 && statusLoads >= 3)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("session status events received during bootstrap survive the older status snapshot", async () => {
  const current = session("status-bootstrap-root", "Status bootstrap root")
  const child = {
    ...session("status-bootstrap-child", "Inspect bootstrap race"),
    parentID: current.id,
    agent: "explore",
    metadata: { forkTranscript: { querySource: "agent:builtin:explore" } },
  }
  let subscribed = false
  let statusRequested = false
  let latestStatus: Record<string, { type: "busy" }> = {}
  let emit: (event: GlobalEvent) => void = () => {}
  let releaseStatus = () => {}
  const statusGate = new Promise<void>((resolve) => {
    releaseStatus = resolve
  })
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") {
        const snapshot = latestStatus
        statusRequested = true
        await statusGate
        return Response.json(snapshot)
      }
      return agentsFetch()(value)
    },
  })
  try {
    await waitFor(() => subscribed && statusRequested)
    latestStatus = { [child.id]: { type: "busy" } }
    emit({
      directory: "D:\\techCode",
      payload: { type: "session.created", properties: { info: child } },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "session.status",
        properties: { sessionID: child.id, status: { type: "busy" } },
      },
    })
    releaseStatus()

    await waitFor(() => harness.appState()?.loading === false)
    expect(harness.appState()?.status[child.id]).toEqual({ type: "busy" })
    await waitForFrame(harness, (frame) => frame.includes("Inspectbootstraprace"))
  } finally {
    releaseStatus()
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("V2 transcript pagination sends order only on the first page", async () => {
  const current = session("message-pagination", "Message pagination")
  const fallback = agentsFetch()
  const queries: URLSearchParams[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const url = new URL(value.url)
      if (url.pathname === "/session") return Response.json([current])
      if (url.pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === `/session/${current.id}/todo`) return Response.json([])
      if (url.pathname === `/api/session/${current.id}/message`) {
        queries.push(url.searchParams)
        if (url.searchParams.has("cursor") && url.searchParams.has("order")) {
          return Response.json({ message: "Cursor cannot be combined with order" }, { status: 400 })
        }
        return Response.json({ data: [], cursor: queries.length === 1 ? { next: "page-2" } : {} })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => queries.length === 2)
    expect(Object.fromEntries(queries[0]!)).toEqual({ limit: "200", order: "asc" })
    expect(Object.fromEntries(queries[1]!)).toEqual({ limit: "200", cursor: "page-2" })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("V2 permission events render the Claude dialog and reply through the V2 session endpoint", async () => {
  const current = {
    ...session("v2-permission", "V2 permission"),
    agent: "general",
    model: { providerID: "test", id: "model" },
  }
  const fallback = agentsFetch()
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const replies: string[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const url = new URL(value.url)
      if (url.pathname === "/session") return Response.json([current])
      if (url.pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === `/api/session/${current.id}/message`) return Response.json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${current.id}/todo`) return Response.json([])
      if (url.pathname === `/api/session/${current.id}/permission/v2-permission/reply`) {
        replies.push(value.method)
        return Response.json({ data: { sessionID: current.id, requestID: "v2-permission", reply: "once" } })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => subscribed && harness.appState()?.loading === false)
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-v2-permission",
        type: "permission.v2.asked",
        properties: {
          id: "v2-permission",
          sessionID: current.id,
          action: "bash",
          resources: ["bun test"],
          save: [],
          metadata: { command: "bun test" },
          source: { type: "tool", messageID: "message-v2", callID: "call-v2" },
        },
      },
    })
    await waitFor(() => harness.appState()?.permissions.some((request) => request.id === "v2-permission") === true)
    await waitForFrame(harness, (frame) => frame.includes("PowerShellcommand"))
    harness.stdin.write("\r")
    await waitFor(() => replies.length === 1)
    expect(replies).toEqual(["POST"])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Exit Plan uses the dedicated CCB approval instead of the question dialog", async () => {
  const current = {
    ...session("exit-plan-permission", "Exit Plan permission"),
    agent: "plan",
    model: { providerID: "test", id: "model" },
  }
  const fallback = agentsFetch()
  let emit: (event: GlobalEvent) => void = () => {}
  let subscribed = false
  const replies: unknown[] = []
  const sessionUpdates: unknown[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const url = new URL(value.url)
      if (url.pathname === "/session") return Response.json([current])
      if (url.pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === `/api/session/${current.id}/message`) return Response.json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${current.id}/todo`) return Response.json([])
      if (url.pathname === `/session/${current.id}` && value.method === "PATCH") {
        const update = await value.clone().json()
        sessionUpdates.push(update)
        return Response.json({ ...current, ...update })
      }
      if (url.pathname === `/api/session/${current.id}/permission/exit-plan/reply`) {
        replies.push(await value.clone().json())
        return Response.json({ data: { sessionID: current.id, requestID: "exit-plan", reply: "once" } })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => subscribed && harness.appState()?.loading === false)
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-exit-plan",
        type: "permission.v2.asked",
        properties: {
          id: "exit-plan",
          sessionID: current.id,
          action: "plan_exit",
          resources: ["D:\\techCode\\.stodex\\plans\\session.md"],
          save: [],
          metadata: {
            plan: "# Implementation plan\n\n1. Fix the runtime path\n2. Run focused tests",
            planFilePath: "D:\\techCode\\.stodex\\plans\\session.md",
          },
          source: { type: "tool", messageID: "message-plan", callID: "call-plan" },
        },
      },
    })

    const frame = await waitForFrame(
      harness,
      (screen) => screen.includes("Readytocode?") && screen.includes("Yes,anduseautomode"),
    )
    expect(frame).toContain("Yes,manuallyapproveedits")
    expect(frame).toContain("TellStodexwhattochange")
    expect(frame).not.toContain("Chataboutthis")
    expect(frame).not.toContain("Skipinterview")
    expect(frame).not.toContain("Esctoreject")

    harness.stdin.write("\r")
    await waitFor(() => replies.length === 1)
    expect(replies).toEqual([{ reply: "once" }])
    expect(harness.appState()?.permissionMode).toBe("auto")
    expect(sessionUpdates).toContainEqual(
      expect.objectContaining({
        metadata: { permissionMode: "auto" },
        permission: expect.arrayContaining([
          { permission: "edit", pattern: "*", action: "allow", origin: "mode" },
          { permission: "bash", pattern: "*", action: "ask", origin: "mode" },
        ]),
      }),
    )
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("legacy sessions fall back when the V2 transcript does not contain the session", async () => {
  const current = session("legacy-history", "Legacy history")
  const fallback = agentsFetch()
  const legacy = assistantMessage(current.id, "Loaded from legacy history", 10, 20, 0, undefined, "legacy")
  let projectedLoads = 0
  let legacyLoads = 0
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const url = new URL(value.url)
      if (url.pathname === "/session") return Response.json([current])
      if (url.pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === `/session/${current.id}/todo`) return Response.json([])
      if (url.pathname === `/api/session/${current.id}/message`) {
        projectedLoads++
        return Response.json(
          {
            _tag: "SessionNotFoundError",
            sessionID: current.id,
            message: `Session not found: ${current.id}`,
          },
          { status: 404 },
        )
      }
      if (url.pathname === `/session/${current.id}/message`) {
        legacyLoads++
        return Response.json([legacy])
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => frontScreen(harness).includes("Loaded from legacy history"))
    expect(projectedLoads).toBe(1)
    expect(legacyLoads).toBe(1)
    expect(frontScreen(harness)).not.toContain("Session not found")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("legacy sessions fall back when the V2 transcript projection is empty", async () => {
  const current = session("legacy-empty-projection", "Legacy empty projection")
  const fallback = agentsFetch()
  const legacy = assistantMessage(
    current.id,
    "Loaded despite an empty V2 projection",
    10,
    20,
    0,
    undefined,
    "legacy-empty",
  )
  let legacyLoads = 0
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const url = new URL(value.url)
      if (url.pathname === "/session") return Response.json([current])
      if (url.pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === `/session/${current.id}/todo`) return Response.json([])
      if (url.pathname === `/api/session/${current.id}/message`) return Response.json({ data: [], cursor: {} })
      if (url.pathname === `/session/${current.id}/message`) {
        legacyLoads++
        return Response.json([legacy])
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => frontScreen(harness).includes("Loaded despite an empty V2 projection"))
    expect(legacyLoads).toBe(1)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Claude custom status line renders after the existing footer and receives the complete session input", async () => {
  const current = {
    ...session("status-line", "Status line session"),
    agent: "general",
    model: { providerID: "test", id: "model" },
    summary: { additions: 12, deletions: 3, files: 2 },
    time: { created: 1, updated: 5_001 },
  }
  const settled = assistantMessage(current.id, "Status source", 41_000, 700, 2_000, undefined, "001")
  settled.info.usageKnown = true
  const unknown = assistantMessage(current.id, "Unknown usage", 900_000, 800_000, 0, undefined, "002")
  unknown.info.usageKnown = false
  const unknownCost = assistantMessage(current.id, "Unknown cost", 0, 0, 0, undefined, "003")
  unknownCost.info.usageKnown = false
  const messages = [settled, unknown, unknownCost]
  const inputs: Record<string, unknown>[] = []
  const fallback = agentsFetch()
  const harness = renderTestApp({
    args: { sessionID: current.id },
    version: "9.8.7-test",
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/api/session/${current.id}/message`) {
        return Response.json({
          data: messages.map((message) => ({
            id: message.info.id.replace("msg-", "msg_"),
            type: "assistant",
            agent: message.info.agent,
            model: { providerID: message.info.providerID, id: message.info.modelID },
            content: message.parts.map((part) => ({ type: "text", id: part.id, text: part.text })),
            time: { created: message.info.time.created, completed: message.info.time.created + 250 },
            cost: message.info.id.endsWith("001") ? 1.25 : message.info.id.endsWith("002") ? 0.5 : 999,
            usageKnown: message.info.usageKnown,
            costKnown: !message.info.id.endsWith("003"),
            tokens: message.info.tokens,
          })),
          cursor: {},
        })
      }
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === "/config/statusline") {
        const body = await value.json()
        const input =
          body && typeof body === "object" && !Array.isArray(body) && "input" in body
            ? (body as { input: unknown }).input
            : body
        if (input && typeof input === "object" && !Array.isArray(input)) inputs.push(input as Record<string, unknown>)
        return Response.json({ configured: true, text: "\u001b[31mcustom status\u001b[0m", padding: 3 })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => frontScreen(harness).includes("custom status"))
    await waitFor(() => inputs.some((input) => input.session_id === current.id))

    const lines = frontScreen(harness).split("\n")
    const progress = lines.findIndex((line) => line.includes("▓▓▓░░░░░░░ 34%"))
    const permission = lines.findIndex((line) => line.includes("shift+tab to cycle"))
    const custom = lines.findIndex((line) => line.includes("custom status"))
    expect(progress).toBeGreaterThanOrEqual(0)
    expect(permission).toBe(progress)
    expect(custom).toBe(permission + 1)
    expect(lines[progress]?.endsWith("▓▓▓░░░░░░░ 34%")).toBe(true)
    expect(lines[custom]?.startsWith("   custom status")).toBe(true)

    const input = inputs.findLast((candidate) => candidate.session_id === current.id)!
    expect(input).toMatchObject({
      session_id: current.id,
      cwd: "D:\\techCode",
      permission_mode: "default",
      session_name: "Status line session",
      version: "9.8.7-test",
      model: { id: "model", display_name: "DeepSeek V4 Flash (New)" },
      workspace: {
        current_dir: "D:\\techCode",
        project_dir: "D:\\techCode",
        added_dirs: [],
      },
      output_style: { name: "default" },
      cost: {
        total_cost_usd: 1.75,
        total_duration_ms: 5_000,
        total_api_duration_ms: 750,
        total_lines_added: 12,
        total_lines_removed: 3,
      },
      context_window: {
        total_input_tokens: 41_000,
        total_output_tokens: 700,
        context_window_size: 128_000,
        current_usage: {
          input_tokens: 41_000,
          output_tokens: 700,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 2_000,
        },
        used_percentage: 34,
        remaining_percentage: 66,
      },
      exceeds_200k_tokens: false,
      agent: { name: "general" },
    })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Claude custom status line debounces permission changes, aborts stale work, and hides in short fullscreen", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const inputs: Record<string, unknown>[] = []
  const signals: AbortSignal[] = []
  const stale = Promise.withResolvers<Response>()
  const fallback = agentsFetch()
  const harness = renderTestApp({
    rows: 30,
    trackPermissionMode: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname !== "/config/statusline") return fallback(value)
      const body = await value.json()
      const input =
        body && typeof body === "object" && !Array.isArray(body) && "input" in body
          ? (body as { input: unknown }).input
          : body
      if (input && typeof input === "object" && !Array.isArray(input)) inputs.push(input as Record<string, unknown>)
      signals.push(value.signal)
      if (inputs.length === 1) return stale.promise
      return Response.json({ configured: true, text: "debounced status", padding: 0 })
    },
  })
  try {
    await waitFor(() => inputs.length === 1)
    harness.stdin.write("\u001b[Z")
    await waitFor(() => harness.permissionMode() === "acceptEdits")
    await Bun.sleep(150)
    expect(inputs).toHaveLength(1)
    await waitFor(() => inputs.length === 2)
    expect(signals[0]?.aborted).toBe(true)
    expect(inputs[1]?.permission_mode).toBe("acceptEdits")
    await waitFor(() => frontScreen(harness).includes("debounced status"))
    stale.resolve(Response.json({ configured: true, text: "stale permission status", padding: 0 }))
    await Bun.sleep(100)
    expect(frontScreen(harness)).not.toContain("stale permission status")

    harness.stdin.write("\u001b[Z")
    await waitFor(() => harness.permissionMode() === "plan")
    harness.stdin.write("\u001b[Z")
    await waitFor(() => harness.permissionMode() === "auto")
    await waitFor(() => inputs.length === 3)
    expect(inputs.map((input) => input.permission_mode)).toEqual(["default", "acceptEdits", "auto"])

    harness.stdout.rows = 23
    expect(harness.stdout.emit("resize")).toBe(true)
    await waitFor(() => !frontScreen(harness).includes("debounced status"))
    const progress = frontScreen(harness)
      .split("\n")
      .find((line) => line.includes("░░░░░░░░░░ 0%"))
    expect(progress?.endsWith("░░░░░░░░░░ 0%")).toBe(true)
  } finally {
    stale.resolve(Response.json({ configured: false }))
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
})

test.each(["0", "1"])(
  "custom status line follows child permission changes without changing the host: fullscreen=%s",
  async (fullscreen) => {
    const previous = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    const inputs: Array<{ session_id: string; permission_mode: string }> = []
    const harness = renderChildAgentApp(1, false, false, {
      statusLine: async (request) => {
        const body = await request.json()
        inputs.push(body.input)
        return Response.json({ configured: true, text: `Status mode: ${body.input.permission_mode}`, padding: 0 })
      },
    })
    try {
      await waitFor(() => inputs.some((input) => input.session_id === harness.root.id))
      await waitForFrame(harness, (frame) => frame.includes("exploreCHILD_FOOTER_1"))
      instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
      await clickFrameText(harness, "explore  CHILD_FOOTER_1")
      await waitForFrame(harness, (frame) => frame.includes("Message@explore"))
      await waitFor(() => inputs.at(-1)?.session_id === harness.children[0]!.id)
      harness.stdin.write("\u001b[Z")
      await waitFor(() => inputs.at(-1)?.permission_mode === "acceptEdits")
      expect(inputs.at(-1)?.session_id).toBe(harness.children[0]!.id)
      expect(harness.appState()?.permissionMode).toBe("default")
      await waitForFrame(harness, (frame) => frame.includes("Statusmode:acceptEdits"))
      harness.stdin.write("\u001b")
      await waitForFrame(harness, (frame) => frame.includes("Startchildwork") && !frame.includes("Message@explore"))
      await waitFor(() => inputs.at(-1)?.session_id === harness.root.id)
      expect(inputs.at(-1)?.permission_mode).toBe("default")
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previous
    }
  },
)

test("the CCB context command renders locally without creating a session or calling a backend command", async () => {
  const requested: Array<{ pathname: string; method: string }> = []
  const fetch = agentsFetch()
  const harness = renderTestApp({
    trackState: true,
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const url = new URL(value.url)
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      requested.push({ pathname: url.pathname, method: value.method })
      if (url.pathname === "/skill" || url.pathname === "/experimental/tool") {
        return Promise.reject(new Error("context detail endpoint unavailable"))
      }
      if (url.pathname === "/path") {
        return Promise.resolve(
          Response.json({
            home: "D:\\techCode\\.tmp\\context-empty",
            state: "D:\\techCode\\.tmp\\context-empty\\state",
            config: "D:\\techCode\\.tmp\\context-empty\\config",
            worktree: "D:\\techCode\\.tmp\\context-empty",
            directory: "D:\\techCode\\.tmp\\context-empty",
          }),
        )
      }
      if (url.pathname === "/project/current") {
        return Promise.resolve(
          Response.json({
            id: "context-project",
            worktree: "D:\\techCode\\.tmp\\context-empty",
            vcs: "git",
            time: { created: 1 },
          }),
        )
      }
      return fetch(value)
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/context") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    const output = await waitForFrame(harness, (frame) => frame.includes("ContextUsage"))

    expect(output).toContain("ContextUsage")
    expect(output).toContain("❯/context")
    expect(output).toContain("⎿ContextUsage")
    expect(output).toContain("DeepSeekV4Flash(New)")
    expect(output).toContain("model")
    expect(output).toContain("0/128ktokens(0%)")
    expect(requested.some((item) => item.method === "POST" && item.pathname === "/session")).toBe(false)
    expect(requested.some((item) => item.method === "POST" && item.pathname.endsWith("/command"))).toBe(false)
    expect(requested.some((item) => item.pathname === "/api/skill")).toBe(true)
    expect(requested.some((item) => item.pathname === "/experimental/tool")).toBe(true)
    expect(Object.values(harness.appState()?.messages ?? {}).flat()).toHaveLength(0)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

for (const fullscreen of ["0", "1"]) {
  for (const tail of ["memory", "running", "only-memory"] as const) {
    test(`the CCB context command remains visible with a ${tail} tail in fullscreen=${fullscreen}`, async () => {
      const previous = process.env.CLAUDE_CODE_NO_FLICKER
      process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
      const current = session(`context-${tail}`, "Context tail")
      const before = assistantMessage(current.id, "VISIBLE_BEFORE_CONTEXT", 100, 20, 0, undefined, "before")
      const last = assistantMessage(
        current.id,
        "HIDDEN_CONTEXT_TAIL",
        100,
        20,
        0,
        undefined,
        "tail",
        "shell",
        undefined,
        tail !== "running",
      )
      const hidden = {
        ...last,
        parts: last.parts.map((part) => ({
          ...part,
          ...(tail !== "running"
            ? { synthetic: true, metadata: { memorySavedPaths: ["MEMORY.md"], memorySavedVerb: "saved" } }
            : {}),
        })),
      }
      const history = tail === "only-memory" ? [hidden] : [before, hidden]
      const fallback = agentsFetch()
      const pending = Promise.withResolvers<Response>()
      let requested = false
      const harness = renderTestApp({
        args: { sessionID: current.id },
        columns: 140,
        rows: 80,
        trackState: true,
        fetch: async (request, init) => {
          const value = request instanceof Request ? request : new Request(request, init)
          const pathname = new URL(value.url).pathname
          if (pathname === "/session") return Response.json([current])
          if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
          if (pathname === "/session/status")
            return Response.json(tail === "running" ? { [current.id]: { type: "busy" } } : {})
          if (pathname === `/session/${current.id}/todo`) return Response.json([])
          if (pathname === `/api/session/${current.id}/message`) return Response.json([])
          if (pathname === `/session/${current.id}/message`) return Response.json(history)
          if (pathname === `/api/session/${current.id}/context/request`) {
            requested = true
            return pending.promise
          }
          return fallback(value)
        },
      })
      try {
        await waitFor(() => harness.appState()?.messages[current.id]?.length === history.length)
        await waitForFrame(harness, (frame) => frame.includes("shift+tabtocycle"))
        for (const character of "/context") harness.stdin.write(character)
        harness.stdin.write("\r")
        await waitFor(() => requested)
        const waiting = await waitForFrame(harness, (frame) => frame.includes("❯/context"))
        expect(waiting).not.toContain("ContextUsage")
        pending.resolve(Response.json({ data: null }))
        const output = await waitForFrame(harness, (frame) => frame.includes("ContextUsage"))
        expect(output.match(/ContextUsage/g)).toHaveLength(1)
        expect(output).not.toContain("HIDDEN_CONTEXT_TAIL")
        expect(harness.appState()?.messages[current.id]).toHaveLength(history.length)
        if (tail === "running") expect(harness.appState()?.status[current.id]?.type).toBe("busy")
      } finally {
        pending.resolve(Response.json({ data: null }))
        harness.instance.unmount()
        harness.instance.cleanup()
        if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
        else process.env.CLAUDE_CODE_NO_FLICKER = previous
      }
    }, 15000)
  }
}

test("the CCB context command reports request failure and succeeds on retry", async () => {
  const colorLevel = chalk.level
  chalk.level = 3
  const current = session("context-error", "Context error")
  const before = assistantMessage(current.id, "CONTEXT_ERROR_BEFORE", 100, 20, 0)
  const fallback = agentsFetch()
  let fail = true
  const harness = renderTestApp({
    args: { sessionID: current.id },
    columns: 140,
    rows: 80,
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) return Response.json([])
      if (pathname === `/session/${current.id}/message`) return Response.json([before])
      if (pathname === `/api/session/${current.id}/context/request`) {
        if (fail) throw new Error("context connection lost")
        return Response.json({ data: null })
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("CONTEXT_ERROR_BEFORE"))
    for (const character of "/context") harness.stdin.write(character)
    harness.stdin.write("\r")
    const failed = await waitForFrame(harness, (frame) => frame.includes("Failedtoloadcontext:"))
    expect(failed).toContain("contextconnectionlost")
    expect(failed).not.toContain("ContextUsage")
    const ink = instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
      frontFrame: Frame
      stylePool: StylePool
    }
    const lines = frontScreen(harness).split("\n")
    const row = lines.findIndex((line) => line.includes("Failed to load context:"))
    const cell = cellAt(ink.frontFrame.screen, lines[row]!.indexOf("Failed to load context:"), row)!
    const styles = ink.stylePool
      .get(cell.styleId)
      .map((style) => style.code)
      .join(" ")
    expect(styles).toContain(`38;2;${getTheme("dark").error.slice(4, -1).replaceAll(",", ";")}`)
    fail = false
    for (const character of "/context all") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("ContextUsage"))
    expect(harness.appState()?.messages[current.id]).toHaveLength(1)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    chalk.level = colorLevel
  }
}, 15000)

test("the CCB context command cannot publish a delayed result into a cleared session", async () => {
  const current = session("context-clear", "Context clear")
  const before = assistantMessage(current.id, "CONTEXT_CLEAR_BEFORE", 100, 20, 0)
  const fallback = agentsFetch()
  const pending = Promise.withResolvers<Response>()
  let requested = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    columns: 140,
    rows: 80,
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) return Response.json([])
      if (pathname === `/session/${current.id}/message`) return Response.json([before])
      if (pathname === `/api/session/${current.id}/context/request`) {
        requested = true
        return pending.promise
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("CONTEXT_CLEAR_BEFORE"))
    for (const character of "/context") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => requested)
    for (const character of "/clear") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => harness.appState()?.sessionID === undefined)
    pending.resolve(Response.json({ data: null }))
    await Bun.sleep(200)
    expect(await currentFrame(harness)).not.toContain("ContextUsage")
    expect(await currentFrame(harness)).not.toContain("❯/context")
  } finally {
    pending.resolve(Response.json({ data: null }))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15000)

test("the CCB context command stays before replies that arrive later", async () => {
  const current = session("context-order", "Context order")
  const before = assistantMessage(current.id, "BEFORE_CONTEXT_REPLY", 100, 20, 0, undefined, "before-context")
  const history = [before]
  const fallback = agentsFetch()
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    columns: 140,
    rows: 80,
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) return Response.json([])
      if (pathname === `/session/${current.id}/message`) return Response.json(history)
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return fallback(value)
    },
  })
  try {
    await waitFor(() => subscribed)
    await waitForFrame(harness, (frame) => frame.includes("BEFORE_CONTEXT_REPLY"))
    for (const character of "/context") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("ContextUsage"))

    const after = assistantMessage(current.id, "AFTER_CONTEXT_REPLY", 120, 24, 0, undefined, "after-context")
    history.push(after)
    emit({
      directory: "D:\\techCode",
      payload: { type: "message.updated", properties: { info: after.info } },
    })
    after.parts.forEach((part) =>
      emit({
        directory: "D:\\techCode",
        payload: { type: "message.part.updated", properties: { part } },
      }),
    )
    await waitFor(
      () => harness.appState()?.messages[current.id]?.some((message) => message.info.id === after.info.id) === true,
    )

    const frame = await waitForFrame(
      harness,
      (value) => value.includes("ContextUsage") && value.includes("AFTER_CONTEXT_REPLY"),
    )
    expect(frame.match(/ContextUsage/g)).toHaveLength(1)
    expect(frame.indexOf("ContextUsage")).toBeLessThan(frame.indexOf("AFTER_CONTEXT_REPLY"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("the CCB files command lists real files from the current transcript locally", async () => {
  const current = session("files-command", "Files command")
  const requested: Request[] = []
  const fallback = agentsFetch()
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      requested.push(value.clone())
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) return Response.json([])
      if (pathname === `/session/${current.id}/message`) {
        return Response.json([
          assistantMessage(current.id, "", 10, 5, 0, "read", "files", "read", {
            filePath: "D:\\techCode\\src\\app.tsx",
          }),
        ])
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return fallback(value)
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/files") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Filesincontext") && frame.includes("src\\app.tsx"))
    expect(
      requested.some((request) => request.method === "POST" && new URL(request.url).pathname.endsWith("/command")),
    ).toBe(false)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["yes", "yes_all", "no"] as const)(
  "project MCP startup uses Claude's approval choices: %s",
  async (choice) => {
    const fallback = agentsFetch()
    const choices: string[] = []
    let pending = [{ name: "project-demo", configPath: "D:\\workspace\\.mcp.json" }]
    const harness = renderTestApp({
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/mcp/project") {
          if (value.method === "GET") return Response.json({ pending, errors: [] })
          const body = await value.json()
          expect(body.name).toBe("project-demo")
          choices.push(body.choice)
          pending = []
          return Response.json(true)
        }
        if (pathname === "/mcp/inspect")
          return Response.json({
            "project-demo": {
              status: pending.length || choices[0] === "no" ? "disabled" : "connected",
              scope: "project",
              configPath: "D:\\workspace\\.mcp.json",
              command: ["node", "server.js"],
              tools: [],
            },
          })
        return fallback(value)
      },
    })
    try {
      const first = await waitForFrame(harness, (frame) => frame.includes("NewMCPserverfoundin.mcp.json:project-demo"))
      expect(first).toContain("UsethisandallfutureMCPserversinthisproject")
      expect(first).toContain("UsethisMCPserver")
      expect(first).toContain("ContinuewithoutusingthisMCPserver")
      if (choice === "no") harness.stdin.write("\u001b")
      if (choice !== "no") {
        if (choice === "yes") {
          harness.stdin.write("\u001b[B")
          await currentFrame(harness)
        }
        harness.stdin.write("\r")
      }
      await waitFor(() => choices.length === 1)
      expect(choices).toEqual([choice])
      await waitForFrame(
        harness,
        (frame) =>
          frame.includes("MessageStodex") &&
          !frame.includes("ManageMCPservers") &&
          !frame.includes("NewMCPserverfound"),
      )
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test("the MCP slash command opens configured servers in the real app", async () => {
  const fallback = agentsFetch()
  const harness = renderTestApp({
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      if (new URL(value.url).pathname === "/mcp/inspect")
        return Response.json({
          alpha: { status: "connected", command: ["node", "server.js"], scope: "project", tools: [] },
        })
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
    for (const character of "/mcp") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("ManageMCPservers") && frame.includes("alpha"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex") && !frame.includes("ManageMCPservers"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test.each([
  { action: "reconnect", failure: "status", fullscreen: "0" },
  { action: "reconnect", failure: "request", fullscreen: "0" },
  { action: "enable", failure: "status", fullscreen: "0" },
  { action: "enable", failure: "request", fullscreen: "0" },
  { action: "reconnect", failure: "status", fullscreen: "1" },
  { action: "reconnect", failure: "request", fullscreen: "1" },
  { action: "enable", failure: "status", fullscreen: "1" },
  { action: "enable", failure: "request", fullscreen: "1" },
])(
  "MCP operation failures return to the main screen: %j",
  async ({ action, failure, fullscreen }) => {
    const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    const response = Promise.withResolvers<Response>()
    const fallback = agentsFetch()
    const requests: string[] = []
    const reason = "MCP server pdf-mcp connection timed out after 30000ms"
    const harness = renderTestApp({
      trackState: true,
      columns: 140,
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/mcp/inspect")
          return Response.json({
            "pdf-mcp": {
              status: !requests.length && action === "enable" ? "disabled" : "failed",
              error: reason,
              command: ["node", "pdf-server.js"],
              scope: "project",
              tools: [],
            },
          })
        if (pathname === "/mcp/pdf-mcp/connect" || pathname === "/mcp/pdf-mcp/enabled") {
          requests.push(pathname)
          if (action === "enable") expect(await value.json()).toEqual({ enabled: true })
          return response.promise
        }
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
      for (const character of "/mcp") harness.stdin.write(character)
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("ManageMCPservers") && frame.includes("pdf-mcp"))
      harness.stdin.write("\r")
      await waitForFrame(
        harness,
        (frame) => frame.includes("Pdf-mcpMCPServer") && frame.includes(action === "enable" ? "Enable" : "Reconnect"),
      )
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("RestartingMCPserverprocess"))
      expect(requests).toEqual([`/mcp/pdf-mcp/${action === "enable" ? "enabled" : "connect"}`])
      if (failure === "request") response.reject(new Error(reason))
      else response.resolve(Response.json(true))
      const expected =
        action === "enable"
          ? `Failed to enable MCP server 'pdf-mcp': ${reason}`
          : `Failed to reconnect to pdf-mcp: ${reason}`
      const frame = await waitForFrame(
        harness,
        (frame) =>
          frame.includes(expected.replace(/\s/g, "")) && frame.includes("MessageStodex") && frame.includes(`${figures.pointer}/mcp`),
      )
      expect(frame).not.toContain("Pdf-mcpMCPServer")
      expect(frame).not.toContain("ManageMCPservers")
      expect(frame).toContain(`${figures.pointer}/mcp`)
      expect(harness.appState()?.notifications.current).toMatchObject({
        key: "immediate-mcp",
        text: expected,
        priority: "immediate",
      })
      if (fullscreen === "1" && failure === "status") {
        await waitFor(() => harness.appState()?.notifications.current === null, 10_000)
        const retained = await currentFrame(harness)
        expect(retained).toContain(`${figures.pointer}/mcp`)
        expect(retained).toContain(expected.replace(/\s/g, ""))
      }
    } finally {
      response.resolve(Response.json(true))
      harness.instance.unmount()
      harness.instance.cleanup()
      if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
    }
  },
  15_000,
)

test.each(["0", "1"])(
  "first prompt echoes during session creation and preserves MCP output (fullscreen=%s)",
  async (fullscreen) => {
    const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    const createResponse = Promise.withResolvers<Response>()
    const listResponse = Promise.withResolvers<Response>()
    const promptResponse = Promise.withResolvers<Response>()
    const created = session("first-prompt", "First prompt")
    const prompts: { id: string; prompt: { text: string } }[] = []
    const fallback = agentsFetch()
    let creating = false
    let enabling = false
    const harness = renderTestApp({
      columns: 140,
      trackState: true,
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session" && value.method === "POST") {
          creating = true
          return createResponse.promise
        }
        if (pathname === "/session") return creating ? listResponse.promise : Response.json([])
        if (pathname === `/api/session/${created.id}/prompt`) {
          prompts.push(await value.json())
          return promptResponse.promise
        }
        if (pathname === `/api/session/${created.id}/message`) return Response.json({ data: [], cursor: {} })
        if (pathname === "/mcp/inspect")
          return Response.json({
            "pdf-mcp": {
              status: enabling ? "failed" : "disabled",
              error: "PDF_CONNECTION_TIMEOUT",
              command: ["node", "pdf.js"],
            },
          })
        if (pathname === "/mcp/pdf-mcp/enabled") {
          enabling = true
          return Response.json(true)
        }
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
      for (const character of "/mcp enable pdf-mcp") harness.stdin.write(character)
      harness.stdin.write("\r")
      await waitForFrame(
        harness,
        (frame) =>
          /[❯>]\/mcpenablepdf-mcp/.test(frame) &&
          frame.includes("PDF_CONNECTION_TIMEOUT") &&
          frame.includes("MessageStodex"),
      )
      for (const character of "FIRST_PROMPT_ECHO") harness.stdin.write(character)
      harness.stdin.write("\r")
      await waitFor(() => creating)
      const processing = await waitForFrame(
        harness,
        (frame) => /[❯>]FIRST_PROMPT_ECHO/.test(frame) && frame.includes("MessageStodex"),
      )
      expect(processing.split("FIRST_PROMPT_ECHO")).toHaveLength(2)
      expect(processing).toMatch(/\(\d+s\)/)
      expect(harness.appState()?.sessionID).toBeUndefined()
      expect(prompts).toHaveLength(0)
      createResponse.resolve(Response.json(created))
      // Neither the session list nor prompt admission has completed yet.
      await waitFor(() => prompts.length === 1)
      const ready = await waitForFrame(
        harness,
        (frame) => frame.includes("FIRST_PROMPT_ECHO") && frame.includes("PDF_CONNECTION_TIMEOUT"),
      )
      expect(ready.split("FIRST_PROMPT_ECHO")).toHaveLength(2)
      if (fullscreen === "1") expect(ready).toMatch(/[❯>]\/mcpenablepdf-mcp/)
      expect(harness.appState()?.sessions.some((session) => session.id === created.id)).toBe(true)
      const messages = harness.appState()?.messages[created.id] ?? []
      expect(messages.filter((message) => message.info.role === "user")).toHaveLength(1)
      expect(messages[0]?.info.id).toBe(prompts[0]?.id)
      expect(prompts[0]?.prompt.text).toBe("FIRST_PROMPT_ECHO")
      // Scrollback mode does not reprint already committed output on each frame.
      // The transcript must still contain it after adopting the first session.
      harness.stdin.write("\u000f")
      const transcript = await waitForFrame(
        harness,
        (frame) =>
          /[❯>]\/mcpenablepdf-mcp/.test(frame) &&
          frame.includes("FIRST_PROMPT_ECHO") &&
          frame.includes("PDF_CONNECTION_TIMEOUT"),
      )
      expect(transcript.split("FIRST_PROMPT_ECHO")).toHaveLength(2)
    } finally {
      createResponse.resolve(Response.json(created))
      listResponse.resolve(Response.json([created]))
      promptResponse.resolve(Response.json({}))
      harness.instance.unmount()
      harness.instance.cleanup()
      if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
    }
  },
  15_000,
)

test("first prompt echoes while startup metadata is still loading", async () => {
  const response = Promise.withResolvers<Response>()
  const fallback = agentsFetch()
  const created = session("startup-prompt", "Startup prompt")
  let prompts = 0
  let creations = 0
  const harness = renderTestApp({
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/config/providers") return response.promise
      if (pathname === "/session" && value.method === "POST") {
        creations++
        return Response.json(created)
      }
      if (pathname === `/api/session/${created.id}/prompt`) {
        prompts++
        return Response.json({})
      }
      if (pathname === `/api/session/${created.id}/message`) return Response.json({ data: [], cursor: {} })
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
    for (const character of "STARTUP_PROMPT_ECHO") harness.stdin.write(character)
    harness.stdin.write("\r")
    const processing = await waitForFrame(
      harness,
      (frame) => /[❯>]STARTUP_PROMPT_ECHO/.test(frame) && frame.includes("MessageStodex"),
    )
    expect(processing.split("STARTUP_PROMPT_ECHO")).toHaveLength(2)
    expect(harness.appState()?.loading).toBe(true)
    expect(creations).toBe(0)
    response.resolve(await fallback(new Request("http://stodex.test/config/providers")))
    await waitFor(() => prompts === 1)
    expect(creations).toBe(1)
    const ready = await currentFrame(harness)
    expect(ready.split("STARTUP_PROMPT_ECHO")).toHaveLength(2)
  } finally {
    response.resolve(Response.json({ providers: [], default: {} }))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("first prompt clears its processing echo when session creation fails", async () => {
  const response = Promise.withResolvers<Response>()
  const fallback = agentsFetch()
  let creating = false
  const harness = renderTestApp({
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      if (new URL(value.url).pathname === "/session" && value.method === "POST") {
        creating = true
        return response.promise
      }
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
    for (const character of "FAILED_FIRST_PROMPT") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => creating)
    await waitForFrame(harness, (frame) => /[❯>]FAILED_FIRST_PROMPT/.test(frame) && frame.includes("MessageStodex"))
    response.reject(new Error("SESSION_CREATE_FAILURE"))
    await waitForFrame(
      harness,
      (frame) => frame.includes("SESSION_CREATE_FAILURE") && !frame.includes("FAILED_FIRST_PROMPT"),
    )
  } finally {
    response.resolve(Response.json({}))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test.each(["connected", "empty", "failed"])(
  "the MCP slash command displays loading and its %s result",
  async (result) => {
    const response = Promise.withResolvers<Response>()
    const fallback = agentsFetch()
    const harness = renderTestApp({
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        if (new URL(value.url).pathname === "/mcp/inspect") return response.promise
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
      for (const character of "/mcp") harness.stdin.write(character)
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("ManageMCPservers") && frame.includes("LoadingMCPservers"))
      if (result === "failed") response.reject(new Error("MCP inspection unavailable"))
      else
        response.resolve(
          Response.json(
            result === "empty"
              ? {}
              : {
                  alpha: { status: "connected", command: ["node", "server.js"], scope: "project", tools: [] },
                },
          ),
        )
      await waitForFrame(harness, (frame) =>
        frame.includes(
          result === "empty" ? "NoMCPserversconfigured" : result === "failed" ? "MCPinspectionunavailable" : "alpha",
        ),
      )
      expect(await currentFrame(harness)).toContain("ManageMCPservers")
      harness.stdin.write("\u001b")
      await waitForFrame(harness, (frame) => frame.includes("MessageStodex") && !frame.includes("ManageMCPservers"))
    } finally {
      response.resolve(Response.json({}))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test.each([false, true])(
  "the MCP slash command ignores late requests after Escape (failure=%s)",
  async (failure) => {
    const response = Promise.withResolvers<Response>()
    const fallback = agentsFetch()
    let settled = false
    const harness = renderTestApp({
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        if (new URL(value.url).pathname === "/mcp/inspect") {
          try {
            return await response.promise
          } finally {
            settled = true
          }
        }
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
      for (const character of "/mcp") harness.stdin.write(character)
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("LoadingMCPservers"))
      harness.stdin.write("\u001b")
      await waitForFrame(harness, (frame) => frame.includes("MessageStodex") && !frame.includes("ManageMCPservers"))
      if (failure) response.reject(new Error("Late MCP failure"))
      else response.resolve(Response.json({ alpha: { status: "connected" } }))
      await waitFor(() => settled)
      const frame = await currentFrame(harness)
      expect(frame).not.toContain("ManageMCPservers")
      expect(frame).not.toContain("LateMCPfailure")
      expect(frame).toContain("MessageStodex")
    } finally {
      response.resolve(Response.json({}))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test("the Claude /doctor command renders real diagnostics and closes with Escape or Enter", async () => {
  const requested: string[] = []
  const fallback = agentsFetch()
  const harness = renderTestApp({
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      requested.push(pathname)
      if (pathname === "/config/doctor") {
        return Response.json({
          installationType: "development",
          version: "doctor-test",
          installationPath: "D:\\techCode",
          invokedBinary: "D:\\bin\\stodex.exe",
          configInstallMethod: "unknown",
          ripgrepStatus: { working: true, mode: "system", systemPath: "D:\\bin\\rg.exe" },
          multipleInstallations: [{ type: "development", path: "D:\\bin\\stodex.exe" }],
          warnings: [],
          environmentVariables: [],
          pluginErrors: ["DOCTOR_PLUGIN_ERROR"],
          agentParseErrors: [{ path: "broken-agent.md", error: "DOCTOR_AGENT_ERROR" }],
        })
      }
      if (pathname.startsWith("/config/permission-source/")) {
        return Response.json({ permission: {} })
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return fallback(value)
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/doctor") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    harness.stdin.write("\r")
    const first = await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Diagnostics") && frame.includes("DOCTOR_PLUGIN_ERROR") && frame.includes("DOCTOR_AGENT_ERROR"),
    )
    expect(first).toContain("Currentlyrunning:development(doctor-test)")
    expect(requested).toContain("/config/doctor")

    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("shift+tabtocycle") && !frame.includes("Diagnostics"))

    for (const character of "/doctor") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Diagnostics") && frame.includes("PressEntertocontinue"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("shift+tabtocycle") && !frame.includes("Diagnostics"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("the Claude /ide command discovers lockfiles, configures the real session MCP boundary, and disconnects", async () => {
  const configHome = await mkdtemp(join(tmpdir(), "stodex-ide-app-"))
  const previousTerminal = process.env.TERM_PROGRAM
  process.env.TERM_PROGRAM = "Windows_Terminal"
  await mkdir(join(configHome, "ide"), { recursive: true })
  await writeFile(
    join(configHome, "ide", "43001.lock"),
    JSON.stringify({
      workspaceFolders: [process.cwd()],
      pid: process.pid,
      ideName: "Cursor",
      transport: "ws",
      authToken: "IDE_AUTH_TOKEN",
    }),
  )
  const current = session("ide-session", "IDE session")
  const requests: Request[] = []
  const fallback = agentsFetch()
  const harness = renderTestApp({
    args: { sessionID: current.id },
    configDirectory: configHome,
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({ [current.id]: { type: "idle" } })
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Response.json([])
      }
      if (pathname === `/mcp/session/${current.id}`) {
        requests.push(value.clone())
        return value.method === "POST" ? Response.json({ ide: { status: "connected" } }) : Response.json(true)
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return fallback(value)
    },
  })
  try {
    await waitFor(() => harness.appState()?.sessionID === current.id)
    for (const character of "/ide") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("SelectIDE") && frame.includes("Cursor"))
    harness.stdin.write("\u001b[A")
    await Bun.sleep(30)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("ConnectedtoCursor"))

    const configure = requests.find((request) => request.method === "POST")
    expect(configure).toBeDefined()
    expect(await configure!.json()).toEqual({
      servers: {
        ide: {
          type: "websocket",
          url: "ws://127.0.0.1:43001",
          headers: { "X-Claude-Code-Ide-Authorization": "IDE_AUTH_TOKEN" },
        },
      },
      strict: false,
    })

    for (const character of "/ide") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("SelectIDE") && frame.includes("None"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("IDEselectioncancelled") && !frame.includes("SelectIDE"))

    for (const character of "/ide") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("SelectIDE") && frame.includes("None"))
    harness.stdin.write("\u001b[B")
    await Bun.sleep(30)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("DisconnectedfromCursor"))
    expect(requests.some((request) => request.method === "DELETE")).toBe(true)
    expect(harness.appState()?.ideConnections[current.id]).toBeUndefined()
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    await rm(configHome, { recursive: true, force: true })
    if (previousTerminal === undefined) delete process.env.TERM_PROGRAM
    else process.env.TERM_PROGRAM = previousTerminal
  }
}, 15_000)

test("the Claude /heapdump command invokes the Stodex TUI and server snapshot boundary", async () => {
  let calls = 0
  const harness = renderTestApp({
    onSnapshot: async () => {
      calls++
      return ["D:\\dumps\\tui.heapsnapshot", "D:\\dumps\\server.heapsnapshot"]
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/heapdump") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    harness.stdin.write("\r")
    const output = await waitForFrame(
      harness,
      (frame) => frame.includes("D:\\dumps\\tui.heapsnapshot") && frame.includes("D:\\dumps\\server.heapsnapshot"),
    )
    expect(output).not.toContain("Failedtocreateheapdump")
    expect(calls).toBe(1)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the Claude /terminal-setup command uses the source native CSI-u result", async () => {
  const previousTerminal = process.env.TERM_PROGRAM
  const previousCursor = process.env.CURSOR_TRACE_ID
  const previousAskpass = process.env.VSCODE_GIT_ASKPASS_MAIN
  process.env.TERM_PROGRAM = "WezTerm"
  delete process.env.CURSOR_TRACE_ID
  delete process.env.VSCODE_GIT_ASKPASS_MAIN
  const harness = renderTestApp()
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/terminal-setup") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    harness.stdin.write("\r")
    await waitForFrame(
      harness,
      (frame) => frame.includes("Shift+EnterisnativelysupportedinWezTerm") && frame.includes("Noconfigurationneeded"),
    )
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousTerminal === undefined) delete process.env.TERM_PROGRAM
    else process.env.TERM_PROGRAM = previousTerminal
    if (previousCursor === undefined) delete process.env.CURSOR_TRACE_ID
    else process.env.CURSOR_TRACE_ID = previousCursor
    if (previousAskpass === undefined) delete process.env.VSCODE_GIT_ASKPASS_MAIN
    else process.env.VSCODE_GIT_ASKPASS_MAIN = previousAskpass
  }
})

test("the Claude /insights command uses isolated bounded queries and writes the local source report", async () => {
  const config = await mkdtemp(join(tmpdir(), "stodex-insights-app-"))
  const start = Date.UTC(2026, 0, 1, 9)
  const current = {
    ...session("insights-session", "Insights session"),
    agent: "general",
    model: { providerID: "test", id: "model" },
    time: { created: start, updated: start + 5 * 60_000 },
  }
  const messages = [
    userMessage(current.id, "Please analyze usage", "one"),
    assistantMessage(current.id, "Done", 100, 20, 0),
    userMessage(current.id, "Great, continue", "two"),
  ]
  const firstFacet = Promise.withResolvers<Response>()
  const queries: Array<{ question: string; maxOutputTokens?: number }> = []
  const fallback = agentsFetch()
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/experimental/session") return Response.json([current])
      if (pathname === "/session/status") return Response.json({ [current.id]: { type: "idle" } })
      if (pathname === `/session/${current.id}/message`) return Response.json(messages)
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === "/path")
        return Response.json({
          home: config,
          state: join(config, "state"),
          config,
          worktree: "D:\\techCode",
          directory: "D:\\techCode",
        })
      if (pathname === `/session/${current.id}/btw`) {
        const body = (await value.clone().json()) as { question: string; maxOutputTokens?: number }
        queries.push(body)
        if (body.maxOutputTokens === 4096 && queries.length === 1) return firstFacet.promise
        return Response.json("{}")
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return fallback(value)
    },
  })
  try {
    await waitFor(() => harness.appState()?.sessionID === current.id)
    for (const character of "/insights") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Analyzingyoursessions..."))
    firstFacet.resolve(
      Response.json(
        JSON.stringify({
          underlying_goal: "Analyze usage",
          goal_categories: { analyze_data: 1 },
          outcome: "fully_achieved",
          user_satisfaction_counts: { happy: 1 },
          claude_helpfulness: "very_helpful",
          session_type: "single_task",
          friction_counts: {},
          friction_detail: "",
          primary_success: "good_explanations",
          brief_summary: "Usage was analyzed.",
        }),
      ),
    )
    const frame = await waitForFrame(
      harness,
      (value) => value.includes("Yourshareableinsightsreportisready:") && value.includes("report.html"),
      10_000,
    )
    expect(frame).toContain("Wanttodigintoanysectionortryoneofthesuggestions?")
    expect(queries[0]?.maxOutputTokens).toBe(4096)
    expect(queries.filter((query) => query.maxOutputTokens === 8192)).toHaveLength(8)
    expect(await Bun.file(join(config, "usage-data", "report.html")).exists()).toBe(true)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    await rm(config, { recursive: true, force: true })
  }
}, 20_000)

test("shift+tab cycles through all four CCB permission mode footers", async () => {
  const harness = renderTestApp({ trackPermissionMode: true })
  try {
    await waitForFrame(harness, (frame) => frame.includes("⏸manualmodeon"))

    harness.stdin.write("\u001b[Z")
    await waitFor(() => harness.permissionMode() === "acceptEdits")

    harness.stdin.write("\u001b[Z")
    await waitFor(() => harness.permissionMode() === "plan")

    harness.stdin.write("\u001b[Z")
    await waitFor(() => harness.permissionMode() === "auto")

    harness.stdin.write("\u001b[Z")
    await waitFor(() => harness.permissionMode() === "default")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("resumed conversation responds to shift+tab while saving and remains usable after a failed host close", async () => {
  const previous = session("mode-previous", "Previous conversation", undefined, undefined, "general")
  const selected = session("mode-selected", "Mode delay conversation", undefined, undefined, "general")
  const sessions = new Map([previous, selected].map((item) => [item.id, item]))
  const gate = Promise.withResolvers<void>()
  const fallback = agentsFetch()
  const saves: string[] = []
  const closes: string[] = []
  const exits: boolean[] = []
  const harness = renderTestApp({
    args: { sessionID: previous.id },
    trackState: true,
    onExit: () => exits.push(true),
    host: {
      connect: async () => ({ url: "http://same-host.invalid", headers: {} }),
      release: async () => {},
      close: async (id) => {
        closes.push(id)
        if (id === selected.id && closes.filter((value) => value === id).length === 1)
          throw new Error("The Session host is alive but unavailable; retry closing it")
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if ((pathname === "/session" || pathname === "/experimental/session")) return Response.json([sessions.get(selected.id), sessions.get(previous.id)])
      const current = [...sessions.values()].find((item) => pathname === `/session/${item.id}`)
      if (current && value.method === "GET") return Response.json(current)
      if (current && value.method === "PATCH") {
        const body = (await value.json()) as {
          metadata?: Record<string, unknown>
          permission?: typeof current.permission
        }
        const mode = body.metadata?.permissionMode
        if (current.id === selected.id && typeof mode === "string") {
          saves.push(mode)
          if (mode === "acceptEdits") await gate.promise
        }
        const updated = { ...current, ...body }
        sessions.set(current.id, updated)
        return Response.json(updated)
      }
      if (pathname === `/session/${previous.id}/message`)
        return Response.json([userMessage(previous.id, "PREVIOUS_MODE_HISTORY")])
      if (pathname === `/session/${selected.id}/message`)
        return Response.json([userMessage(selected.id, "RESUMED_MODE_HISTORY")])
      return fallback(value)
    },
  })
  const command = (value: string) => {
    for (const character of value) harness.stdin.write(character)
    harness.stdin.write("\r")
  }
  try {
    await waitForFrame(harness, (frame) => frame.includes("PREVIOUS_MODE_HISTORY"))
    command("/resume")
    await waitForFrame(harness, (frame) => frame.includes("Modedelayconversation") && frame.includes("ResumeSession"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("RESUMED_MODE_HISTORY") && frame.includes("manualmodeon"))
    harness.stdin.write("\u001b[Z")
    await waitForFrame(harness, (frame) => frame.includes("accepteditson") && !frame.includes("saving"))
    await waitFor(() => saves.includes("acceptEdits"))
    harness.stdin.write("\u001b[Z")
    await waitForFrame(harness, (frame) => frame.includes("planmodeon") && !frame.includes("saving"))
    harness.stdin.write("\u001b[Z")
    await waitForFrame(harness, (frame) => frame.includes("automodeon") && !frame.includes("saving"))
    expect(harness.appState()?.permissionMode).toBe("default")
    expect(saves.filter((mode) => mode !== "default")).toEqual(["acceptEdits"])
    gate.resolve()
    await waitFor(
      () => harness.appState()?.permissionMode === "auto" && !harness.appState()?.permissionModePending?.[selected.id],
    )
    await waitForFrame(harness, (frame) => frame.includes("automodeon") && !frame.includes("saving"))
    expect(saves.filter((mode) => mode !== "default")).toEqual(["acceptEdits", "auto"])
    expect(sessions.get(selected.id)?.metadata?.permissionMode).toBe("auto")
    command("/exit")
    await waitForFrame(
      harness,
      (frame) => frame.includes("Failedtocloseagentruntime:") && frame.includes("alivebutunavailable"),
    )
    expect(exits).toEqual([])
    expect(harness.appState()?.sessionID).toBe(selected.id)
    harness.stdin.write("\u001b[Z")
    await waitForFrame(harness, (frame) => frame.includes("manualmodeon"))
    command("/exit")
    await waitFor(() => exits.length === 1)
    expect(closes.filter((id) => id === previous.id)).toHaveLength(1)
    expect(closes.filter((id) => id === selected.id)).toHaveLength(2)
  } finally {
    gate.resolve()
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test("the effort slash command opens Claude's model effort control", async () => {
  const harness = renderTestApp()
  try {
    await waitFor(() => text(harness.chunks).includes("MessageStodex")).catch((error) => {
      throw new Error(`${error}\noutput: ${text(harness.chunks).slice(-5000)}`)
    })
    const submittedAt = harness.chunks.length
    for (const character of "/effort") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Effortnotsupported")).catch((error) => {
      throw new Error(`${error}\noutput: ${text(harness.chunks).slice(-5000)}`)
    })

    const output = frontScreen(harness).replace(/\s/g, "")
    expect(output).toContain("Effort")
    expect(output).toContain("Effortnotsupported")
    expect(output).not.toContain("Faster")
    expect(output).not.toContain("ultracode")
    expect(output).not.toContain("Effortlevel:auto")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test("the resume slash command finishes with Claude's empty result instead of leaving an empty panel", async () => {
  const harness = renderTestApp({ fetch: agentsFetch() })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/resume") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    const frame = await waitForFrame(harness, (value) => value.includes("Noconversationsfoundtoresume"))
    expect(frame).not.toContain("ResumeSession")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["failure", "events", "out-of-order"])(
  "session list refresh preserves live data after %s",
  async (scenario) => {
    const root = session("list-root", "ROOT")
    const child = session("list-child", "CHILD", root.id)
    const grandchild = session("list-grandchild", "GRANDCHILD", child.id)
    const other = session("list-other", "OLD_TITLE")
    const removed = session("list-removed", "DELETED")
    const gates = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
    const fallback = agentsFetch()
    let requests = 0
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderTestApp({
      args: { sessionID: root.id },
      trackActions: true,
      trackState: true,
      events: {
        subscribe: async (callback) => {
          emit = callback
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        if (new URL(value.url).pathname === "/session") {
          const index = requests++
          return index === 0 ? Response.json([root, child, grandchild, other, removed]) : gates[index - 1]!.promise
        }
        return fallback(value)
      },
    })
    try {
      await waitFor(() => harness.appState()?.sessionID === root.id && !harness.appState()?.loading)
      const before = harness.appState()!.sessions
      const first = harness.appActions()!.refreshSessions()
      const outcome = first.then(
        () => null,
        (error: unknown) => error,
      )
      await waitFor(() => requests === 2)
      if (scenario === "failure") {
        gates[0]!.resolve(new Response("unavailable", { status: 503 }))
        expect(await outcome).not.toBeNull()
        expect(harness.appState()!.sessions).toBe(before)
        return
      }
      if (scenario === "events") {
        emit({
          directory: root.directory,
          payload: { type: "session.updated", properties: { info: { ...other, title: "NEW_TITLE" } } },
        })
        emit({ directory: root.directory, payload: { type: "session.deleted", properties: { info: removed } } })
        gates[0]!.resolve(Response.json([other, removed]))
      }
      if (scenario === "out-of-order") {
        const second = harness.appActions()!.refreshSessions()
        await waitFor(() => requests === 3)
        gates[1]!.resolve(Response.json([{ ...other, title: "NEW_TITLE" }]))
        await second
        gates[0]!.resolve(Response.json([other, removed]))
      }
      expect(await outcome).toBeNull()
      await waitFor(() => harness.appState()!.sessions.find((item) => item.id === other.id)?.title === "NEW_TITLE")
      expect(harness.appState()!.sessions.find((item) => item.id === other.id)?.title).toBe("NEW_TITLE")
      expect(harness.appState()!.sessions.some((item) => item.id === removed.id)).toBe(false)
      expect(harness.appState()!.sessions.some((item) => item.id === root.id)).toBe(true)
      expect(harness.appState()!.sessions.some((item) => item.id === child.id)).toBe(true)
      expect(harness.appState()!.sessions.some((item) => item.id === grandchild.id)).toBe(true)
    } finally {
      gates.forEach((gate) => gate.resolve(Response.json([])))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test.each(["history-error", "runtime-error", "cancel-history"])(
  "resume on a shared connection preserves the conversation after %s",
  async (scenario) => {
    const previous = session("shared-resume-previous", "Original conversation")
    const selected = session("shared-resume-selected", "Target conversation")
    const fallback = agentsFetch()
    const gate = Promise.withResolvers<void>()
    let restoring = false
    let fail = true
    let reads = 0
    const harness = renderTestApp({
      args: { sessionID: previous.id },
      trackState: true,
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if ((pathname === "/session" || pathname === "/experimental/session")) return Response.json([selected, previous])
        if (pathname === `/session/${selected.id}` && value.method === "GET") return Response.json(selected)
        if (pathname === `/session/${previous.id}`) return Response.json(previous)
        if (pathname === `/session/${previous.id}/message`)
          return Response.json([userMessage(previous.id, "ORIGINAL_HISTORY_VISIBLE", 1)])
        if (pathname === `/session/${selected.id}/message`) {
          if (restoring) {
            reads++
            if (scenario === "cancel-history") await gate.promise
            if (scenario === "history-error" && fail) return new Response("history unavailable", { status: 503 })
          }
          return Response.json([userMessage(selected.id, "TARGET_HISTORY_READY", 1)])
        }
        if (
          pathname === `/api/session/${selected.id}/runtime/open` &&
          restoring &&
          scenario === "runtime-error" &&
          fail
        ) {
          return new Response("runtime unavailable", { status: 503 })
        }
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("ORIGINAL_HISTORY_VISIBLE"))
      for (const character of "/resume") harness.stdin.write(character)
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("Targetconversation") && frame.includes("ResumeSession"))
      restoring = true
      harness.stdin.write("\r")
      await waitFor(() => reads > 0)
      if (scenario === "cancel-history") {
        await waitForFrame(harness, (frame) => frame.includes("Resumingconversation"))
        harness.stdin.write("\u001b")
        await waitForFrame(
          harness,
          (frame) =>
            frame.includes("ORIGINAL_HISTORY_VISIBLE") &&
            !frame.includes("Resumingconversation") &&
            !frame.includes("ResumeSession"),
        )
        gate.resolve()
        await waitFor(() => Boolean(harness.appState()?.messages[selected.id]?.length))
        expect(harness.appState()?.sessionID).toBe(previous.id)
        expect(frontScreen(harness)).not.toContain("TARGET_HISTORY_READY")
        return
      }
      await waitForFrame(
        harness,
        (frame) =>
          frame.includes("ResumeSession") &&
          !frame.includes("Restoringconversation") &&
          frame.includes(scenario === "history-error" ? "503" : "runtimeunavailable"),
      )
      expect(harness.appState()?.sessionID).toBe(previous.id)
      fail = false
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("TARGET_HISTORY_READY") && !frame.includes("ResumeSession"))
      expect(harness.appState()?.sessionID).toBe(selected.id)
    } finally {
      gate.resolve()
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  20_000,
)

test.skipIf(!process.env.STODEX_RESUME_BENCHMARK)(
  "resume performance benchmark",
  async () => {
    const previousEnv = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = "1"
    try {
      for (const scenario of [
        { name: "short-warm", count: 201, connectMs: 0, listMs: 0 },
        { name: "long-warm", count: 1001, connectMs: 0, listMs: 0 },
        { name: "long-cold-simulated", count: 1001, connectMs: 500, listMs: 0 },
        { name: "long-slow-list-simulated", count: 1001, connectMs: 0, listMs: 500 },
      ]) {
        const samples: { elapsedMs: number; pages: number; runtimeOpens: number; listReads: number }[] = []
        for (let run = 0; run < 8; run++) {
          const previous = session("bench-previous", "Original conversation")
          const selected = session("bench-selected", "Benchmark conversation")
          const messages: SessionMessage[] = Array.from({ length: scenario.count }, (_, index) => ({
            id: `bench-${index}`,
            type: "user",
            text:
              index === scenario.count - 1
                ? "BENCHMARK_HISTORY_READY"
                : `Request ${index}: inspect the session history and preserve all messages.`,
            time: { created: index + 2 },
          }))
          const fallback = agentsFetch()
          let measuring = false
          let pages = 0
          let runtimeOpens = 0
          let listReads = 0
          const loaded = new Set<string>()
          const server = Bun.serve({
            port: 0,
            fetch: async (request) => {
              const url = new URL(request.url)
              if (url.pathname === "/global/event")
                return new Response(
                  new ReadableStream({
                    start(controller) {
                      controller.enqueue(
                        new TextEncoder().encode(
                          `data: ${JSON.stringify({ payload: { type: "server.connected", properties: {} } })}\n\n`,
                        ),
                      )
                    },
                  }),
                  { headers: { "Content-Type": "text/event-stream" } },
                )
              if ((url.pathname === "/session" || url.pathname === "/experimental/session")) {
                if (measuring) {
                  listReads++
                  if (scenario.listMs) await Bun.sleep(scenario.listMs)
                }
                return Response.json([selected, previous])
              }
              if (url.pathname === `/api/session/${selected.id}/runtime/open`) runtimeOpens++
              if (url.pathname === `/session/${selected.id}`) return Response.json(selected)
              if (url.pathname === `/session/${previous.id}`) return Response.json(previous)
              if (url.pathname === `/session/${previous.id}/message`)
                return Response.json([userMessage(previous.id, "BENCHMARK_ORIGINAL")])
              if (url.pathname === `/session/${selected.id}/message`) return Response.json([])
              if (url.pathname === `/api/session/${selected.id}/message`) {
                const limit = Number(url.searchParams.get("limit"))
                if (limit === 1) return Response.json({ data: messages.slice(-1), cursor: {} })
                if (measuring) pages++
                const offset = Number(url.searchParams.get("cursor") ?? 0)
                if (measuring) messages.slice(offset, offset + limit).forEach((message) => loaded.add(message.id))
                return Response.json({
                  data: messages.slice(offset, offset + limit),
                  cursor: offset + limit < messages.length ? { next: String(offset + limit) } : {},
                })
              }
              return fallback(request)
            },
          })
          const harness = renderTestApp({
            root: true,
            columns: 100,
            rows: 30,
            args: { sessionID: previous.id },
            host: {
              connect: async () => {
                if (scenario.connectMs) await Bun.sleep(scenario.connectMs)
                return { url: server.url.toString(), headers: {} }
              },
              release: async () => {},
            },
            fetch: (request, init) => {
              const value = request instanceof Request ? request : new Request(request, init)
              const url = new URL(value.url)
              return fetch(new Request(new URL(url.pathname + url.search, server.url), value))
            },
          })
          try {
            await waitForFrame(harness, (frame) => frame.includes("BENCHMARK_ORIGINAL"))
            for (const character of "/resume") harness.stdin.write(character)
            harness.stdin.write("\r")
            await waitForFrame(
              harness,
              (frame) => frame.includes("Benchmarkconversation") && frame.includes("ResumeSession"),
            )
            measuring = true
            const start = performance.now()
            harness.stdin.write("\r")
            while (!frontScreen(harness).includes("BENCHMARK_HISTORY_READY")) {
              if (performance.now() - start > 15000) throw new Error("Benchmark resume timed out")
              await Bun.sleep(5)
            }
            // Exclude one warm-up per scenario; time the actual rendered frame.
            if (run > 0)
              samples.push({
                elapsedMs: Math.round((performance.now() - start) * 10) / 10,
                pages,
                runtimeOpens,
                listReads,
              })
            expect(loaded.size).toBe(scenario.count)
          } finally {
            harness.instance.unmount()
            harness.instance.cleanup()
            server.stop(true)
          }
        }
        console.log(
          "RESUME_BENCHMARK",
          JSON.stringify({ version: process.env.STODEX_RESUME_BENCHMARK, scenario, samples }),
        )
      }
    } finally {
      if (previousEnv === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previousEnv
    }
  },
  180000,
)

test.each([
  "history",
  "narrow-history",
  "paged-history",
  "bootstrap",
  "children",
  "slow-list",
  "list-failure",
  "worktree",
  "worktree-pending-runtime",
  "parallel-initial",
  "stale-directory",
  "stale-worktree",
  "runtime-early-error",
  "initial-get-error",
  "prefetched-scroll",
  "prefetched-tall-content",
  "prefetched-fork",
  "prefetched-runtime-error",
  "prefetched-core-error",
  "connect-history",
  "source-fallback",
  "hung-source",
  "connect-error",
  "history-error",
  "cancel-history",
  "cancel-initial",
  "cancel-worktree-runtime",
  "cancel-connect",
  "cancel-connect-retry",
  "cancel-retry",
  "live-update",
  "older-update",
  "older-legacy-update",
  "older-tool-update",
  "reconnect-update",
])(
  "resume host transition preserves the screen and recovers from %s",
  async (scenario) => {
    const previousEnv = process.env.CLAUDE_CODE_NO_FLICKER
    const previousColor = chalk.level
    chalk.level = 3
    process.env.CLAUDE_CODE_NO_FLICKER = "1"
    const previous = session("resume-previous", "Original conversation")
    const selected = session(
      "resume-selected",
      "Target conversation",
      undefined,
      scenario.includes("worktree") && scenario !== "stale-worktree"
        ? { sessionWorktree: {} }
        : scenario === "prefetched-fork"
          ? {
              forkTranscript: {
                querySource: "agent:builtin:general",
                messages: [{ role: "user", content: "INHERITED_PREFETCHED_READY" }],
              },
            }
          : undefined,
    )
    const gate = Promise.withResolvers<void>()
    const runtimeGate = Promise.withResolvers<void>()
    const releaseGate = Promise.withResolvers<void>()
    const fallback = agentsFetch()
    const released: string[] = []
    const sourceWrites: string[] = []
    const targetWrites: string[] = []
    const sourceHistorySignals: AbortSignal[] = []
    let attempts = 0
    let settledConnections = 0
    let legacyReads = 0
    let projectedReads = 0
    let providerReads = 0
    let providerAborts = 0
    const providerDirectories: (string | null)[] = []
    let runtimeOpens = 0
    let runtimeCompleted = false
    let runtimeAborts = 0
    let sessionReads = 0
    let sourceMetadataReads = 0
    let listReads = 0
    let connected = false
    let connections = 0
    let navigating = false
    const frames: string[] = []
    const failedReads = { legacy: 0, projected: 0, providers: 0 }
    const missed: SessionMessage = {
      id: "missed-during-attach",
      type: "user",
      text: "MISSED_DURING_ATTACH",
      time: { created: 2 },
    }
    const pages: SessionMessage[] = Array.from({ length: 201 }, (_, index) => ({
      id: `page-${index}`,
      type: "user",
      text:
        index === 200 ? "TARGET_HISTORY_READY" : index === 0 ? "FIRST_PREFETCHED_HISTORY" : `History message ${index}`,
      time: { created: index + 2 },
    }))
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const pathname = new URL(request.url).pathname
        if (request.method !== "GET" && !pathname.endsWith("/runtime/open")) targetWrites.push(pathname)
        if (pathname === "/global/event") {
          connected = true
          connections++
          const event = `data: ${JSON.stringify({ payload: { type: "server.connected", properties: {} } })}\n\n`
          return new Response(
            scenario === "reconnect-update" && connections === 1
              ? event
              : new ReadableStream({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode(event))
                  },
                }),
            { headers: { "Content-Type": "text/event-stream" } },
          )
        }
        if (pathname === "/config/providers") {
          providerReads++
          providerDirectories.push(new URL(request.url).searchParams.get("directory"))
          if (scenario.startsWith("worktree")) {
            expect(sessionReads).toBe(2)
            expect(new URL(request.url).searchParams.get("directory")).toBe("D:/restored-worktree")
          }
          if (scenario === "bootstrap" || (scenario === "cancel-retry" && attempts === 1)) await gate.promise
          if (scenario === "cancel-connect-retry" && attempts === 2) await releaseGate.promise
          if (scenario === "prefetched-core-error" && attempts === 1)
            return new Response("PREFETCHED_CORE_FAILED", { status: 503 })
          if (scenario === "cancel-initial" || (scenario === "stale-worktree" && providerReads === 1)) {
            request.signal.addEventListener("abort", () => providerAborts++, { once: true })
            await releaseGate.promise
          }
          if (scenario.startsWith("stale-")) {
            if (new URL(request.url).searchParams.get("directory") === "D:/restored-worktree")
              expect(sessionReads).toBe(scenario === "stale-worktree" ? 2 : 1)
            const response = await fallback(request)
            return new Response(
              (await response.text()).replace(
                "DeepSeek V4 Flash (New)",
                new URL(request.url).searchParams.get("directory") === "D:/restored-worktree"
                  ? "PLACEMENT_MODEL_READY"
                  : "STALE_PLACEMENT_MODEL",
              ),
              { headers: { "Content-Type": "application/json" } },
            )
          }
        }
        if (pathname === `/api/session/${selected.id}/runtime/open`) {
          runtimeOpens++
          if (scenario.startsWith("prefetched-")) await runtimeGate.promise
          if (scenario === "prefetched-runtime-error" && attempts === 1)
            return new Response("PREFETCHED_RUNTIME_FAILED", { status: 503 })
          if (scenario === "worktree-pending-runtime" || scenario === "stale-worktree") await runtimeGate.promise
          if (scenario === "cancel-worktree-runtime" || (scenario === "initial-get-error" && attempts === 1)) {
            request.signal.addEventListener("abort", () => runtimeAborts++, { once: true })
            await runtimeGate.promise
          }
          if (scenario === "runtime-early-error" && attempts === 1) {
            await waitFor(() => sessionReads === 1 && providerReads === 1)
            return new Response("EARLY_RUNTIME_FAILED", { status: 503 })
          }
          runtimeCompleted = true
          return Response.json({ data: true })
        }
        if ((pathname === "/session" || pathname === "/experimental/session")) {
          listReads++
          if (scenario === "slow-list") await gate.promise
          if (scenario === "list-failure") return new Response("list unavailable", { status: 503 })
          return Response.json([selected, previous])
        }
        if (pathname === `/session/${selected.id}/children`) {
          if (scenario === "children") await gate.promise
          return Response.json([])
        }
        if (pathname === `/session/${selected.id}`) {
          sessionReads++
          if (scenario.startsWith("prefetched-")) await runtimeGate.promise
          if (scenario === "initial-get-error" && attempts === 1) {
            await waitFor(() => runtimeOpens === 1 && providerReads === 1)
            return new Response("INITIAL_GET_FAILED", { status: 503 })
          }
          if (
            scenario === "parallel-initial" ||
            scenario === "cancel-initial" ||
            scenario.startsWith("stale-") ||
            (scenario === "runtime-early-error" && attempts === 1)
          )
            await gate.promise
          if (scenario === "stale-directory") return Response.json({ ...selected, directory: "D:/restored-worktree" })
          if (scenario === "stale-worktree")
            return Response.json({
              ...selected,
              metadata: { sessionWorktree: {} },
              directory: sessionReads === 1 ? selected.directory : "D:/restored-worktree",
            })
          return Response.json(
            scenario.startsWith("worktree") && runtimeCompleted
              ? { ...selected, directory: "D:/restored-worktree" }
              : selected,
          )
        }
        if (pathname === `/api/session/${selected.id}/message`) {
          if (new URL(request.url).searchParams.get("limit") !== "1") projectedReads++
          if (scenario === "prefetched-tall-content")
            return Response.json({
              data: [
                {
                  id: "tall-prefetched-user",
                  type: "user",
                  text:
                    Array.from({ length: 400 }, (_, index) => `MULTILINE_HISTORY_${index}`).join("\n") +
                    "\nTARGET_HISTORY_READY",
                  time: { created: 2 },
                },
              ],
              cursor: {},
            })
          if (scenario === "prefetched-fork")
            return Response.json({
              data: [
                { id: "inherited-user", type: "user", text: "INHERITED_PREFETCHED_READY", time: { created: 2 } },
                { id: "fork-own-user", type: "user", text: "TARGET_HISTORY_READY", time: { created: 3 } },
              ],
              cursor: {},
            })
          if (scenario === "paged-history" || scenario === "prefetched-scroll" || scenario === "hung-source") {
            const url = new URL(request.url)
            if (url.searchParams.get("limit") === "1") return Response.json({ data: pages.slice(-1), cursor: {} })
            const offset = Number(url.searchParams.get("cursor") ?? 0)
            if (offset === 200 && scenario === "paged-history") await gate.promise
            expect(url.searchParams.get("limit")).toBe("200")
            return Response.json({
              data: pages.slice(offset, offset + 200),
              cursor: offset < 200 ? { next: String(offset + 200) } : {},
            })
          }
          if (scenario === "older-update" || scenario === "reconnect-update")
            return Response.json({
              data: [
                {
                  id: "older",
                  type: "user",
                  text: (scenario === "reconnect-update" ? connections > 1 : connected)
                    ? "OLDER_MESSAGE_UPDATED"
                    : "OLDER_MESSAGE_ORIGINAL",
                  time: { created: 2 },
                },
                { id: "unchanged-tail", type: "user", text: "UNCHANGED_LAST_MESSAGE", time: { created: 3 } },
              ],
              cursor: {},
            })
          if (scenario === "older-tool-update")
            return Response.json({
              data: [
                {
                  id: "older-tool",
                  type: "assistant",
                  agent: "general",
                  model: { providerID: "test", id: "test" },
                  finish: "stop",
                  time: { created: 2, completed: 3 },
                  content: [
                    {
                      id: "older-call",
                      type: "tool",
                      name: "bash",
                      time: { created: 2, completed: 3 },
                      state: {
                        status: "completed",
                        input: { command: "echo result" },
                        structured: {},
                        content: [
                          { type: "text", text: connected ? "OLDER_MESSAGE_UPDATED" : "OLDER_MESSAGE_ORIGINAL" },
                        ],
                      },
                    },
                  ],
                },
                { id: "unchanged-tail", type: "user", text: "UNCHANGED_LAST_MESSAGE", time: { created: 4 } },
              ],
              cursor: {},
            })
          return Response.json({ data: scenario === "live-update" && connected ? [missed] : [], cursor: {} })
        }
        if (pathname === `/session/${selected.id}/message`) {
          legacyReads++
          if (scenario === "history" || scenario === "narrow-history" || scenario === "cancel-history")
            await gate.promise
          if (scenario === "history-error" && attempts === 1) return new Response("unavailable", { status: 503 })
          if (scenario === "older-legacy-update")
            return Response.json([
              userMessage(selected.id, connected ? "OLDER_MESSAGE_UPDATED" : "OLDER_MESSAGE_ORIGINAL", "older"),
              userMessage(selected.id, "TARGET_HISTORY_READY", 1),
            ])
          return Response.json([userMessage(selected.id, "TARGET_HISTORY_READY", 1)])
        }
        return fallback(request)
      },
    })
    const harness = renderTestApp({
      root: true,
      onFrame: () => {
        if (navigating) frames.push(frontScreen(harness))
      },
      columns: scenario === "narrow-history" ? 60 : 100,
      rows: scenario === "narrow-history" ? 18 : 30,
      args: { sessionID: previous.id },
      host: {
        connect: async () => {
          attempts++
          if (
            scenario === "cancel-connect" ||
            scenario === "connect-history" ||
            (scenario === "cancel-connect-retry" && attempts === 1)
          )
            await gate.promise
          if (scenario === "connect-error" && attempts === 1) throw new Error("HOST_CONNECT_FAILED")
          settledConnections++
          return { url: server.url.toString(), headers: {} }
        },
        release: async (id) => {
          released.push(id)
          if (scenario === "cancel-retry" && id === selected.id) await releaseGate.promise
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (navigating && value.method !== "GET") sourceWrites.push(pathname)
        if (pathname === `/session/${selected.id}`) {
          if (navigating) sourceMetadataReads++
          expect(new URL(value.url).searchParams.has("includeForkTranscript")).toBe(false)
          return Response.json(selected)
        }
        if (
          navigating &&
          attempts > 0 &&
          (pathname === `/session/${selected.id}/message` || pathname === `/api/session/${selected.id}/message`)
        ) {
          if (scenario === "hung-source") {
            sourceHistorySignals.push(value.signal)
            await gate.promise
            value.signal.throwIfAborted()
          }
          if (scenario === "source-fallback") return new Response("source unavailable", { status: 503 })
          return fetch(new Request(new URL(pathname + new URL(value.url).search, server.url), value))
        }
        if (pathname === `/session/${previous.id}`) return Response.json(previous)
        if ((pathname === "/session" || pathname === "/experimental/session")) return Response.json([selected, previous])
        if (pathname === `/session/${previous.id}/message`)
          return Response.json([userMessage(previous.id, "ORIGINAL_HISTORY_VISIBLE", 1)])
        if (pathname === `/session/${selected.id}/message`)
          return Response.json([userMessage(selected.id, "TARGET_HISTORY_READY", 1)])
        return fallback(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("ORIGINAL_HISTORY_VISIBLE"))
      for (const character of "/resume") harness.stdin.write(character)
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("Targetconversation") && frame.includes("ResumeSession"))
      const start = harness.chunks.length
      navigating = true
      harness.stdin.write("\r")
      if (scenario === "parallel-initial" || scenario === "worktree-pending-runtime") {
        await waitFor(() => runtimeOpens === 1 && sessionReads === 1)
        await waitForFrame(harness, (frame) => frame.includes("Resumingconversation"))
        if (scenario === "parallel-initial") await waitFor(() => providerReads === 1)
        expect(providerReads).toBe(scenario === "parallel-initial" ? 1 : 0)
        expect(released).toEqual([])
        expect(frontScreen(harness)).toContain("Resume session")
        expect(frontScreen(harness)).toContain("ORIGINAL_HISTORY_VISIBLE")
        expect(frontScreen(harness)).not.toContain("Target conversation")
        expect(frontScreen(harness)).not.toContain("Search…")
        expect(frontScreen(harness)).not.toContain("Read-only")
        expect(frontScreen(harness)).not.toContain("TARGET_HISTORY_READY")
        gate.resolve()
        runtimeGate.resolve()
      }
      if (scenario.startsWith("stale-")) {
        await waitFor(() => runtimeOpens === 1 && sessionReads === 1 && providerReads === 1)
        await waitForFrame(harness, (frame) => frame.includes("Resumingconversation"))
        expect(frontScreen(harness)).toContain("ORIGINAL_HISTORY_VISIBLE")
        expect(frontScreen(harness)).not.toContain("TARGET_HISTORY_READY")
        expect(released).toEqual([])
        gate.resolve()
        if (scenario === "stale-worktree") {
          await Bun.sleep(50)
          expect(providerReads).toBe(1)
          expect(sessionReads).toBe(1)
          expect(frontScreen(harness)).not.toContain("TARGET_HISTORY_READY")
          runtimeGate.resolve()
        }
      }
      if (scenario.startsWith("prefetched-")) {
        await waitFor(
          () =>
            runtimeOpens === 1 && sessionReads === 1 && projectedReads >= (scenario === "prefetched-scroll" ? 2 : 1),
        )
        await waitForFrame(
          harness,
          (frame) => frame.includes("Resumingconversation") && frame.includes("Resumesession"),
        )
        const pendingLines = frontScreen(harness).split("\n")
        const titleRow = pendingLines.findIndex((line) => line.includes("Resume session"))
        expect(pendingLines.findIndex((line) => line.includes("Resuming conversation")) - titleRow).toBe(2)
        expect(pendingLines.slice(titleRow).filter((line) => line.trim())).toHaveLength(2)
        expect(released).toEqual([])
        expect(frontScreen(harness)).not.toContain("Read-only")
        expect(frontScreen(harness)).not.toContain("TARGET_HISTORY_READY")
        expect(frontScreen(harness)).not.toContain("INHERITED_PREFETCHED_READY")
        expect(frontScreen(harness)).not.toContain("MULTILINE_HISTORY_")
        const writes = [sourceWrites.length, targetWrites.length]
        harness.stdin.write("\r")
        harness.stdin.write("\u001b[Z")
        await Bun.sleep(50)
        expect(attempts).toBe(1)
        expect([sourceWrites.length, targetWrites.length]).toEqual(writes)
        expect(frontScreen(harness)).toContain("Resume session")
        expect(frontScreen(harness)).toContain("ORIGINAL_HISTORY_VISIBLE")
        expect(frontScreen(harness)).not.toContain("Target conversation")
        expect(frontScreen(harness)).not.toContain("Search…")
        runtimeGate.resolve()
      }
      if (scenario.startsWith("cancel")) {
        await waitForFrame(harness, (frame) => frame.includes("Resumingconversation"))
        if (scenario === "cancel-history") await waitFor(() => legacyReads >= 1)
        if (scenario === "cancel-initial") await waitFor(() => providerReads === 1 && sessionReads === 1)
        if (scenario === "cancel-worktree-runtime") {
          await waitFor(() => runtimeOpens === 1 && sessionReads === 1)
          expect(providerReads).toBe(0)
          expect(frontScreen(harness)).toContain("Resume session")
          expect(frontScreen(harness)).toContain("ORIGINAL_HISTORY_VISIBLE")
          expect(frontScreen(harness)).not.toContain("Target conversation")
          expect(frontScreen(harness)).not.toContain("Search…")
          expect(frontScreen(harness)).not.toContain("Read-only")
          expect(frontScreen(harness)).not.toContain("TARGET_HISTORY_READY")
        }
        harness.stdin.write("\u001b")
        await waitForFrame(
          harness,
          (frame) =>
            frame.includes("ORIGINAL_HISTORY_VISIBLE") &&
            !frame.includes("ResumeSession") &&
            !frame.includes("Resumingconversation"),
        )
        if (scenario === "cancel-worktree-runtime") {
          await waitFor(() => runtimeAborts === 1)
          expect(sessionReads).toBe(1)
          expect(providerReads).toBe(0)
          runtimeGate.resolve()
        }
        if (scenario === "cancel-connect-retry") {
          navigating = false
          for (const character of "/resume") harness.stdin.write(character)
          harness.stdin.write("\r")
          await waitForFrame(
            harness,
            (frame) => frame.includes("Targetconversation") && frame.includes("ResumeSession"),
          )
          navigating = true
          harness.stdin.write("\r")
          await waitForFrame(harness, (frame) => frame.includes("Resumingconversation"))
          await waitFor(() => providerReads === 1)
          expect(attempts).toBe(2)
          gate.resolve()
          await waitFor(() => settledConnections === 2)
          expect(released).not.toContain(selected.id)
          releaseGate.resolve()
          await waitForFrame(
            harness,
            (frame) => frame.includes("TARGET_HISTORY_READY") && !frame.includes("Resumingconversation"),
          )
          await waitFor(() => released.includes(previous.id))
          expect(released).not.toContain(selected.id)
          expect(frontScreen(harness)).toContain("TARGET_HISTORY_READY")
          return
        }
        gate.resolve()
        if (scenario === "cancel-initial") {
          await waitFor(() => providerAborts === 1)
          releaseGate.resolve()
          await Bun.sleep(50)
          expect(frontScreen(harness)).toContain("ORIGINAL_HISTORY_VISIBLE")
          expect(providerReads).toBe(1)
        }
        await waitFor(() => released.includes(selected.id))
        expect(released).not.toContain(previous.id)
        expect(frontScreen(harness)).not.toContain("TARGET_HISTORY_READY")
        expect(harness.chunks.slice(start).join("")).not.toMatch(/\u001b\[(?:2J|3J|\?1049[hl])/)
        if (scenario === "cancel-retry") {
          navigating = false
          for (const character of "/resume") harness.stdin.write(character)
          harness.stdin.write("\r")
          await waitForFrame(
            harness,
            (frame) => frame.includes("Targetconversation") && frame.includes("ResumeSession"),
          )
          navigating = true
          harness.stdin.write("\r")
          await waitForFrame(harness, (frame) => frame.includes("Resumingconversation"))
          expect(attempts).toBe(1)
          releaseGate.resolve()
          await waitForFrame(
            harness,
            (frame) => frame.includes("TARGET_HISTORY_READY") && !frame.includes("Resumingconversation"),
          )
          expect(attempts).toBe(2)
          expect(released.filter((id) => id === selected.id)).toHaveLength(1)
        }
        return
      }
      if (scenario.endsWith("error")) {
        await waitForFrame(harness, (frame) =>
          frame.includes(
            scenario === "connect-error"
              ? "HOST_CONNECT_FAILED"
              : scenario === "runtime-early-error"
                ? "EARLY_RUNTIME_FAILED"
                : scenario === "prefetched-runtime-error"
                  ? "PREFETCHED_RUNTIME_FAILED"
                  : scenario === "prefetched-core-error"
                    ? "PREFETCHED_CORE_FAILED"
                    : scenario === "initial-get-error"
                      ? "INITIAL_GET_FAILED"
                      : "503",
          ),
        )
        if (scenario === "prefetched-runtime-error") {
          expect(frontScreen(harness)).not.toContain("Read-only")
          expect(frontScreen(harness)).not.toContain("TARGET_HISTORY_READY")
        }
        if (scenario === "initial-get-error") {
          await waitFor(() => runtimeAborts === 1 && released.includes(selected.id))
          expect(providerReads).toBe(1)
          expect(frontScreen(harness)).not.toContain("TARGET_HISTORY_READY")
          runtimeGate.resolve()
        }
        if (scenario === "runtime-early-error") {
          expect(sessionReads).toBe(1)
          expect(providerReads).toBe(1)
          await waitFor(() => released.includes(selected.id))
          expect(frontScreen(harness)).not.toContain("TARGET_HISTORY_READY")
          gate.resolve()
        }
        failedReads.legacy = legacyReads
        failedReads.projected = projectedReads
        failedReads.providers = providerReads
        const ink = instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
          frontFrame: Frame
          stylePool: StylePool
        }
        const lines = frontScreen(harness).split("\n")
        const marker =
          scenario === "connect-error"
            ? "HOST_CONNECT_FAILED"
            : scenario === "runtime-early-error"
              ? "EARLY_RUNTIME_FAILED"
              : scenario === "prefetched-runtime-error"
                ? "PREFETCHED_RUNTIME_FAILED"
                : scenario === "prefetched-core-error"
                  ? "PREFETCHED_CORE_FAILED"
                  : scenario === "initial-get-error"
                    ? "INITIAL_GET_FAILED"
                    : "Could not load"
        const row = lines.findIndex((line) => line.includes(marker))
        const cell = cellAt(ink.frontFrame.screen, lines[row]!.indexOf(marker), row)!
        expect(
          ink.stylePool
            .get(cell.styleId)
            .map((style) => style.code)
            .join(" "),
        ).toContain(`38;2;${getTheme("dark").error.slice(4, -1).replaceAll(",", ";")}`)
        expect(released).not.toContain(previous.id)
        navigating = false
        harness.stdin.write("\u001b")
        await waitForFrame(
          harness,
          (frame) =>
            frame.includes("ORIGINAL_HISTORY_VISIBLE") &&
            !frame.includes("ResumeSession") &&
            !frame.includes("Resumingconversation"),
        )
        for (const character of "/resume") harness.stdin.write(character)
        harness.stdin.write("\r")
        await waitForFrame(harness, (frame) => frame.includes("Targetconversation") && frame.includes("ResumeSession"))
        navigating = true
        harness.stdin.write("\r")
      } else if (
        ![
          "live-update",
          "older-update",
          "older-legacy-update",
          "older-tool-update",
          "reconnect-update",
          "source-fallback",
          "hung-source",
          "prefetched-scroll",
          "prefetched-tall-content",
          "prefetched-fork",
          "slow-list",
          "list-failure",
          "worktree",
          "worktree-pending-runtime",
          "parallel-initial",
          "stale-directory",
          "stale-worktree",
        ].includes(scenario)
      ) {
        await waitForFrame(harness, (frame) => frame.includes("Resumingconversation"))
        await waitFor(
          () =>
            legacyReads >= 1 &&
            projectedReads >= (scenario === "paged-history" ? 2 : 1) &&
            providerReads === (scenario === "connect-history" ? 0 : 1),
        )
        expect(frontScreen(harness)).toContain("Resume session")
        expect(frontScreen(harness)).not.toContain("Target conversation")
        expect(frontScreen(harness)).not.toContain("Search…")
        // At 18 rows the compact panel covers the message below the welcome card.
        expect(frontScreen(harness)).toContain(
          scenario === "narrow-history" ? "DeepSeek V4 Flash (New)" : "ORIGINAL_HISTORY_VISIBLE",
        )
        expect(released).toEqual([])
        gate.resolve()
      }
      await waitForFrame(
        harness,
        (frame) => frame.includes("TARGET_HISTORY_READY") && !frame.includes("Resumingconversation"),
      )
      if (scenario.startsWith("stale-")) {
        expect(providerDirectories).toEqual([selected.directory, "D:/restored-worktree"])
        expect(frontScreen(harness)).toContain("PLACEMENT_MODEL_READY")
        expect(frames.some((frame) => frame.includes("STALE_PLACEMENT_MODEL"))).toBe(false)
        if (scenario === "stale-worktree") {
          await waitFor(() => providerAborts === 1)
          releaseGate.resolve()
          await Bun.sleep(50)
          expect(frontScreen(harness)).toContain("PLACEMENT_MODEL_READY")
        }
      }
      if (scenario === "hung-source") {
        expect(sourceHistorySignals).toHaveLength(2)
        expect(sourceHistorySignals.every((signal) => signal.aborted)).toBe(true)
        gate.resolve()
        await Bun.sleep(50)
        expect(frontScreen(harness)).not.toContain("Read-only")
      }
      expect(frontScreen(harness)).not.toContain("Resume Session")
      expect(frontScreen(harness)).not.toContain("Resume session")
      if (scenario === "prefetched-fork")
        expect(frontScreen(harness).match(/INHERITED_PREFETCHED_READY/g)).toHaveLength(1)
      if (scenario === "prefetched-scroll" || scenario === "prefetched-tall-content") {
        harness.stdin.write("\u001b[1;5H")
        await waitForFrame(harness, (frame) =>
          frame.includes(scenario === "prefetched-scroll" ? "FIRST_PREFETCHED_HISTORY" : "MULTILINE_HISTORY_0"),
        )
        harness.stdin.write("\u001b[1;5F")
        await waitForFrame(harness, (frame) => frame.includes("TARGET_HISTORY_READY"))
      }
      if (scenario === "live-update") await waitForFrame(harness, (frame) => frame.includes("MISSED_DURING_ATTACH"))
      if (scenario === "older-tool-update") harness.stdin.write("\u000f")
      if (scenario.startsWith("older-") || scenario === "reconnect-update")
        await waitForFrame(harness, (frame) => frame.includes("OLDER_MESSAGE_UPDATED"))
      if (scenario === "slow-list" || scenario === "list-failure") {
        await waitFor(() => listReads === 1)
        expect(frontScreen(harness)).toContain("TARGET_HISTORY_READY")
      }
      await waitFor(() => released.includes(previous.id))
      expect(harness.chunks.slice(start).join("")).not.toMatch(/\u001b\[(?:2J|3J|\?1049[hl])/)
      const historyReads =
        scenario.startsWith("worktree") || scenario.startsWith("stale-") || scenario === "reconnect-update" ? 3 : 2
      const expectedProjected =
        scenario === "paged-history" || scenario === "prefetched-scroll" || scenario === "hung-source"
          ? 4
          : historyReads
      await waitFor(
        () =>
          legacyReads >= failedReads.legacy + historyReads &&
          projectedReads >= failedReads.projected + expectedProjected,
      )
      // A source read still pending when target metadata arrives is cancelled, and
      // the target loads a complete replacement before its normal reconciliation.
      expect(legacyReads).toBeLessThanOrEqual(failedReads.legacy + historyReads + 1)
      expect(projectedReads).toBeLessThanOrEqual(
        failedReads.projected +
          expectedProjected +
          (scenario === "paged-history" || scenario === "prefetched-scroll" ? 2 : 1),
      )
      if (["connect-history", "hung-source", "source-fallback"].includes(scenario)) {
        expect(legacyReads).toBe(2)
        expect(projectedReads).toBe(scenario === "hung-source" ? 4 : 2)
      }
      expect(providerReads).toBe(failedReads.providers + (scenario.startsWith("stale-") ? 2 : 1))
      // A dropped event stream rechecks the host lease without reopening a
      // runtime when its address and credentials still match.
      if (scenario === "reconnect-update") expect(attempts).toBe(2)
      expect(runtimeOpens).toBe(scenario === "connect-error" || scenario === "reconnect-update" ? 1 : attempts)
      expect(frames.some((frame) => frame.includes("No model") || frame.includes("Loading conversation..."))).toBe(
        false,
      )
      if (scenario === "history") {
        harness.stdin.write("\u000f")
        await waitForFrame(harness, (frame) => frame.includes("TARGET_HISTORY_READY") && frame.includes("transcript"))
        const dumpStart = harness.chunks.length
        harness.stdin.write("[")
        await waitFor(() => harness.chunks.slice(dumpStart).join("").includes("\u001b[?1049l"))
        await waitFor(() => text(harness.chunks.slice(dumpStart)).includes("TARGET_HISTORY_READY"))
        harness.stdin.write("\u000f")
        await waitFor(() => harness.chunks.slice(dumpStart).join("").includes("\u001b[?1049h"))
        await waitForFrame(harness, (frame) => frame.includes("TARGET_HISTORY_READY"))
      }
    } finally {
      gate.resolve()
      runtimeGate.resolve()
      releaseGate.resolve()
      harness.instance.unmount()
      harness.instance.cleanup()
      server.stop(true)
      if (previousEnv === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previousEnv
      chalk.level = previousColor
      expect(sourceMetadataReads).toBe(0)
      expect(
        frames.some(
          (frame) =>
            frame.includes("Read-only") ||
            (frame.includes("TARGET_HISTORY_READY") && frame.includes("Resuming conversation")),
        ),
      ).toBe(false)
    }
  },
  30_000,
)

test("the resume slash command uses the first user prompt instead of an opaque session ID", async () => {
  const current = session("ses_current_resume", "Current session")
  const resumable = session("ses_01J9EJ7WYF4D3A8H8P4XQ9KC1N", "New session - 2026-08-29T10:20:30.000Z")
  let historyReads = 0
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/agent") return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/session") return Promise.resolve(Response.json([current, { ...resumable, title: "Review the renderer lifecycle" }]))
      if (pathname === "/session") return Promise.resolve(Response.json([current, resumable]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === `/session/${resumable.id}`) return Promise.resolve(Response.json(resumable))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (pathname === `/session/${resumable.id}/message`) {
        historyReads++
        return Promise.resolve(Response.json([userMessage(resumable.id, "Review the renderer lifecycle", 1)]))
      }
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/resume") harness.stdin.write(character)
    harness.stdin.write("\r")

    const frame = await waitForFrame(harness, (value) => value.includes("Reviewtherendererlifecycle"))
    expect(frame).not.toContain(resumable.id)
    expect(frame).not.toContain("Newsession-2026")
    expect(historyReads).toBe(0)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test("effort picker updates the footer and next prompt without resetting auto mode", async () => {
  const current = {
    ...session("effort-picker", "Effort picker"),
    agent: "general",
    model: { providerID: "test", id: "luna", variant: "high" },
  }
  const requests: { path: string; method: string; body?: Record<string, unknown> }[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      const body = !value.body ? undefined : ((await value.clone().json()) as Record<string, unknown>)
      requests.push({ path: url.pathname, method: value.method, body })
      if (url.pathname === "/config/providers")
        return Response.json({
          providers: [
            {
              id: "test",
              name: "Test",
              source: "custom",
              env: [],
              options: {},
              models: {
                luna: {
                  id: "luna",
                  providerID: "test",
                  name: "GPT-5.6 Luna",
                  limit: { context: 128000, output: 8192 },
                  variants: {
                    low: {},
                    medium: {},
                    high: {},
                    xhigh: {},
                    max: {},
                    ultra: {},
                    disabled: { disabled: true },
                  },
                },
              },
            },
          ],
          default: {},
        })
      if (url.pathname === "/agent") return Response.json([agent("general", "all", true, "General")])
      if (url.pathname === "/session") return Response.json([current])
      if (url.pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (url.pathname === "/session/effort-picker") return Response.json(current)
      if (url.pathname === "/api/session/effort-picker/message") return Response.json({ data: [], cursor: {} })
      if (url.pathname.endsWith("/message") || url.pathname.endsWith("/todo")) return Response.json([])
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (url.pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      if (url.pathname === "/api/skill") return Response.json({ location: {}, data: [] })
      return Response.json([])
    },
  })
  const command = async (value: string) => {
    for (const character of value) {
      harness.stdin.write(character)
      await Bun.sleep(8)
    }
    harness.stdin.write("\r")
  }
  try {
    await waitForFrame(harness, (frame) => frame.includes("GPT-5.6Luna·high"))
    expect(requests.find((request) => request.path === "/api/session/effort-picker/runtime/open")).toMatchObject({
      method: "POST",
      body: undefined,
    })
    for (const mode of ["acceptEdits", "plan", "auto"]) {
      harness.stdin.write("\u001b[Z")
      await waitFor(() => harness.appState()?.permissionMode === mode)
    }
    for (const level of ["xhigh", "max", "ultra", "low", "medium", "high"]) {
      await command("/effort")
      await waitForFrame(harness, (frame) => frame.includes("Faster") && frame.includes("Smarter"))
      harness.stdin.write(level === "low" ? "\u001b[H" : "\u001b[C")
      await waitFor(() => {
        const lines = frontScreen(harness).split("\n")
        const row = lines.findIndex((line) => line.includes("medium") && line.includes("xhigh"))
        return row > 0 && lines[row - 1]?.indexOf("▲") === lines[row]!.indexOf(level) + Math.floor(level.length / 2)
      })
      expect(harness.appState()?.permissionMode).toBe("auto")
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes(`GPT-5.6Luna·${level}`) && !frame.includes("Faster"))
      await waitForFrame(harness, (frame) => frame.includes(`Seteffortlevelto${level}`))
      expect(harness.appState()?.notifications.current?.key).not.toBe("immediate-effort")
      expect(frontScreen(harness).split(`Set effort level to ${level}`)).toHaveLength(2)
      expect(harness.appState()?.variant).toBe(level)
      expect(harness.appState()?.permissionMode).toBe("auto")
    }
    await command("/effort")
    await waitForFrame(harness, (frame) => frame.includes("Faster") && frame.includes("Smarter"))
    harness.stdin.write("\u001b[D")
    await waitFor(() => {
      const lines = frontScreen(harness).split("\n")
      const row = lines.findIndex((line) => line.includes("medium") && line.includes("xhigh"))
      return row > 0 && lines[row - 1]?.indexOf("▲") === lines[row]!.indexOf("medium") + 3
    })
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("GPT-5.6Luna·high") && !frame.includes("Faster"))
    expect(harness.appState()?.variant).toBe("high")
    await command("/effort xhigh")
    await waitForFrame(harness, (frame) => frame.includes("GPT-5.6Luna·xhigh"))
    expect(harness.appState()?.permissionMode).toBe("auto")
    await command("Verify selected effort")
    await waitFor(() => requests.some((request) => request.path === "/api/session/effort-picker/prompt"))
    const promptIndex = requests.findIndex((request) => request.path === "/api/session/effort-picker/prompt")
    const modelIndex = requests.findIndex((request) => request.path === "/api/session/effort-picker/model")
    expect(modelIndex).toBeGreaterThanOrEqual(0)
    expect(modelIndex).toBeLessThan(promptIndex)
    expect(requests[modelIndex]?.body).toEqual({ model: { providerID: "test", id: "luna", variant: "xhigh" } })
    const prompt = requests[promptIndex]?.body?.prompt as { system?: string } | undefined
    expect(prompt?.system).toContain("## Auto Mode Active")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 30000)

test("the selected effort survives repeated panel and session navigation", async () => {
  const current = {
    ...session("effort-session", "Effort session"),
    agent: "general",
    model: { providerID: "test", id: "model" },
  }
  const resumable = { ...session("effort-resumable", "Resumable session"), time: { created: 1, updated: 1 } }
  const requested: string[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") {
        return Promise.resolve(
          Response.json({
            providers: [
              {
                id: "test",
                name: "Test provider",
                source: "custom",
                env: [],
                options: {},
                models: {
                  model: {
                    id: "model",
                    providerID: "test",
                    name: "DeepSeek V4 Flash (New)",
                    limit: { context: 128_000, output: 8_192 },
                    variants: { max: {} },
                  },
                },
              },
            ],
            default: {},
          }),
        )
      }
      if (url.pathname === "/agent") {
        return Promise.resolve(Response.json([agent("general", "all", true, "General-purpose agent")]))
      }
      if ((url.pathname === "/session" || url.pathname === "/experimental/session")) return Promise.resolve(Response.json([current, resumable]))
      if (url.pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (url.pathname === `/session/${resumable.id}`) return Promise.resolve(Response.json(resumable))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === `/session/${current.id}/message` || url.pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (url.pathname === `/session/${resumable.id}/message`) {
        return Promise.resolve(Response.json([userMessage(resumable.id, "Resumable prompt", 1)]))
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => harness.appState()?.loading === false && harness.appState()?.sessionID === current.id)
    for (const character of "/effort max") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Seteffortleveltomax"))
    await waitForFrame(harness, (frame) => frame.includes("DeepSeekV4Flash(New)·max"))

    for (const command of ["/workflow", "/agents"]) {
      for (const character of command) {
        harness.stdin.write(character)
        await Bun.sleep(10)
      }
      harness.stdin.write("\r")
      const marker = command === "/workflow" ? "hhistory" : "Createnewagent"
      await waitForFrame(harness, (frame) => frame.includes(marker))
      harness.stdin.write("\u001b")
      await waitForFrame(harness, (frame) => frame.includes("MessageStodex") && !frame.includes(marker))
    }

    for (const character of "/resume") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("ResumeSession"))
    const sessionFrame = await currentScreen(harness)
    expect(
      sessionFrame
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^[▔─]+$/.test(line)),
    ).toEqual(["─".repeat(100)])
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("DeepSeekV4Flash(New)·max"))
    expect(harness.appState()?.sessionID).toBe(current.id)
    expect(harness.appState()?.variant).toBe("max")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test("switching models clears an effort variant the target model does not support", async () => {
  const current = {
    ...session("effort-switch", "Effort switch"),
    agent: "general",
    model: { providerID: "test", id: "reasoning" },
  }
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      if (url.pathname === "/config/providers") {
        return Promise.resolve(
          Response.json({
            providers: [
              {
                id: "test",
                name: "Test provider",
                source: "custom",
                env: [],
                options: {},
                models: {
                  reasoning: {
                    id: "reasoning",
                    providerID: "test",
                    name: "Reasoning model",
                    limit: { context: 128_000, output: 8_192 },
                    variants: { max: {} },
                  },
                  plain: {
                    id: "plain",
                    providerID: "test",
                    name: "Plain model",
                    limit: { context: 128_000, output: 8_192 },
                  },
                },
              },
            ],
            default: {},
          }),
        )
      }
      if (url.pathname === "/agent") {
        return Promise.resolve(Response.json([agent("general", "all", true, "General-purpose agent")]))
      }
      if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
      if (url.pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === `/session/${current.id}/message` || url.pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(
      () =>
        harness.appState()?.sessionID === current.id &&
        harness.appState()?.models.some((model) => model.providerID === "test" && model.modelID === "reasoning") ===
          true,
    )
    for (const character of "/effort max") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => harness.appState()?.variant === "max")

    for (const character of "/models") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Selectmodel"))
    harness.stdin.write("\u001b[B")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitFor(() => harness.appState()?.modelID === "test/plain")

    expect(harness.appState()?.variant).toBeUndefined()
    expect(await currentFrame(harness)).toContain("Plainmodel")
    expect(await currentFrame(harness)).not.toContain("Plainmodel·max")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the memory panel responds to Escape and Enter on its CCB controls", async () => {
  const updates: unknown[] = []
  const memorySettings = { autoMemoryEnabled: true, autoDreamEnabled: true }
  const harness = renderTestApp({
    keybindings: true,
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/agent") return Response.json([])
      if (pathname === "/session" || pathname === "/permission" || pathname === "/question") {
        return Response.json([])
      }
      if (pathname === "/session/status") return Response.json({})
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      if (pathname === "/path") {
        return Response.json({
          home: "C:\\Users\\PC",
          state: "C:\\Users\\PC\\.local\\state\\stodex",
          config: "C:\\Users\\PC\\.config\\stodex",
          worktree: "D:\\techCode",
          directory: "D:\\techCode",
        })
      }
      if (pathname === "/project/current") {
        return Response.json({ id: "project", worktree: "D:\\techCode", vcs: "git", time: { created: 1 } })
      }
      if (pathname === "/global/config" && value.method === "PATCH") {
        const update = await value.clone().json()
        updates.push(update)
        Object.assign(memorySettings, update)
        return Response.json(memorySettings)
      }
      if (pathname === "/global/config" || pathname === "/config") {
        return Response.json(memorySettings)
      }
      return Response.json([])
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/memory") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Auto-memory:on"))
    harness.stdin.write("\u001b")
    await waitFor(() => !text([frontScreen(harness)]).includes("Auto-memory:on"))

    for (const character of "/memory") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Auto-memory:on"))
    harness.stdin.write("\u001b[A")
    await Bun.sleep(50)
    harness.stdin.write("\u001b[A")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitFor(() => updates.length === 1)

    expect(updates).toEqual([{ autoMemoryEnabled: false }])
    await waitForFrame(harness, (frame) => frame.includes("Auto-memory:off"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("the agents command opens the CCB manager without legacy primary categories", async () => {
  const harness = renderTestApp({ fetch: agentsFetch() })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/agents") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Createnewagent"))

    const list = await currentFrame(harness)
    expect(list).toContain("Agents")
    expect(list).toContain("Noagentsfound")
    expect(list).toContain("Built-inagents(alwaysavailable·Entertoeditmodel)")
    expect(list).toContain("general-purpose")
    expect(list).toContain("DeepSeekV4Flash(New)(inherit)")
    expect(list).not.toContain("Selectagent")
    expect(list).not.toContain("Searchagents")
    expect(list).not.toContain("Stodex主代理")
    expect(list).not.toContain("直接执行角色")
    const builtInNames = ["general-purpose", "compact", "terminalTitleGenerator", "summaryGenerator", "Explore", "Plan"]
    const builtInPositions = builtInNames.map((name) => list.indexOf(name))
    expect(builtInPositions.every((position) => position >= 0)).toBe(true)
    expect(builtInPositions).toEqual(builtInPositions.toSorted((left, right) => left - right))
    harness.stdin.write("\u001b[B")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    const menu = await waitForFrame(harness, (frame) => frame.includes("Currentmodel:DeepSeekV4Flash(New)(inherit)"))
    expect(menu).toContain("EditModel")
    expect(menu).toContain("ViewDefinition")
    expect(menu).toContain("Back")

    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Createnewagent"))
    for (let index = 0; index < 7; index++) {
      harness.stdin.write("\u001b[B")
      await Bun.sleep(20)
    }
    const staticList = await currentFrame(harness)
    expect(staticList).toContain("StaticWorkflowagents(Staticonly·Entertoeditmodel)")
    const staticNames = ["intake", "architect", "scheduler", "worker", "reviewer"]
    const staticPositions = staticNames.map((name) => staticList.indexOf(name))
    expect(staticPositions.every((position) => position >= 0)).toBe(true)
    expect(staticPositions).toEqual(staticPositions.toSorted((left, right) => left - right))
    for (let index = 0; index < 5; index++) {
      harness.stdin.write("\u001b[B")
      await Bun.sleep(20)
    }
    expect(await currentFrame(harness)).toContain("❯Createnewagent")
    const closeAt = harness.chunks.length
    harness.stdin.write("\u001b")
    await waitFor(() => text(harness.chunks.slice(closeAt)).includes("shift+tabtocycle"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["constructor", "__proto__", "toString"])("the agents manager preserves the custom name %s", async (name) => {
  const fallback = agentsFetch()
  const harness = renderTestApp({
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      if (new URL(value.url).pathname === "/agent")
        return Promise.resolve(Response.json([agent(name, "subagent", false)]))
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("shift+tabtocycle"))
    for (const character of "/agents") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Createnewagent") && frame.includes(name))
    harness.stdin.write("\u001b[B")
    await waitForFrame(harness, (frame) => frame.includes(`❯${name}`))
    harness.stdin.write("\r")
    const menu = await waitForFrame(harness, (frame) => frame.includes("Currentmodel:"))
    expect(menu).toContain(name)
    expect(menu).toContain("ViewDefinition")
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Createnewagent"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("shift+tabtocycle"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("background memory updates do not render a terminal notification", async () => {
  const current = session("memory-update-hidden", "Memory update hidden")
  const notification = assistantMessage(current.id, "Saved 1 memory", 0, 0, 0)
  notification.parts = notification.parts.map((part) => ({
    ...part,
    metadata: {
      memorySavedPaths: ["D:\\memory\\feedback.md"],
      memorySavedVerb: "Saved",
    },
  }))
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json([notification]))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })

  try {
    await waitFor(() => harness.appState()?.messages[current.id]?.length === 1)
    const main = await currentFrame(harness)
    expect(main).not.toContain("Memoryupdatedin")
    expect(main).not.toContain("Saved1memory")

    harness.stdin.write("\u000f")
    const detailed = await waitForFrame(harness, (frame) => frame.includes("Showingdetailedtranscript"))
    expect(detailed).not.toContain("Memoryupdatedin")
    expect(detailed).not.toContain("Saved1memory")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("an agent model override is persisted through the current-directory config", async () => {
  const updates: unknown[] = []
  const harness = renderTestApp({ fetch: agentsFetch(updates) })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/agents") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Createnewagent"))
    harness.stdin.write("\u001b[B")
    await waitForFrame(harness, (frame) => frame.includes("❯general-purpose"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("EditModel"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Inheritcurrentmodel"))
    harness.stdin.write("\u001b[B")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitFor(() => updates.length === 1)
    expect(updates[0]).toEqual({ agent: { general: { model: "test/model" } } })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("create new agent writes a usable project subagent definition", async () => {
  const updates: unknown[] = []
  const harness = renderTestApp({ fetch: agentsFetch(updates) })
  const type = async (value: string) => {
    for (const character of value) {
      harness.stdin.write(character)
      await Bun.sleep(8)
    }
  }
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    await type("/agents")
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Createnewagent"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Agentname"))
    await type("code-reviewer")
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("WhenshouldStodexusethisagent?"))
    await type("Reviews code changes")
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Systemprompt"))
    await type("Review code and report concrete findings.")
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Inheritcurrentmodel"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Configureagentmemory"))
    harness.stdin.write("\r")
    await waitFor(() => updates.length === 1)
    expect(updates[0]).toEqual({
      agent: {
        "code-reviewer": {
          description: "Reviews code changes",
          prompt: "Review code and report concrete findings.",
          mode: "subagent",
          memory: "project",
        },
      },
    })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the workflow slash command opens the unified panel and child transcript", async () => {
  const current = session("workflow-host", "Workflow host")
  const chalkLevel = chalk.level
  chalk.level = 1
  const requested: string[] = []
  const now = Date.now()
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "0"
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 18,
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      requested.push(url.pathname)
      if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
      if (url.pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (url.pathname === "/session/usage")
        return Promise.resolve(Response.json({ "agent-session": { tokenCount: 1200, toolCount: 2 } }))
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(
          Response.json({
            named: ["review-code"],
            runs: [
              {
                runId: "wfr_abcd",
                workflowName: "review-code",
                hostSessionID: current.id,
                status: "running",
                phases: [{ title: "Scan", status: "done" }],
                declaredPhases: ["Scan"],
                currentPhase: null,
                agents: [
                  {
                    id: 1,
                    label: "scan:source",
                    phase: "Scan",
                    status: "done",
                    resultKind: "ok",
                    model: "test/model",
                    tokenCount: 1200,
                    toolCount: 2,
                    sessionId: "agent-session",
                  },
                  {
                    id: 2,
                    label: "verify:result",
                    phase: "Verify",
                    status: "done",
                    resultKind: "ok",
                    agentType: "general",
                    tokenCount: 300,
                    toolCount: 1,
                  },
                  ...Array.from({ length: 6 }, (_, index) => ({
                    id: index + 3,
                    label: `queued:${index + 3}`,
                    phase: "Verify",
                    status: "done",
                    resultKind: "ok",
                    agentType: "general",
                    tokenCount: 0,
                    toolCount: 0,
                  })),
                ],
                agentCount: 8,
                startedAt: now - 2000,
                updatedAt: now,
              },
            ],
          }),
        )
      }
      if (url.pathname === "/session/agent-session/message") {
        return Promise.resolve(
          Response.json([
            {
              info: {
                id: "msg-agent",
                sessionID: "agent-session",
                role: "assistant",
                parentID: "msg-user",
                providerID: "test",
                modelID: "model",
                mode: "general",
                agent: "general",
                path: { cwd: "D:\\techCode", root: "D:\\techCode" },
                cost: 0,
                tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
                time: { created: now, completed: now },
              },
              parts: [
                {
                  id: "part-agent",
                  sessionID: "agent-session",
                  messageID: "msg-agent",
                  type: "text",
                  text: [
                    "AGENT_DETAIL_TRANSCRIPT",
                    ...Array.from({ length: 40 }, (_, index) => `summary-segment-${index + 1}`),
                  ].join(" "),
                },
              ],
            },
          ]),
        )
      }
      if (url.pathname === "/find/file") return Promise.resolve(Response.json([]))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("review-code") && frame.includes("hhistory"))
    harness.stdin.write("\r")
    const panel = await waitForFrame(harness, (frame) => frame.includes("Phases") && frame.includes("1.2ktok")).catch(
      (error) => {
        throw new Error(`${error}\nrequests: ${requested.join(", ")}\noutput: ${text(harness.chunks).slice(-2000)}`)
      },
    )

    expect(panel).toContain("1.2ktok")
    expect(panel).toContain("Phases")
    expect(panel).toContain("scan:source")
    expect(requested).toContain("/experimental/dynamic-workflow/state")

    harness.stdin.write("\u001b[C")
    await waitForFrame(harness, (frame) => frame.includes("scan:source"))
    const agentOpenedAt = harness.chunks.length
    harness.stdin.write("\r")
    await waitFor(() => requested.includes("/session/agent-session/message"))
    await waitForFrame(harness, (frame) => frame.includes("↵expand"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("↵collapse"))
    harness.stdin.write("j")
    await waitForFrame(harness, (frame) => frame.includes("AGENT_DETAIL_TRANSCRIPT"))
    expect(harness.chunks.slice(agentOpenedAt).join("")).not.toContain("\u001b[?1049l")

    harness.stdin.write("\u001B[D")
    await waitForFrame(harness, (frame) => frame.includes("↵expand"))
    harness.stdin.write("\u001B[D")
    await waitForFrame(harness, (frame) => frame.includes("Phases"))
    harness.stdin.write("\u001b")
    await currentFrame(harness)
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("hhistory"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex") && !frame.includes("hhistory"))
  } finally {
    chalk.level = chalkLevel
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 15_000)

test("the Workflow detail lazily loads only the selected historical Agent transcript", async () => {
  const current = session("historical-root", "Historical Workflow root")
  const now = Date.now()
  const agents = Array.from({ length: 40 }, (_, index) => ({
    id: `historical-agent-${index + 1}`,
    taskID: `t-${String(index + 1).padStart(3, "0")}`,
    role: "worker",
    status: "completed",
    startedAt: now - 10_000 + index,
    finishedAt: now - 9_000 + index,
  }))
  const requestedAgents: string[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 30,
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
      if (url.pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({ [current.id]: { type: "idle" } }))
      if (url.pathname === `/session/${current.id}/message` || url.pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      const agent = agents.find((candidate) => url.pathname === `/session/${candidate.id}/message`)
      if (agent) {
        requestedAgents.push(agent.id)
        return Promise.resolve(
          Response.json([
            userMessage(agent.id, `Historical task ${agent.taskID}`),
            assistantMessage(agent.id, `Historical result ${agent.taskID}`, 100, 20, 0),
          ]),
        )
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(
          Response.json({
            execution: {
              id: "exe_historical",
              status: "active",
              label: "Historical Workflow",
              createdAt: now - 20_000,
              graphRevision: 1,
            },
            tasks: agents.map((agent, index) => ({
              id: agent.taskID,
              title: `Historical task ${index + 1}`,
              status: "completed",
              stateKind: "completed",
              retryCount: 0,
              reviewEscalated: false,
              phase: 1,
              dependencies: [],
            })),
            jobs: agents,
          }),
        )
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("40/40agents") && frame.includes("hhistory"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("40/40agents"))
    expect(requestedAgents).toEqual([])

    harness.stdin.write("\u001b[C")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await waitFor(() => requestedAgents.length === 1)
    const first = await waitForFrame(harness, (frame) => frame.includes("Historicalresultt-001"))
    expect(first).toContain("Historicalresultt-001")
    expect(requestedAgents).toEqual(["historical-agent-1"])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("switching an old host session never renders or restores the previous Workflow state", async () => {
  const previous = { ...session("previous-root", "Previous root"), time: { created: 1, updated: 1 } }
  const selected = { ...session("selected-root", "Selected root"), time: { created: 2, updated: 2 } }
  const latePrevious = Promise.withResolvers<void>()
  const selectedCoordinator = Promise.withResolvers<void>()
  let previousCoordinatorRequests = 0
  const coordinatorState = (id: string, label: string) => ({
    execution: { id, status: "active", label, createdAt: Date.now() - 10_000, graphRevision: 1 },
    tasks: [],
    jobs: [],
  })
  const harness = renderTestApp({
    args: { sessionID: previous.id },
    trackState: true,
    fetch: (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if ((url.pathname === "/session" || url.pathname === "/experimental/session")) return Promise.resolve(Response.json([selected, previous]))
      if (url.pathname === `/session/${previous.id}` && value.method === "GET")
        return Promise.resolve(Response.json(previous))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/agent") return Promise.resolve(Response.json([]))
      if (url.pathname.endsWith("/message") || url.pathname.endsWith("/todo")) {
        return Promise.resolve(Response.json([]))
      }
      if (url.pathname === `/session/${selected.id}`) return Promise.resolve(Response.json(selected))
      if (url.pathname === "/experimental/coordinator/state") {
        const target = url.searchParams.get("sessionID")
        if (target === previous.id) {
          previousCoordinatorRequests++
          if (previousCoordinatorRequests === 1) {
            return Promise.resolve(Response.json(coordinatorState("exe_previous", "Previous Workflow")))
          }
          return latePrevious.promise.then(() => Response.json(coordinatorState("exe_previous", "Previous Workflow")))
        }
        return selectedCoordinator.promise.then(() =>
          Response.json(coordinatorState("exe_selected", "Selected Workflow")),
        )
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => harness.appState()?.coordinator?.execution?.id === "exe_previous")
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("PreviousWorkflow"))
    await waitFor(() => previousCoordinatorRequests === 2)
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))

    for (const character of "/resume") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("ResumeSession") && frame.includes("Selectedroot"))
    harness.stdin.write("\r")
    await waitFor(() => harness.appState()?.sessionID === selected.id)
    expect(harness.appState()?.coordinator).toBeUndefined()

    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    const pending = await waitForFrame(harness, (frame) => frame.includes("Noactiveworkflowsinthissession"))
    expect(pending).not.toContain("PreviousWorkflow")

    selectedCoordinator.resolve()
    const current = await waitForFrame(harness, (frame) => frame.includes("SelectedWorkflow"))
    expect(current).not.toContain("PreviousWorkflow")
    latePrevious.resolve()
    await Bun.sleep(100)
    expect(harness.appState()?.coordinator?.execution?.id).toBe("exe_selected")
    expect(await currentFrame(harness)).not.toContain("PreviousWorkflow")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test("the third-level Workflow Agent page renders the real child transcript", async () => {
  const current = session("workflow-detail-host", "Workflow detail host")
  const now = Date.now()
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const result = assistantMessage(
    "v3-agent",
    [
      "## Summary",
      "Inspected 18 files and found 3 high-risk issues and 6 general issues.",
      "Generated a severity-sorted review summary.",
      "",
      "## Internal report",
      "INTERNAL_LONG_REPORT_MUST_STAY_IN_AGENT_DETAIL",
      "```json",
      '{"internal":true,"command":"Get-ChildItem D:\\\\techCode"}',
      "```",
    ].join("\n"),
    700,
    80,
    20,
  )
  result.info.time = { created: now + 20, completed: now + 21 }
  const programmatic = userMessage(
    "v3-agent",
    [
      '<task id="ses_internal" state="completed">',
      "<summary>Background task completed: unrelated coordinator update</summary>",
      "<task_result>",
      '{"internal":true}',
      "</task_result>",
      "</task>",
    ].join("\n"),
  )
  const messages = [
    userMessage("v3-agent", "Inspect the source tree and run the test suite"),
    {
      ...programmatic,
      info: { ...programmatic.info, id: "user-v3-agent-programmatic" },
      parts: programmatic.parts.map((part) => ({
        ...part,
        id: "prompt-v3-agent-programmatic",
        messageID: "user-v3-agent-programmatic",
      })),
    },
    assistantMessage(
      "v3-agent",
      "Completed dependency analysis and recorded 4 affected modules.",
      100,
      20,
      5,
      undefined,
      "v3-progress",
    ),
    {
      ...result,
      parts: [
        ...result.parts,
        ...Array.from({ length: 10 }, (_, index) => ({
          id: `tool-v3-${index}`,
          sessionID: "v3-agent",
          messageID: result.info.id,
          type: "tool" as const,
          callID: `call-v3-${index}`,
          tool: index === 0 ? "bash" : "task",
          state:
            index === 9
              ? {
                  status: "running" as const,
                  input: { command: "bun test" },
                  title: `Stage summary ${index}`,
                  metadata: {},
                  time: { start: now - 1_500 },
                }
              : {
                  status: "completed" as const,
                  input: { pattern: "src/**/*" },
                  output: "src/app.tsx",
                  title:
                    index === 0
                      ? '$evidenceDir = "D:\\techCode\\.stodex"; Get-ChildItem $evidenceDir'
                      : `Stage summary ${index}`,
                  metadata: {},
                  time: { start: now - (10 - index) * 1_000, end: now - (9 - index) * 1_000 },
                },
        })),
      ],
    },
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    columns: 180,
    rows: 60,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(
          Response.json({
            named: [],
            runs: [
              {
                runId: "wfr_v3_detail",
                workflowName: "workflow-detail",
                hostSessionID: current.id,
                status: "running",
                phases: [{ title: "Phase 1", status: "done" }],
                declaredPhases: ["Phase 1"],
                currentPhase: null,
                agents: [
                  {
                    id: 1,
                    label: "Build and verify",
                    phase: "Phase 1",
                    status: "done",
                    resultKind: "ok",
                    agentType: "general",
                    tokenCount: 800,
                    toolCount: 2,
                    sessionId: "v3-agent",
                  },
                ],
                agentCount: 1,
                startedAt: now - 10_000,
                updatedAt: now,
              },
            ],
          }),
        )
      }
      if (pathname === "/session/v3-agent/message") return Promise.resolve(Response.json(messages))
      if (pathname === "/find/file") return Promise.resolve(Response.json([]))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("workflow-detail") && frame.includes("hhistory"))
    harness.stdin.write("\r")
    const panel = await waitForFrame(harness, (frame) => frame.includes("workflow-detail") && frame.includes("Phases"))
    expect(panel).toContain("Buildandverify")

    harness.stdin.write("\u001b[C")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("↵expand"))
    harness.stdin.write("\r")
    const transcript = await waitForFrame(harness, (frame) => frame.includes("Inspected18files"))
    expect(transcript).toContain("Inspected18files")
    expect(transcript).toContain("INTERNAL_LONG_REPORT")

    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("↵expand"))
    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Phases"))
    harness.stdin.write("\u001b[D")
    await currentFrame(harness)
    harness.stdin.write("x")
    await waitForFrame(harness, (frame) => frame.includes('Killworkflow"workflow-detail"'))
    harness.stdin.write("n")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
})

test("Static Workflow list and detail share pause and resume controls", async () => {
  const current = session("pause-root", "Pause root")
  const controls: string[] = []
  let status = "active"
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({ [current.id]: { type: "idle" } })
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Response.json([])
      }
      if (pathname === "/experimental/coordinator/state") {
        return Response.json({
          execution: {
            id: "exe_pause",
            status,
            label: "Pause workflow",
            createdAt: Date.now() - 5_000,
            graphRevision: 1,
          },
          tasks: [],
          jobs: [],
        })
      }
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      if (pathname === "/experimental/coordinator/control") {
        const body = (await value.clone().json()) as { action?: string }
        controls.push(body.action ?? "")
        status = body.action === "pause" ? "paused" : body.action === "resume" ? "active" : status
        return Response.json({ ok: true, status })
      }
      return Response.json([])
    },
  })
  try {
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Pauseworkflow") && frame.includes("running"))

    const list = await currentFrame(harness)
    expect(list).not.toContain("pause/resumestatic")

    harness.stdin.write("p")
    await waitFor(() => controls.length === 1)
    expect(controls).toEqual(["pause"])
    await waitForFrame(harness, (frame) => frame.includes("paused"))

    harness.stdin.write("\r")
    const detail = await waitForFrame(harness, (frame) => frame.includes("Phases"))
    expect(detail).not.toContain("pause/resumestatic")

    harness.stdin.write("p")
    await waitFor(() => controls.length === 2)
    expect(controls).toEqual(["pause", "resume"])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Static Workflow detail keeps every retry Agent and its own terminal status", async () => {
  const current = session("retry-root", "Retry root")
  const now = Date.now()
  const attempts = [
    {
      id: "retry-agent-1",
      status: "error",
      text: "First attempt failed",
      startedAt: now - 9_000,
      finishedAt: now - 8_000,
    },
    {
      id: "retry-agent-2",
      status: "error",
      text: "Second attempt failed",
      startedAt: now - 7_000,
      finishedAt: now - 6_000,
    },
    {
      id: "retry-agent-3",
      status: "completed",
      text: "Created the happy directory",
      startedAt: now - 5_000,
      finishedAt: now - 4_000,
    },
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 30,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") {
        return Promise.resolve(
          Response.json({
            [current.id]: { type: "idle" },
            ...Object.fromEntries(attempts.map((attempt) => [attempt.id, { type: "idle" }])),
          }),
        )
      }
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      const attempt = attempts.find((candidate) => pathname === `/session/${candidate.id}/message`)
      if (attempt) {
        return Promise.resolve(
          Response.json([assistantMessage(attempt.id, attempt.text, 100, 20, 0, undefined, attempt.id)]),
        )
      }
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(
          Response.json({
            execution: {
              id: "exe_retry",
              status: "active",
              label: "Retry workflow",
              createdAt: now - 10_000,
              graphRevision: 1,
            },
            tasks: [
              {
                id: "t-001",
                title: "Create Directory",
                status: "completed",
                stateKind: "completed",
                retryCount: 2,
                reviewEscalated: false,
                phase: 1,
                dependencies: [],
              },
            ],
            jobs: attempts.map((attempt) => ({
              id: attempt.id,
              taskID: "t-001",
              role: "worker",
              status: attempt.status,
              startedAt: attempt.startedAt,
              finishedAt: attempt.finishedAt,
            })),
          }),
        )
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("3/3agents") && frame.includes("hhistory"))
    harness.stdin.write("\r")
    const first = await waitForFrame(harness, (frame) => frame.includes("3/3agents") && frame.includes("Phases"))
    expect(first.match(/○worker#[12]·CreateDirectory/g)).toHaveLength(2)
    expect(first.match(/✓worker#3·CreateDirectory/g)).toHaveLength(1)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the workflow overlay preserves the active Main spinner elapsed time", async () => {
  const current = session("busy-workflow", "Busy workflow host")
  const messages = [assistantMessage(current.id, "WORKFLOW_MAIN_VIEW_ANCHOR", 10, 4, 0)]
  const now = Date.now()
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") {
        return Promise.resolve(Response.json({ [current.id]: { type: "busy" } }))
      }
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === `/session/${current.id}/goal`) return Promise.resolve(Response.json(null))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(
          Response.json({
            named: [],
            runs: [
              {
                runId: "wfr_main_view",
                workflowName: "main-view-guard",
                hostSessionID: current.id,
                status: "running",
                phases: [],
                declaredPhases: [],
                currentPhase: null,
                agents: [
                  {
                    id: 1,
                    label: "guard:main-view",
                    status: "running",
                    agentType: "general",
                  },
                ],
                agentCount: 1,
                startedAt: now - 3_000,
                updatedAt: now,
              },
            ],
          }),
        )
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("esctointerrupt"))
    await Bun.sleep(1_100)
    const before = spinnerSeconds(await currentFrame(harness))
    expect(before).toBeGreaterThanOrEqual(1)

    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("main-view-guard") && frame.includes("hhistory"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Phases") && frame.includes("main-view-guard"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("main-view-guard") && frame.includes("hhistory"))
    harness.stdin.write("\u001b")
    const main = await waitForFrame(
      harness,
      (frame) => frame.includes("WORKFLOW_MAIN_VIEW_ANCHOR") && frame.includes("esctointerrupt"),
    )

    const after = spinnerSeconds(main)
    expect(main).toContain("WORKFLOW_MAIN_VIEW_ANCHOR")
    expect(after).toBeGreaterThanOrEqual(before)
    expect(after).toBeGreaterThan(0)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

for (const busy of [false, true]) {
  test(`Claude Todo list expands and collapses in the ${busy ? "busy" : "idle"} main view`, async () => {
    const current = session(`todo-${busy}`, "Todo list")
    const harness = renderTestApp({
      args: { sessionID: current.id },
      rows: 30,
      fetch: async (request) => {
        const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
        if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
        if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
        if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && (request instanceof Request ? request.method : "GET") === "GET")
          return Response.json(current)
        if (pathname === "/session/status") return Response.json({ [current.id]: { type: busy ? "busy" : "idle" } })
        if (pathname === `/session/${current.id}/message`)
          return Response.json([assistantMessage(current.id, "TODO_MAIN_ANCHOR", 10, 4, 0)])
        if (pathname === `/session/${current.id}/todo`)
          return Response.json([
            { content: "Inspect tools", status: "completed", priority: "high" },
            { content: "Repair list", status: "in_progress", priority: "high" },
            { content: "Verify behavior", status: "pending", priority: "medium" },
          ])
        if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
        if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
        return Response.json([])
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("showtasks") && frame.includes("TODO_MAIN_ANCHOR"))
      harness.stdin.write("\u0014")
      const expanded = await waitForFrame(
        harness,
        (frame) => frame.includes("Inspecttools") && frame.includes("hidetasks"),
      )
      expect(expanded).toContain("Verifybehavior")
      if (!busy) expect(expanded).toContain("3tasks(1done,1inprogress,1open)")
      harness.stdin.write("\u0014")
      const collapsed = await waitForFrame(
        harness,
        (frame) => frame.includes("showtasks") && !frame.includes("Inspecttools"),
      )
      expect(collapsed).toContain("TODO_MAIN_ANCHOR")
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  }, 30000)
}

test("ctrl+t without todos preserves the busy Main view and spinner elapsed time", async () => {
  const current = session("busy-without-todos", "Busy without todos")
  const messages = [assistantMessage(current.id, "MAIN_VIEW_ANCHOR", 10, 4, 0)]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 18,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") {
        return Promise.resolve(Response.json({ [current.id]: { type: "busy" } }))
      }
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("MAIN_VIEW_ANCHOR"))
    await Bun.sleep(1_100)
    const beforeFrame = await currentFrame(harness)
    const before = spinnerSeconds(beforeFrame)
    expect(beforeFrame).toContain("MAIN_VIEW_ANCHOR")
    expect(before).toBeGreaterThanOrEqual(1)

    harness.stdin.write("\u0014")
    await Bun.sleep(250)

    const afterFrame = await currentFrame(harness)
    expect(afterFrame).toContain("MAIN_VIEW_ANCHOR")
    expect(afterFrame).not.toContain("Showingdetailedtranscript")
    expect(spinnerSeconds(afterFrame)).toBeGreaterThanOrEqual(before)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("child permissions and questions preempt the workflow overlay and return to it", async () => {
  const root = session("approval-root", "Approval root")
  const controller = session("approval-controller", "Static planning", root.id)
  const child = session("approval-child", "Architect", controller.id)
  const requested: string[] = []
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: root.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([root, controller, child]))
      if (url.pathname === `/session/${controller.id}`) return Promise.resolve(Response.json(controller))
      if (url.pathname === `/session/${child.id}`) return Promise.resolve(Response.json(child))
      if (url.pathname === `/session/${root.id}`) return Promise.resolve(Response.json(root))
      if (url.pathname === `/session/${root.id}/children`) return Promise.resolve(Response.json([controller]))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === `/session/${root.id}/message` || url.pathname === `/session/${root.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => subscribed)
    await waitFor(() => requested.includes(`/session/${root.id}/message`))
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Workflows"))

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-child",
          sessionID: child.id,
          permission: "bash",
          patterns: ["bun test"],
          metadata: {},
          always: [],
        },
      },
    })
    await waitFor(() => harness.appState()?.permissions.some((request) => request.id === "permission-child") === true)
    expect(harness.appState()?.sessionID).toBe(root.id)
    expect(harness.appState()?.sessions.map((item) => [item.id, item.parentID])).toContainEqual([
      child.id,
      controller.id,
    ])
    expect(await currentFrame(harness)).toContain("PowerShellcommand")
    const permissionReturnAt = harness.chunks.length
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks.slice(permissionReturnAt)).includes("Workflows"))

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "question.asked",
        properties: {
          id: "question-child",
          sessionID: child.id,
          questions: [
            {
              header: "Blueprint",
              question: "Approve the Architect blueprint?",
              options: [
                { label: "Approve", description: "Resume the Static Workflow" },
                { label: "Revise", description: "Return changes to Architect" },
              ],
              multiple: false,
            },
          ],
          tool: { messageID: "msg-question", callID: "call-question" },
        },
      },
    })
    await waitForFrame(harness, (frame) => frame.includes("ApprovetheArchitectblueprint?"))
    const questionReturnAt = harness.chunks.length
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks.slice(questionReturnAt)).includes("Workflows"))

    expect(requested).toContain("/permission/permission-child/reply")
    expect(requested).toContain("/question/question-child/reply")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("a permission arriving while typing cannot consume the current Enter key", async () => {
  const current = {
    ...session("typing-permission", "Typing permission"),
    agent: "general",
    model: { providerID: "test", id: "model" },
  }
  const promptRequests: Request[] = []
  const permissionReplies: Request[] = []
  let emit: (event: GlobalEvent) => void = () => {}
  let subscribed = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") {
        return Promise.resolve(
          Response.json({
            providers: [
              {
                id: "test",
                name: "Test provider",
                source: "custom",
                env: [],
                options: {},
                models: {
                  model: {
                    id: "model",
                    providerID: "test",
                    name: "Permission Test Model",
                    limit: { context: 100_000, output: 8_192 },
                  },
                },
              },
            ],
            default: {},
          }),
        )
      }
      if (pathname === "/agent") {
        return Promise.resolve(Response.json([agent("general", "all", true, "General-purpose agent")]))
      }
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}` && value.method === "GET")
        return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}` && value.method === "PATCH") {
        return Promise.resolve(Response.json(current))
      }
      if (pathname === `/api/session/${current.id}/prompt` && value.method === "POST") {
        promptRequests.push(value.clone())
        return new Promise<Response>(() => {})
      }
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (pathname === "/permission/permission-typing/reply") {
        permissionReplies.push(value.clone())
        return Promise.resolve(Response.json(true))
      }
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => subscribed && text(harness.chunks).includes("PermissionTestModel"))
    for (const character of "DRAFT_MESSAGE") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    await waitForFrame(harness, (frame) => frame.includes("DRAFT_MESSAGE"))

    emit(permissionAsked("permission-typing", current.id, "bun test"))
    const deferred = await waitForFrame(
      harness,
      (frame) => frame.includes("Waitingforpermission") && frame.includes("DRAFT_MESSAGE"),
    )
    expect(deferred).not.toContain("Permissionrequired")

    harness.stdin.write("\r")
    await waitFor(() => promptRequests.length === 1)
    await waitForFrame(harness, (frame) => frame.includes("PowerShellcommand"))
    expect(permissionReplies).toHaveLength(0)
    expect((await promptRequests[0]!.clone().json()).prompt.text).toBe("DRAFT_MESSAGE")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("an unchanged prompt reveals the deferred permission after the CCB timeout", async () => {
  const current = session("deferred-permission", "Deferred permission")
  let emit: (event: GlobalEvent) => void = () => {}
  let subscribed = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => subscribed)
    for (const character of "UNCHANGED_DRAFT") harness.stdin.write(character)
    await waitForFrame(harness, (frame) => frame.includes("UNCHANGED_DRAFT"))

    emit(permissionAsked("permission-deferred", current.id, "bun typecheck"))
    await waitForFrame(harness, (frame) => frame.includes("Waitingforpermission"))
    await Bun.sleep(1_500)
    await waitForFrame(harness, (frame) => frame.includes("PowerShellcommand") && frame.includes("buntypecheck"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("switching permission requests resets the CCB selection to Allow once", async () => {
  const current = session("permission-queue", "Permission queue")
  const replies: unknown[] = []
  let emit: (event: GlobalEvent) => void = () => {}
  let subscribed = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Response.json([])
      }
      if (pathname === "/permission/permission-second/reply") {
        replies.push(await value.clone().json())
        return Response.json(true)
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return Response.json([])
    },
  })
  try {
    await waitFor(() => subscribed)
    emit(permissionAsked("permission-first", current.id, "first-command"))
    await waitForFrame(harness, (frame) => frame.includes("first-command"))
    harness.stdin.write("\u001B[B")
    await Bun.sleep(50)

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.replied",
        properties: { sessionID: current.id, requestID: "permission-first", reply: "once" },
      },
    })
    emit(permissionAsked("permission-second", current.id, "second-command"))
    await waitForFrame(harness, (frame) => frame.includes("second-command"))
    harness.stdin.write("\r")

    await waitFor(() => replies.length === 1)
    expect(replies[0]).toEqual({ reply: "once" })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("CCB permission feedback is sent through the existing message field", async () => {
  const current = session("permission-feedback", "Permission feedback")
  const replies: unknown[] = []
  let emit: (event: GlobalEvent) => void = () => {}
  let subscribed = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Response.json([])
      }
      if (pathname === "/permission/permission-feedback/reply") {
        replies.push(await value.clone().json())
        return Response.json(true)
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return Response.json([])
    },
  })
  try {
    await waitFor(() => subscribed)
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-feedback",
          sessionID: current.id,
          permission: "bash",
          patterns: ["bun test"],
          metadata: { command: "bun test" },
          always: ["bun test:*"],
        },
      },
    })
    await waitForFrame(harness, (frame) => frame.includes("PowerShellcommand") && frame.includes("buntest"))
    harness.stdin.write("\t")
    await waitForFrame(harness, (frame) => frame.includes("andtellStodexwhattodonext"))
    for (const character of "run unit only") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    await waitForFrame(harness, (frame) => frame.includes("rununitonly"))
    harness.stdin.write("\r")
    await waitFor(() => replies.length === 1)
    expect(replies[0]).toEqual({ reply: "once", message: "run unit only" })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("CCB permission pages render real file, WebFetch, and Skill boundaries", async () => {
  const current = session("permission-pages", "Permission pages")
  let emit: (event: GlobalEvent) => void = () => {}
  let subscribed = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && (request instanceof Request ? request.method : "GET") === "GET")
        return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Response.json([])
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return Response.json([])
    },
  })
  const remove = (id: string) =>
    emit({
      directory: "D:\\techCode",
      payload: { type: "permission.replied", properties: { sessionID: current.id, requestID: id, reply: "once" } },
    })
  try {
    await waitFor(() => subscribed)
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-file",
          sessionID: current.id,
          permission: "edit",
          patterns: ["src/demo.ts"],
          metadata: {
            filepath: "D:\\techCode\\src\\demo.ts",
            diff: "--- a/src/demo.ts\n+++ b/src/demo.ts\n@@ -1 +1 @@\n-const value = 1\n+const value = 2",
          },
          always: ["*"],
        },
      },
    })
    const file = await waitForFrame(harness, (frame) => frame.includes("Editfile") && frame.includes("constvalue"))
    expect(file).toContain("src\\demo.ts")
    expect(file).toContain("Yes,allowalleditsduringthissession")
    remove("permission-file")

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-web",
          sessionID: current.id,
          permission: "webfetch",
          patterns: ["https://example.com/docs"],
          metadata: { url: "https://example.com/docs" },
          always: ["*"],
        },
      },
    })
    const web = await waitForFrame(harness, (frame) => frame.includes("Fetch") && frame.includes("example.com/docs"))
    expect(web).toContain("don'taskagainforWebFetchrequests")
    expect(web).not.toContain("don'taskagainforexample.com")
    remove("permission-web")

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-skill",
          sessionID: current.id,
          permission: "skill",
          patterns: ["review"],
          metadata: {},
          always: ["review"],
        },
      },
    })
    const skill = await waitForFrame(harness, (frame) => frame.includes('Useskill"review"?'))
    expect(skill).toContain("instructions,code,orfilesfromthisSkill")
    remove("permission-skill")

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-mcp",
          sessionID: current.id,
          permission: "mcp_server_search",
          patterns: ["*"],
          metadata: {},
          always: ["*"],
        },
      },
    })
    const fallback = await waitForFrame(
      harness,
      (frame) => frame.includes("Tooluse") && frame.includes("mcp_server_search"),
    )
    expect(fallback).toContain("mcp_server_search(*)")
    expect(fallback).toContain("duringthissession")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("approval events arriving before hydration survive stale startup snapshots", async () => {
  const root = session("startup-root", "Startup root")
  const controller = session("startup-controller", "Static planning", root.id)
  const child = session("startup-child", "Architect", controller.id)
  const requested: string[] = []
  const sessions = Promise.withResolvers<Response>()
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: root.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([root, controller, child]))
      if (url.pathname === `/session/${root.id}`) return sessions.promise.then(() => Response.json(root))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => subscribed)
    for (const info of [controller, child]) {
      emit({
        directory: "D:\\techCode",
        payload: { type: "session.updated", properties: { info } },
      })
    }
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-startup",
          sessionID: child.id,
          permission: "bash",
          patterns: ["bun test"],
          metadata: {},
          always: [],
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "question.asked",
        properties: {
          id: "question-startup",
          sessionID: child.id,
          questions: [
            {
              header: "Blueprint",
              question: "Approve the startup blueprint?",
              options: [{ label: "Approve", description: "Resume the Static Workflow" }],
              multiple: false,
            },
          ],
          tool: { messageID: "msg-startup", callID: "call-startup" },
        },
      },
    })
    sessions.resolve(Response.json([root]))

    await waitForFrame(harness, (frame) => frame.includes("PowerShellcommand"))
    harness.stdin.write("\r")
    await waitFor(() => requested.includes("/permission/permission-startup/reply"))
    await waitForFrame(harness, (frame) => frame.includes("Approvethestartupblueprint?"))
    harness.stdin.write("\r")
    await waitFor(() => requested.includes("/question/question-startup/reply"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("terminal approval events arriving before hydration are not resurrected by stale snapshots", async () => {
  const root = session("resolved-root", "Resolved root")
  const child = session("resolved-child", "Resolved child", root.id)
  const permission = {
    id: "permission-resolved",
    sessionID: child.id,
    permission: "bash",
    patterns: ["bun test"],
    metadata: {},
    always: [],
  }
  const question = {
    id: "question-resolved",
    sessionID: child.id,
    questions: [
      {
        header: "Blueprint",
        question: "Approve the resolved blueprint?",
        options: [{ label: "Approve", description: "Resume the Static Workflow" }],
        multiple: false,
      },
    ],
    tool: { messageID: "msg-resolved", callID: "call-resolved" },
  }
  const requested: string[] = []
  const sessions = Promise.withResolvers<Response>()
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: root.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([root]))
      if (url.pathname === `/session/${root.id}`) return sessions.promise.then(() => Response.json(root))
      if (url.pathname === `/session/${root.id}/children`) return Promise.resolve(Response.json([child]))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/permission") return Promise.resolve(Response.json([permission]))
      if (url.pathname === "/question") return Promise.resolve(Response.json([question]))
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(
      () =>
        subscribed &&
        requested.includes(`/session/${root.id}`) &&
        requested.includes("/permission") &&
        requested.includes("/question"),
    )
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.replied",
        properties: { sessionID: child.id, requestID: permission.id, reply: "once" },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "question.rejected",
        properties: { sessionID: child.id, requestID: question.id },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "session.deleted",
        properties: { sessionID: child.id, info: child },
      },
    })
    sessions.resolve(Response.json([root, child]))

    await waitFor(() => harness.appState()?.loading === false)
    expect(harness.appState()?.permissions).toEqual([])
    expect(harness.appState()?.questions).toEqual([])
    expect(harness.appState()?.sessions.some((item) => item.id === child.id)).toBe(false)
    const frame = await currentFrame(harness)
    expect(frame).not.toContain("Permissionrequired")
    expect(frame).not.toContain("Approvetheresolvedblueprint?")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("child permissions preempt the agents overlay and return to it", async () => {
  const root = session("agents-approval-root", "Agents approval root")
  const child = session("agents-approval-child", "Worker", root.id)
  const requested: string[] = []
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: root.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([root, child]))
      if (url.pathname === `/session/${root.id}`) return Promise.resolve(Response.json(root))
      if (url.pathname === `/session/${child.id}`) return Promise.resolve(Response.json(child))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => subscribed && !harness.appState()?.loading && harness.appState()?.sessionID === root.id)
    for (const character of "/agents") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Createnewagent"))

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-agents-child",
          sessionID: child.id,
          permission: "bash",
          patterns: ["bun test"],
          metadata: {},
          always: [],
        },
      },
    })
    await waitFor(
      () => harness.appState()?.permissions.some((request) => request.id === "permission-agents-child") === true,
    )
    expect(harness.appState()?.sessionID).toBe(root.id)
    expect(harness.appState()?.sessions.map((item) => [item.id, item.parentID])).toContainEqual([child.id, root.id])
    expect(await currentFrame(harness)).toContain("PowerShellcommand")
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Createnewagent"))
    expect(requested).toContain("/permission/permission-agents-child/reply")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("live Workflow child sessions stay off the main prompt and populate inline Agent details", async () => {
  const now = Date.now()
  const requested: string[] = []
  const sessions = [
    session("root", "Root session"),
    session(
      "live-one",
      "review:api (@general subagent)",
      "root",
      { dynamicWorkflow: { workflowID: "wfr_live", hostSessionID: "root", interactive: true } },
      "general",
    ),
    session(
      "live-two",
      "review:ui (@general subagent)",
      "root",
      { dynamicWorkflow: { workflowID: "wfr_live", hostSessionID: "root", interactive: true } },
      "general",
    ),
  ]
  const harness = renderTestApp({
    args: { sessionID: "root" },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json(sessions))
      if (url.pathname === "/session/status") {
        return Promise.resolve(
          Response.json({ root: { type: "idle" }, "live-one": { type: "busy" }, "live-two": { type: "busy" } }),
        )
      }
      if (url.pathname === "/session/root/message" || url.pathname === "/session/root/todo") {
        return Promise.resolve(Response.json([]))
      }
      if (url.pathname === "/session/live-one/message") {
        const longPrompt = [
          "FULL_CHILD_PROMPT",
          ...Array.from({ length: 45 }, (_, index) => `prompt-segment-${index + 1}`),
          "LAST_CHILD_PROMPT_SEGMENT",
        ].join(" ")
        const longAssistant = [
          "FIRST_AGENT_TRANSCRIPT",
          ...Array.from({ length: 45 }, (_, index) => `assistant-segment-${index + 1}`),
          "LAST_CHILD_ASSISTANT_SEGMENT",
        ].join(" ")
        return Promise.resolve(
          Response.json([
            userMessage("live-one", longPrompt),
            assistantMessage(
              "live-one",
              "EARLIER_CONTEXT_MUST_NOT_BE_ADDED",
              100_000,
              10_000,
              5_000,
              undefined,
              "earlier",
            ),
            assistantMessage(
              "live-one",
              longAssistant,
              1000,
              200,
              50,
              [
                "FULL_CHILD_TOOL_OUTPUT",
                ...Array.from({ length: 5 }, (_, index) => `tool-line-${index + 2}`),
                "LAST_CHILD_TOOL_LINE",
              ].join("\n"),
            ),
          ]),
        )
      }
      if (url.pathname === "/session/live-two/message") {
        return Promise.resolve(Response.json([assistantMessage("live-two", "SECOND_AGENT_TRANSCRIPT", 900, 100, 50)]))
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(
          Response.json({
            named: [],
            runs: [
              {
                runId: "wfr_live",
                workflowName: "review-project",
                hostSessionID: "root",
                status: "running",
                phases: [],
                declaredPhases: [],
                currentPhase: null,
                agents: [],
                agentCount: 2,
                startedAt: now - 5000,
                updatedAt: now,
              },
            ],
          }),
        )
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
    // The welcome banner may list child session titles in recent activity.
    // Opening the host must still leave child prompts/results unloaded.
    expect(text(harness.chunks)).not.toContain("FULL_CHILD_PROMPT")
    expect(text(harness.chunks)).not.toContain("FIRST_AGENT_TRANSCRIPT")

    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("0/2agents") && frame.includes("hhistory"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("0/2agents") && frame.includes("Phases")).catch((error) => {
      throw new Error(`${error}\nrequests: ${requested.join(", ")}\noutput: ${text(harness.chunks).slice(-2000)}`)
    })
    expect(requested).not.toContain("/session/live-one/message")
    expect(requested).not.toContain("/session/live-two/message")

    harness.stdin.write("\u001b[C")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitFor(() => requested.includes("/session/live-one/message"))
    expect(requested).not.toContain("/session/live-two/message")

    await waitForFrame(harness, (frame) => frame.includes("↵expand"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("FULL_CHILD_PROMPT") && frame.includes("↵collapse"))
    harness.stdin.write("\u001b[6~")
    const transcript = await waitForFrame(
      harness,
      (frame) => frame.includes("FULL_CHILD_TOOL_OUTPUT") && frame.includes("LAST_CHILD_TOOL_LINE"),
    )
    expect(transcript).toContain("Stillrunning")
    expect(transcript).not.toContain("FIRST_AGENT_TRANSCRIPT")

    harness.stdin.write("\u001b[5~")
    const prompt = await waitForFrame(harness, (frame) => frame.includes("LAST_CHILD_PROMPT_SEGMENT"))
    expect(prompt).toContain("FULL_CHILD_PROMPT")

    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("↵expand"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("review-project") && frame.includes("Phases"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["static", "dynamic"])(
  "%s Workflow restores usage without child history and expands Activity inline",
  async (kind) => {
    const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = "1"
    const root = session(`usage-root-${kind}`, "Usage root")
    const child = session(
      `usage-child-${kind}`,
      "Inspect workflow",
      root.id,
      kind === "static"
        ? { staticWorkflow: { executionID: "usage-run", role: "worker", status: "completed" } }
        : { dynamicWorkflow: { workflowID: "usage-run" } },
    )
    const requested: string[] = []
    const usageReady = Promise.withResolvers<void>()
    const messages = [
      userMessage(child.id, "WORKFLOW_PROMPT"),
      ...["01", "02"].map((suffix, index) => {
        const message = assistantMessage(child.id, "", 100, 20, 0, `HIDDEN_TOOL_${suffix}`, suffix, "bash", {
          command: index === 0 ? "ls" : "bun test",
        })
        return {
          ...message,
          parts: [
            {
              id: `reasoning-${suffix}`,
              sessionID: child.id,
              messageID: message.info.id,
              type: "reasoning",
              text: `CHILD_REASONING_${suffix}`,
              time: { start: 1000, end: 2000 },
            },
            ...message.parts,
          ],
        }
      }),
      assistantMessage(child.id, "WORKFLOW_FINAL_ANSWER", 100, 20, 0, undefined, "03"),
    ]
    const harness = renderTestApp({
      args: { sessionID: root.id },
      columns: 100,
      rows: 40,
      trackState: true,
      fetch: async (request) => {
        const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
        if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
        if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
        requested.push(pathname)
        if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
        if (pathname === "/session") return Response.json([root, child])
        if (pathname === `/session/${root.id}` && (request instanceof Request ? request.method : "GET") === "GET")
          return Response.json(root)
        if (pathname === `/session/${child.id}` && (request instanceof Request ? request.method : "GET") === "GET")
          return Response.json(child)
        if (pathname === "/session/status") return Response.json({})
        if (pathname === "/session/usage") {
          await usageReady.promise
          return Response.json({ [child.id]: { tokenCount: 12345, toolCount: 9 } })
        }
        if (pathname === `/session/${child.id}/message`) return Response.json(messages)
        if (pathname === "/experimental/coordinator/state")
          return Response.json(
            kind === "static"
              ? {
                  execution: {
                    id: "usage-run",
                    status: "active",
                    label: "Usage workflow",
                    createdAt: Date.now(),
                    graphRevision: 1,
                  },
                  tasks: [],
                  jobs: [],
                }
              : { tasks: [], jobs: [] },
          )
        if (pathname === "/experimental/dynamic-workflow/state")
          return Response.json({
            named: [],
            runs:
              kind === "dynamic"
                ? [
                    {
                      runId: "usage-run",
                      workflowName: "usage-workflow",
                      hostSessionID: root.id,
                      status: "running",
                      phases: [],
                      declaredPhases: [],
                      currentPhase: null,
                      agents: [
                        {
                          id: 0,
                          label: "Inspect workflow",
                          sessionId: child.id,
                          status: "done",
                          resultKind: "ok",
                          tokenCount: 8000,
                          toolCount: 4,
                        },
                      ],
                      agentCount: 1,
                      startedAt: Date.now(),
                      updatedAt: Date.now(),
                    },
                  ]
                : [],
          })
        return Response.json([])
      },
    })
    try {
      instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
      await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
      harness.stdin.write("/workflow")
      await Bun.sleep(100)
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("hhistory") && frame.includes("1/1agents"))
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("Phases") && frame.includes("0tok"))
      usageReady.resolve()
      await waitForFrame(harness, (frame) => frame.includes("Phases") && frame.includes("12.3ktok"))
      expect(requested).not.toContain(`/session/${child.id}/message`)
      expect(requested).not.toContain(`/api/session/${child.id}/message`)
      harness.stdin.write("\u001b[C")
      await Bun.sleep(100)
      harness.stdin.write("\r")
      const collapsed = await waitForFrame(
        harness,
        (frame) => frame.includes("WORKFLOW_FINAL_ANSWER") && frame.includes("↵expand"),
      )
      expect(collapsed).not.toContain("CHILD_REASONING_01")
      expect(collapsed).not.toContain("HIDDEN_TOOL_01")
      expect(collapsed).not.toContain("HIDDEN_TOOL_02")
      expect(harness.appState()?.sessionID).toBe(root.id)
      harness.stdin.write("\r")
      const expanded = await waitForFrame(
        harness,
        (frame) => frame.includes("↵collapse") && frame.includes("HIDDEN_TOOL_01") && frame.includes("HIDDEN_TOOL_02"),
      )
      expect(expanded).toContain("WORKFLOW_PROMPT")
      expect(expanded).toContain("WORKFLOW_FINAL_ANSWER")
      expect(expanded).not.toContain("CHILD_REASONING_01")
      harness.stdin.write("\u001b[D")
      await waitForFrame(harness, (frame) => frame.includes("↵expand") && !frame.includes("HIDDEN_TOOL_01"))
      harness.stdin.write("\u001b[D")
      await waitForFrame(harness, (frame) => frame.includes("Phases"))
      expect(harness.appState()?.sessionID).toBe(root.id)
    } finally {
      usageReady.resolve()
      harness.instance.unmount()
      harness.instance.cleanup()
      if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
    }
  },
  20000,
)

test("the workflow panel groups Static and Dynamic runs and left arrow returns from details", async () => {
  const now = Date.now()
  const requested: string[] = []
  const staticSessions = [
    session("root", "Root session"),
    session(
      "static-controller",
      "Static planning (@coordinator subagent)",
      "root",
      { staticWorkflow: { executionID: "exe_static", hostSessionID: "root", role: "coordinator", status: "waiting" } },
      "coordinator",
    ),
    session(
      "static-intake",
      "Intake (@intake subagent)",
      "static-controller",
      { staticWorkflow: { executionID: "exe_static", hostSessionID: "root", role: "intake" } },
      "intake",
    ),
    session(
      "static-architect",
      "Architect (@architect subagent)",
      "static-controller",
      { staticWorkflow: { executionID: "exe_static", hostSessionID: "root", role: "architect" } },
      "architect",
    ),
  ]
  const harness = renderTestApp({
    args: { sessionID: "root" },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json(staticSessions))
      if (url.pathname === "/session/status") {
        return Promise.resolve(
          Response.json({
            root: { type: "idle" },
            "static-controller": { type: "idle" },
            "static-intake": { type: "idle" },
            "static-architect": { type: "busy" },
          }),
        )
      }
      if (url.pathname === "/session/root/message" || url.pathname === "/session/root/todo") {
        return Promise.resolve(Response.json([]))
      }
      if (url.pathname === "/session/static-controller/message") {
        return Promise.resolve(
          Response.json([assistantMessage("static-controller", "CONTROLLER_TRANSCRIPT", 500, 50, 10)]),
        )
      }
      if (url.pathname === "/session/static-intake/message") {
        return Promise.resolve(Response.json([assistantMessage("static-intake", "INTAKE_TRANSCRIPT", 600, 60, 20)]))
      }
      if (url.pathname === "/session/static-architect/message") {
        return Promise.resolve(
          Response.json([assistantMessage("static-architect", "ARCHITECT_TRANSCRIPT", 700, 70, 30)]),
        )
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(
          Response.json({
            execution: {
              id: "exe_static",
              status: "paused",
              label: "release-check",
              createdAt: new Date(now - 5000).toISOString(),
              graphRevision: 1,
            },
            tasks: [
              {
                id: "t-001",
                title: "Verify release",
                status: "running",
                stateKind: "worker_running",
                retryCount: 0,
                reviewEscalated: false,
                phase: 1,
                dependencies: [],
              },
            ],
            jobs: [
              {
                id: "static-agent",
                taskID: "t-001",
                role: "reviewer",
                status: "running",
                startedAt: now - 4000,
              },
            ],
          }),
        )
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(
          Response.json({
            named: [],
            runs: [
              {
                runId: "wfr_dynamic",
                workflowName: "deep-research",
                hostSessionID: "root",
                status: "running",
                phases: [],
                declaredPhases: [],
                currentPhase: null,
                agents: [
                  {
                    id: 1,
                    label: "failed-check",
                    status: "done",
                    resultKind: "error",
                    agentType: "general",
                  },
                ],
                agentCount: 1,
                startedAt: now - 3000,
                updatedAt: now,
              },
              {
                runId: "wfr_old_failure",
                workflowName: "old-failure-must-stay-hidden",
                hostSessionID: "root",
                status: "failed",
                phases: [],
                declaredPhases: [],
                currentPhase: null,
                agents: [],
                agentCount: 0,
                startedAt: now - 10_000,
                updatedAt: now - 5_000,
              },
            ],
          }),
        )
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => requested.includes("/experimental/coordinator/state"))
    expect(await currentFrame(harness)).not.toContain("◆StaticWorkflow")

    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    const panel = await waitForFrame(
      harness,
      (frame) =>
        frame.includes("release-check") &&
        frame.includes("deep-research") &&
        frame.includes("StaticWorkflow") &&
        frame.includes("hhistory"),
    )
    expect(requested).not.toContain("/session/static-controller/message")
    expect(requested).not.toContain("/session/static-intake/message")
    expect(requested).not.toContain("/session/static-architect/message")
    expect(panel).toContain("StaticWorkflow")
    expect(panel).not.toContain("old-failure-must-stay-hidden")
    expect(panel).not.toContain("state-machinepolicy")

    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("release-check") && frame.includes("Phases"))
    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("hhistory"))
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\r")
    const dynamicPanel = await waitForFrame(
      harness,
      (frame) => frame.includes("deep-research") && frame.includes("DynamicWorkflow") && frame.includes("Phases"),
    )
    expect(dynamicPanel).toContain("DynamicWorkflow")
    expect(dynamicPanel).not.toContain("old-failure-must-stay-hidden")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("new Static Workflow planning Agents display as running without resuming the execution", async () => {
  const root = session("created-static-root", "Created Static")
  const executionID = "exe_created_static"
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const statuses: Record<string, { type: "busy" }> = {}
  const coordinatorState = {
    execution: {
      id: executionID,
      status: "paused",
      label: "CSP-J 入门级初赛模拟试卷",
      createdAt: Date.now(),
      graphRevision: 0,
    },
    tasks: [],
    jobs: [],
    executions: [
      {
        execution: {
          id: executionID,
          status: "paused",
          label: "CSP-J 入门级初赛模拟试卷",
          createdAt: Date.now(),
          graphRevision: 0,
        },
        tasks: [],
        jobs: [],
      },
    ],
  }
  const harness = renderTestApp({
    args: { sessionID: root.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      if (url.pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (url.pathname === "/agent") return Response.json([])
      if (url.pathname === "/session") return Response.json([root])
      if (url.pathname === "/session/status") return Response.json(statuses)
      if (url.pathname === "/session/" + root.id + "/message" || url.pathname === "/session/" + root.id + "/todo") {
        return Response.json([])
      }
      if (url.pathname === "/experimental/coordinator/state") return Response.json(coordinatorState)
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Response.json({ named: [], runs: [] })
      }
      if (url.pathname === `/session/${root.id}`) return Response.json(root)
      return Response.json([])
    },
  })
  try {
    await waitFor(() => subscribed)
    const controller = session(
      "created-controller",
      "CSP-J workflow (@coordinator subagent)",
      root.id,
      { staticWorkflow: { executionID, hostSessionID: root.id, role: "coordinator", status: "running" } },
      "coordinator",
    )
    const architect = session(
      "created-architect",
      "Architect blueprint (@architect subagent)",
      controller.id,
      { staticWorkflow: { executionID, hostSessionID: root.id, role: "architect" } },
      "architect",
    )
    statuses[architect.id] = { type: "busy" }
    for (const info of [controller, architect]) {
      emit({
        directory: "D:\\techCode",
        payload: { type: "session.created", properties: { info } },
      })
    }
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "session.status",
        properties: { sessionID: architect.id, status: { type: "busy" } },
      },
    })

    await waitForFrame(harness, (frame) => frame.includes("shift+tabtocycle") && frame.includes("0/2agentsdone"))
    const backgroundOnly = await currentFrame(harness)
    expect(backgroundOnly).not.toContain("Waitingfor")
    expect(backgroundOnly).not.toContain("esctointerrupt")
    expect(backgroundOnly).toContain("MessageStodex")
    emit({
      directory: "D:\\techCode",
      payload: { type: "session.status", properties: { sessionID: root.id, status: { type: "busy" } } },
    })
    await waitForFrame(harness, (frame) => frame.includes("esctointerrupt"))
    emit({
      directory: "D:\\techCode",
      payload: { type: "session.status", properties: { sessionID: root.id, status: { type: "idle" } } },
    })
    await waitForFrame(harness, (frame) => !frame.includes("esctointerrupt") && frame.includes("0/2agentsdone"))
    harness.stdin.write("/tasks")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    const backgroundTasks = await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Background") &&
        frame.includes("1activeworkflow") &&
        frame.includes("CSP-J入门级初赛模拟试卷(2agents)"),
    )
    expect(backgroundTasks).not.toContain("1pausedworkflow")
    expect(coordinatorState.execution.status).toBe("paused")
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("shift+tabtocycle"))

    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("0/2agents") && frame.includes("hhistory"))
    harness.stdin.write("\r")
    const panel = await waitForFrame(harness, (frame) => frame.includes("Phases") && frame.includes("architect"))
    expect(panel).not.toContain("0/0agents")
    expect(panel).toContain("coordinator")
    expect(coordinatorState.execution.status).toBe("paused")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the CCB Workflow list shows and controls multiple Static executions independently", async () => {
  const root = session("multi-static-root", "Multi Static")
  const controls: Array<Record<string, unknown>> = []
  const coordinatorState = {
    execution: {
      id: "exe_final",
      status: "paused",
      label: "CSP-S复赛",
      createdAt: 200,
      graphRevision: 0,
    },
    tasks: [],
    jobs: [],
    executions: [
      {
        execution: {
          id: "exe_preliminary",
          status: "paused",
          label: "CSP-S初赛提题",
          createdAt: 100,
          graphRevision: 0,
        },
        tasks: [],
        jobs: [],
      },
      {
        execution: {
          id: "exe_final",
          status: "paused",
          label: "CSP-S复赛",
          createdAt: 200,
          graphRevision: 0,
        },
        tasks: [],
        jobs: [],
      },
    ],
  }
  const harness = renderTestApp({
    args: { sessionID: root.id },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      if (url.pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (url.pathname === "/session") return Response.json([root])
      if (url.pathname === `/session/${root.id}` && value.method === "GET") return Response.json(root)
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === `/session/${root.id}/message` || url.pathname === `/session/${root.id}/todo`) {
        return Response.json([])
      }
      if (url.pathname === "/experimental/coordinator/state") return Response.json(coordinatorState)
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Response.json({ named: [], runs: [] })
      }
      if (url.pathname === "/experimental/coordinator/control") {
        controls.push((await value.clone().json()) as Record<string, unknown>)
        const execution = coordinatorState.executions.find((run) => run.execution.id === controls.at(-1)?.executionID)
        if (execution) execution.execution.status = "cancelled"
        if (coordinatorState.execution.id === execution?.execution.id) coordinatorState.execution.status = "cancelled"
        return Response.json({ ok: true, status: "cancelled" })
      }
      return Response.json([])
    },
  })
  try {
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    const list = await waitForFrame(
      harness,
      (frame) => frame.includes("CSP-S初赛提题") && frame.includes("CSP-S复赛") && frame.includes("paused"),
    )
    expect(list).toContain("CSP-S初赛提题")
    expect(list).toContain("CSP-S复赛")

    harness.stdin.write("x")
    await waitForFrame(harness, (frame) => frame.includes('Killworkflow"CSP-S初赛提题"?'))
    harness.stdin.write("y")
    await waitFor(() => controls.length === 1)
    expect(controls[0]).toMatchObject({ action: "cancel_execution", executionID: "exe_preliminary" })

    await waitForFrame(
      harness,
      (frame) => frame.includes("hhistory") && frame.includes("CSP-S复赛") && !frame.includes("CSP-S初赛提题"),
    )
    harness.stdin.write("x")
    await waitForFrame(harness, (frame) => frame.includes('Killworkflow"CSP-S复赛"?'))
    harness.stdin.write("y")
    await waitFor(() => controls.length === 2)
    expect(controls[1]).toMatchObject({ action: "cancel_execution", executionID: "exe_final" })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("workflow.start renders a CCB-style approval prompt instead of a hash result", async () => {
  const current = session("workflow-permission", "Workflow permission")
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
      if (url.pathname === `/session/${current.id}` && (request instanceof Request ? request.method : "GET") === "GET")
        return Promise.resolve(Response.json(current))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/permission") {
        return Promise.resolve(
          Response.json([
            {
              id: "permission-workflow",
              sessionID: current.id,
              permission: "workflow.start",
              patterns: ["dynamic:very-long-source-hash"],
              metadata: {
                dynamicWorkflow: true,
                workflowKind: "dynamic",
                description: "Review the current project",
              },
              always: ["dynamic:very-long-source-hash"],
            },
          ]),
        )
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("Runworkflow?"))
    const output = text(harness.chunks)
    expect(output).toContain("Reviewthecurrentproject")
    expect(output).toContain("workflow·model-generat")
    expect(output).toContain("Yes,anddon'taskagainthissession")
    expect(output).not.toContain("very-long-source-hash")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("a permission already resolved elsewhere closes without surfacing a stale-request error", async () => {
  const current = session("stale-permission", "Stale permission")
  const requested: string[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
      if (url.pathname === `/session/${current.id}` && (request instanceof Request ? request.method : "GET") === "GET")
        return Promise.resolve(Response.json(current))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/permission") {
        return Promise.resolve(
          Response.json([
            {
              id: "permission-stale",
              sessionID: current.id,
              permission: "workflow.start",
              patterns: ["dynamic:stale"],
              metadata: { dynamicWorkflow: true, description: "Stale workflow approval" },
              always: ["dynamic:stale"],
            },
          ]),
        )
      }
      if (url.pathname === "/permission/permission-stale/reply") {
        return Promise.resolve(
          Response.json(
            { name: "NotFound", data: { message: "Permission request not found: permission-stale" } },
            { status: 404 },
          ),
        )
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("Staleworkflowapproval"))
    const repliedAt = harness.chunks.length
    harness.stdin.write("\r")
    await waitFor(() => requested.includes("/permission/permission-stale/reply"))
    await waitForFrame(harness, (frame) => frame.includes("shift+tabtocycle"))
    expect(text(harness.chunks.slice(repliedAt))).not.toContain("Permissionrequestnotfound")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("ctrl+o uses the Claude Code detailed transcript screen and toggles back", async () => {
  const harness = renderTestApp()
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    expect(harness.chunks.join("")).not.toContain("\u001b[?1049h")
    const openedAt = harness.chunks.length
    harness.stdin.write("\u000f")
    const detail = await waitForFrame(harness, (frame) => frame.includes("Showingdetailedtranscript·ctrl+ototoggle"))
    expect(detail).toContain("Showingdetailedtranscript·ctrl+ototoggle")
    expect(harness.chunks.slice(openedAt).join("")).not.toContain("\u001b[?1049l")
    expect(harness.chunks.slice(openedAt).join("")).not.toContain("\u001b[?1049h")

    const closedAt = harness.chunks.length
    harness.stdin.write("\u000f")
    await waitForFrame(harness, (frame) => frame.includes("shift+tabtocycle"))
    expect(harness.chunks.slice(closedAt).join("")).not.toContain("\u001b[?1049l")
    expect(harness.chunks.slice(closedAt).join("")).not.toContain("\u001b[?1049h")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("PowerShell uses the Claude collapsed activity row and expands in Ctrl+O", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const current = session("powershell-transcript", "PowerShell transcript")
  const output = [
    "POWERSHELL_LINE_1",
    "POWERSHELL_LINE_2",
    "POWERSHELL_LINE_3",
    "POWERSHELL_LINE_4",
    "POWERSHELL_LINE_5",
    "POWERSHELL_LINE_6",
    "POWERSHELL_TAIL",
  ].join("\n")
  const messages = [
    userMessage(current.id, "Run the command"),
    assistantMessage(current.id, "", 100, 20, 0, output, "powershell", "powershell", {
      command: "Write-Output test",
    }),
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 40,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    const main = await waitForFrame(harness, (frame) => frame.includes("Ran1shellcommand"))
    expect(main).not.toContain("PowerShellcommand")
    expect(main).not.toContain("POWERSHELL_LINE_1")
    expect(main).not.toContain("POWERSHELL_TAIL")

    harness.stdin.write("\u000f")
    const detailed = await waitForFrame(
      harness,
      (frame) => frame.includes("Showingdetailedtranscript") && frame.includes("POWERSHELL_TAIL"),
    )
    expect(detailed).toContain("POWERSHELL_LINE_1")
    expect(detailed).toContain("POWERSHELL_TAIL")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
})

test("ctrl+o keeps a real transcript visible in the non-fullscreen terminal", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "0"
  const current = session("non-fullscreen-transcript", "Non-fullscreen transcript")
  const messages = [
    userMessage(current.id, "NONFULL_USER"),
    assistantMessage(current.id, "NONFULL_ASSISTANT", 100, 20, 0, undefined, "non-fullscreen"),
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}` && (request instanceof Request ? request.method : "GET") === "GET")
        return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state")
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("NONFULL_ASSISTANT") && frame.includes("shift+tabtocycle"))
    const openedAt = harness.chunks.length
    harness.stdin.write("\u000f")
    const detailed = await waitForFrame(
      harness,
      (frame) => frame.includes("NONFULL_ASSISTANT") && frame.includes("Showingdetailedtranscript·ctrl+ototoggle"),
    )
    expect(detailed).toContain("NONFULL_USER")
    expect(harness.chunks.slice(openedAt).join("")).not.toContain("\u001b[?1049h")
    expect(harness.chunks.slice(openedAt).join("")).not.toContain("\u001b[?1049l")

    const closedAt = harness.chunks.length
    harness.stdin.write("\u000f")
    await waitForFrame(harness, (frame) => frame.includes("shift+tabtocycle") && frame.includes("NONFULL_ASSISTANT"))
    expect(harness.chunks.slice(closedAt).join("")).not.toContain("\u001b[?1049h")
    expect(harness.chunks.slice(closedAt).join("")).not.toContain("\u001b[?1049l")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
})

test("ctrl+o renders Claude tool hook summaries from the lifecycle state", async () => {
  const current = session("hook-transcript", "Hook transcript")
  const toolMessage = assistantMessage(current.id, "", 100, 20, 0, "done", "hook", "bash", { command: "pwd" })
  const toolUseID = toolMessage.parts.find((part) => part.type === "tool")!.callID
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        subscribed = true
        emit = handler
        return () => {}
      },
    },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}` && (request instanceof Request ? request.method : "GET") === "GET")
        return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json([toolMessage]))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => subscribed)
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "hook-pre-started",
        type: "session.next.hook.started",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          hookID: "hook-pre",
          hookName: "PreToolUse:Bash",
          hookEvent: "PreToolUse",
          toolUseID,
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "hook-post-started",
        type: "session.next.hook.started",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          hookID: "hook-post",
          hookName: "PostToolUse:Bash",
          hookEvent: "PostToolUse",
          toolUseID,
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "hook-post-response",
        type: "session.next.hook.response",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          hookID: "hook-post",
          hookName: "PostToolUse:Bash",
          hookEvent: "PostToolUse",
          toolUseID,
          output: "",
          stdout: "",
          stderr: "",
          exitCode: 0,
          outcome: "success",
        },
      },
    })
    await waitFor(() => harness.appState()?.hookActivities[current.id]?.length === 2)
    expect(harness.appState()?.hookActivities[current.id]?.find((hook) => hook.hookID === "hook-post")?.resolved).toBe(
      true,
    )
    await waitForFrame(harness, (frame) => frame.includes("Bash(pwd)"))
    expect(frontScreen(harness)).not.toContain("PreToolUse hook ran")
    harness.stdin.write("\u000f")
    const detailed = await waitForFrame(
      harness,
      (frame) => frame.includes("1PreToolUsehookran") && frame.includes("1PostToolUsehookran"),
    )
    expect(detailed).toContain("1PreToolUsehookran")
    expect(detailed).toContain("1PostToolUsehookran")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("projected hook metadata restores the Claude hook lifecycle state", async () => {
  const current = session("hook-projection", "Hook projection")
  const fallback = agentsFetch()
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && (request instanceof Request ? request.method : "GET") === "GET")
        return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/api/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/message`) {
        return Response.json({
          data: [
            {
              id: "hook-projection-message",
              type: "synthetic",
              sessionID: current.id,
              text: "",
              metadata: {
                modelVisible: false,
                hook: {
                  hookID: "hook-projected",
                  hookName: "PreToolUse:Bash",
                  event: "PreToolUse",
                  phase: "response",
                  toolUseID: "tool-projected",
                  outcome: "success",
                },
              },
              time: { created: Date.now() },
            },
          ],
          cursor: {},
        })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => harness.appState()?.hookActivities[current.id]?.length === 1)
    expect(harness.appState()?.hookActivities[current.id]).toEqual([
      {
        hookID: "hook-projected",
        hookName: "PreToolUse:Bash",
        hookEvent: "PreToolUse",
        toolUseID: "tool-projected",
        resolved: true,
      },
    ])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("permission rejection stays visible in the main and Ctrl+O transcripts", async () => {
  const current = session("rejected-transcript", "Rejected transcript")
  const base = assistantMessage(current.id, "Permission result", 100, 20, 0)
  const messages = [
    {
      ...base,
      parts: [
        ...base.parts,
        {
          id: "tool-rejected",
          sessionID: current.id,
          messageID: base.info.id,
          type: "tool",
          callID: "call-rejected",
          tool: "bash",
          state: {
            status: "error",
            input: { command: "bun test" },
            error: "The user rejected permission to use this specific tool call.",
            metadata: { permissionDecision: "rejected" },
            time: { start: 1, end: 2 },
          },
        },
      ],
    },
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}` && (request instanceof Request ? request.method : "GET") === "GET")
        return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Tooluserejected"))
    harness.stdin.write("\u000f")
    const detailed = await waitForFrame(
      harness,
      (frame) => frame.includes("Showingdetailedtranscript") && frame.includes("Tooluserejected"),
    )
    expect(detailed).not.toContain("Theuserrejectedpermission")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("ctrl+o renders the detailed transcript and keeps expanded output visible on clicks", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const current = session("collapsed-transcript", "Collapsed transcript")
  const programmatic = assistantMessage(
    current.id,
    '<task id="task-zhihu" state="completed">\n<summary>SEARCH_ZHIHU</summary>\n<task_result>\nPROGRAM_HEAD\nPROGRAM_2\nPROGRAM_3\nPROGRAM_4\nPROGRAM_5\nPROGRAM_TAIL\n</task_result>\n</task>',
    100,
    20,
    0,
    undefined,
    "programmatic",
  )
  const messages = [
    userMessage(current.id, "USER_HEAD\nUSER_2\nUSER_3\nUSER_4\nUSER_5\nUSER_TAIL"),
    assistantMessage(
      current.id,
      "ASSISTANT_HEAD\nASSISTANT_2\nASSISTANT_3\nASSISTANT_4\nASSISTANT_5\nASSISTANT_TAIL",
      100,
      20,
      0,
      "TOOL_HEAD\nTOOL_2\nTOOL_3\nTOOL_4\nTOOL_5\nTOOL_TAIL",
      "normal",
      "grep",
    ),
    assistantMessage(current.id, "", 100, 20, 0, "File created successfully", "write", "write", {
      file_path: "审核\\2610审核\\IC1-G2-2609审核意见.md",
      content:
        "WRITE_HEAD\nWRITE_2\nWRITE_3\nWRITE_4\nWRITE_5\nWRITE_6\nWRITE_7\nWRITE_8\nWRITE_9\nWRITE_10\nWRITE_11\nWRITE_TAIL",
    }),
    {
      ...programmatic,
      parts: programmatic.parts.map((part) => ({ ...part, synthetic: true })),
    },
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 50,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}` && (request instanceof Request ? request.method : "GET") === "GET")
        return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    const main = await waitForFrame(
      harness,
      (frame) =>
        frame.includes("USER_TAIL") &&
        frame.includes("ASSISTANT_TAIL") &&
        frame.includes("Wrote12linesto") &&
        frame.includes("shift+tabtocycle"),
    )
    expect(main).not.toContain("WRITE_TAIL")

    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    harness.stdin.write("\u000f")
    const detailed = await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Showingdetailedtranscript") &&
        frame.includes("USER_HEAD") &&
        frame.includes("ASSISTANT_HEAD") &&
        frame.includes("TOOL_HEAD") &&
        frame.includes("WRITE_HEAD") &&
        frame.includes("SEARCH_ZHIHU"),
    )
    expect(detailed).toContain("USER_TAIL")
    expect(detailed).toContain("ASSISTANT_TAIL")
    expect(detailed).toContain("TOOL_TAIL")
    expect(detailed).toContain("WRITE_TAIL")
    expect(detailed).toContain("PROGRAM_TAIL")
    expect(detailed).not.toContain("(ctrl+otoexpand)")

    await clickFrameText(harness, "WRITE_HEAD", false)
    await clickFrameText(harness, "TOOL_HEAD")
    await clickFrameText(harness, "SEARCH_ZHIHU")
    const afterClicks = await waitForFrame(harness, (frame) => frame.includes("PROGRAM_TAIL"))
    expect(afterClicks).toContain("USER_TAIL")
    expect(afterClicks).toContain("ASSISTANT_TAIL")
    expect(afterClicks).toContain("TOOL_TAIL")
    expect(afterClicks).toContain("WRITE_TAIL")
    expect(afterClicks).toContain("PROGRAM_TAIL")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
})

test("ctrl+o keeps the real V2 80x24 read and bash transcript visible", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const current = session("realistic-fullscreen-transcript", "Realistic fullscreen transcript")
  const readTools = [
    721, 5_443, 784, 6_243, 1_861, 5_512, 3_699, 5_148, 12_415, 3_630, 6_454, 13_986, 6_351, 7_283, 814, 886,
  ].map((length, index) => {
    const content = Array.from(
      { length: Math.max(1, Math.ceil(length / 72)) },
      (_, line) => `READ_${index}_${line}_${"x".repeat(56)}`,
    )
      .join("\n")
      .slice(0, length)
    return {
      type: "tool",
      id: `read-call-${index}`,
      name: "read",
      state: {
        status: "completed",
        input: { path: `fixture-${index}.ts`, limit: 420 },
        content: [],
        outputPaths: [],
        structured: { type: "text-page", content, mime: "video/mp2t", offset: 1, truncated: false },
      },
      time: { created: index + 1, completed: index + 2 },
    }
  })
  const globTools = [8_703, 1_177, 12_559, 3_315].map((length, index) => ({
    type: "tool",
    id: `glob-call-${index}`,
    name: "glob",
    state: {
      status: "completed",
      input: { path: ".", pattern: index === 3 ? "**/*.cpp" : "*", limit: 300 },
      content: [{ type: "text", text: `GLOB_${index}_${"g".repeat(length)}`.slice(0, length) }],
      outputPaths: [],
      structured: { value: `GLOB_${index}` },
    },
    time: { created: index + 20, completed: index + 21 },
  }))
  const bashTools = Array.from({ length: 7 }, (_, index) => ({
    type: "tool",
    id: `bash-call-${index}`,
    name: "bash",
    state: {
      status: "error",
      input: { command: `command-${index}`, workdir: "D:\\ts4", timeout: 120_000 },
      content: [],
      structured: index < 2 ? { type: "powershell_progress", output: "", fullOutput: "" } : {},
      error: { type: "unknown", message: "Tool execution interrupted" },
    },
    time: { created: index + 100, completed: index + 101 },
  }))
  const projected = [
    { id: "projected-user-1", type: "user", text: "REALISTIC_USER", time: { created: 1 } },
    {
      id: "projected-assistant-1",
      type: "assistant",
      agent: "general",
      model: { providerID: "test", id: "model" },
      content: [
        { type: "reasoning", id: "projected-reasoning-1", text: "Inspecting the workspace" },
        { type: "text", id: "projected-text-1", text: "PRELUDE_ANCHOR" },
      ],
      time: { created: 2, completed: 3 },
    },
    { id: "projected-user-2", type: "user", text: "???", time: { created: 4 } },
    {
      id: "projected-assistant-2",
      type: "assistant",
      agent: "general",
      model: { providerID: "test", id: "model" },
      content: [
        { type: "reasoning", id: "projected-reasoning-2", text: "Discovering files" },
        { type: "text", id: "projected-text-2", text: "DISCOVERY_ANCHOR" },
        ...globTools.slice(0, 3),
        {
          type: "tool",
          id: "directory-read-call",
          name: "read",
          state: {
            status: "completed",
            input: { path: ".", offset: 1, limit: 100 },
            content: [],
            outputPaths: [],
            structured: { entries: [], truncated: false },
          },
          time: { created: 30, completed: 31 },
        },
      ],
      time: { created: 5, completed: 40 },
    },
    {
      id: "projected-assistant-3",
      type: "assistant",
      agent: "general",
      model: { providerID: "test", id: "model" },
      content: [
        { type: "reasoning", id: "projected-reasoning-3", text: "Reading the first group" },
        { type: "text", id: "projected-text-3", text: "READ_GROUP_ONE" },
        ...readTools.slice(0, 7),
        globTools[3],
      ],
      time: { created: 41, completed: 70 },
    },
    {
      id: "projected-synthetic-1",
      type: "synthetic",
      sessionID: current.id,
      text: "",
      metadata: { modelVisible: false },
      time: { created: 71 },
    },
    {
      id: "projected-assistant-4",
      type: "assistant",
      agent: "general",
      model: { providerID: "test", id: "model" },
      content: [
        { type: "reasoning", id: "projected-reasoning-4", text: "Reading the second group" },
        ...readTools.slice(7),
      ],
      time: { created: 72, completed: 110 },
    },
    {
      id: "projected-synthetic-2",
      type: "synthetic",
      sessionID: current.id,
      text: "",
      metadata: { modelVisible: false },
      time: { created: 111 },
    },
    {
      id: "projected-assistant-5",
      type: "assistant",
      agent: "general",
      model: { providerID: "test", id: "model" },
      content: [
        { type: "reasoning", id: "projected-reasoning-5", text: "Running verification" },
        { type: "text", id: "projected-text-5", text: "BASH_TURN_ANCHOR" },
        ...bashTools,
      ],
      time: { created: 112, completed: 130 },
    },
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    columns: 80,
    rows: 24,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/api/session/${current.id}/message`) {
        return Promise.resolve(Response.json({ data: projected, cursor: {} }))
      }
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json([]))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state")
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Bash(command-6)") && frame.includes("Interrupted") && frame.includes("shift+tabtocycle"),
    )
    harness.stdin.write("\u000f")
    const detailed = await waitForFrame(
      harness,
      (frame) => frame.includes("Showingdetailedtranscript") && frame.includes("Bash(command-6)"),
    )
    expect(detailed).toContain("Bash(command-6)")
    harness.stdin.write("\u001b[5~")
    await waitForFrame(harness, (frame) => frame.includes("BASH_TURN_ANCHOR"))

    harness.stdin.write("\u000f")
    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Bash(command-6)") && frame.includes("Interrupted") && frame.includes("shift+tabtocycle"),
    )
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 15_000)

test("fullscreen shows the real multi-tool final reply without ctrl+o", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const current = session("real-multi-tool-final-reply", "Real multi-tool final reply")
  const startedAt = Date.now() - 10_000
  const initialProjection = [
    {
      id: "message-real-trace-greeting-user",
      type: "user",
      text: "helo",
      time: { created: startedAt },
    },
    {
      id: "message-real-trace-greeting-assistant",
      type: "assistant",
      agent: "general",
      model: { providerID: "test", id: "model" },
      content: [{ type: "text", id: "text-real-trace-greeting", text: "Hello. What would you like to work on?" }],
      time: { created: startedAt + 1, completed: startedAt + 2 },
      finish: "stop",
      cost: 0,
      tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    {
      id: "message-real-trace-prompt",
      type: "user",
      text: "看一下这个文件夹文件",
      time: { created: startedAt + 3 },
    },
  ]
  const finalReply = [
    "当前文件夹是 `D:\\ts4`，主要内容如下：",
    "",
    "- **竞赛出题资料**",
    "  - `赛事A细目表*.xlsx`",
    "  - `赛事B细目表*.xlsx`",
    "  - `课中范围*.xlsx`",
    "  - `用到的知识点.xlsx`",
    "  - `赛事B的一些知识点.md`",
    "",
    "- **试题与答案**",
    "  - `csp-j-final`、`csp-j-final-new`",
    "  - `csp-s-final`、`csp-s-preliminary`",
    "  - `noip`",
    "  - `provincial-selection`",
    "  - `A_static_workflow`、`A_static_workflow_v2`",
    "  - `B_free`",
    "",
    "- **工作流与审计记录**",
    "  - `.static-workflow`",
    "  - `WORKFLOW_COMPARISON_REPORT.md`",
    "  - `WORKFLOW_QUALITY_AUDIT_2026-08-14.md`",
    "  - `STATIC_WORKFLOW_REVALIDATION_2026-08-14.html`",
    "",
    "- **工具和项目**",
    "  - `minm`：Python/Flask 项目，包含 `app.py`、数据库和网页模板",
    "  - `dsh-anime-schedule`：TypeScript 项目",
    "  - `tui-cc`：面板/终端 UI 项目",
    "  - `qt-google-browser`：Python GUI 项目",
    "  - `swebench-test`：SWE-bench 测试目录",
    "  - `china`：网页目录",
    "",
    "- **参考资料**",
    "  - `noi2025.pdf`",
    "  - `cspj2025.pdf`",
    "  - `csps2025.pdf`",
    "  - 对应的 `.txt` 文本文件",
    "",
    "另外，目录中存在多个 `node_modules`、编译产物、测试数据和 `.out/.in` 文件，所以实际文件数量比较多。",
    "REAL_TRACE_FINAL_REPLY_TAIL",
  ].join("\n")
  const globOutput = (count: number, group: string) =>
    Array.from(
      { length: count },
      (_, index) => `D:\\ts4\\${group}\\fixture-${String(index).padStart(4, "0")}\\source-file-${index}.cpp`,
    ).join("\n")
  const toolPart = (
    id: string,
    name: string,
    input: Record<string, unknown>,
    output: string,
    created: number,
    completed: boolean,
  ) => ({
    type: "tool",
    id,
    name,
    state: completed
      ? {
          status: "completed",
          input,
          structured: {},
          content: [{ type: "text", text: output }],
          result: output,
        }
      : { status: "running", input, structured: {} },
    time: { created, ...(completed ? { completed: created + 1 } : {}) },
  })
  const assistantProjection = (
    id: string,
    content: Array<Record<string, unknown>>,
    created: number,
    finish?: "tool-calls" | "stop",
  ) => ({
    id,
    type: "assistant",
    agent: "general",
    model: { providerID: "test", id: "model" },
    content,
    time: { created, ...(finish ? { completed: created + 100 } : {}) },
    ...(finish
      ? {
          finish,
          cost: 0,
          tokens: { input: 100, output: 20, reasoning: 20, cache: { read: 0, write: 0 } },
        }
      : {}),
  })
  const firstMessageID = "msg-real-trace-globs"
  const secondMessageID = "msg-real-trace-bash"
  const finalMessageID = "msg-real-trace-final"
  const firstTools = [
    {
      id: "call-real-trace-root-glob",
      name: "glob",
      input: { path: ".", pattern: "*", limit: 200 },
      output: globOutput(200, "root"),
    },
    {
      id: "call-real-trace-recursive-glob",
      name: "glob",
      input: { path: ".", pattern: "**/*", limit: 500 },
      output: globOutput(500, "recursive"),
    },
  ]
  const bashInput = {
    command: "Get-ChildItem -Force | Select-Object Mode,Length,LastWriteTime,Name",
    workdir: "D:\\ts4",
    timeout: 120000,
  }
  const bashOutput = Array.from(
    { length: 45 },
    (_, index) => `d----  2026-08-30  directory-${String(index).padStart(2, "0")}`,
  ).join("\n")
  const firstContent = (completed: boolean) => [
    { type: "reasoning", id: "reasoning-real-trace-globs", text: "Planning directory listing approach" },
    {
      type: "text",
      id: "text-real-trace-globs",
      text: "我先查看当前工作区的目录结构和主要文件，确认这个文件夹里有哪些内容。",
    },
    ...firstTools.map((tool, index) =>
      toolPart(tool.id, tool.name, tool.input, tool.output, startedAt + 10 + index * 2, completed),
    ),
  ]
  const secondContent = (completed: boolean) => [
    { type: "reasoning", id: "reasoning-real-trace-bash", text: "Planning concise top-level directory inspection" },
    toolPart("call-real-trace-bash", "bash", bashInput, bashOutput, startedAt + 30, completed),
  ]
  let projection = initialProjection
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  let status: "busy" | "idle" = "busy"
  const harness = renderTestApp({
    args: { sessionID: current.id },
    columns: 80,
    rows: 24,
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") {
        return Promise.resolve(Response.json(status === "busy" ? { [current.id]: { type: "busy" } } : {}))
      }
      if (pathname === `/api/session/${current.id}/message`) {
        return Promise.resolve(Response.json({ data: structuredClone(projection), cursor: {} }))
      }
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state")
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => subscribed && frontScreen(harness).includes("看一下这个文件夹文件"))
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-glob-step-started",
        type: "session.next.step.started",
        properties: {
          timestamp: startedAt + 4,
          sessionID: current.id,
          assistantMessageID: firstMessageID,
          agent: "general",
          model: { providerID: "test", id: "model" },
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-glob-reasoning-started",
        type: "session.next.reasoning.started",
        properties: {
          timestamp: startedAt + 5,
          sessionID: current.id,
          assistantMessageID: firstMessageID,
          reasoningID: "reasoning-real-trace-globs",
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-glob-reasoning-ended",
        type: "session.next.reasoning.ended",
        properties: {
          timestamp: startedAt + 6,
          sessionID: current.id,
          assistantMessageID: firstMessageID,
          reasoningID: "reasoning-real-trace-globs",
          text: "Planning directory listing approach",
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-glob-text-started",
        type: "session.next.text.started",
        properties: {
          timestamp: startedAt + 7,
          sessionID: current.id,
          assistantMessageID: firstMessageID,
          textID: "text-real-trace-globs",
        },
      },
    })
    projection = [...initialProjection, assistantProjection(firstMessageID, firstContent(false), startedAt + 4)]
    firstTools.forEach((tool, index) => {
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `event-real-trace-glob-${index}-input-started`,
          type: "session.next.tool.input.started",
          properties: {
            timestamp: startedAt + 8 + index * 3,
            sessionID: current.id,
            assistantMessageID: firstMessageID,
            callID: tool.id,
            name: tool.name,
          },
        },
      })
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `event-real-trace-glob-${index}-input-ended`,
          type: "session.next.tool.input.ended",
          properties: {
            timestamp: startedAt + 9 + index * 3,
            sessionID: current.id,
            assistantMessageID: firstMessageID,
            callID: tool.id,
            text: JSON.stringify(tool.input),
          },
        },
      })
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `event-real-trace-glob-${index}-called`,
          type: "session.next.tool.called",
          properties: {
            timestamp: startedAt + 10 + index * 3,
            sessionID: current.id,
            assistantMessageID: firstMessageID,
            callID: tool.id,
            tool: tool.name,
            input: tool.input,
            provider: { executed: false },
          },
        },
      })
    })
    await waitFor(
      () =>
        harness
          .appState()
          ?.messages[current.id]?.find((message) => message.info.id === firstMessageID)
          ?.parts.filter((part) => part.type === "tool").length === 2,
    )
    projection = [
      ...initialProjection,
      assistantProjection(firstMessageID, firstContent(true), startedAt + 4, "tool-calls"),
    ]
    firstTools.forEach((tool, index) =>
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `event-real-trace-glob-${index}-success`,
          type: "session.next.tool.success",
          properties: {
            timestamp: startedAt + 20 + index,
            sessionID: current.id,
            assistantMessageID: firstMessageID,
            callID: tool.id,
            structured: {},
            content: [{ type: "text", text: tool.output }],
            result: tool.output,
            provider: { executed: false },
          },
        },
      }),
    )
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-glob-text-ended",
        type: "session.next.text.ended",
        properties: {
          timestamp: startedAt + 22,
          sessionID: current.id,
          assistantMessageID: firstMessageID,
          textID: "text-real-trace-globs",
          text: "我先查看当前工作区的目录结构和主要文件，确认这个文件夹里有哪些内容。",
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-glob-step-ended",
        type: "session.next.step.ended",
        properties: {
          timestamp: startedAt + 23,
          sessionID: current.id,
          assistantMessageID: firstMessageID,
          finish: "tool-calls",
          cost: 0,
          tokens: { input: 100, output: 20, reasoning: 20, cache: { read: 0, write: 0 } },
        },
      },
    })
    await waitFor(
      () =>
        harness
          .appState()
          ?.messages[current.id]?.find((message) => message.info.id === firstMessageID)
          ?.parts.filter((part) => part.type === "tool" && part.state.status === "completed").length === 2,
    )
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-bash-step-started",
        type: "session.next.step.started",
        properties: {
          timestamp: startedAt + 24,
          sessionID: current.id,
          assistantMessageID: secondMessageID,
          agent: "general",
          model: { providerID: "test", id: "model" },
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-bash-reasoning-ended",
        type: "session.next.reasoning.ended",
        properties: {
          timestamp: startedAt + 25,
          sessionID: current.id,
          assistantMessageID: secondMessageID,
          reasoningID: "reasoning-real-trace-bash",
          text: "Planning concise top-level directory inspection",
        },
      },
    })
    projection = [...projection, assistantProjection(secondMessageID, secondContent(false), startedAt + 24)]
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-bash-input-ended",
        type: "session.next.tool.input.ended",
        properties: {
          timestamp: startedAt + 26,
          sessionID: current.id,
          assistantMessageID: secondMessageID,
          callID: "call-real-trace-bash",
          text: JSON.stringify(bashInput),
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-bash-called",
        type: "session.next.tool.called",
        properties: {
          timestamp: startedAt + 27,
          sessionID: current.id,
          assistantMessageID: secondMessageID,
          callID: "call-real-trace-bash",
          tool: "bash",
          input: bashInput,
          provider: { executed: false },
        },
      },
    })
    await waitFor(
      () =>
        harness
          .appState()
          ?.messages[current.id]?.find((message) => message.info.id === secondMessageID)
          ?.parts.some((part) => part.type === "tool" && part.state.status === "running") === true,
    )
    projection = [
      ...initialProjection,
      assistantProjection(firstMessageID, firstContent(true), startedAt + 4, "tool-calls"),
      assistantProjection(secondMessageID, secondContent(true), startedAt + 24, "tool-calls"),
    ]
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-bash-success",
        type: "session.next.tool.success",
        properties: {
          timestamp: startedAt + 28,
          sessionID: current.id,
          assistantMessageID: secondMessageID,
          callID: "call-real-trace-bash",
          structured: {},
          content: [{ type: "text", text: bashOutput }],
          result: bashOutput,
          provider: { executed: false },
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-bash-step-ended",
        type: "session.next.step.ended",
        properties: {
          timestamp: startedAt + 29,
          sessionID: current.id,
          assistantMessageID: secondMessageID,
          finish: "tool-calls",
          cost: 0,
          tokens: { input: 100, output: 20, reasoning: 20, cache: { read: 0, write: 0 } },
        },
      },
    })
    await waitFor(
      () =>
        harness
          .appState()
          ?.messages[current.id]?.find((message) => message.info.id === secondMessageID)
          ?.parts.some((part) => part.type === "tool" && part.state.status === "completed") === true,
    )

    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-final-step-started",
        type: "session.next.step.started",
        properties: {
          timestamp: startedAt + 30,
          sessionID: current.id,
          assistantMessageID: finalMessageID,
          agent: "general",
          model: { providerID: "test", id: "model" },
        },
      },
    })
    for (const index of [0, 1]) {
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `event-real-trace-final-reasoning-${index}-started`,
          type: "session.next.reasoning.started",
          properties: {
            timestamp: startedAt + 31 + index * 2,
            sessionID: current.id,
            assistantMessageID: finalMessageID,
            reasoningID: `reasoning-real-trace-final-${index}`,
          },
        },
      })
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `event-real-trace-final-reasoning-${index}-ended`,
          type: "session.next.reasoning.ended",
          properties: {
            timestamp: startedAt + 32 + index * 2,
            sessionID: current.id,
            assistantMessageID: finalMessageID,
            reasoningID: `reasoning-real-trace-final-${index}`,
            text:
              index === 0
                ? "Listing top directories and notable files"
                : "Summarizing top directories count and key names",
          },
        },
      })
    }
    await waitFor(
      () =>
        harness
          .appState()
          ?.messages[current.id]?.find((message) => message.info.id === finalMessageID)
          ?.parts.filter((part) => part.type === "reasoning").length === 2,
    )
    await Bun.sleep(100)
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-final-text-ended",
        type: "session.next.text.ended",
        properties: {
          timestamp: startedAt + 35,
          sessionID: current.id,
          assistantMessageID: finalMessageID,
          textID: "text-real-trace-final",
          text: finalReply,
        },
      },
    })
    projection = [
      ...projection,
      assistantProjection(
        finalMessageID,
        [
          { type: "reasoning", id: "reasoning-real-trace-final-0", text: "Listing top directories and notable files" },
          {
            type: "reasoning",
            id: "reasoning-real-trace-final-1",
            text: "Summarizing top directories count and key names",
          },
          { type: "text", id: "text-real-trace-final", text: finalReply },
        ],
        startedAt + 30,
        "stop",
      ),
    ]
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-real-trace-final-step-ended",
        type: "session.next.step.ended",
        properties: {
          timestamp: startedAt + 36,
          sessionID: current.id,
          assistantMessageID: finalMessageID,
          finish: "stop",
          cost: 0,
          tokens: { input: 100, output: 20, reasoning: 20, cache: { read: 0, write: 0 } },
        },
      },
    })
    status = "idle"
    emit({
      directory: "D:\\techCode",
      payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } } },
    })

    await waitFor(
      () =>
        harness
          .appState()
          ?.messages[
            current.id
          ]?.some((message) => message.info.id === finalMessageID && message.parts.some((part) => part.type === "text" && part.text === finalReply)) ===
        true,
    )
    await waitFor(() => frontScreen(harness).includes("REAL_TRACE_FINAL_REPLY_TAIL"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 15_000)

test("fullscreen shows the final reply after collapsed search and read activity without ctrl+o", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const current = session("collapsed-activity-final-reply", "Collapsed activity final reply")
  const historyStartedAt = Date.now() - 100_000
  const toolMessage = (
    suffix: string,
    content: string,
    tools: Array<{ name: string; input: Record<string, unknown> }>,
    created: number,
    state: "running" | "completed" = "completed",
  ) => {
    return {
      id: `message-${suffix}`,
      type: "assistant",
      agent: "general",
      model: { providerID: "test", id: "model" },
      content: [
        { type: "text", id: `text-${suffix}`, text: content },
        ...tools.map((tool, index) => ({
          type: "tool",
          id: `call-${suffix}-${index}`,
          name: tool.name,
          state:
            state === "running"
              ? { status: "running", input: tool.input, structured: {} }
              : {
                  status: "completed",
                  input: tool.input,
                  structured: {},
                  content: [{ type: "text", text: `${tool.name} result ${index}` }],
                  result: `${tool.name} result ${index}`,
                },
          time: { created: created + index + 1, ...(state === "completed" ? { completed: created + index + 2 } : {}) },
        })),
      ],
      time: { created, ...(state === "completed" ? { completed: created + tools.length + 2 } : {}) },
      ...(state === "completed"
        ? {
            finish: "tool-calls",
            cost: 0,
            tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
          }
        : {}),
    }
  }
  const syntheticBoundary = (suffix: string, created: number) => {
    return {
      id: `message-${suffix}`,
      type: "synthetic",
      sessionID: current.id,
      text: "",
      metadata: { modelVisible: false },
      time: { created },
    }
  }
  const finalReply = [
    "# FINAL_REPLY_HEAD",
    "",
    ...Array.from(
      { length: 60 },
      (_, index) =>
        `- Finding ${String(index + 1).padStart(2, "0")}: durable transcript evidence from the inspected workspace.`,
    ),
    "",
    "FINAL_REPLY_TAIL_MUST_APPEAR_WITHOUT_CTRL_O",
  ].join("\n")
  const batchTools = [
    ...Array.from({ length: 3 }, (_, index) => ({ name: "glob", input: { pattern: `pattern-${index}`, path: "." } })),
    ...Array.from({ length: 3 }, (_, index) => ({
      name: "read",
      input: { filePath: `D:\\techCode\\fixture-${index}.ts` },
    })),
  ]
  const initialProjection = [
    {
      id: "message-collapsed-activity-greeting-user",
      type: "user",
      text: "helo",
      time: { created: historyStartedAt },
    },
    {
      id: "message-collapsed-activity-greeting-assistant",
      type: "assistant",
      agent: "general",
      model: { providerID: "test", id: "model" },
      content: [
        { type: "text", id: "text-collapsed-activity-greeting", text: "Hello. What would you like to work on?" },
      ],
      time: { created: historyStartedAt + 1, completed: historyStartedAt + 2 },
      finish: "stop",
      cost: 0,
      tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    {
      id: "message-collapsed-activity-prompt",
      type: "user",
      text: "COLLAPSED_ACTIVITY_PROMPT",
      time: { created: historyStartedAt + 3 },
    },
    toolMessage(
      "collapsed-activity-root-scan",
      "I will scan the current directory and summarize its contents.",
      Array.from({ length: 2 }, (_, index) => ({ name: "glob", input: { pattern: `root-${index}`, path: "." } })),
      historyStartedAt + 4,
    ),
    toolMessage(
      "collapsed-activity-project-inspection",
      "The directory contains several projects; I will inspect their key files next.",
      [
        ...Array.from({ length: 3 }, (_, index) => ({ name: "bash", input: { command: `inspect-${index}` } })),
        ...Array.from({ length: 5 }, (_, index) => ({
          name: "read",
          input: { filePath: `D:\\techCode\\prior-${index}.ts` },
        })),
      ],
      historyStartedAt + 20,
    ),
    syntheticBoundary("collapsed-activity-memory-one", historyStartedAt + 40),
    toolMessage(
      "collapsed-activity-hidden-projects",
      "I found the main project groups and will verify the remaining files.",
      [
        ...Array.from({ length: 6 }, (_, index) => ({
          name: "glob",
          input: { pattern: `hidden-${index}`, path: "." },
        })),
        ...Array.from({ length: 5 }, (_, index) => ({
          name: "read",
          input: { filePath: `D:\\techCode\\hidden-${index}.md` },
        })),
      ],
      historyStartedAt + 50,
    ),
    syntheticBoundary("collapsed-activity-memory-two", historyStartedAt + 70),
  ]
  const finalMessage = {
    id: "message-collapsed-activity-final-reply",
    type: "assistant",
    agent: "general",
    model: { providerID: "test", id: "model" },
    content: [
      ...Array.from({ length: 3 }, (_, index) => ({
        type: "reasoning",
        id: `reasoning-collapsed-activity-final-reply-${index}`,
        text: `Reasoning segment ${index + 1}`,
      })),
      { type: "text", id: "text-collapsed-activity-final-reply", text: finalReply },
    ],
    time: { created: historyStartedAt + 100, completed: historyStartedAt + 110 },
    finish: "stop",
    cost: 0,
    tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
  }
  let projection = initialProjection
  let status: "busy" | "idle" = "busy"
  let historyLoads = 0
  let delayNextHistory = false
  let releaseHistory: (() => void) | undefined
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    columns: 80,
    rows: 24,
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && (request instanceof Request ? request.method : "GET") === "GET")
        return Response.json(current)
      if (pathname === "/session/status") {
        return Response.json(status === "busy" ? { [current.id]: { type: "busy" } } : {})
      }
      if (pathname === `/api/session/${current.id}/message`) {
        historyLoads++
        const snapshot = structuredClone(projection)
        if (delayNextHistory) {
          delayNextHistory = false
          await new Promise<void>((resolve) => {
            releaseHistory = resolve
          })
        }
        return Response.json({ data: snapshot, cursor: {} })
      }
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return Response.json([])
    },
  })
  try {
    await waitFor(() => subscribed && historyLoads === 1 && frontScreen(harness).includes("COLLAPSED_ACTIVITY_PROMPT"))
    const batchMessageID = "message-collapsed-activity-tool-batch"
    const batchTimestamp = Date.now() - 10_000
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-collapsed-activity-tool-step-started",
        type: "session.next.step.started",
        properties: {
          timestamp: batchTimestamp,
          sessionID: current.id,
          assistantMessageID: batchMessageID,
          agent: "general",
          model: { providerID: "test", id: "model" },
        },
      },
    })
    projection = [
      ...initialProjection,
      toolMessage("collapsed-activity-tool-batch", "", batchTools, historyStartedAt + 80, "running"),
    ]
    for (const [index, tool] of batchTools.entries()) {
      const callID = `call-collapsed-activity-tool-batch-${index}`
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `event-collapsed-activity-tool-input-${index}-started`,
          type: "session.next.tool.input.started",
          properties: {
            timestamp: batchTimestamp + index * 4 + 1,
            sessionID: current.id,
            assistantMessageID: batchMessageID,
            callID,
            name: tool.name,
          },
        },
      })
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `event-collapsed-activity-tool-input-${index}-ended`,
          type: "session.next.tool.input.ended",
          properties: {
            timestamp: batchTimestamp + index * 4 + 2,
            sessionID: current.id,
            assistantMessageID: batchMessageID,
            callID,
            text: JSON.stringify(tool.input),
          },
        },
      })
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `event-collapsed-activity-tool-${index}-called`,
          type: "session.next.tool.called",
          properties: {
            timestamp: batchTimestamp + index * 4 + 3,
            sessionID: current.id,
            assistantMessageID: batchMessageID,
            callID,
            tool: tool.name,
            input: tool.input,
            provider: { executed: false },
          },
        },
      })
    }
    await waitFor(() => historyLoads >= 2)

    projection = [
      ...initialProjection,
      toolMessage("collapsed-activity-tool-batch", "", batchTools, historyStartedAt + 80),
    ]
    batchTools.forEach((tool, index) =>
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `event-collapsed-activity-tool-${index}-success`,
          type: "session.next.tool.success",
          properties: {
            timestamp: batchTimestamp + batchTools.length * 4 + index,
            sessionID: current.id,
            assistantMessageID: batchMessageID,
            callID: `call-collapsed-activity-tool-batch-${index}`,
            structured: {},
            content: [{ type: "text", text: `${tool.name} result ${index}` }],
            result: `${tool.name} result ${index}`,
            provider: { executed: false },
          },
        },
      }),
    )
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-collapsed-activity-tool-step-ended",
        type: "session.next.step.ended",
        properties: {
          timestamp: batchTimestamp + 40,
          sessionID: current.id,
          assistantMessageID: batchMessageID,
          finish: "tool-calls",
          cost: 0,
          tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    })
    await waitFor(() => frontScreen(harness).replace(/\s/g, "").includes("Searchingfor9patterns,reading8files")).catch(
      (error) => {
        throw new Error(`${error}\nframe:\n${frontScreen(harness)}`)
      },
    )
    expect(frontScreen(harness)).not.toContain("glob result 0")
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    for (let index = 0; index < 8; index++) harness.stdin.write("\u001b[<64;1;1M")
    await waitFor(() => !frontScreen(harness).replace(/\s/g, "").includes("Searchingfor9patterns,reading8files"))
    await waitFor(() => frontScreen(harness).includes("Jump to bottom"))
    projection = [...projection, syntheticBoundary("collapsed-activity-final-boundary", historyStartedAt + 95)]
    delayNextHistory = true
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-collapsed-activity-synthetic-boundary",
        type: "session.next.synthetic",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          messageID: "message-collapsed-activity-synthetic-boundary",
          text: "",
          metadata: { modelVisible: false },
        },
      },
    })
    await waitFor(() => releaseHistory !== undefined)

    const timestamp = Date.now()
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-collapsed-activity-final-step-started",
        type: "session.next.step.started",
        properties: {
          timestamp,
          sessionID: current.id,
          assistantMessageID: "message-collapsed-activity-final-reply",
          agent: "general",
          model: { providerID: "test", id: "model" },
        },
      },
    })
    await waitFor(
      () =>
        harness
          .appState()
          ?.messages[
            current.id
          ]?.some((message) => message.info.id === "message-collapsed-activity-final-reply" && message.parts.length === 0) ===
        true,
    )
    for (const index of [0, 1, 2]) {
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `event-collapsed-activity-final-reasoning-${index}-started`,
          type: "session.next.reasoning.started",
          properties: {
            timestamp: timestamp + index * 2 + 1,
            sessionID: current.id,
            assistantMessageID: "message-collapsed-activity-final-reply",
            reasoningID: `reasoning-collapsed-activity-final-reply-${index}`,
          },
        },
      })
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `event-collapsed-activity-final-reasoning-${index}-ended`,
          type: "session.next.reasoning.ended",
          properties: {
            timestamp: timestamp + index * 2 + 2,
            sessionID: current.id,
            assistantMessageID: "message-collapsed-activity-final-reply",
            reasoningID: `reasoning-collapsed-activity-final-reply-${index}`,
            text: `Reasoning segment ${index + 1}`,
          },
        },
      })
    }
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-collapsed-activity-final-text-started",
        type: "session.next.text.started",
        properties: {
          timestamp: timestamp + 7,
          sessionID: current.id,
          assistantMessageID: "message-collapsed-activity-final-reply",
          textID: "text-collapsed-activity-final-reply",
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-collapsed-activity-final-text-ended",
        type: "session.next.text.ended",
        properties: {
          timestamp: timestamp + 8,
          sessionID: current.id,
          assistantMessageID: "message-collapsed-activity-final-reply",
          textID: "text-collapsed-activity-final-reply",
          text: finalReply,
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "event-collapsed-activity-final-step-ended",
        type: "session.next.step.ended",
        properties: {
          timestamp: timestamp + 9,
          sessionID: current.id,
          assistantMessageID: "message-collapsed-activity-final-reply",
          finish: "stop",
          cost: 0,
          tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    })
    projection = [...projection, finalMessage]
    status = "idle"
    emit({
      directory: "D:\\techCode",
      payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } } },
    })
    releaseHistory?.()

    await waitFor(
      () =>
        harness
          .appState()
          ?.messages[
            current.id
          ]?.some((message) => message.info.id === "message-collapsed-activity-final-reply" && message.parts.some((part) => part.type === "text" && part.text === finalReply)) ===
        true,
    )

    await waitFor(() => historyLoads >= 4)
    await waitFor(() => frontScreen(harness).includes("1 new message"))
    await clickFrameText(harness, "1 new message")
    await waitFor(() => frontScreen(harness).includes("FINAL_REPLY_TAIL_MUST_APPEAR_WITHOUT_CTRL_O"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 15_000)

test("the fullscreen collapsed activity row stays collapsed on the main transcript", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const current = session("collapsed-main-click", "Collapsed main click")
  const messages = [
    userMessage(current.id, "ACTIVITY_USER_SENTINEL"),
    assistantMessage(current.id, "", 100, 20, 0, "LIST_OUTPUT_SENTINEL", "list-directory", "bash", { command: "ls" }),
    assistantMessage(current.id, "", 100, 20, 0, "BASH_OUTPUT_SENTINEL", "run-command", "bash", {
      command: "bun test",
    }),
    assistantMessage(current.id, "TRANSCRIPT_AFTER_ACTIVITY", 100, 20, 0, undefined, "after-activity"),
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 50,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state")
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    const collapsed = await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Listed1directory,ran1shellcommand") &&
        frame.includes("TRANSCRIPT_AFTER_ACTIVITY") &&
        frame.includes("MessageStodex"),
    )
    expect(collapsed).not.toContain("LIST_OUTPUT_SENTINEL")
    expect(collapsed).not.toContain("BASH_OUTPUT_SENTINEL")

    expect(collapsed).toContain("ACTIVITY_USER_SENTINEL")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 15_000)

test("ctrl+o virtualizes long transcripts and only expands the latest thinking block", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const current = session("long-transcript", "Long transcript")
  const messages = [
    ...Array.from({ length: 40 }, (_, index) => {
      const suffix = String(index).padStart(3, "0")
      const message = assistantMessage(current.id, "ANSWER_" + suffix, 100 + index, 1, 0, undefined, suffix)
      return {
        ...message,
        parts: [
          ...message.parts,
          {
            id: "reasoning-" + suffix,
            sessionID: current.id,
            messageID: message.info.id,
            type: "reasoning",
            time: { start: message.info.time.created, end: message.info.time.created + 1 },
            text:
              index === 0
                ? "EARLIEST_REASONING_MUST_NOT_RENDER"
                : index === 39
                  ? "LATEST_REASONING_MUST_RENDER"
                  : "reasoning-" + suffix,
          },
        ],
      }
    }),
    ...Array.from({ length: 250 }, (_, index) => {
      const message = assistantMessage(current.id, "", 0, 0, 0, undefined, "hidden-" + index)
      return {
        ...message,
        parts: [
          {
            id: "hidden-" + index,
            sessionID: current.id,
            messageID: message.info.id,
            type: "text",
            text: "<internal-placeholder>",
            synthetic: true,
          },
        ],
      }
    }),
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === "/session/" + current.id + "/message") return Promise.resolve(Response.json(messages))
      if (pathname === "/session/" + current.id + "/todo") return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    await waitFor(() => harness.appState()?.messages[current.id]?.length === messages.length)
    expect(text(harness.chunks)).not.toContain("Thinking(ctrl+otoexpand)")
    harness.stdin.write("\u000f")
    const detailed = await waitForFrame(
      harness,
      (frame) => frame.includes("ANSWER_039") && frame.includes("LATEST_REASONING_MUST_RENDER"),
    )
    expect(detailed).toContain("ANSWER_039")
    expect(detailed).toContain("LATEST_REASONING_MUST_RENDER")
    expect(detailed).not.toContain("ANSWER_000")
    expect(detailed).not.toContain("EARLIEST_REASONING_MUST_NOT_RENDER")
    expect(detailed).not.toContain("reasoning-050")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
})

test("ctrl+o does not restore earlier thinking when the current turn has none", async () => {
  const current = session("current-turn-no-thinking", "Current turn without thinking")
  const previous = assistantMessage(current.id, "PREVIOUS_ANSWER", 100, 20, 0, undefined, "previous")
  const messages = [
    userMessage(current.id, "PREVIOUS_PROMPT", "previous"),
    {
      ...previous,
      parts: [
        ...previous.parts,
        {
          id: "previous-reasoning",
          sessionID: current.id,
          messageID: previous.info.id,
          type: "reasoning",
          text: "PREVIOUS_REASONING_MUST_NOT_RENDER",
        },
      ],
    },
    userMessage(current.id, "CURRENT_PROMPT", "current"),
    assistantMessage(current.id, "CURRENT_ANSWER", 100, 20, 0, undefined, "current"),
  ]
  messages.forEach((message, index) => {
    message.info.time.created = index + 1
  })
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("CURRENT_ANSWER") && frame.includes("shift+tabtocycle"))
    harness.stdin.write("\u000f")
    const detailed = await waitForFrame(
      harness,
      (frame) => frame.includes("Showingdetailedtranscript") && frame.includes("CURRENT_ANSWER"),
    )
    expect(detailed).not.toContain("PREVIOUS_REASONING_MUST_NOT_RENDER")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Claude message actions navigate, expand, edit, and rewind through the real app", async () => {
  const current = session("message-actions", "Message actions")
  const history = [
    userMessage(current.id, "FIRST_PROMPT", "first"),
    assistantMessage(current.id, "FIRST_ANSWER", 100, 20, 0, "TOOL_OUTPUT", "first-answer", "bash", {
      command: "bun test",
    }),
    userMessage(current.id, "SECOND_PROMPT", "second"),
    assistantMessage(current.id, "SECOND_ANSWER", 100, 20, 0, undefined, "second-answer"),
  ]
  history.forEach((message, index) => {
    message.info.time.created = index + 1
  })
  const requests: Request[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 40,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      requests.push(value.clone())
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/message`) return Response.json(history)
      if (pathname === `/session/${current.id}/todo`) return Response.json([])
      if (pathname === `/api/session/${current.id}/interrupt`) return Response.json({})
      if (pathname === `/session/${current.id}/revert`) return Response.json(current)
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return Response.json([])
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("SECOND_ANSWER") && frame.includes("MessageStodex"))

    harness.stdin.write("\u001b[1;2A")
    await waitForFrame(harness, (frame) => frame.includes("enteredit") && frame.includes("↑↓navigate"))
    expect(frontScreen(harness).replace(/\s/g, "")).not.toContain("MessageStodex")

    harness.stdin.write("\u001b[A")
    await waitForFrame(harness, (frame) => frame.includes("enterexpand") && frame.includes("pcopycommand"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("entercollapse"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("enterexpand"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))

    harness.stdin.write("\u001b[1;2A")
    await waitForFrame(harness, (frame) => frame.includes("enteredit"))
    harness.stdin.write("\r")
    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Confirmyouwanttorestore") &&
        frame.includes("SECOND_PROMPT") &&
        frame.includes("Restoreconversation"),
    )
    expect(requests.some((request) => new URL(request.url).pathname === `/api/session/${current.id}/interrupt`)).toBe(
      true,
    )
    harness.stdin.write("\r")
    await waitFor(() => requests.some((request) => new URL(request.url).pathname === `/session/${current.id}/revert`))
    const revert = requests.find((request) => new URL(request.url).pathname === `/session/${current.id}/revert`)
    expect(await revert?.json()).toEqual({ messageID: `user-${current.id}-second` })
    await waitForFrame(
      harness,
      (frame) => frame.includes("❯SECOND_PROMPT") && !frame.includes("Confirmyouwanttorestore"),
    )
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("context progress survives overlays and zero-token assistant placeholders", async () => {
  const current = {
    ...session("stable-tokens", "Stable tokens"),
    model: { providerID: "test", id: "model" },
  }
  const messages = [
    assistantMessage(current.id, "Used context", 41_000, 100, 2_000, undefined, "001"),
    assistantMessage(current.id, "Pending response", 0, 0, 0, undefined, "002"),
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    columns: 24,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") {
        return Promise.resolve(
          Response.json({
            providers: [
              {
                id: "test",
                name: "Test provider",
                source: "custom",
                env: [],
                options: {},
                models: {
                  model: {
                    id: "model",
                    providerID: "test",
                    name: "Test model",
                    limit: { context: 100_000, output: 8_192 },
                  },
                },
              },
            ],
            default: {},
          }),
        )
      }
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === "/api/session/" + current.id + "/message") {
        return Promise.resolve(
          Response.json({
            data: messages.map((message) => ({
              id: message.info.id.replace("msg-", "msg_"),
              type: "assistant",
              agent: message.info.agent,
              model: { providerID: message.info.providerID, id: message.info.modelID },
              content: message.parts.map((part) => ({ type: "text", id: part.id, text: part.text })),
              time: { created: message.info.time.created },
              cost: message.info.cost,
              tokens: message.info.tokens,
            })),
            cursor: {},
          }),
        )
      }
      if (pathname === "/session/" + current.id + "/todo") return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("▓▓▓▓░░░░░░43%"))
    for (const character of "/help") {
      harness.stdin.write(character)
      await Bun.sleep(25)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Formorehelp:"))
    expect((await currentFrame(harness)).replaceAll(" ", "")).not.toContain("Connectaprovider")
    const returnedAt = harness.chunks.length
    harness.stdin.write("\u001b")
    await waitFor(() => text(harness.chunks.slice(returnedAt)).includes("▓▓▓▓░░░░░░43%"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Enter immediately clears and renders a prompt while its request is still pending", async () => {
  const current = {
    ...session("instant-submit", "Instant submit"),
    agent: "general",
    model: { providerID: "test", id: "model" },
  }
  const history = [
    assistantMessage(current.id, "Earlier response", 40_000, 100, 2_000, undefined, "000"),
    ...Array.from({ length: 200 }, (_, index) => ({
      ...assistantMessage(current.id, "", 0, 0, 0, undefined, String(index + 1).padStart(3, "0")),
      parts: [],
    })),
  ]
  let promptRequest: Request | undefined
  const requested: string[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      requested.push(`${value.method} ${pathname}`)
      if (pathname === "/config/providers") {
        return Promise.resolve(
          Response.json({
            providers: [
              {
                id: "test",
                name: "Test provider",
                source: "custom",
                env: [],
                options: {},
                models: {
                  model: {
                    id: "model",
                    providerID: "test",
                    name: "DeepSeek V4 Flash (New)",
                    limit: { context: 128_000, output: 8_192 },
                  },
                },
              },
            ],
            default: {},
          }),
        )
      }
      if (pathname === "/agent") {
        return Promise.resolve(Response.json([agent("general", "all", true, "General-purpose agent")]))
      }
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}` && value.method === "GET")
        return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}` && value.method === "PATCH") {
        return Promise.resolve(Response.json(current))
      }
      if (pathname === `/session/${current.id}/message` && value.method === "GET") {
        return Promise.resolve(Response.json(history))
      }
      if (pathname === `/api/session/${current.id}/prompt` && value.method === "POST") {
        promptRequest = value.clone()
        return new Promise<Response>(() => {})
      }
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("DeepSeekV4Flash(New)"))
    for (const character of "IMMEDIATE_MESSAGE") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    await waitForFrame(harness, (frame) => frame.includes("IMMEDIATE_MESSAGE"))

    harness.stdin.write("\r")
    await waitFor(() => Boolean(promptRequest), 2000).catch((error) => {
      throw new Error(`${error}\nrequests: ${requested.join(", ")}\noutput: ${text(harness.chunks).slice(-1200)}`)
    })
    const frame = await waitForFrame(harness, (current) => current.includes("IMMEDIATE_MESSAGE"), 2000)
    expect(frame.match(/IMMEDIATE_MESSAGE/g)?.length).toBe(1)
    const body = (await promptRequest?.json()) as { prompt?: { text?: string } }
    expect(body.prompt?.text).toBe("IMMEDIATE_MESSAGE")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("a prompt submitted during startup is retained until bootstrap finishes", async () => {
  const current = {
    ...session("startup-submit", "Startup submit"),
    agent: "general",
    model: { providerID: "test", id: "model" },
  }
  let releaseProviders!: () => void
  const providers = new Promise<Response>((resolve) => {
    releaseProviders = () =>
      resolve(
        Response.json({
          providers: [
            {
              id: "test",
              name: "Test provider",
              source: "custom",
              env: [],
              options: {},
              models: {
                model: {
                  id: "model",
                  providerID: "test",
                  name: "Test model",
                  limit: { context: 128_000, output: 8_192 },
                },
              },
            },
          ],
          default: {},
        }),
      )
  })
  let promptRequest: Request | undefined
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return providers
      if (pathname === "/agent")
        return Promise.resolve(Response.json([agent("general", "all", true, "General-purpose agent")]))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}` && value.method === "GET")
        return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message` && value.method === "GET")
        return Promise.resolve(Response.json([]))
      if (pathname === `/api/session/${current.id}/prompt` && value.method === "POST") {
        promptRequest = value.clone()
        return Promise.resolve(Response.json({}))
      }
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state")
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
    for (const character of "STARTUP_MESSAGE") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    harness.stdin.write("\r")
    await Bun.sleep(50)
    expect(promptRequest).toBeUndefined()
    releaseProviders()
    await waitFor(() => Boolean(promptRequest), 2_000)
    const body = (await promptRequest?.json()) as { prompt?: { text?: string } }
    expect(body.prompt?.text).toBe("STARTUP_MESSAGE")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each([false, true])(
  "native TaskCreate list restores completed tasks and refreshes while busy=%s",
  async (busy) => {
    const current = session("native-task-session", "Native tasks")
    const fallback = agentsFetch()
    let requests = 0
    let subscribed = false
    let emit: (event: GlobalEvent) => void = () => {}
    let tasks = [
      {
        id: "1",
        subject: "查看本文件夹内容",
        description: "列出工作区目录",
        status: "completed",
        blocks: [],
        blockedBy: [],
      },
      {
        id: "2",
        subject: "查看本文件夹全部内容",
        description: "递归列出工作区",
        status: "completed",
        blocks: [],
        blockedBy: [],
      },
    ]
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          subscribed = true
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === "/session/status") return Response.json(busy ? { [current.id]: { type: "busy" } } : {})
        if (pathname === `/api/session/${current.id}/task`) {
          requests++
          return Response.json({
            listID: "shared-task-list",
            tasks: [
              ...tasks,
              {
                id: "internal",
                subject: "Hidden internal task",
                description: "Internal",
                status: "pending",
                blocks: [],
                blockedBy: [],
                metadata: { _internal: true },
              },
            ],
          })
        }
        return fallback(value)
      },
    })
    const updated = (listID = "shared-task-list") =>
      emit({ payload: { type: "task.list.updated", properties: { listID } } })
    try {
      await waitFor(() => subscribed && harness.appState()?.taskLists?.[current.id]?.tasks.length === 2)
      await waitForFrame(harness, (frame) => frame.includes("ctrl+ttoshowtasks"))
      expect(harness.appState()?.todos[current.id]).toEqual([])
      harness.stdin.write("\u0014")
      await waitForFrame(
        harness,
        (frame) =>
          (busy || frame.includes("2tasks(2done,0open)")) &&
          frame.includes("✔查看本文件夹内容") &&
          frame.includes("✔查看本文件夹全部内容"),
      )
      expect(frontScreen(harness)).not.toContain("Hiddeninternaltask")
      const initialRequests = requests
      tasks = [
        ...tasks,
        {
          id: "3",
          subject: "Verify native list",
          description: "Verify",
          status: "in_progress",
          blocks: [],
          blockedBy: [],
        },
      ]
      for (let index = 0; index < 20; index++) updated()
      await waitForFrame(
        harness,
        (frame) =>
          (busy || frame.includes("3tasks(2done,1inprogress,0open)")) &&
          frame.includes("✔查看本文件夹全部内容") &&
          frame.includes("Verifynativelist"),
      )
      expect(requests).toBe(initialRequests + 1)
      harness.stdin.write("\u0014")
      await waitForFrame(harness, (frame) => !frame.includes("✔查看本文件夹全部内容"))
      tasks = tasks.filter((task) => task.id !== "1").map((task) => ({ ...task, status: "completed" }))
      updated()
      await waitFor(() => harness.appState()?.taskLists?.[current.id]?.tasks.length === 2)
      harness.stdin.write("\u0014")
      await waitForFrame(
        harness,
        (frame) => (busy || frame.includes("2tasks(2done,0open)")) && frame.includes("✔Verifynativelist"),
      )
      const before = requests
      updated("another-session-list")
      await Bun.sleep(100)
      expect(requests).toBe(before)
      tasks = []
      updated()
      await waitForFrame(
        harness,
        (frame) => !frame.includes("✔Verifynativelist") && !frame.includes("ctrl+ttohidetasks"),
      )
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test.each([false, true])(
  "completed native tasks clear after five seconds and collapse across busy=%s transitions",
  async (busy) => {
    const current = session("completed-task-lifecycle", "Completed tasks")
    const fallback = agentsFetch()
    let clears = 0
    let subscribed = false
    let emit: (event: GlobalEvent) => void = () => {}
    let tasks = [
      { id: "1", subject: "等待你选择下一步", description: "Done", status: "completed", blocks: [], blockedBy: [] },
    ]
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          subscribed = true
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === "/session/status") return Response.json(busy ? { [current.id]: { type: "busy" } } : {})
        if (pathname === `/api/session/${current.id}/task`) return Response.json({ listID: "completion-list", tasks })
        if (pathname === `/api/session/${current.id}/task/clear-completed`) {
          expect(value.method).toBe("POST")
          expect(await value.json()).toEqual({ listID: "completion-list" })
          clears++
          tasks = []
          return Response.json(true)
        }
        return fallback(value)
      },
    })
    const updated = () => emit({ payload: { type: "task.list.updated", properties: { listID: "completion-list" } } })
    try {
      await waitFor(() => subscribed && harness.appState()?.taskLists?.[current.id]?.tasks.length === 1)
      const started = Date.now()
      harness.stdin.write("\u0014")
      await waitForFrame(harness, (frame) => frame.includes("✔等待你选择下一步"))
      await Bun.sleep(1200)
      // Repeated snapshots and spinner unmount/mount must not restart the delay.
      updated()
      emit({
        payload: {
          type: "session.status",
          properties: { sessionID: current.id, status: { type: busy ? "idle" : "busy" } },
        },
      })
      await Bun.sleep(2000)
      expect(clears).toBe(0)
      expect(frontScreen(harness)).toContain("等待你选择下一步")
      await waitFor(() => clears === 1, 2500)
      expect(Date.now() - started).toBeLessThan(6100)
      await waitForFrame(
        harness,
        (frame) => !frame.includes("等待你选择下一步") && !frame.includes("ctrl+ttohidetasks"),
      )
      tasks = [
        {
          id: "2",
          subject: "New task stays collapsed",
          description: "New work",
          status: "pending",
          blocks: [],
          blockedBy: [],
        },
      ]
      updated()
      await waitForFrame(harness, (frame) => frame.includes("ctrl+ttoshowtasks"))
      expect(frontScreen(harness)).not.toContain("New task stays collapsed")
      harness.stdin.write("\u0014")
      await waitForFrame(harness, (frame) => frame.includes("Newtaskstayscollapsed"))
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test("unfinished native tasks cancel the completion timer", async () => {
  const current = session("cancel-task-cleanup", "Cancel task cleanup")
  const fallback = agentsFetch()
  let clears = 0
  let emit: (event: GlobalEvent) => void = () => {}
  let tasks = [
    { id: "1", subject: "Initial task", description: "Done", status: "completed", blocks: [], blockedBy: [] },
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === `/api/session/${current.id}/task`) return Response.json({ listID: "cancel-list", tasks })
      if (pathname === `/api/session/${current.id}/task/clear-completed`) {
        clears++
        return Response.json(false)
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => harness.appState()?.taskLists?.[current.id]?.tasks.length === 1)
    harness.stdin.write("\u0014")
    await waitForFrame(harness, (frame) => frame.includes("Initialtask"))
    await Bun.sleep(1000)
    tasks = [
      ...tasks,
      { id: "2", subject: "Unfinished task", description: "Working", status: "in_progress", blocks: [], blockedBy: [] },
    ]
    emit({ payload: { type: "task.list.updated", properties: { listID: "cancel-list" } } })
    await waitForFrame(harness, (frame) => frame.includes("Unfinishedtask"))
    await Bun.sleep(4300)
    expect(clears).toBe(0)
    expect(frontScreen(harness)).toContain("Unfinished task")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 12_000)

test("resuming another session cancels the old native task completion timer", async () => {
  const previous = { ...session("previous-task-session", "Previous tasks"), time: { created: 1, updated: 1 } }
  const selected = { ...session("selected-task-session", "Selected tasks"), time: { created: 2, updated: 2 } }
  const fallback = agentsFetch()
  const clears: string[] = []
  const harness = renderTestApp({
    args: { sessionID: previous.id },
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if ((pathname === "/session" || pathname === "/experimental/session")) return Response.json([selected, previous])
      if (pathname === `/session/${previous.id}` && value.method === "GET") return Response.json(previous)
      if (pathname === `/session/${selected.id}`) return Response.json(selected)
      if (pathname === `/api/session/${previous.id}/task`)
        return Response.json({
          listID: "previous-list",
          tasks: [
            {
              id: "1",
              subject: "Previous completed task",
              description: "Done",
              status: "completed",
              blocks: [],
              blockedBy: [],
            },
          ],
        })
      if (pathname === `/api/session/${selected.id}/task`)
        return Response.json({
          listID: "selected-list",
          tasks: [
            {
              id: "1",
              subject: "Selected unfinished task",
              description: "Working",
              status: "in_progress",
              blocks: [],
              blockedBy: [],
            },
          ],
        })
      if (pathname.endsWith("/task/clear-completed")) {
        clears.push(pathname)
        return Response.json(false)
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => harness.appState()?.taskLists?.[previous.id]?.tasks.length === 1)
    for (const character of "/resume") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("ResumeSession") && frame.includes("Selectedtasks"))
    harness.stdin.write("\r")
    await waitFor(
      () =>
        harness.appState()?.sessionID === selected.id &&
        harness.appState()?.taskLists?.[selected.id]?.tasks.length === 1,
    )
    await Bun.sleep(5200)
    expect(clears).toEqual([])
    expect(harness.appState()?.taskLists?.[previous.id]?.tasks[0]?.status).toBe("completed")
    expect(harness.appState()?.taskLists?.[selected.id]?.tasks[0]?.status).toBe("in_progress")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("native task bootstrap cannot overwrite a newer shared-list update", async () => {
  const current = session("task-bootstrap", "Task bootstrap")
  const fallback = agentsFetch()
  const first = Promise.withResolvers<Response>()
  let requests = 0
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const task = {
    id: "1",
    subject: "Preserve latest task",
    description: "Latest task",
    status: "in_progress",
    blocks: [],
    blockedBy: [],
  }
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === `/api/session/${current.id}/task`) {
        requests++
        return requests === 1 ? first.promise : Response.json({ listID: "shared-bootstrap", tasks: [task] })
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => subscribed && requests === 1)
    emit({ payload: { type: "task.list.updated", properties: { listID: "shared-bootstrap" } } })
    first.resolve(Response.json({ listID: "shared-bootstrap", tasks: [] }))
    await waitFor(() => harness.appState()?.taskLists?.[current.id]?.tasks[0]?.subject === task.subject)
    expect(requests).toBe(2)
    harness.stdin.write("\u0014")
    await waitForFrame(harness, (frame) => frame.includes("Preservelatesttask"))
  } finally {
    first.resolve(Response.json({ listID: "shared-bootstrap", tasks: [] }))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["native", "legacy", "empty-error", "failed", "unconfirmed", "unconfirmed-native"] as const)(
  "Escape handles %s interruption during provider retry",
  async (route) => {
    const current = session("retry-interrupt", "Retry interrupt")
    const fallback = agentsFetch()
    let emit: (event: GlobalEvent) => void = () => {}
    let subscribed = false
    let stopped = false
    let nativeCalls = 0
    let legacyCalls = 0
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          subscribed = true
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === "/session/status") return Response.json(stopped ? {} : { [current.id]: { type: "busy" } })
        if (pathname === `/api/session/${current.id}/interrupt`) {
          nativeCalls++
          if (route === "unconfirmed-native") return Response.json(false)
          if (route === "empty-error") return new Response(null, { status: 500 })
          if (route !== "native") return Response.json({ message: "Interrupt unavailable" }, { status: 500 })
          stopped = true
          return new Response(null, { status: 204 })
        }
        if (pathname === `/session/${current.id}/abort`) {
          legacyCalls++
          if (route === "failed") return Response.json({ message: "Cannot stop provider" }, { status: 500 })
          if (route === "unconfirmed" || route === "unconfirmed-native") return Response.json(false)
          stopped = true
          return Response.json(true)
        }
        return fallback(value)
      },
    })
    try {
      await waitFor(() => subscribed && harness.appState()?.sessionID === current.id)
      emit({
        payload: {
          type: "session.next.retried",
          properties: {
            sessionID: current.id,
            timestamp: Date.now(),
            delayMs: 60_000,
            attempt: 5,
            maxRetries: 10,
            error: { message: "Provider busy", isRetryable: true },
          },
        },
      })
      await waitForFrame(harness, (frame) => /Retryingin\d+seconds/.test(frame) && frame.includes("attempt5/10"))
      expect(frontScreen(harness)).not.toContain("NaN")
      harness.stdin.write("\u001b")
      await waitFor(() => nativeCalls === 1)
      if (route === "failed" || route === "unconfirmed" || route === "unconfirmed-native") {
        await waitForFrame(harness, (frame) => frame.includes("Failedtointerrupt") && frame.includes("Retryingin"))
        expect(harness.appState()?.liveActivity[current.id]?.retry).toBeDefined()
        expect(frontScreen(harness)).not.toContain("Interrupted")
      } else {
        await waitForFrame(harness, (frame) => !frame.includes("Retryingin") && !frame.includes("esctointerrupt"))
        expect(harness.appState()?.liveActivity[current.id]).toBeUndefined()
        await waitForFrame(harness, (frame) => frame.includes("Interrupted"))
        expect(frontScreen(harness).match(/Interrupted/g)).toHaveLength(1)
      }
      expect(legacyCalls).toBe(route === "native" ? 0 : 1)
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test("retry countdown rejects malformed timing and resumes after a valid retry event", async () => {
  const current = session("retry-timing", "Retry timing")
  const fallback = agentsFetch()
  let emit: (event: GlobalEvent) => void = () => {}
  let subscribed = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({ [current.id]: { type: "busy" } })
      return fallback(value)
    },
  })
  const retry = (timestamp: unknown, delayMs: unknown, attempt = 5) =>
    emit({
      payload: {
        type: "session.next.retried",
        properties: {
          sessionID: current.id,
          timestamp,
          delayMs,
          attempt,
          maxRetries: 10,
          error: { message: "Provider busy", isRetryable: true },
        },
      },
    } as GlobalEvent)
  try {
    await waitFor(() => subscribed && harness.appState()?.sessionID === current.id)
    for (const [timestamp, delay] of [
      [new Date().toISOString(), 2_000],
      [undefined, 2_000],
      [Date.now(), undefined],
      [Date.now(), Infinity],
    ]) {
      retry(timestamp, delay)
      await waitForFrame(harness, (frame) => frame.includes("Retrying…(attempt5/10)"))
      expect(frontScreen(harness)).not.toMatch(/NaN|Infinity/)
    }
    retry(Date.now(), 2_000)
    await waitForFrame(harness, (frame) => frame.includes("Retryingin2seconds"))
    await waitForFrame(harness, (frame) => frame.includes("Retryingin1second"))
    await waitForFrame(harness, (frame) => frame.includes("Retrying…(attempt5/10)"))
    expect(frontScreen(harness)).not.toContain("Retrying in 0")
    await Bun.sleep(350)
    expect(frontScreen(harness)).not.toContain("Retrying in 0")
    retry(Date.now() - 20_000, 2_000)
    await waitForFrame(harness, (frame) => frame.includes("Retrying…(attempt5/10)"))
    retry(Date.now(), 2_000, 6)
    await waitForFrame(harness, (frame) => frame.includes("Retryingin2seconds") && frame.includes("attempt6/10"))
    emit({
      payload: {
        type: "session.next.reasoning.started",
        properties: {
          sessionID: current.id,
          timestamp: Date.now(),
          assistantMessageID: "msg_retry_success",
          reasoningID: "reason_retry_success",
        },
      },
    })
    await waitForFrame(harness, (frame) => !frame.includes("Retrying"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("a single escape interrupts the busy session", async () => {
  const current = session("busy", "Busy session")
  const requested: string[] = []
  const fallback = agentsFetch()
  let stopped = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const url = new URL(value.url)
      requested.push(url.pathname)
      if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
      if (url.pathname === `/session/${current.id}` && value.method === "GET")
        return Promise.resolve(Response.json(current))
      if (url.pathname === "/session/status")
        return Promise.resolve(Response.json({ [current.id]: { type: stopped ? "idle" : "busy" } }))
      if (url.pathname.endsWith("/shell")) return Promise.resolve(Response.json({ data: [] }))
      if (url.pathname === `/api/session/${current.id}/interrupt`) {
        stopped = true
        return Promise.resolve(new Response(null, { status: 204 }))
      }
      return fallback(value)
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("esctointerrupt"))
    harness.stdin.write("?")
    await waitForFrame(harness, (frame) => frame.includes("ctrl+oforverboseoutput"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => !frame.includes("ctrl+oforverboseoutput"))
    expect(requested).not.toContain(`/api/session/${current.id}/interrupt`)
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => !frame.includes("esctointerrupt"))
    expect(requested.filter((path) => path === `/api/session/${current.id}/interrupt`)).toHaveLength(1)
    expect(requested).not.toContain(`/session/${current.id}/abort`)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each([
  [60, false],
  [100, false],
  [60, true],
  [100, true],
] as const)(
  "questions render a complete aligned choice panel at %i columns with preview %s",
  async (columns, preview) => {
    const fullscreen = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = "1"
    const current = session("question-session", "Question session")
    const harness = renderTestApp({
      args: { sessionID: current.id },
      columns,
      rows: 24,
      fetch: (request) => {
        const url = new URL(request instanceof Request ? request.url : request.toString())
        if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
        if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
        if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
        if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
        if (url.pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
        if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
        if (url.pathname === "/question") {
          return Promise.resolve(
            Response.json([
              {
                id: "question-1",
                sessionID: current.id,
                questions: [
                  {
                    header: "New task",
                    question: "What should the pipeline deliver?",
                    options: [
                      {
                        label: "Describe it directly",
                        description: "Type the project in the next message",
                        preview: preview
                          ? "# Preview heading\nFirst preview line\nSecond preview line\nThird preview line"
                          : undefined,
                      },
                      {
                        label: "A small tool",
                        description: "CLI or web application",
                        preview: preview ? "Alternative preview" : undefined,
                      },
                    ],
                    custom: false,
                  },
                ],
              },
            ]),
          )
        }
        if (url.pathname === "/experimental/coordinator/state")
          return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
        return Promise.resolve(Response.json([]))
      },
    })
    try {
      const output = await waitForFrame(harness, (frame) => frame.includes("Whatshouldthepipelinedeliver"))
      expect(output).toContain("directly")
      if (!preview) expect(output).toContain("nextmessage")
      expect(output).toContain("↑/↓tonavigate")
      expect(output).not.toContain("Filterchoices")
      expect(output).not.toContain("Filterortypeananswer")
      expect(output).toContain("Esctocancel")
      expect(frontScreen(harness)).toContain("Chat about this")
      expect(frontScreen(harness)).toContain("New task")
      expect(frontScreen(harness)).toContain("A small tool")
      if (preview) {
        const lines = frontScreen(harness).split("\n")
        const top = lines.find((line) => line.includes("┌"))
        const bottom = lines.find((line) => line.includes("└"))
        expect(top?.indexOf("┐")).toBeGreaterThan(0)
        expect(top?.indexOf("┐")).toBe(bottom?.indexOf("┘"))
        const previewLines = lines.slice(lines.indexOf(top!) + 1, lines.indexOf(bottom!))
        expect(
          previewLines.every((line) => Math.max(line.lastIndexOf("│"), line.lastIndexOf("┤")) === top?.indexOf("┐")),
        ).toBe(true)
      }
      const dividers = frontScreen(harness)
        .split("\n")
        .filter((line) => /^─+$/.test(line.trim()))
      expect(dividers).toHaveLength(1)
      expect(dividers[0]!.trim().length).toBe(columns - 4)
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (fullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    }
  },
)

test("multiple CCB questions can be revisited and edited before one final submission", async () => {
  const current = session("multi-question-session", "Multi question session")
  let reply: Request | undefined
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}` && value.method === "GET")
        return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (pathname === "/question") {
        return Promise.resolve(
          Response.json([
            {
              id: "multi-question",
              sessionID: current.id,
              questions: [
                {
                  header: "First",
                  question: "Choose the first answer",
                  options: [
                    { label: "One", description: "First initial choice" },
                    { label: "Two", description: "First revised choice" },
                  ],
                },
                {
                  header: "Second",
                  question: "Choose the second answer",
                  options: [
                    { label: "Alpha", description: "Second initial choice" },
                    { label: "Beta", description: "Second revised choice" },
                  ],
                },
              ],
            },
          ]),
        )
      }
      if (pathname === "/question/multi-question/reply") {
        reply = value.clone()
        return Promise.resolve(Response.json(true))
      }
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Choosethefirstanswer"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Choosethesecondanswer"))

    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Choosethefirstanswer"))
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Choosethesecondanswer"))

    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Reviewyouranswers") && frame.includes("Alpha"))
    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Choosethesecondanswer"))
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Reviewyouranswers") && frame.includes("Beta")).catch(
      async (error) => {
        throw new Error(`${error}\nEarly reply: ${reply ? await reply.clone().text() : "none"}`)
      },
    )

    expect(reply).toBeUndefined()
    harness.stdin.write("\r")
    await waitFor(() => Boolean(reply))
    expect(await reply?.json()).toEqual({ answers: [["Two"], ["Beta"]] })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("CCB custom answer persists and remains editable after returning from review", async () => {
  const current = session("custom-question-session", "Custom question session")
  let reply: Request | undefined
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}` && value.method === "GET")
        return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (pathname === "/question") {
        return Promise.resolve(
          Response.json([
            {
              id: "custom-question",
              sessionID: current.id,
              questions: [
                {
                  header: "Custom",
                  question: "Choose or type an answer",
                  options: [{ label: "Preset", description: "Use the preset" }],
                },
                {
                  header: "Confirm",
                  question: "Continue with this answer",
                  options: [{ label: "Continue", description: "Continue to review" }],
                },
              ],
            },
          ]),
        )
      }
      if (pathname === "/question/custom-question/reply") {
        reply = value.clone()
        return Promise.resolve(Response.json(true))
      }
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Chooseortypeananswer"))
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("custom")
    await waitForFrame(harness, (frame) => frame.includes("custom"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Continuewiththisanswer"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Reviewyouranswers") && frame.includes("custom"))

    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Continuewiththisanswer"))
    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Chooseortypeananswer") && frame.includes("custom"))
    harness.stdin.write("!")
    await waitForFrame(harness, (frame) => frame.includes("custom!"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Continuewiththisanswer"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Reviewyouranswers") && frame.includes("custom!"))

    expect(reply).toBeUndefined()
    harness.stdin.write("\r")
    await waitFor(() => Boolean(reply))
    expect(await reply?.json()).toEqual({ answers: [["custom!"], ["Continue"]] })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("CCB multi-select answer remains editable after returning from review", async () => {
  const current = session("multi-select-session", "Multi select session")
  let reply: Request | undefined
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}` && value.method === "GET")
        return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (pathname === "/question") {
        return Promise.resolve(
          Response.json([
            {
              id: "multi-select-question",
              sessionID: current.id,
              questions: [
                {
                  header: "Colors",
                  question: "Choose colors",
                  multiple: true,
                  options: [
                    { label: "Red", description: "Keep this color" },
                    { label: "Blue", description: "Remove this color later" },
                  ],
                },
                {
                  header: "Confirm",
                  question: "Continue with these colors",
                  options: [{ label: "Continue", description: "Continue to review" }],
                },
              ],
            },
          ]),
        )
      }
      if (pathname === "/question/multi-select-question/reply") {
        reply = value.clone()
        return Promise.resolve(Response.json(true))
      }
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Choosecolors"))
    harness.stdin.write("\r")
    await currentFrame(harness)
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await currentFrame(harness)
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Continuewiththesecolors"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Reviewyouranswers") && frame.includes("Red,Blue"))

    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Continuewiththesecolors"))
    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Choosecolors"))
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await currentFrame(harness)
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Continuewiththesecolors"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Reviewyouranswers") && frame.includes("Red"))

    expect(reply).toBeUndefined()
    harness.stdin.write("\r")
    await waitFor(() => Boolean(reply))
    expect(await reply?.json()).toEqual({ answers: [["Red"], ["Continue"]] })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the real prompt only renders current-directory files and folders after at-sign", async () => {
  const requested: string[] = []
  const harness = renderTestApp({
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      requested.push(`${url.pathname}?${url.searchParams.toString()}`)
      if (url.pathname === "/find/file") return Promise.resolve(Response.json(["review/docs/"]))
      if (url.pathname === "/agent") {
        return Promise.resolve(
          Response.json([agent("review-helper", "subagent", true, "AGENT_MUST_NOT_APPEAR_IN_AT_COMPLETION")]),
        )
      }
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("shift+tabtocycle"))
    for (const character of "@review") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    await waitFor(() => requested.some((path) => path.startsWith("/find/file?query=review"))).catch((error) => {
      throw new Error(`${error}\nrequests: ${requested.join(", ")}\noutput: ${text(harness.chunks).slice(-1200)}`)
    })
    const completion = await waitForFrame(harness, (frame) => frame.includes("docs/"))
    expect(completion).toContain("docs/")
    expect(completion).not.toContain("AGENT_MUST_NOT_APPEAR_IN_AT_COMPLETION")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the CCB task footer opens and steers a background agent without switching the host session", async () => {
  const now = Date.now()
  const root = {
    ...session("root-task-panel", "Root session"),
    agent: "general",
    model: { providerID: "test", id: "model" },
    time: { created: now - 10_000, updated: now },
  }
  const child = {
    ...session("child-task-panel", "@explore subagent", root.id, undefined, "explore"),
    model: { providerID: "test", id: "model" },
    time: { created: now - 5_000, updated: now },
  }
  const taskMessage = {
    ...assistantMessage(root.id, "", 10, 2, 0),
    parts: [
      {
        id: "tool-task-panel",
        sessionID: root.id,
        messageID: `msg-${root.id}`,
        type: "tool",
        callID: "call-task-panel",
        tool: "Task",
        state: {
          status: "completed",
          input: { subagent_type: "explore", description: "Inspect task panel behavior" },
          output: "",
          title: "Inspect task panel behavior",
          metadata: {
            background: true,
            sessionId: child.id,
            jobId: "job-task-panel",
            prompt: "FULL_AGENT_PROMPT_ONLY_ONCE",
          },
          time: { start: now - 5_000, end: now - 1_000 },
        },
      },
    ],
  }
  const requested: Request[] = []
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  let childHistoryVersion = 1
  let childMessageLoads = 0
  const harness = renderTestApp({
    args: { sessionID: root.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      requested.push(value.clone())
      const url = new URL(value.url)
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      if (url.pathname === "/config/providers") {
        return Response.json({
          providers: [
            {
              id: "test",
              name: "Test provider",
              source: "custom",
              env: [],
              options: {},
              models: {
                model: {
                  id: "model",
                  providerID: "test",
                  name: "Test model",
                  limit: { context: 128_000, output: 8_192 },
                },
              },
            },
          ],
          default: {},
        })
      }
      if (url.pathname === "/agent") {
        return Response.json([
          agent("general", "all", true, "General-purpose agent"),
          agent("explore", "subagent", true, "Explore agent"),
        ])
      }
      if (url.pathname === "/session") return Response.json([root, child])
      if (url.pathname === `/session/${root.id}` && value.method === "GET") return Response.json(root)
      if (url.pathname === `/session/${child.id}` && value.method === "GET") return Response.json(child)
      if (url.pathname === "/session/status") {
        return Response.json({ [root.id]: { type: "idle" }, [child.id]: { type: "busy" } })
      }
      if (url.pathname === `/session/${root.id}` && value.method === "PATCH") return Response.json(root)
      if (url.pathname === `/session/${root.id}/message` && value.method === "GET") {
        return Response.json([userMessage(root.id, "Start background work"), taskMessage])
      }
      if (url.pathname === `/session/${root.id}/todo`) return Response.json([])
      if (url.pathname === `/session/${child.id}/message` && value.method === "GET") {
        childMessageLoads++
        return Response.json([
          userMessage(child.id, "FULL_AGENT_PROMPT_ONLY_ONCE"),
          assistantMessage(
            child.id,
            childHistoryVersion === 1 ? "CHILD_AGENT_TRANSCRIPT" : "CHILD_AGENT_TRANSCRIPT_UPDATED",
            20,
            5,
            0,
            undefined,
            `history-${childHistoryVersion}`,
          ),
        ])
      }
      if (url.pathname === `/session/${child.id}/message` && value.method === "POST") return Response.json({})
      if (url.pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Response.json({
          named: [],
          runs: [
            {
              runId: "run-task-panel",
              workflowName: "deep-research",
              hostSessionID: root.id,
              status: "running",
              phases: [],
              declaredPhases: [],
              currentPhase: null,
              agents: [{ id: 1, status: "running" }],
              agentCount: 1,
              startedAt: now - 2_000,
              updatedAt: now,
            },
          ],
        })
      }
      return Response.json([])
    },
  })
  try {
    const runningAgentFrame = await waitForFrame(
      harness,
      (frame) => frame.includes("←2agents") && frame.includes("exploreInspecttaskpanelbehavior"),
    )
    expect(runningAgentFrame).not.toContain("esctointerrupt")
    for (const character of "/model LOCAL_MAIN_COMMAND_OUTPUT") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("LOCAL_MAIN_COMMAND_OUTPUT"))
    for (const character of "/tasks") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Background") &&
        frame.includes("Localagents") &&
        frame.includes("Workflows") &&
        frame.includes("deep-research"),
    )
    await Bun.sleep(100)
    harness.stdin.write("\u001b[B")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    const workflowTask = await waitForFrame(
      harness,
      (frame) => frame.includes("Phases") && frame.includes("deep-research"),
    )
    expect(workflowTask).toContain("0/1agents")
    expect(workflowTask).not.toContain("Use/workflowtoviewphaseandagentprogress")
    harness.stdin.write("\u001b[D")
    await waitForFrame(
      harness,
      (frame) => frame.includes("Dynamic·model-generatedworkflow") && frame.includes("deep-research"),
    )
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("←2agents") && frame.includes("●main"))

    const agentPanel = await waitForFrame(
      harness,
      (frame) =>
        frame.includes("●main") && frame.includes("exploreInspecttaskpanelbehavior") && !frame.includes("team-lead"),
    )
    expect(agentPanel).not.toContain("hide")
    await waitFor(() => subscribed)
    const liveUsage = assistantMessage(child.id, "LIVE_USAGE", 1_200, 34, 100, undefined, "live-usage")
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "message.updated",
        properties: { info: { ...liveUsage.info, finish: "tool-calls" } },
      },
    })
    await waitForFrame(
      harness,
      (frame) => frame.includes("exploreInspecttaskpanelbehavior") && frame.includes("1.3ktokens"),
    )

    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    await clickFrameText(harness, "explore  Inspect task panel behavior")
    await waitFor(() =>
      requested.some(
        (request) => new URL(request.url).pathname === `/session/${child.id}/message` && request.method === "GET",
      ),
    )
    const agentView = await waitForFrame(
      harness,
      (frame) => frame.includes("CHILD_AGENT_TRANSCRIPT") && frame.includes("@explore"),
    )
    expect(agentView).toContain("Message@explore")
    expect(agentView.match(/FULL_AGENT_PROMPT_ONLY_ONCE/g)).toHaveLength(1)
    expect(agentView.replace(/\s/g, "")).not.toContain("Startbackgroundwork")
    expect(agentView).not.toContain("LOCAL_MAIN_COMMAND_OUTPUT")
    const agentSeconds = Number(agentView.match(/Inspecttaskpanelbehavior(\d+)s/)?.[1])
    expect(agentSeconds).toBeGreaterThanOrEqual(4)
    expect(harness.appState()?.sessionID).toBe(root.id)

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "session.status",
        properties: { sessionID: child.id, status: { type: "idle" } },
      },
    })
    await waitFor(() => harness.appState()?.status[child.id]?.type === "idle")
    const idleAgentView = await waitForFrame(harness, (frame) => frame.includes("Message@explore"))
    expect(idleAgentView).not.toContain("MessageStodex")
    expect(idleAgentView).not.toContain("Steertherunningsession")

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "session.status",
        properties: { sessionID: child.id, status: { type: "busy" } },
      },
    })
    await waitFor(() => harness.appState()?.status[child.id]?.type === "busy")
    const busyAgentView = await waitForFrame(harness, (frame) => frame.includes("Message@explore"))
    expect(busyAgentView).not.toContain("MessageStodex")
    expect(busyAgentView).not.toContain("Steertherunningsession")

    const firstChildMessageLoads = childMessageLoads
    await clickFrameText(harness, ["◯ main", "○ main"])
    const mainView = await waitForFrame(
      harness,
      (frame) => frame.includes("●main") && frame.includes("exploreInspecttaskpanelbehavior"),
    )
    expect(mainView).not.toContain("CHILD_AGENT_TRANSCRIPT")
    expect(mainView).toContain("LOCAL_MAIN_COMMAND_OUTPUT")
    childHistoryVersion = 2
    await clickFrameText(harness, "explore  Inspect task panel behavior")
    await waitFor(() => childMessageLoads > firstChildMessageLoads)
    await waitForFrame(
      harness,
      (frame) => frame.includes("CHILD_AGENT_TRANSCRIPT_UPDATED") && frame.includes("@explore"),
    )

    const aborts = requested.filter(
      (request) => new URL(request.url).pathname === `/api/session/${child.id}/interrupt`,
    ).length
    harness.stdin.write("\u001b")
    await waitFor(
      () =>
        requested.filter((request) => new URL(request.url).pathname === `/api/session/${child.id}/interrupt`).length ===
        aborts + 1,
    ).catch((error) => {
      throw new Error(
        `${error}\nrequests: ${requested.map((request) => `${request.method} ${new URL(request.url).pathname}`).join(", ")}\nframe: ${frontScreen(harness)}`,
      )
    })
    await waitForFrame(harness, (frame) => frame.includes("CHILD_AGENT_TRANSCRIPT") && frame.includes("@explore"))

    for (const character of "STEER_FROM_PANEL") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    harness.stdin.write("\r")
    await waitFor(() =>
      requested.some(
        (request) => new URL(request.url).pathname === `/api/session/${child.id}/prompt` && request.method === "POST",
      ),
    ).catch((error) => {
      throw new Error(
        `${error}\nrequests: ${requested.map((request) => `${request.method} ${new URL(request.url).pathname}`).join(", ")}\nframe: ${frontScreen(harness)}`,
      )
    })
    expect(
      requested.some(
        (request) => new URL(request.url).pathname === `/api/session/${root.id}/prompt` && request.method === "POST",
      ),
    ).toBe(false)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("a background Agent row stays continuous across idle SSE, zero-token projection, and completion", async () => {
  const now = Date.now()
  const root = {
    ...session("agent-continuity-root", "Agent continuity"),
    agent: "general",
    model: { providerID: "test", id: "model" },
    time: { created: now - 10_000, updated: now },
  }
  const child = {
    ...session("agent-continuity-child", "Inspect continuity", root.id, undefined, "explore"),
    model: { providerID: "test", id: "model" },
    time: { created: now - 5_000, updated: now },
  }
  const taskMessage = assistantMessage(root.id, "", 10, 2, 0, undefined, "agent-continuity-task")
  taskMessage.info.finish = "tool-calls"
  taskMessage.parts.push({
    id: "tool-agent-continuity-task",
    sessionID: root.id,
    messageID: taskMessage.info.id,
    type: "tool",
    callID: "call-agent-continuity-task",
    tool: "Task",
    state: {
      status: "completed",
      input: {
        subagent_type: "explore",
        description: "Inspect continuity",
        run_in_background: true,
      },
      output: "",
      title: "Inspect continuity",
      metadata: {
        status: "async_launched",
        background: true,
        sessionId: child.id,
        prompt: "Inspect continuity",
      },
      time: { start: now - 100, end: now - 50 },
    },
  })
  const liveUsage = assistantMessage(child.id, "LIVE_CHILD_USAGE", 1_200, 34, 100, undefined, "continuity-live")
  liveUsage.info.finish = "tool-calls"
  const placeholder = assistantMessage(
    child.id,
    "",
    0,
    0,
    0,
    undefined,
    "continuity-placeholder",
    "shell",
    undefined,
    false,
  )
  const childHistory = [userMessage(child.id, "Inspect continuity"), liveUsage]
  let statusSnapshot: Record<string, { type: "busy" | "idle" }> = {
    [root.id]: { type: "idle" },
    [child.id]: { type: "busy" },
  }
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  let childMessageLoads = 0
  const base = agentsFetch()
  const harness = renderTestApp({
    args: { sessionID: root.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/session") return Response.json([root, child])
      if (pathname === `/session/${root.id}` && (request instanceof Request ? request.method : "GET") === "GET")
        return Response.json(root)
      if (pathname === `/session/${child.id}` && value.method === "GET") return Response.json(child)
      if (pathname === "/session/status") return Response.json(statusSnapshot)
      if (pathname === `/session/${root.id}/message`) {
        return Response.json([userMessage(root.id, "Start background Agent"), taskMessage])
      }
      if (pathname === `/session/${child.id}/message`) {
        childMessageLoads++
        return Response.json(childHistory)
      }
      if (pathname === `/session/${root.id}/todo` || pathname === `/session/${child.id}/todo`) {
        return Response.json([])
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return base(value)
    },
  })
  try {
    await waitFor(() => subscribed)
    emit({
      directory: "D:\\techCode",
      payload: { type: "message.updated", properties: { info: liveUsage.info } },
    })
    liveUsage.parts.forEach((part) =>
      emit({
        directory: "D:\\techCode",
        payload: { type: "message.part.updated", properties: { part } },
      }),
    )
    const running = await waitForFrame(
      harness,
      (frame) => frame.includes("exploreInspectcontinuity") && frame.includes("1.3ktokens"),
    )
    const runningSeconds = Number(running.match(/Inspectcontinuity(\d+)s/)?.[1])
    expect(runningSeconds).toBeGreaterThanOrEqual(4)

    const loadsBeforeIdle = childMessageLoads
    childHistory.push(placeholder)
    statusSnapshot = {
      [root.id]: { type: "idle" },
      [child.id]: { type: "idle" },
    }
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "session.status",
        properties: { sessionID: child.id, status: { type: "idle" } },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: { type: "message.updated", properties: { info: placeholder.info } },
    })
    placeholder.parts.forEach((part) =>
      emit({
        directory: "D:\\techCode",
        payload: { type: "message.part.updated", properties: { part } },
      }),
    )
    await waitFor(() => childMessageLoads > loadsBeforeIdle)
    for (let sample = 0; sample < 12; sample++) {
      const frame = frontScreen(harness).replace(/\s/g, "")
      expect(frame).toContain("exploreInspectcontinuity")
      expect(frame).toContain("1.3ktokens")
      expect(Number(frame.match(/Inspectcontinuity(\d+)s/)?.[1])).toBeGreaterThanOrEqual(runningSeconds)
      await Bun.sleep(25)
    }

    const completion = assistantMessage(
      root.id,
      "AGENT_CONTINUITY_COMPLETE",
      20,
      5,
      0,
      undefined,
      "continuity-complete",
    )
    completion.info.finish = "stop"
    completion.parts.push({
      id: "tool-agent-continuity-output",
      sessionID: root.id,
      messageID: completion.info.id,
      type: "tool",
      callID: "call-agent-continuity-output",
      tool: "TaskOutput",
      state: {
        status: "completed",
        input: { task_id: child.id, block: true, timeout: 30_000 },
        output: "Agent completed",
        title: "Agent completed",
        metadata: {
          retrieval_status: "success",
          task: {
            task_id: child.id,
            status: "completed",
            description: "Inspect continuity",
            result: "Agent completed",
          },
        },
        time: { start: Date.now() - 10, end: Date.now() },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: { type: "message.updated", properties: { info: completion.info } },
    })
    completion.parts.forEach((part) =>
      emit({
        directory: "D:\\techCode",
        payload: { type: "message.part.updated", properties: { part } },
      }),
    )

    const completed = await waitForFrame(
      harness,
      (frame) =>
        frame.includes("AGENT_CONTINUITY_COMPLETE") &&
        frame.includes("exploreInspectcontinuity") &&
        frame.includes("1.3ktokens") &&
        frame.includes("●exploreInspectcontinuity"),
    )
    const completedSeconds = Number(completed.match(/Inspectcontinuity(\d+)s/)?.[1])
    expect(completedSeconds).toBeGreaterThanOrEqual(runningSeconds)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("the Claude /btw command opens an isolated side-question overlay and sends the real question", async () => {
  const current = {
    ...session("btw-session", "Side question session"),
    agent: "general",
    model: { providerID: "test", id: "model" },
  }
  const side = Promise.withResolvers<Response>()
  const requested: Request[] = []
  const base = agentsFetch()
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === `/session/${current.id}/btw`) {
        requested.push(value.clone())
        return side.promise
      }
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json({ [current.id]: { type: "idle" } })
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Response.json([])
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return base(value)
    },
  })
  try {
    await waitFor(() => harness.appState()?.sessionID === current.id)
    for (const character of "/btw quick question") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("/btwquickquestion") && frame.includes("Answering..."))

    expect(requested).toHaveLength(1)
    expect(requested[0]?.method).toBe("POST")
    expect(await requested[0]?.clone().json()).toEqual({ question: "quick question" })
    side.resolve(Response.json("**SIDE_QUESTION_ANSWER**"))
    await waitForFrame(harness, (frame) => frame.includes("SIDE_QUESTION_ANSWER"))

    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => !frame.includes("SIDE_QUESTION_ANSWER"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("a child agent shows the CCB return hint and left arrow opens its parent", async () => {
  const requested: string[] = []
  const sessions = [session("child", "@reviewer subagent", "parent"), session("parent", "Parent session")]
  const harness = renderTestApp({
    args: { sessionID: "child" },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Promise.resolve(Response.json(null))
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json(sessions))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/experimental/coordinator/state")
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    const childFrame = await waitForFrame(harness, (frame) => frame.includes("←toreturn"))
    expect(childFrame).toContain("@reviewer")
    expect(childFrame).toContain("←toreturn")

    harness.stdin.write("\u001B[D")
    await waitFor(() => requested.includes("/session/parent/message"))

    expect(requested).toContain("/session/parent/message")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Claude fullscreen main transcript keeps mouse scrolling across a centered modal", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const current = session("fullscreen-scroll", "Fullscreen scroll")
  const messages = Array.from({ length: 60 }, (_, index) =>
    assistantMessage(
      current.id,
      `SCROLL_MARKER_${String(index).padStart(3, "0")}\nscroll detail ${index}`,
      100,
      10,
      0,
      undefined,
      `scroll-${String(index).padStart(3, "0")}`,
    ),
  )
  messages.forEach((message, index) => {
    message.info.time.created = index + 1
  })
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 24,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === `/session/${current.id}/goal`) return Promise.resolve(Response.json(null))
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state")
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("SCROLL_MARKER_058"))
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    for (let index = 0; index < 16; index++) harness.stdin.write("\u001b[<64;1;1M")
    const scrolledUp = await waitForFrame(
      harness,
      (frame) => frame.includes("SCROLL_MARKER_") && !frame.includes("SCROLL_MARKER_058"),
    )
    expect(scrolledUp).not.toContain("SCROLL_MARKER_058")
    for (let index = 0; index < 128; index++) harness.stdin.write("\u001b[<65;1;1M")
    await waitForFrame(harness, (frame) => frame.includes("SCROLL_MARKER_058"))

    for (const character of "/help") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("generalcommandscustom-commands"))
    for (let index = 0; index < 16; index++) harness.stdin.write("\u001b[<64;1;1M")
    harness.stdin.write("\u001b")
    const scrolledBehindModal = await waitForFrame(
      harness,
      (frame) => frame.includes("SCROLL_MARKER_") && !frame.includes("SCROLL_MARKER_058"),
    )
    expect(scrolledBehindModal).not.toContain("SCROLL_MARKER_058")

    const lastVisibleBehindModal = Math.max(
      ...Array.from(scrolledBehindModal.matchAll(/SCROLL_MARKER_(\d{3})/g), (match) => Number(match[1])),
    )
    for (let index = 0; index < 16; index++) harness.stdin.write("\u001b[<65;1;1M")
    const scrolledAfterModal = await waitForFrame(harness, (frame) =>
      Array.from(frame.matchAll(/SCROLL_MARKER_(\d{3})/g), (match) => Number(match[1])).some(
        (marker) => marker > lastVisibleBehindModal,
      ),
    )
    expect(scrolledAfterModal).toContain("SCROLL_MARKER_")
    for (let index = 0; index < 16; index++) harness.stdin.write("\u001b[<64;1;1M")
    const beforeSlash = await waitForFrame(
      harness,
      (frame) => frame.includes("SCROLL_MARKER_") && !frame.includes("SCROLL_MARKER_058"),
    )
    const visibleBeforeSlash = Array.from(beforeSlash.matchAll(/SCROLL_MARKER_(\d{3})/g), (match) => match[0])
    harness.stdin.write("/")
    const typingAfterScroll = await waitForFrame(
      harness,
      (frame) => frame.includes("/add-dir") && frame.includes("SCROLL_MARKER_"),
    )
    expect(typingAfterScroll).not.toContain("SCROLL_MARKER_058")
    expect(visibleBeforeSlash.some((marker) => typingAfterScroll.includes(marker))).toBe(true)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
})

test("multiline copy selection survives real wheel bursts and scrolling back in the main transcript", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const current = session("wheel-copy-selection", "Wheel copy selection")
  const messages = Array.from({ length: 120 }, (_, index) =>
    assistantMessage(
      current.id,
      `COPY_WHEEL_${String(index).padStart(3, "0")} alpha 中文\nsecond line ${index}`,
      100,
      10,
      0,
      undefined,
      `wheel-copy-${index}`,
    ),
  )
  const fallback = agentsFetch()
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 24,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}`) return Response.json(current)
      if (pathname === `/session/${current.id}/message`) return Response.json(messages)
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("COPY_WHEEL_119"))
    const ink = instances.get(harness.stdout as unknown as NodeJS.WriteStream)!
    ink.setAltScreenActive(true)
    harness.stdin.write("\u001b[1;5F")
    await waitForFrame(harness, (frame) => frame.includes("COPY_WHEEL_119"))
    const lines = frontScreen(harness).split("\n")
    const row = lines.findIndex((line) => line.includes("COPY_WHEEL_"))
    const col = lines[row]!.indexOf("COPY_WHEEL_")
    // Use the actual selection operations without writing the test text to the
    // user's clipboard via the mouse-release auto-copy hook.
    startSelection(ink.selection, col, row)
    updateSelection(ink.selection, col + 12, row + 2)
    ;(ink as unknown as { notifySelectionChange: () => void }).notifySelectionChange()
    finishSelection(ink.selection)
    ink.onRender()
    const selected = () => getSelectedText(ink.selection, (ink as unknown as { frontFrame: Frame }).frontFrame.screen)
    const expected = selected()
    const anchor = ink.selection.anchor
    expect(expected).toContain("COPY_WHEEL_")
    harness.stdin.write("\u001b[<64;1;1M")
    await waitFor(() => ink.selection.anchor?.row !== anchor?.row)
    expect(ink.hasTextSelection()).toBe(true)
    expect(selected()).toBe(expected)
    for (let index = 0; index < 50; index++) harness.stdin.write("\u001b[<64;1;1M")
    await Bun.sleep(1200)
    expect(ink.hasTextSelection()).toBe(true)
    expect(selected()).toBe(expected)
    expect(frontScreen(harness)).toContain("COPY_WHEEL_")
    harness.stdin.write("\u001b[1;5F")
    await waitForFrame(harness, (frame) => frame.includes("COPY_WHEEL_119"))
    expect(selected()).toBe(expected)
    expect(ink.selection.anchor).toEqual(anchor)
    harness.stdin.write("\u001b")
    await waitFor(() => !ink.hasTextSelection())
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 15000)

test("terminal tab follows live session status, related approvals, questions and renaming across ctrl+o", async () => {
  const previousTitle = process.title
  const current = session("terminal-tab", "问题解决状态")
  const child = { ...session("terminal-tab-child", "Child"), parentID: current.id }
  const unrelated = session("terminal-tab-unrelated", "Unrelated")
  const fallback = agentsFetch()
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current, child, unrelated])
      if (pathname === `/session/${child.id}` && value.method === "GET") return Response.json(child)
      if (pathname === `/session/${unrelated.id}` && value.method === "GET") return Response.json(unrelated)
      if (pathname === `/session/${current.id}`) return Response.json(current)
      if (pathname === `/session/${current.id}/message`)
        return Response.json([assistantMessage(current.id, "TITLE_HISTORY", 10, 2, 0)])
      return fallback(value)
    },
  })
  const title = () =>
    process.platform === "win32"
      ? process.title
      : [...harness.chunks.join("").matchAll(/\x1b\]0;([^\x07]*)\x07/g)].at(-1)?.[1]
  try {
    await waitFor(() => title() === "✳ 问题解决状态")
    emit({
      directory: "D:\\techCode",
      payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "busy" } } },
    })
    await waitFor(() => /^[◐◓◑◒] 问题解决状态$/.test(title() ?? ""))
    harness.stdin.write("\u000f")
    await waitFor(() => frontScreen(harness).includes("Showing detailed transcript"))
    expect(title()).toMatch(/^[◐◓◑◒] 问题解决状态$/)
    harness.stdin.write("\u000f")
    await waitFor(() => frontScreen(harness).includes("Message Stodex"))
    emit(permissionAsked("unrelated-title-permission", unrelated.id, "echo unrelated"))
    await Bun.sleep(100)
    expect(title()).toMatch(/^[◐◓◑◒] 问题解决状态$/)
    emit(permissionAsked("child-title-permission", child.id, "echo child"))
    await waitFor(() => title() === "? 问题解决状态")
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.replied",
        properties: { sessionID: child.id, requestID: "child-title-permission", reply: "once" },
      },
    })
    await waitFor(() => /^[◐◓◑◒] /.test(title() ?? ""))
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "question.asked",
        properties: {
          id: "title-question",
          sessionID: current.id,
          questions: [
            {
              header: "Next",
              question: "Continue?",
              options: [
                { label: "Yes", description: "Continue" },
                { label: "No", description: "Stop" },
              ],
              multiple: false,
            },
          ],
        },
      },
    })
    await waitFor(() => title() === "? 问题解决状态")
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "question.replied",
        properties: { sessionID: current.id, requestID: "title-question", answers: [["Yes"]] },
      },
    })
    await waitFor(() => /^[◐◓◑◒] /.test(title() ?? ""))
    emit({
      directory: "D:\\techCode",
      payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } } },
    })
    await waitFor(() => title() === "✳ 问题解决状态")
    emit({
      directory: "D:\\techCode",
      payload: { type: "session.updated", properties: { info: { ...current, title: "改名后的会话" } } },
    })
    await waitFor(() => title() === "✳ 改名后的会话")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (process.platform === "win32") process.title = previousTitle
  }
}, 15_000)

test.each([false, true])(
  "ctrl+o keeps every committed fullscreen frame nonblank across scrolled history switches (grouped=%s)",
  async (grouped) => {
    const previous = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = "1"
    const current = session("transcript-switch-frames", "Transcript switch frames")
    const messages = Array.from({ length: 180 }, (_, index) =>
      assistantMessage(
        current.id,
        grouped && index % 20 !== 0 ? "" : `SWITCH_ROW_${index}`,
        100,
        10,
        0,
        Array.from({ length: 60 }, (_, line) => `SWITCH_ROW_${index}_${line}`).join("\n"),
        `switch-${index}`,
        "bash",
        { command: grouped ? `cat SWITCH_ROW_${index}.txt` : `printf SWITCH_ROW_${index}` },
      ),
    )
    messages.push(assistantMessage(current.id, "SWITCH_TAIL_COMPLETE", 100, 10, 0, undefined, "tail"))
    const fallback = agentsFetch()
    const frames: string[] = []
    let tracking = false
    const harness = renderTestApp({
      args: { sessionID: current.id },
      rows: 24,
      columns: 80,
      onFrame: () => {
        if (tracking) frames.push(frontScreen(harness))
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}`) return Response.json(current)
        if (pathname === `/session/${current.id}/message`) return Response.json(messages)
        return fallback(value)
      },
    })
    try {
      const ink = instances.get(harness.stdout as unknown as NodeJS.WriteStream)!
      // Exercise production's deferred paint, after refs and layout effects.
      // The default test reconciler paints immediately during the commit.
      const root = (ink as unknown as { rootNode: { onImmediateRender?: () => void; onRender?: () => void } }).rootNode
      root.onImmediateRender = root.onRender
      ink.setAltScreenActive(true)
      await waitFor(() => frontScreen(harness).includes("SWITCH_TAIL_COMPLETE"))
      harness.stdin.write("CTRL_O_DRAFT")
      await waitFor(() => frontScreen(harness).includes("CTRL_O_DRAFT"))
      const start = harness.chunks.length
      tracking = true
      for (let index = 0; index < 8; index++) {
        for (let wheel = 0; wheel < 12; wheel++) harness.stdin.write("\u001b[<64;1;1M")
        await Bun.sleep(index % 2 === 0 ? 1 : 50)
        const beforeSwitch = frames.length
        harness.stdin.write("\u000f")
        const footer = index % 2 === 0 ? "Showing detailed transcript" : "CTRL_O_DRAFT"
        await waitFor(() => frontScreen(harness).includes(footer))
        expect(frames.slice(beforeSwitch).find((frame) => frame.includes(footer))).toContain("SWITCH_TAIL_COMPLETE")
        await Bun.sleep(60)
      }
      harness.stdin.write("\u001b[F")
      await Bun.sleep(50)
      for (const _ of "CTRL_O_DRAFT") {
        harness.stdin.write("\u007f")
        await Bun.sleep(25)
      }
      await waitFor(() => frontScreen(harness).includes("Message Stodex")).catch((error) => {
        throw new Error(`Prompt did not clear after switching:\n${frontScreen(harness)}`, { cause: error })
      })
      for (let wheel = 0; wheel < 12; wheel++) harness.stdin.write("\u001b[<64;1;1M")
      await waitFor(() => !frontScreen(harness).includes("SWITCH_TAIL_COMPLETE"))
      // After the existing three-second manual-scroll guard, typing in an
      // empty prompt must repin the current view, not a detached ScrollBox.
      await Bun.sleep(3100)
      harness.stdin.write("NEXT_DRAFT")
      await waitFor(
        () => frontScreen(harness).includes("NEXT_DRAFT") && frontScreen(harness).includes("SWITCH_TAIL_COMPLETE"),
      )
      tracking = false
      expect(frames.length).toBeGreaterThan(8)
      expect(frames.filter((frame) => !frame.split("\n").slice(0, -8).join("").trim())).toEqual([])
      expect(harness.chunks.slice(start).join("")).not.toContain("\u001b[?1049h")
      expect(harness.chunks.slice(start).join("")).not.toContain("\u001b[?1049l")
    } finally {
      tracking = false
      harness.instance.unmount()
      harness.instance.cleanup()
      if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previous
    }
  },
  20_000,
)

test("Claude fullscreen 600-message transcript stays nonblank during a real wheel burst", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const current = session("fullscreen-scroll-burst", "Fullscreen scroll burst")
  const messages = Array.from({ length: 600 }, (_, index) =>
    assistantMessage(
      current.id,
      `FULLSCREEN_BURST_MARKER_${String(index).padStart(3, "0")}`,
      100,
      10,
      0,
      undefined,
      `scroll-burst-${index}`,
    ),
  )
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 24,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state")
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("FULLSCREEN_BURST_MARKER_599"))
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    harness.stdin.write("\u001b[<64;1;1M")
    await waitForFrame(harness, (frame) => /FULLSCREEN_BURST_MARKER_|Tipsforgettingstarted/.test(frame))
    for (let index = 0; index < 400; index++) harness.stdin.write("\u001b[<64;1;1M")
    let earliestVisible = 599
    for (let waited = 0; waited < 4_000; waited += 20) {
      const frame = frontScreen(harness)
      expect(frame).toMatch(/FULLSCREEN_BURST_MARKER_|Tips for getting started/)
      earliestVisible = Math.min(
        earliestVisible,
        ...Array.from(frame.matchAll(/FULLSCREEN_BURST_MARKER_(\d{3})/g), (match) => Number(match[1])),
      )
      await Bun.sleep(20)
    }
    expect(earliestVisible).toBeLessThan(599)

    harness.stdin.write("\u001b[O")
    harness.stdout.rows = 22
    expect(harness.stdout.emit("resize")).toBe(true)
    const blurredAndResized = await waitForFrame(harness, (frame) =>
      /FULLSCREEN_BURST_MARKER_|Tipsforgettingstarted/.test(frame),
    )
    expect(blurredAndResized.trim()).not.toBe("")

    harness.stdin.write("\u001b[I")
    harness.stdout.rows = 24
    expect(harness.stdout.emit("resize")).toBe(true)
    const focusedAndResized = await waitForFrame(harness, (frame) =>
      /FULLSCREEN_BURST_MARKER_|Tipsforgettingstarted/.test(frame),
    )
    expect(focusedAndResized.trim()).not.toBe("")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 15_000)

test("fullscreen stays at the transcript tail when a background Agent completes across focus and resize", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const root = session("agent-completion-scroll-root", "Agent completion scroll")
  const child = session("agent-completion-scroll-child", "Inspect completion scroll", root.id, undefined, "explore")
  const taskMessage = assistantMessage(root.id, "AGENT_TASK_RUNNING", 100, 10, 0, undefined, "agent-task-running")
  taskMessage.info.finish = "tool-calls"
  taskMessage.parts.push({
    id: "part-agent-task-running",
    sessionID: root.id,
    messageID: taskMessage.info.id,
    type: "tool",
    callID: "call-agent-task-running",
    tool: "Task",
    state: {
      status: "completed",
      input: {
        subagent_type: "explore",
        description: "Inspect completion scroll",
        run_in_background: true,
      },
      output: "",
      title: "Inspect completion scroll",
      metadata: {
        status: "async_launched",
        background: true,
        sessionId: child.id,
        prompt: "Inspect completion scroll",
      },
      time: { start: Date.now() - 5_000, end: Date.now() - 4_900 },
    },
  })
  const messages = [
    ...Array.from({ length: 60 }, (_, index) =>
      assistantMessage(
        root.id,
        `AGENT_COMPLETION_SCROLL_${String(index).padStart(3, "0")}`,
        100,
        10,
        0,
        undefined,
        `agent-completion-scroll-${index}`,
      ),
    ),
    taskMessage,
  ]
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  let reconnect: (() => void) | undefined
  let childStatus: "busy" | "idle" = "busy"
  const harness = renderTestApp({
    args: { sessionID: root.id },
    rows: 24,
    trackState: true,
    events: {
      subscribe: async (handler, onReconnect?: () => void) => {
        emit = handler
        reconnect = onReconnect
        subscribed = true
        return () => {}
      },
    },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([root, child]))
      if (pathname === `/session/${root.id}`) return Promise.resolve(Response.json(root))
      if (pathname === `/session/${child.id}`) return Promise.resolve(Response.json(child))
      if (pathname === "/session/status") {
        return Promise.resolve(Response.json({ [root.id]: { type: "idle" }, [child.id]: { type: childStatus } }))
      }
      if (pathname === `/session/${root.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${root.id}/todo` || pathname === `/session/${child.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (pathname === `/session/${child.id}/message`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state")
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => subscribed)
    const running = await waitForFrame(
      harness,
      (frame) => frame.includes("AGENT_COMPLETION_SCROLL_059") && !frame.includes("Waitingfor"),
    )
    expect(running).not.toContain("AGENT_COMPLETION_SCROLL_000")
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    harness.stdin.write("\u001b[O")
    harness.stdout.rows = 23
    expect(harness.stdout.emit("resize")).toBe(true)
    const blurredAndResized = await waitForFrame(harness, (frame) => frame.includes("AGENT_COMPLETION_SCROLL_059"))
    expect(blurredAndResized.trim()).not.toBe("")

    const completion = assistantMessage(
      root.id,
      "AGENT_COMPLETION_RESULT",
      20,
      5,
      0,
      undefined,
      "agent-completion-result",
    )
    completion.info.finish = "stop"
    completion.parts.push({
      id: "part-agent-completion-output",
      sessionID: root.id,
      messageID: completion.info.id,
      type: "tool",
      callID: "call-agent-completion-output",
      tool: "TaskOutput",
      state: {
        status: "completed",
        input: { task_id: child.id, block: true, timeout: 30_000 },
        output: "Agent completed",
        title: "Agent completed",
        metadata: {
          retrieval_status: "success",
          task: {
            task_id: child.id,
            status: "completed",
            description: "Inspect completion scroll",
            result: "Agent completed",
          },
        },
        time: { start: Date.now() - 10, end: Date.now() },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: { type: "message.updated", properties: { info: completion.info } },
    })
    completion.parts.forEach((part) =>
      emit({
        directory: "D:\\techCode",
        payload: { type: "message.part.updated", properties: { part } },
      }),
    )
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "session.status",
        properties: { sessionID: child.id, status: { type: "idle" } },
      },
    })

    const completed = await waitForFrame(
      harness,
      (frame) => frame.includes("AGENT_COMPLETION_RESULT") && !frame.includes("teammatesrunning"),
    )
    expect(completed).not.toContain("AGENT_COMPLETION_SCROLL_000")
    harness.stdin.write("\u001b[I")
    harness.stdout.rows = 25
    expect(harness.stdout.emit("resize")).toBe(true)
    const resized = await waitForFrame(harness, (frame) => frame.includes("AGENT_COMPLETION_RESULT"))
    expect(resized).not.toContain("AGENT_COMPLETION_SCROLL_000")
    expect(resized.trim()).not.toBe("")

    const recovered = assistantMessage(root.id, "WORKER_RECOVERY_RESULT", 20, 5, 0, undefined, "worker-recovery-result")
    messages.push(completion, recovered)
    childStatus = "idle"
    harness.stdin.write("\u001b[O")
    harness.stdout.rows = 24
    expect(harness.stdout.emit("resize")).toBe(true)
    expect(reconnect).toBeDefined()
    reconnect?.()
    harness.stdin.write("\u001b[I")
    harness.stdout.rows = 25
    expect(harness.stdout.emit("resize")).toBe(true)

    const recoveredFrame = await waitForFrame(harness, (frame) => frame.includes("WORKER_RECOVERY_RESULT"))
    expect(recoveredFrame).not.toContain("AGENT_COMPLETION_SCROLL_000")
    expect(recoveredFrame.trim()).not.toBe("")
    expect(
      harness
        .appState()
        ?.messages[root.id]?.find((message) => message.info.id === recovered.info.id)
        ?.parts.some((part) => part.type === "text" && part.text === "WORKER_RECOVERY_RESULT"),
    ).toBe(true)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
})

test("Claude fullscreen question dialog preserves the manually scrolled transcript", async () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const current = session("fullscreen-question-scroll", "Fullscreen question scroll")
  const messages = Array.from({ length: 60 }, (_, index) =>
    assistantMessage(
      current.id,
      `QUESTION_SCROLL_MARKER_${String(index).padStart(3, "0")}\nscroll detail ${index}`,
      100,
      10,
      0,
      undefined,
      `question-scroll-${index}`,
    ),
  )
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 24,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === `/session/${current.id}`) return Promise.resolve(Response.json(current))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state")
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("QUESTION_SCROLL_MARKER_058"))
    await waitFor(() => subscribed)
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    for (let index = 0; index < 16; index++) harness.stdin.write("\u001b[<64;1;1M")
    await waitForFrame(
      harness,
      (frame) => frame.includes("QUESTION_SCROLL_MARKER_") && !frame.includes("QUESTION_SCROLL_MARKER_058"),
    )

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "question.asked",
        properties: {
          id: "question-scroll",
          sessionID: current.id,
          questions: [
            {
              header: "Scroll",
              question: "Keep the transcript pinned?",
              options: [
                { label: "Yes", description: "Keep the latest messages visible" },
                { label: "No", description: "Leave the transcript position unchanged" },
              ],
              multiple: false,
            },
          ],
          tool: { messageID: "msg-question-scroll", callID: "call-question-scroll" },
        },
      },
    })
    const questionFrame = await waitForFrame(harness, (frame) => frame.includes("Keepthelatestmessagesvisible"))
    expect(questionFrame).not.toContain("QUESTION_SCROLL_MARKER_058")
    const visibleBeforeQuestionScroll = Array.from(questionFrame.matchAll(/QUESTION_SCROLL_MARKER_(\d{3})/g), (match) =>
      Number(match[1]),
    )
    for (let index = 0; index < 16; index++) harness.stdin.write("\u001b[<64;1;1M")
    const scrolledWhileQuestionOpen = await waitForFrame(harness, (frame) => {
      if (!frame.includes("Keepthelatestmessagesvisible")) return false
      const visible = Array.from(frame.matchAll(/QUESTION_SCROLL_MARKER_(\d{3})/g), (match) => Number(match[1]))
      return visible.length > 0 && Math.min(...visible) < Math.min(...visibleBeforeQuestionScroll)
    })
    expect(scrolledWhileQuestionOpen).toContain("Keepthelatestmessagesvisible")
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "question.replied",
        properties: { sessionID: current.id, requestID: "question-scroll", answers: [["Yes"]] },
      },
    })
    const dismissedFrame = await waitForFrame(
      harness,
      (frame) => frame.includes("QUESTION_SCROLL_MARKER_") && !frame.includes("Keepthelatestmessagesvisible"),
    )
    expect(dismissedFrame).not.toContain("QUESTION_SCROLL_MARKER_058")
    for (const character of "INPUT_SCROLL_SENTINEL") harness.stdin.write(character)
    const inputFrame = await waitForFrame(harness, (frame) => frame.includes("INPUT_SCROLL_SENTINEL"))
    expect(inputFrame).not.toContain("QUESTION_SCROLL_MARKER_058")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
})

test.each([60, 100])(
  "Workflow detail keeps column focus and clears old selections across animation frames at %i columns",
  async (columns) => {
    const level = chalk.level
    chalk.level = 3
    const root = session("workflow-selection-root", "Workflow selection")
    const labels = ["First agent", "Second agent", "Third agent"]
    const harness = renderTestApp({
      args: { sessionID: root.id },
      columns,
      fetch: async (request) => {
        const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
        if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
        if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
        if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
        if (pathname === "/session") return Response.json([root])
        if (pathname === `/session/${root.id}` && (request instanceof Request ? request.method : "GET") === "GET")
          return Response.json(root)
        if (pathname === "/session/status") return Response.json({ [root.id]: { type: "idle" } })
        if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
        if (pathname === "/experimental/dynamic-workflow/state")
          return Response.json({
            named: [],
            runs: [
              {
                runId: "selection-run",
                workflowName: "selection-workflow",
                hostSessionID: root.id,
                status: "running",
                phases: [],
                declaredPhases: [],
                currentPhase: null,
                agents: labels.map((label, index) => ({
                  id: index + 1,
                  label,
                  status: index === 1 ? "running" : "done",
                  resultKind: "ok",
                })),
                agentCount: 3,
                startedAt: Date.now() - 2_000,
                updatedAt: Date.now(),
              },
            ],
          })
        return Response.json([])
      },
    })
    const ink = instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
      frontFrame: Frame
      stylePool: StylePool
    }
    const selections = () => {
      const lines = frontScreen(harness).split("\n")
      return labels.map((label) => {
        const row = lines.findIndex((line) => line.includes(label))
        if (row < 0) throw new Error(`Missing ${label}\n${lines.join("\n")}`)
        return Array.from({ length: label.length }, (_, offset) => {
          const cell = cellAt(ink.frontFrame.screen, lines[row]!.indexOf(label) + offset, row)!
          return ink.stylePool.get(cell.styleId).some((style) => style.code.includes("38;2;177;185;249"))
        })
      })
    }
    try {
      for (const character of "/tasks") {
        harness.stdin.write(character)
        await Bun.sleep(10)
      }
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("Background") && frame.includes("selection-workflow"))
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("Phases") && frame.includes("Thirdagent"))
      instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
      harness.stdin.write("\u001b[C")
      await Bun.sleep(100)
      const navigationStart = harness.chunks.length
      // Read committed cells without forceRedraw: a full redraw would conceal stale backgrounds.
      for (const [key, selected] of [
        ["", 0],
        ["\u001b[B", 1],
        ["\u001b[B", 2],
        ["\u001b[A", 1],
        ["\u001b[A", 0],
        ["\u001b[B", 1],
      ] as const) {
        if (key) {
          harness.stdin.write(key)
          await Bun.sleep(100)
        }
        for (let frame = 0; frame < 3; frame++) {
          expect(selections()).toEqual(labels.map((label, index) => Array(label.length).fill(index === selected)))
          await Bun.sleep(80)
        }
      }
      harness.stdin.write("\u001b[D")
      await Bun.sleep(100)
      expect(frontScreen(harness)).toContain("Phases")
      expect(frontScreen(harness)).not.toContain("Background tasks")
      expect(selections()).toEqual(labels.map((label) => Array(label.length).fill(false)))
      harness.stdin.write("\u001b[C")
      await Bun.sleep(100)
      expect(selections()[1]!.every(Boolean)).toBe(true)
      expect(harness.chunks.slice(navigationStart).join("")).not.toMatch(/\u001b\[(?:2J|3J|\?1049[hl])/)
      harness.stdin.write("\u001b[D")
      await Bun.sleep(100)
      harness.stdin.write("\u001b[D")
      await waitForFrame(harness, (frame) => frame.includes("Background"))
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      chalk.level = level
    }
  },
)

test.each(["/tasks", "/workflow"])(
  "long Workflow lists follow selection without repainting other options via %s",
  async (command) => {
    const level = chalk.level
    const fullscreen = process.env.CLAUDE_CODE_NO_FLICKER
    chalk.level = 3
    process.env.CLAUDE_CODE_NO_FLICKER = "1"
    const root = session("long-workflow-root", "Long workflow")
    const agents = Array.from({ length: 40 }, (_, index) => ({
      id: index + 1,
      label: `Agent-${String(index + 1).padStart(2, "0")}`,
      phase: "Research",
      sessionId: `workflow-child-${index + 1}`,
      status: index === 39 || index % 2 === 0 ? "done" : "running",
      resultKind: "ok",
      model: "gpt-5.6-luna",
      tokenCount: 11000,
      toolCount: 4,
    }))
    const harness = renderTestApp({
      args: { sessionID: root.id },
      columns: 90,
      rows: 22,
      trackState: true,
      fetch: async (request) => {
        const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
        if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
        if (/^\/session\/[^/]+\/goal$/.test(pathname)) return Promise.resolve(Response.json(null))
        if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
        if (pathname === "/session") return Response.json([root])
        if (pathname === `/session/${root.id}` && (request instanceof Request ? request.method : "GET") === "GET")
          return Response.json(root)
        if (pathname === "/session/status") return Response.json({ [root.id]: { type: "idle" } })
        if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
        if (pathname === "/experimental/dynamic-workflow/state")
          return Response.json({
            named: [],
            runs: [
              {
                runId: "long-run",
                workflowName: "long-workflow",
                hostSessionID: root.id,
                status: "running",
                agents,
                agentCount: agents.length,
                phases: [],
                declaredPhases: ["Research", ...agents.map((agent) => `Phase-${String(agent.id).padStart(2, "0")}`)],
                currentPhase: null,
                startedAt: Date.now() - 2000,
                updatedAt: Date.now(),
              },
            ],
          })
        if (pathname === "/session/workflow-child-40/message")
          return Response.json([
            userMessage("workflow-child-40", "Child task 40"),
            assistantMessage("workflow-child-40", "Child result 40", 100, 20, 0),
          ])
        return Response.json([])
      },
    })
    const ink = instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
      frontFrame: Frame
      stylePool: StylePool
      setAltScreenActive: (active: boolean) => void
    }
    const selectedLabel = () => {
      const lines = frontScreen(harness).split("\n")
      return lines.flatMap((line, row) =>
        [...line.matchAll(/(?:Agent|Phase)-\d{2}/g)].flatMap((match) => {
          const cell = cellAt(ink.frontFrame.screen, match.index, row)!
          return ink.stylePool.get(cell.styleId).some((style) => style.code.includes("38;2;177;185;249"))
            ? [match[0]]
            : []
        }),
      )
    }
    try {
      for (const character of command) {
        harness.stdin.write(character)
        await Bun.sleep(10)
      }
      harness.stdin.write("\r")
      if (command === "/tasks") {
        await waitForFrame(harness, (frame) => frame.includes("Background") && frame.includes("long-workflow"))
        harness.stdin.write("\r")
      }
      if (command === "/workflow") {
        await waitForFrame(harness, (frame) => frame.includes("hhistory") && frame.includes("long-workflow"))
        harness.stdin.write("\r")
      }
      await waitForFrame(harness, (frame) => frame.includes("Phases") && frame.includes("Agent-01"))
      ink.setAltScreenActive(true)
      harness.stdin.write("\u001b[C")
      await Bun.sleep(100)
      const start = harness.chunks.length
      for (const agent of agents) {
        if (agent.id > 1) harness.stdin.write("\u001b[B")
        await Bun.sleep(60)
        expect(frontScreen(harness)).toContain(agent.label)
        expect(selectedLabel()).toEqual([agent.label])
        expect(frontScreen(harness)).toContain("esc back")
      }
      expect(harness.chunks.slice(start).join("")).not.toMatch(/\u001b\[(?:2J|3J|\?1049[hl])/)
      harness.stdout.rows = 18
      harness.stdout.columns = 70
      harness.stdout.emit("resize")
      await Bun.sleep(150)
      expect(selectedLabel()).toEqual(["Agent-40"])
      expect(frontScreen(harness)).toContain("esc back")
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("↵expand"))
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("↵collapse"))
      harness.stdin.write("j")
      await waitForFrame(harness, (frame) => frame.includes("Childresult40"))
      harness.stdin.write("\u001b[D")
      await waitForFrame(harness, (frame) => frame.includes("↵expand"))
      expect(harness.appState()?.sessionID).toBe(root.id)
      harness.stdin.write("\u001b[D")
      await waitForFrame(harness, (frame) => frame.includes("Phases") && frame.includes("Agent-40"))
      for (const agent of agents.toReversed()) {
        if (agent.id < 40) harness.stdin.write("\u001b[A")
        await Bun.sleep(60)
        expect(selectedLabel()).toEqual([agent.label])
      }
      harness.stdout.columns = 100
      harness.stdout.emit("resize")
      await Bun.sleep(150)
      harness.stdin.write("\u001b[D")
      await Bun.sleep(100)
      for (const agent of agents) {
        harness.stdin.write("\u001b[B")
        await Bun.sleep(60)
        expect(selectedLabel()).toEqual([`Phase-${String(agent.id).padStart(2, "0")}`])
        expect(frontScreen(harness)).toContain("No agents yet.")
        harness.stdin.write("\u001b[C")
        await Bun.sleep(30)
        expect(selectedLabel()).toEqual([`Phase-${String(agent.id).padStart(2, "0")}`])
        expect(frontScreen(harness)).toContain("esc back")
      }
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      chalk.level = level
      if (fullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    }
  },
  30000,
)

for (const fullscreen of ["0", "1"]) {
  for (const count of [1, 2]) {
    for (const busy of [false, true]) {
      test(`child Agent footer and Escape ownership survive menus and transcript toggles: fullscreen=${fullscreen}, agents=${count}, busy=${busy}`, async () => {
        const previous = process.env.CLAUDE_CODE_NO_FLICKER
        process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
        const harness = renderChildAgentApp(count, busy, !busy)
        try {
          await waitForFrame(harness, (frame) => frame.includes("exploreCHILD_FOOTER_1"))
          instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
          await clickFrameText(harness, "explore  CHILD_FOOTER_1")
          await waitForFrame(harness, (frame) => frame.includes("Message@explore") && frame.includes("Childprompt1"))
          const footer = await currentFrame(harness)
          expect(footer).toContain(`←${count}agent${count === 1 ? "" : "s"}`)
          expect(footer).toContain("↓tomanage")
          expect(harness.appState()?.sessionID).toBe(harness.root.id)

          harness.stdin.write("\u001b[1;2B")
          await waitForFrame(harness, (frame) => frame.includes(count === 1 && busy ? "Prompt" : "Background"))
          expect(await currentFrame(harness)).toContain("CHILD_FOOTER_1")
          if (count === 2) expect(await currentFrame(harness)).toContain("CHILD_FOOTER_2")
          harness.stdin.write("\u001b")
          await waitForFrame(
            harness,
            (frame) => frame.includes("Message@explore") && !frame.includes("ctrl+oforverboseoutput"),
          )

          // Remounting the input through the transcript used to change which
          // of the two Escape handlers ran first.
          harness.stdin.write("\u000f")
          await waitForFrame(harness, (frame) => frame.includes("Showingdetailedtranscript"))
          harness.stdin.write("\u000f")
          await waitForFrame(
            harness,
            (frame) => frame.includes("Message@explore") && !frame.includes("Showingdetailedtranscript"),
          )
          harness.stdin.write("?")
          await waitForFrame(harness, (frame) => frame.includes("ctrl+oforverboseoutput"))
          harness.stdin.write("\u001b")
          await waitForFrame(
            harness,
            (frame) => frame.includes("Message@explore") && !frame.includes("ctrl+oforverboseoutput"),
          )
          expect(harness.interrupts).toHaveLength(0)

          harness.stdin.write("/")
          await waitForFrame(harness, (frame) => frame.includes("/agents"))
          harness.stdin.write("\u001b")
          await waitForFrame(harness, (frame) => !frame.includes("/agents"))
          expect(harness.interrupts).toHaveLength(0)
          harness.stdin.write("\u0015")
          await waitForFrame(harness, (frame) => frame.includes("Message@explore"))
          harness.stdin.write("\u001b")
          if (busy) {
            await waitFor(() => harness.interrupts.length === 1)
            await waitForFrame(harness, (frame) => frame.includes("Message@explore"))
            expect(harness.interrupts).toEqual([`/api/session/${harness.children[0]!.id}/interrupt`])
          } else {
            await waitForFrame(
              harness,
              (frame) => frame.includes("Startchildwork") && !frame.includes("Message@explore"),
            )
            expect(harness.interrupts).toHaveLength(0)
          }
          expect(harness.appState()?.sessionID).toBe(harness.root.id)
        } finally {
          harness.instance.unmount()
          harness.instance.cleanup()
          if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
          else process.env.CLAUDE_CODE_NO_FLICKER = previous
        }
      }, 15000)
    }
  }

  test(`child Agent Escape interrupts only its own session and preserves a draft: fullscreen=${fullscreen}`, async () => {
    const previous = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    const harness = renderChildAgentApp(1, true)
    try {
      await waitForFrame(harness, (frame) => frame.includes("exploreCHILD_FOOTER_1"))
      instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
      await clickFrameText(harness, "explore  CHILD_FOOTER_1")
      await waitForFrame(harness, (frame) => frame.includes("Message@explore"))
      for (const character of "CHILD_DRAFT") harness.stdin.write(character)
      await waitForFrame(harness, (frame) => frame.includes("CHILD_DRAFT"))
      harness.stdin.write("\u001b")
      await waitFor(() => harness.interrupts.length === 1).catch((error) => {
        throw new Error(
          `${error}\nInterrupts: ${JSON.stringify(harness.interrupts)}\nStatus: ${JSON.stringify(harness.appState()?.status)}\n${frontScreen(harness)}`,
        )
      })
      expect(await currentFrame(harness)).toContain("CHILD_DRAFT")
      expect(harness.interrupts).toEqual([`/api/session/${harness.children[0]!.id}/interrupt`])
      expect(harness.appState()?.sessionID).toBe(harness.root.id)
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previous
    }
  }, 15000)
}

test.each(["1", "0"])(
  "interrupting a viewed Agent clears its spinner after the owner snapshot while preserving queued input: fullscreen=%s",
  async (fullscreen) => {
    const previous = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderChildAgentApp(2, true, false, {
      stopOnInterrupt: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("CHILD_FOOTER_1") && frame.includes("CHILD_FOOTER_2"))
      instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
      await clickFrameText(harness, "explore  CHILD_FOOTER_1")
      await waitForFrame(harness, (frame) => frame.includes("Message@explore") && frame.includes("esctointerrupt"))
      emit({
        directory: "D:\\techCode",
        payload: {
          type: "session.next.prompt.admitted",
          properties: {
            sessionID: harness.children[0]!.id,
            messageID: "queued-before-interrupt",
            timestamp: Date.now(),
            delivery: "queue",
          },
        },
      })
      for (const character of "PRESERVED_DRAFT") harness.stdin.write(character)
      await waitForFrame(harness, (frame) => frame.includes("PRESERVED_DRAFT"))
      harness.stdin.write("\u001b")
      await waitFor(() => harness.appState()?.inactiveSessions?.[harness.children[0]!.id] === true)
      const frame = await waitForFrame(
        harness,
        (frame) => frame.includes("Viewing@explore") && !frame.includes("esctointerrupt"),
      )
      expect(frame).toContain("Viewing@explore")
      expect(frame).toContain("PRESERVED_DRAFT")
      expect(harness.interrupts).toEqual([`/api/session/${harness.children[0]!.id}/interrupt`])
      expect(harness.appState()?.sessionID).toBe(harness.root.id)
      expect(harness.appState()?.liveActivity[harness.children[0]!.id]).toBeUndefined()
      expect(harness.appState()?.pendingInputs[harness.children[0]!.id]).toEqual([
        { id: "queued-before-interrupt", delivery: "queue" },
      ])
      expect(
        buildTaskViewModel(harness.appState()!, Date.now(), new Set(), new Set(), harness.children[0]!.id).agents,
      ).toMatchObject([
        { id: harness.children[0]!.id, status: "paused" },
        { id: harness.children[1]!.id, status: "running" },
      ])
      emit({
        directory: "D:\\techCode",
        payload: {
          type: "session.status",
          properties: {
            sessionID: harness.children[0]!.id,
            status: { type: "busy" },
          },
        },
      })
      await waitForFrame(harness, (frame) => frame.includes("esctointerrupt"))
      expect(harness.appState()?.inactiveSessions?.[harness.children[0]!.id]).toBe(false)
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previous
    }
  },
  15_000,
)

test.each(["success", "failure", "bash"])(
  "Ctrl+B backgrounds a foreground task and preserves the prompt: %s",
  async (outcome) => {
    const calls: string[] = []
    let emit: (event: GlobalEvent) => void = () => {}
    const statuses: Record<string, "busy" | "idle"> = { "footer-root": "busy" }
    const response = Promise.withResolvers<Response>()
    const harness = renderChildAgentApp(1, true, true, {
      foreground: 0,
      statuses,
      tool: outcome === "bash" ? "bash" : "Task",
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      background: async (request) => {
        calls.push(new URL(request.url).pathname)
        return response.promise
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("esctointerrupt"))
      expect(
        harness
          .appState()
          ?.messages[harness.root.id]?.flatMap((message) => message.parts)
          .filter((part) => part.type === "tool"),
      ).toMatchObject([{ state: { status: "running", metadata: { background: false } } }])
      harness.stdin.write("draft")
      await waitForFrame(harness, (frame) => frame.includes("draft"))
      harness.stdin.write("\x02")
      await waitFor(() => calls.length === 1)
      harness.stdin.write("\x02")
      await Bun.sleep(50)
      expect(calls).toEqual(["/api/session/footer-root/background-tasks"])
      harness.stdin.write("X")
      await waitForFrame(harness, (frame) => frame.includes("draftX"))
      response.resolve(
        outcome !== "failure"
          ? Response.json({ data: ["footer-job-0"] })
          : Response.json({ message: "Background request failed" }, { status: 500 }),
      )
      if (outcome === "failure") {
        await waitForFrame(harness, (frame) => frame.includes("Backgroundrequestfailed"))
        expect(harness.appState()?.status[harness.root.id]?.type).toBe("busy")
      } else {
        statuses[harness.root.id] = "idle"
        emit({
          directory: "D:\\techCode",
          payload: { type: "session.status", properties: { sessionID: harness.root.id, status: { type: "idle" } } },
        })
        const frame = await waitForFrame(harness, (frame) => !frame.includes("esctointerrupt"))
        expect(frame).not.toContain("Waitingfor")
        expect(harness.appState()?.sessionID).toBe(harness.root.id)
        expect(harness.appState()?.status[harness.children[0]!.id]?.type).toBe("busy")
      }
      expect(harness.interrupts).toEqual([])
      expect(await currentFrame(harness)).toContain("draft")
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test("Ctrl+B at an idle prompt retains readline cursor movement", async () => {
  const calls: string[] = []
  const harness = renderChildAgentApp(0, false, false, {
    background: async (request) => {
      calls.push(request.url)
      return Response.json({ data: [] })
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))
    harness.stdin.write("abc")
    await waitForFrame(harness, (frame) => frame.includes("abc"))
    harness.stdin.write("\x02")
    await Bun.sleep(50)
    harness.stdin.write("X")
    await waitForFrame(harness, (frame) => frame.includes("abXc"))
    expect(calls).toEqual([])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("local Agent count includes a foreground Agent alongside two background Agents", async () => {
  const harness = renderChildAgentApp(3, true, true, { foreground: 2 })
  try {
    const output = await waitForFrame(
      harness,
      (frame) => frame.includes("CHILD_FOOTER_3") && frame.includes("3localagents"),
    )
    expect(output).toContain("CHILD_FOOTER_1")
    expect(output).toContain("CHILD_FOOTER_2")
    expect(output).not.toContain("2localagents")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("footer selection x stops the Agent whose transcript is currently viewed", async () => {
  const harness = renderChildAgentApp(1, true, false, { stopOnInterrupt: true })
  try {
    await waitForFrame(harness, (frame) => frame.includes("CHILD_FOOTER_1"))
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    await clickFrameText(harness, "explore  CHILD_FOOTER_1")
    await waitForFrame(harness, (frame) => frame.includes("Childprompt1"))
    harness.stdin.write("\x1b[B")
    await waitForFrame(harness, (frame) => frame.includes("Entertoviewtasks"))
    harness.stdin.write("\x1b[B")
    await waitForFrame(harness, (frame) => frame.includes("❯◯main"))
    harness.stdin.write("\x1b[B")
    await waitForFrame(harness, (frame) => frame.includes("xtostop"))
    harness.stdin.write("x")
    await waitFor(() => harness.interrupts.length === 1)
    expect(harness.interrupts).toEqual([`/api/session/${harness.children[0]!.id}/interrupt`])
    await waitForFrame(harness, (frame) => frame.includes("xtoclear"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Agent history errors stay in the UI and Escape still interrupts its session", async () => {
  const harness = renderChildAgentApp(1, true, false, {
    history: async () => {
      throw new Error("TUI request timed out: GET /api/session/test/message")
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("CHILD_FOOTER_1"))
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    await clickFrameText(harness, "explore  CHILD_FOOTER_1")
    await waitForFrame(harness, (frame) => frame.includes("TUIrequesttimedout"))
    harness.stdin.write("\u001b")
    await waitFor(() => harness.interrupts.length === 1)
    expect(harness.interrupts).toEqual([`/api/session/${harness.children[0]!.id}/interrupt`])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Escape cancels a hanging Agent history read and allows reopening its history", async () => {
  const reads: Request[] = []
  const harness = renderChildAgentApp(1, true, false, {
    history: (request) => {
      reads.push(request)
      if (reads.length > 1) return Promise.resolve(Response.json([]))
      return new Promise<Response>((_resolve, reject) =>
        request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }),
      )
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("CHILD_FOOTER_1"))
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    await clickFrameText(harness, "explore  CHILD_FOOTER_1")
    await waitFor(() => reads.length > 0)
    harness.stdin.write("\u001b")
    await waitFor(() => harness.interrupts.length === 1)
    expect(reads[0]!.signal.aborted).toBe(true)
    expect(harness.appState()?.error).toBeUndefined()
    await clickFrameText(harness, "explore  CHILD_FOOTER_1")
    await waitFor(() => reads.length > 1)
    await waitFor(
      () =>
        harness
          .appState()
          ?.messages[
            harness.children[0]!.id
          ]?.some((message) => message.parts.some((part) => part.type === "text" && part.text === "Child response")) ===
        true,
    )
    await waitForFrame(harness, (frame) => frame.includes("Childprompt1"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

function renderChildAgentApp(
  count: number,
  busy: boolean,
  hostBusy = false,
  options?: {
    foreground?: number
    tool?: string
    background?: (request: Request) => Promise<Response>
    history?: (request: Request) => Promise<Response>
    events?: TuiInput["events"]
    stopOnInterrupt?: boolean
    compact?: (request: Request) => Promise<Response>
    requests?: string[]
    childModel?: NonNullable<AppState["sessions"][number]["model"]>
    statusLine?: (request: Request) => Promise<Response>
    statuses?: Record<string, "busy" | "idle">
  },
) {
  const now = Date.now()
  const root = {
    ...session("footer-root", "Footer root", undefined, undefined, "general"),
    time: { created: now - 10000, updated: now },
  }
  const children = Array.from({ length: count }, (_, index) => ({
    ...session(`footer-child-${index}`, "@explore subagent", root.id, undefined, "explore"),
    ...(options?.childModel ? { model: options.childModel } : {}),
    time: { created: now - 5000 + index, updated: now },
  }))
  const fallback = agentsFetch()
  const interrupts: string[] = []
  const tasks = children.map((child, index) => ({
    ...assistantMessage(root.id, "", 10, 2, 0, undefined, `task-${index}`),
    parts: [
      {
        id: `footer-task-${index}`,
        sessionID: root.id,
        messageID: `msg-${root.id}-task-${index}`,
        type: "tool",
        callID: `footer-call-${index}`,
        tool: options?.tool ?? "Task",
        state: {
          status: index === options?.foreground ? "running" : "completed",
          input: { subagent_type: "explore", description: `CHILD_FOOTER_${index + 1}` },
          output: "",
          title: `CHILD_FOOTER_${index + 1}`,
          metadata: {
            background: index !== options?.foreground,
            sessionId: child.id,
            jobId: `footer-job-${index}`,
            prompt: `Child prompt ${index + 1}`,
            ...(options?.stopOnInterrupt ? { status: "async_launched" } : {}),
          },
          time: { start: child.time.created, end: now - 1000 },
        },
      },
    ],
  }))
  const harness = renderTestApp({
    args: { sessionID: root.id },
    trackState: true,
    columns: 120,
    events: options?.events,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      options?.requests?.push(`${value.method} ${pathname}`)
      if (options?.background && pathname.endsWith("/background-tasks")) return options.background(value)
      if (options?.statusLine && pathname === "/config/statusline") return options.statusLine(value)
      if (options?.compact && pathname.endsWith("/compact")) return options.compact(value)
      if (pathname === "/session") return Response.json([root, ...children])
      if (pathname === `/session/${root.id}`) return Response.json(root)
      if (pathname === "/session/status")
        return Response.json(
          Object.fromEntries([
            [root.id, { type: options?.statuses?.[root.id] ?? (hostBusy ? "busy" : "idle") }],
            ...children.map((child) => [
              child.id,
              {
                type:
                  options?.statuses?.[child.id] ??
                  (busy && !(options?.stopOnInterrupt && interrupts.includes(`/api/session/${child.id}/interrupt`))
                    ? "busy"
                    : "idle"),
              },
            ]),
          ]),
        )
      if (pathname.endsWith("/shell")) return Response.json({ data: [] })
      if (pathname === `/session/${root.id}/message`)
        return Response.json([userMessage(root.id, "Start child work"), ...tasks])
      if (options?.history && children.some((child) => pathname === `/api/session/${child.id}/message`))
        return options.history(value)
      const index = children.findIndex((child) => pathname === `/session/${child.id}/message`)
      if (index >= 0)
        return Response.json([
          userMessage(children[index]!.id, `Child prompt ${index + 1}`),
          assistantMessage(
            children[index]!.id,
            "Child response",
            20,
            5,
            0,
            undefined,
            undefined,
            "shell",
            undefined,
            !busy,
          ),
        ])
      if (pathname.endsWith("/interrupt") || pathname.endsWith("/abort")) {
        interrupts.push(pathname)
        if (pathname.endsWith("/interrupt")) return Response.json({ cancelled: [] })
        return new Response(null, { status: 204 })
      }
      return fallback(value)
    },
  })
  return { ...harness, root, children, interrupts }
}

test.each(["complete", "cancel"])("attached resume changes the effective project without changing servers: %s", async (scenario) => {
  const previous = { ...session("ses_attach_origin", "Attached origin"), directory: "D:/CLI origin" }
  const selected = { ...session("ses_attach_web", "Web in another project"), directory: "D:/Web project" }
  const fallback = agentsFetch()
  const gate = Promise.withResolvers<void>()
  const targetReads: AbortSignal[] = []
  const requests: Array<{ path: string; directory: string | null; method: string; origin: string; authenticated: boolean }> = []
  const prompts: Array<{ directory: string | null; text: string }> = []
  const harness = renderTestApp({
    root: true,
    directory: previous.directory,
    args: { sessionID: previous.id },
    headers: { authorization: "Bearer attach-fixture-only" },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const url = new URL(value.url)
      const encodedDirectory = value.headers.get("x-stodex-directory")
      const directory = url.searchParams.get("directory") ?? (encodedDirectory ? decodeURIComponent(encodedDirectory) : null)
      requests.push({ path: url.pathname, directory, method: value.method, origin: url.origin, authenticated: value.headers.get("authorization") === "Bearer attach-fixture-only" })
      if (url.pathname === "/experimental/session") return Response.json([selected, previous])
      if (url.pathname === "/session") return Response.json(directory === selected.directory ? [selected] : [previous])
      if (url.pathname === `/session/${previous.id}`) return Response.json(previous)
      if (url.pathname === `/session/${selected.id}`) {
        targetReads.push(value.signal)
        if (scenario === "cancel") await gate.promise
        value.signal.throwIfAborted()
        return Response.json(selected)
      }
      if (url.pathname === `/session/${previous.id}/message`) return Response.json([userMessage(previous.id, "ATTACHED_ORIGIN_HISTORY")])
      if (url.pathname === `/session/${selected.id}/message`) return Response.json([userMessage(selected.id, "WEB_TARGET_HISTORY")])
      if (url.pathname === `/api/session/${selected.id}/prompt`) {
        const body = await value.json() as { prompt: { text: string } }
        prompts.push({ directory, text: body.prompt.text })
        return Response.json({})
      }
      if (url.pathname === "/path") return Response.json({ home: "D:/home", state: "D:/state", config: "D:/config", worktree: directory, directory })
      if (url.pathname === "/project/current") return Response.json({ id: directory, worktree: directory, vcs: "git", time: { created: 1 } })
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("ATTACHED_ORIGIN_HISTORY"))
    for (const character of "/resume") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Webinanotherproject"))
    harness.stdin.write("\r")
    if (scenario === "cancel") {
      await waitFor(() => targetReads.length > 0)
      await waitForFrame(harness, (frame) => frame.includes("Resumingconversation"))
      harness.stdin.write("\u001b")
      await waitFor(() => targetReads[0]?.aborted === true)
      gate.resolve()
      const frame = await waitForFrame(harness, (frame) => frame.includes("ATTACHED_ORIGIN_HISTORY") && !frame.includes("Resumingconversation"))
      expect(frame).not.toContain("WEB_TARGET_HISTORY")
      expect(requests.some((request) => request.path === `/api/session/${selected.id}/runtime/open`)).toBe(false)
      expect(prompts).toEqual([])
      return
    }
    await waitForFrame(harness, (frame) => frame.includes("WEB_TARGET_HISTORY"))
    expect(requests.some((request) => request.path === "/config" && request.directory === selected.directory)).toBe(true)
    expect(requests.some((request) => request.path === "/config/providers" && request.directory === selected.directory)).toBe(true)
    expect(requests.some((request) => request.path === `/api/session/${selected.id}/runtime/open` && request.directory === selected.directory)).toBe(true)
    expect(requests.every((request) => request.origin === "http://stodex.test")).toBe(true)
    expect(requests.every((request) => request.authenticated)).toBe(true)
    harness.stdin.write("Continue the Web project")
    await Bun.sleep(80)
    harness.stdin.write("\r")
    await waitFor(() => prompts.length === 1)
    expect(prompts).toEqual([{ directory: selected.directory, text: "Continue the Web project" }])
  } finally {
    gate.resolve()
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15000)

test("idle host replacement preserves the draft and admits the next prompt once", async () => {
  const current = session("ses_idle_draft", "Preserve idle draft")
  const fallback = agentsFetch()
  const prompts: unknown[] = []
  const requests: string[] = []
  let source: ReadableStreamDefaultController<Uint8Array> | undefined
  const respond = async (value: Request, destination: boolean) => {
    const pathname = new URL(value.url).pathname
    if (destination) requests.push(pathname)
    if (pathname === "/global/event") return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        if (!destination) source = controller
        controller.enqueue(new TextEncoder().encode('data: {"payload":{"type":"server.connected","properties":{}}}\n\n'))
        value.signal.addEventListener("abort", () => { try { controller.close() } catch {} }, { once: true })
      },
    }))
    if (pathname === "/session") return Response.json([current])
    if (pathname === `/session/${current.id}`) return Response.json(current)
    if (pathname === `/session/${current.id}/message`) return Response.json([userMessage(current.id, "IDLE_RESTORE_HISTORY")])
    if (pathname.endsWith("/prompt")) {
      prompts.push(await value.json())
      return new Response(null, { status: 204 })
    }
    return fallback(value)
  }
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => respond(request, true) })
  const harness = renderTestApp({
    root: true, args: { sessionID: current.id }, events: null,
    host: { connect: async () => ({ url: server.url.origin, headers: {} }), release: async () => {} },
    fetch: async (request, init) => respond(request instanceof Request ? request : new Request(request, init), false),
  })
  try {
    await waitForFrame(harness, frame => frame.includes("IDLE_RESTORE_HISTORY"))
    harness.stdin.write("DRAFT_AFTER_IDLE")
    await waitForFrame(harness, frame => frame.includes("DRAFT_AFTER_IDLE"))
    source!.error(new Error("Local host exited"))
    await waitFor(() => requests.includes(`/api/session/${current.id}/runtime/open`) && requests.includes("/global/event"))
    await Bun.sleep(100)
    expect(frontScreen(harness)).toContain("DRAFT_AFTER_IDLE")
    expect(prompts).toEqual([])
    harness.stdin.write("\r")
    await waitFor(() => prompts.length === 1)
    expect(prompts[0]).toMatchObject({ prompt: { text: "DRAFT_AFTER_IDLE" }, delivery: "steer" })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    await server.stop(true)
  }
}, 15000)

test.each(["replaced", "same", "unavailable", "left"] as const)("idle host disconnect restores only the current session: %s", async scenario => {
  const current = session("ses_idle_disconnect", "Idle disconnect")
  const fallback = agentsFetch()
  const attached = Promise.withResolvers<void>()
  const connection = Promise.withResolvers<{ url: string; headers: Record<string, string> }>()
  const navigations: Parameters<NonNullable<TuiInput["navigateSession"]>>[] = []
  const prompts: string[] = []
  let source: ReadableStreamDefaultController<Uint8Array> | undefined
  const harness = renderTestApp({
    args: { sessionID: current.id, fromAgentView: true, agentViewReturn: "shell", prompt: undefined },
    trackState: true, trackActions: true, events: null,
    host: {
      connect: async (id, directory) => {
        expect(id).toBe(current.id)
        expect(directory).toBe(current.directory)
        attached.resolve()
        return connection.promise
      },
      release: async () => {},
    },
    navigateSession: async (...args) => { navigations.push(args) },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/global/event") return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          source = controller
          controller.enqueue(new TextEncoder().encode('data: {"payload":{"type":"server.connected","properties":{}}}\n\n'))
        },
      }))
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}`) return Response.json(current)
      if (pathname.endsWith("/prompt")) prompts.push(pathname)
      return fallback(value)
    },
  })
  try {
    await waitFor(() => !!source && harness.appState()?.loading === false)
    source!.error(new Error("Local host exited"))
    await attached.promise
    if (scenario === "left") harness.appActions()!.newSession()
    if (scenario === "unavailable") connection.reject(new Error("Existing host still owns the session"))
    else connection.resolve({ url: scenario === "same" ? "http://stodex.test" : "http://127.0.0.1:60001", headers: {} })
    if (scenario === "replaced") {
      await waitFor(() => navigations.length > 0)
      expect(navigations).toHaveLength(1)
      expect(navigations[0]!.slice(0, 4)).toEqual([current.id, current.directory, true, undefined])
      expect(navigations[0]![5]).toBe("shell")
      expect(navigations[0]![6]?.id).toBe(current.id)
    } else {
      await Bun.sleep(100)
      expect(navigations).toEqual([])
    }
    expect(prompts).toEqual([])
  } finally {
    connection.resolve({ url: "http://stodex.test", headers: {} })
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15000)

function renderTestApp(options?: {
  directory?: string
  headers?: TuiInput["headers"]
  root?: boolean
  args?: TuiInput["args"]
  onExit?: () => void
  configDirectory?: string
  fetch?: typeof fetch
  trackPermissionMode?: boolean
  trackState?: boolean
  trackActions?: boolean
  events?: TuiInput["events"] | null
  columns?: number
  rows?: number
  keybindings?: boolean
  version?: string
  onSnapshot?: TuiInput["onSnapshot"]
  host?: TuiInput["host"]
  navigateSession?: TuiInput["navigateSession"]
  saveSyntaxHighlightingDisabled?: TuiInput["saveSyntaxHighlightingDisabled"]
  onFrame?: (event: FrameEvent) => void
  onNotifications?: (notifications: ReturnType<typeof useNotifications>) => void
}) {
  const stdout = Object.assign(new PassThrough(), {
    columns: options?.columns ?? 100,
    rows: options?.rows ?? 30,
    isTTY: true,
  })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  let permissionMode: PermissionMode = options?.args?.auto ? "auto" : "default"
  let appState: AppState | undefined
  let appActions: ReturnType<typeof useAppActions> | undefined
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const input: TuiInput = {
    directory: options?.directory,
    headers: options?.headers,
    url: "http://stodex.test",
    args: options?.args ?? {},
    configDirectory: options?.configDirectory,
    version: options?.version,
    onSnapshot: options?.onSnapshot,
    host: options?.host,
    navigateSession: options?.navigateSession,
    saveSyntaxHighlightingDisabled: options?.saveSyntaxHighlightingDisabled,
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    fetch:
      options?.fetch ??
      ((request) => {
        if (new URL(request instanceof Request ? request.url : request.toString()).pathname === "/find/file") {
          return Promise.resolve(Response.json(["src/app.tsx", "src/state.tsx"]))
        }
        return new Promise<Response>(() => {})
      }),
    events: options?.events === null ? undefined : (options?.events ?? { subscribe: async () => () => {} }),
  }
  const app = options?.root ? (
    <TuiRoot
      input={input}
      onExit={options?.onExit ?? (() => {})}
      keybindings={{
        load: loadBindings,
        subscribe: subscribeToChanges,
        initWatcher: () => {},
        setDirectory: () => {},
        dispose: () => {},
      }}
    />
  ) : (
    <ClaudeAppStateProvider>
      <AppStateProvider input={input}>
        {options?.trackPermissionMode ? <PermissionModeProbe onChange={(mode) => (permissionMode = mode)} /> : null}
        {options?.trackState ? <AppStateProbe onChange={(state) => (appState = state)} /> : null}
        {options?.trackActions ? <AppActionsProbe onChange={(actions) => (appActions = actions)} /> : null}
        {options?.onNotifications ? <NotificationsProbe onChange={options.onNotifications} /> : null}
        <TuiApp input={input} onExit={options?.onExit ?? (() => {})} />
      </AppStateProvider>
    </ClaudeAppStateProvider>
  )
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      {options?.keybindings !== false ? (
        <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={subscribeToChanges}>
          {app}
        </KeybindingSetup>
      ) : (
        app
      )}
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      exitOnCtrlC: false,
      onFrame: options?.onFrame,
    },
  )
  return {
    chunks,
    stdin,
    stdout,
    instance,
    permissionMode: () => permissionMode,
    appState: () => appState,
    appActions: () => appActions,
  }
}

const loadBindings = () => ({
  bindings: parseBindings([
    ...DEFAULT_BINDINGS.filter((block) => block.context === "EffortPanel" || block.context === "Task"),
    {
      context: "Global",
      bindings: {
        "ctrl+o": "app:toggleTranscript",
        "ctrl+r": "history:search",
        "ctrl+t": "app:toggleTodos",
      },
    },
    {
      context: "ThemePicker",
      bindings: {
        "ctrl+t": "theme:toggleSyntaxHighlighting",
      },
    },
    {
      context: "Scroll",
      bindings: {
        pageup: "scroll:pageUp",
        pagedown: "scroll:pageDown",
        wheelup: "scroll:lineUp",
        wheeldown: "scroll:lineDown",
        "ctrl+home": "scroll:top",
        "ctrl+end": "scroll:bottom",
      },
    },
    {
      context: "Select",
      bindings: {
        up: "select:previous",
        down: "select:next",
        j: "select:next",
        k: "select:previous",
        "ctrl+n": "select:next",
        "ctrl+p": "select:previous",
        enter: "select:accept",
        escape: "select:cancel",
      },
    },
    {
      context: "Settings",
      bindings: {
        escape: "confirm:no",
        up: "select:previous",
        down: "select:next",
        k: "select:previous",
        j: "select:next",
        "ctrl+p": "select:previous",
        "ctrl+n": "select:next",
        space: "select:accept",
        enter: "settings:close",
        "/": "settings:search",
        r: "settings:retry",
      },
    },
    {
      context: "Tabs",
      bindings: {
        tab: "tabs:next",
        "shift+tab": "tabs:previous",
        right: "tabs:next",
        left: "tabs:previous",
      },
    },
    {
      context: "Confirmation",
      bindings: {
        up: "confirm:previous",
        down: "confirm:next",
        y: "confirm:yes",
        n: "confirm:no",
        enter: "confirm:yes",
        escape: "confirm:no",
      },
    },
    {
      context: "Chat",
      bindings: {
        "shift+up": "chat:messageActions",
      },
    },
    {
      context: "Help",
      bindings: {
        escape: "help:dismiss",
      },
    },
    {
      context: "MessageActions",
      bindings: {
        up: "messageActions:prev",
        down: "messageActions:next",
        k: "messageActions:prev",
        j: "messageActions:next",
        "meta+up": "messageActions:top",
        "meta+down": "messageActions:bottom",
        "shift+up": "messageActions:prevUser",
        "shift+down": "messageActions:nextUser",
        escape: "messageActions:escape",
        "ctrl+c": "messageActions:ctrlc",
        enter: "messageActions:enter",
        c: "messageActions:c",
        p: "messageActions:p",
      },
    },
    {
      context: "MessageSelector",
      bindings: {
        up: "messageSelector:up",
        down: "messageSelector:down",
        k: "messageSelector:up",
        j: "messageSelector:down",
        "ctrl+p": "messageSelector:up",
        "ctrl+n": "messageSelector:down",
        "ctrl+up": "messageSelector:top",
        "shift+up": "messageSelector:top",
        "meta+up": "messageSelector:top",
        "shift+k": "messageSelector:top",
        "ctrl+down": "messageSelector:bottom",
        "shift+down": "messageSelector:bottom",
        "meta+down": "messageSelector:bottom",
        "shift+j": "messageSelector:bottom",
        enter: "messageSelector:select",
      },
    },
  ]),
  warnings: [],
})

const subscribeToChanges = () => () => {}

function PermissionModeProbe({ onChange }: { onChange: (mode: PermissionMode) => void }) {
  const permissionMode = useAppState((state) => state.permissionMode)
  onChange(permissionMode)
  return null
}

function AppStateProbe({ onChange }: { onChange: (state: AppState) => void }) {
  const state = useAppState((current) => current)
  onChange(state)
  return null
}

function AppActionsProbe({ onChange }: { onChange: (actions: ReturnType<typeof useAppActions>) => void }) {
  onChange(useAppActions())
  return null
}

function NotificationsProbe({ onChange }: { onChange: (notifications: ReturnType<typeof useNotifications>) => void }) {
  onChange(useNotifications())
  return null
}

function text(chunks: string[]) {
  return stripAnsi(chunks.join("")).replace(/\s/g, "")
}

async function clickFrameText(
  harness: ReturnType<typeof renderTestApp>,
  marker: string | readonly string[],
  handled = true,
) {
  const instance = instances.get(harness.stdout as unknown as NodeJS.WriteStream)
  const markers = typeof marker === "string" ? [marker] : marker
  let lines: string[] = []
  for (let waited = 0; waited < 4000; waited += 20) {
    lines = frontScreen(harness).split("\n")
    const row = lines.findIndex((line) => markers.some((value) => line.includes(value)))
    if (row >= 0) {
      const visible = markers.find((value) => lines[row]!.includes(value))!
      expect(instance?.dispatchClick(lines[row]!.indexOf(visible), row)).toBe(handled)
      return
    }
    await Bun.sleep(20)
  }
  throw new Error(`Clickable text not found: ${markers.join(", ")}\n${lines.join("\n")}`)
}

function frontScreen(harness: ReturnType<typeof renderTestApp>) {
  if (!instances.has(harness.stdout as unknown as NodeJS.WriteStream)) {
    throw new Error(`Renderer exited before the expected frame:\n${stripAnsi(harness.chunks.join(""))}`)
  }
  const screen = (
    instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
      frontFrame: Frame
    }
  ).frontFrame.screen
  return Array.from({ length: screen.height }, (_, row) =>
    Array.from({ length: screen.width }, (_, column) => cellAt(screen, column, row)?.char ?? " ").join(""),
  ).join("\n")
}

function spinnerSeconds(frame: string) {
  const value = frame.match(/\((\d+)s(?:·[^)]*)?\)/)?.[1]
  if (!value) throw new Error(`Spinner elapsed time not found in frame: ${frame}`)
  return Number(value)
}

async function currentFrame(harness: ReturnType<typeof renderTestApp>) {
  return (await currentScreen(harness)).replace(/\s/g, "")
}

async function currentScreen(harness: ReturnType<typeof renderTestApp>) {
  await Bun.sleep(10)
  // Read the rendered cells: unchanged frames need not emit bytes, and terminal
  // patches are not complete frames that can be compared after stripping ANSI.
  return frontScreen(harness)
}

async function waitForFrame(
  harness: ReturnType<typeof renderTestApp>,
  check: (frame: string) => boolean,
  timeoutMs = 4000,
) {
  let lastFrame = ""
  for (let waited = 0; waited < timeoutMs; waited += 100) {
    lastFrame = await currentFrame(harness)
    if (check(lastFrame)) {
      // stdout can emit during Ink's commit before passive input handlers finish mounting.
      await Bun.sleep(10)
      return lastFrame
    }
    await Bun.sleep(100)
  }
  throw new Error(`Timed out after ${timeoutMs}ms\nLast frame:\n${lastFrame}`)
}

function session(id: string, title: string, parentID?: string, metadata?: Record<string, unknown>, agentName?: string) {
  return {
    id,
    slug: id,
    projectID: "project",
    directory: "D:\\techCode",
    parentID,
    title,
    agent: agentName,
    metadata,
    version: "1",
    time: { created: 1, updated: 1 },
  }
}

function assistantMessage(
  sessionID: string,
  content: string,
  input: number,
  output: number,
  cacheRead: number,
  toolOutput?: string,
  idSuffix?: string,
  tool = "shell",
  toolInput?: Record<string, unknown>,
  finalized = true,
) {
  const messageID = `msg-${sessionID}${idSuffix ? `-${idSuffix}` : ""}`
  return {
    info: {
      id: messageID,
      sessionID,
      role: "assistant",
      parentID: `user-${sessionID}`,
      providerID: "test",
      modelID: "model",
      mode: "general",
      agent: "general",
      path: { cwd: "D:\\techCode", root: "D:\\techCode" },
      cost: 0,
      tokens: { input, output, reasoning: 0, cache: { read: cacheRead, write: 0 } },
      time: finalized ? { created: Date.now(), completed: Date.now() + 1 } : { created: Date.now() },
      finish: finalized ? (toolOutput ? "tool-calls" : "stop") : undefined,
    },
    parts: [
      {
        id: `part-${messageID}`,
        sessionID,
        messageID,
        type: "text",
        text: content,
      },
      ...(toolOutput
        ? [
            {
              id: `tool-${messageID}`,
              sessionID,
              messageID,
              type: "tool",
              callID: `call-${messageID}`,
              tool,
              state: {
                status: "completed",
                input: toolInput ?? (tool === "grep" ? { pattern: "难度标注错误" } : { command: "verify" }),
                output: toolOutput,
                title: "Verify child work",
                metadata: {},
                time: { start: Date.now(), end: Date.now() },
              },
            },
          ]
        : []),
    ],
  }
}

function userMessage(sessionID: string, content: string, suffix = "") {
  const messageID = `user-${sessionID}${suffix ? `-${suffix}` : ""}`
  return {
    info: {
      id: messageID,
      sessionID,
      role: "user",
      agent: "general",
      model: { providerID: "test", modelID: "model" },
      time: { created: Date.now() - 1 },
    },
    parts: [
      {
        id: `prompt-${sessionID}${suffix ? `-${suffix}` : ""}`,
        sessionID,
        messageID,
        type: "text",
        text: content,
      },
    ],
  }
}

function permissionAsked(id: string, sessionID: string, pattern: string): GlobalEvent {
  return {
    directory: "D:\\techCode",
    payload: {
      type: "permission.asked",
      properties: {
        id,
        sessionID,
        permission: "bash",
        patterns: [pattern],
        metadata: {},
        always: [],
      },
    },
  }
}

function agent(name: string, mode: "subagent" | "primary" | "all", native: boolean, description?: string) {
  return {
    name,
    description,
    mode,
    native,
    permission: [],
    options: {},
  }
}

function agentsFetch(updates: unknown[] = []) {
  return async (request: RequestInfo | URL, init?: RequestInit) => {
    const value = request instanceof Request ? request : new Request(request, init)
    const url = new URL(value.url)
    if (url.pathname === "/config/providers") {
      return Response.json({
        providers: [
          {
            id: "test",
            name: "Test provider",
            source: "custom",
            env: [],
            options: {},
            models: {
              model: {
                id: "model",
                providerID: "test",
                name: "DeepSeek V4 Flash (New)",
                limit: { context: 128_000, output: 8_192 },
              },
            },
          },
        ],
        default: {},
      })
    }
    if (url.pathname === "/agent") {
      return Response.json([
        agent("main", "primary", true, "legacy main"),
        agent("build", "primary", true, "legacy build"),
        agent("general", "all", true, "General-purpose agent"),
        agent("compaction", "primary", true, "Compaction agent"),
        agent("title", "primary", true, "Title agent"),
        agent("summary", "primary", true, "Summary agent"),
        agent("explore", "subagent", true, "Explore agent"),
        agent("plan", "all", true, "Planning agent"),
        agent("intake", "subagent", true, "Static Workflow intake agent"),
        agent("architect", "subagent", true, "Static Workflow architect agent"),
        agent("scheduler", "subagent", true, "Static Workflow scheduler agent"),
        agent("worker", "subagent", true, "Static Workflow worker agent"),
        agent("reviewer", "subagent", true, "Static Workflow reviewer agent"),
      ])
    }
    if (url.pathname === "/config" && value.method === "PATCH") {
      updates.push(await value.json())
      return Response.json({})
    }
    if (url.pathname === "/path") {
      return Response.json({
        home: "C:\\Users\\PC",
        state: "C:\\Users\\PC\\.local\\state\\stodex",
        config: "C:\\Users\\PC\\.config\\stodex",
        worktree: "D:\\techCode",
        directory: "D:\\techCode",
      })
    }
    if (url.pathname === "/project/current") {
      return Response.json({ id: "project", worktree: "D:\\techCode", vcs: "git", time: { created: 1 } })
    }
    if (url.pathname === "/global/config" || url.pathname === "/config") {
      return Response.json({ autoMemoryEnabled: true, autoDreamEnabled: true })
    }
    if (url.pathname === "/session/status") return Response.json({})
    if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Response.json({ data: [] })
    if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Response.json(null)
    return Response.json([])
  }
}

test("compact progress follows Claude phases, system colors and streamed counters", async () => {
  const colorLevel = chalk.level
  chalk.level = 3
  const current = session("compact-progress", "Compact progress")
  const fallback = agentsFetch()
  const pending = Promise.withResolvers<Response>()
  let emit: (event: GlobalEvent) => void = () => {}
  let requests = 0
  let busy = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") return Response.json(busy ? { [current.id]: { type: "busy" } } : {})
      if (pathname === `/session/${current.id}/message`)
        return Response.json([userMessage(current.id, "Preserve progress context")])
      if (pathname === `/api/session/${current.id}/compact`) {
        requests++
        return pending.promise
      }
      return fallback(value)
    },
  })
  const hook = (hookEvent: "PreCompact" | "PostCompact" | "SessionStart") =>
    emit({
      directory: "D:\\techCode",
      payload: {
        id: `compact-hook-${hookEvent}`,
        type: "session.next.hook.started",
        properties: { timestamp: Date.now(), sessionID: current.id, hookID: hookEvent, hookName: hookEvent, hookEvent },
      },
    })
  const progressLine = () =>
    frontScreen(harness)
      .split("\n")
      .find((line) => /^\s*[▰▱]+\s+\d+%\s*$/.test(line))
  try {
    await waitForFrame(harness, (frame) => frame.includes("Preserveprogresscontext"))
    for (const character of "/compact") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Compactingconversation"))
    expect(requests).toBe(1)
    await waitFor(() => progressLine()?.trimEnd().endsWith("0%") === true)
    busy = true
    hook("PreCompact")
    await waitForFrame(harness, (frame) => frame.includes("RunningPreCompacthooks"))
    expect(progressLine()).toBeUndefined()
    const ink = instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
      frontFrame: Frame
      stylePool: StylePool
    }
    const row = frontScreen(harness)
      .split("\n")
      .findIndex((line) => line.includes("Running PreCompact"))
    expect(row).toBeGreaterThanOrEqual(0)
    expect(
      Array.from({ length: ink.frontFrame.screen.width }, (_, x) => {
        const cell = cellAt(ink.frontFrame.screen, x, row)
        return cell
          ? ink.stylePool
              .get(cell.styleId)
              .map((style) => style.code)
              .join(" ")
          : ""
      }).join(" "),
    ).toContain(`38;2;${getTheme("dark").claudeBlue_FOR_SYSTEM_SPINNER.slice(4, -1).replaceAll(",", ";")}`)
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "compact-start",
        type: "session.next.compaction.started",
        properties: { timestamp: Date.now(), sessionID: current.id, messageID: "compact-message", reason: "manual" },
      },
    })
    await waitForFrame(harness, (frame) => frame.includes("Compactingconversation"))
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "compact-first-delta",
        type: "session.next.compaction.delta",
        properties: { timestamp: Date.now(), sessionID: current.id, messageID: "compact-message", text: "0123456789" },
      },
    })
    await waitFor(() => harness.appState()?.compactionProgress?.[current.id]?.responding === true)
    const phase = harness.appState()?.compactionProgress?.[current.id]
    const before = harness.appState()
    for (let index = 0; index < 39; index++)
      emit({
        directory: "D:\\techCode",
        payload: {
          id: `compact-delta-${index}`,
          type: "session.next.compaction.delta",
          properties: {
            timestamp: Date.now(),
            sessionID: current.id,
            messageID: "compact-message",
            text: "0123456789",
          },
        },
      })
    expect(harness.appState()).toBe(before)
    expect(harness.appState()?.compactionProgress?.[current.id]).toBe(phase)
    expect(harness.appState()?.compactionProgress?.[current.id]?.responseLengthRef.current).toBe(400)
    await waitFor(() => progressLine()?.trimEnd().endsWith("8%") === true)
    expect(progressLine()).toMatch(/[▰▱]+\s+8%\s*$/)
    expect(frontScreen(harness)).not.toContain("100 tokens")
    emit({
      payload: {
        type: "session.next.compaction.delta",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          messageID: "compact-message",
          text: "x".repeat(1520),
        },
      },
    } as GlobalEvent)
    await waitFor(() => progressLine()?.trimEnd().endsWith("33%") === true)
    hook("SessionStart")
    await waitForFrame(harness, (frame) => frame.includes("RunningSessionStarthooks"))
    harness.stdout.columns = 24
    harness.stdout.emit("resize")
    await waitFor(() => frontScreen(harness).includes("Running SessionS…"))
    expect(progressLine()?.trimEnd()).toMatch(/[▰▱]+\s+33%$/)
    expect(
      frontScreen(harness)
        .split("\n")
        .filter((line) => line.includes("Running SessionS…")),
    ).toHaveLength(1)
    harness.stdout.columns = 100
    harness.stdout.emit("resize")
    emit({
      directory: "D:\\techCode",
      payload: {
        id: "compact-end",
        type: "session.next.compaction.ended",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          messageID: "compact-message",
          reason: "manual",
          text: "Complete summary",
          recent: "",
        },
      },
    })
    expect(harness.appState()?.compactionProgress?.[current.id]?.responseLengthRef.current).toBe(1920)
    hook("PostCompact")
    await waitForFrame(harness, (frame) => frame.includes("RunningPostCompacthooks"))
    expect(progressLine()?.trimEnd()).toMatch(/[▰▱]+\s+33%$/)
    busy = false
    pending.resolve(new Response(null, { status: 204 }))
    emit({
      directory: "D:\\techCode",
      payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } } },
    })
    await waitForFrame(
      harness,
      (frame) => !frame.includes("RunningPostCompacthooks") && !frame.includes("Compactingconversation"),
    )
    expect(harness.appState()?.compactionProgress?.[current.id]).toBeUndefined()
    expect(harness.appState()?.error).toBeUndefined()
    expect(progressLine()).toBeUndefined()
  } finally {
    pending.resolve(new Response(null, { status: 204 }))
    harness.instance.unmount()
    harness.instance.cleanup()
    chalk.level = colorLevel
  }
}, 20_000)

test("compact progress clears on failure and cancellation without leaking across sessions", async () => {
  const current = session("compact-cleanup", "Compact cleanup")
  const fallback = agentsFetch()
  const replies: ReturnType<typeof Promise.withResolvers<Response>>[] = []
  let interrupted = 0
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === `/session/${current.id}/message`)
        return Response.json([userMessage(current.id, "Preserve cleanup context")])
      if (pathname === `/api/session/${current.id}/compact`) {
        const reply = Promise.withResolvers<Response>()
        replies.push(reply)
        return reply.promise
      }
      if (pathname === `/api/session/${current.id}/interrupt`) {
        interrupted++
        replies.at(-1)?.reject(new Error("Interrupted"))
        return new Response(null, { status: 204 })
      }
      return fallback(value)
    },
  })
  const start = async () => {
    for (const character of "/compact") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Compactingconversation"))
    await waitFor(() => /^\s*▱+ 0%\s*$/m.test(frontScreen(harness)))
  }
  try {
    await waitForFrame(harness, (frame) => frame.includes("Preservecleanupcontext"))
    await start()
    replies[0]!.reject(new Error("Summary unavailable"))
    await waitForFrame(
      harness,
      (frame) => frame.includes("Summaryunavailable") && !frame.includes("Compactingconversation"),
    )
    expect(harness.appState()?.compactionProgress?.[current.id]).toBeUndefined()
    expect(frontScreen(harness)).not.toMatch(/^\s*▱+ 0%\s*$/m)
    await start()
    harness.stdin.write("\u001b")
    await waitFor(() => interrupted === 1)
    await waitForFrame(
      harness,
      (frame) => !frame.includes("Compactingconversation") && !frame.includes("Compactionfailed"),
    )
    expect(harness.appState()?.compactionProgress?.[current.id]).toBeUndefined()
    expect(frontScreen(harness)).not.toMatch(/^\s*▱+ 0%\s*$/m)
    await start()
    for (const character of "/clear") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => harness.appState()?.sessionID === undefined)
    await waitForFrame(harness, (frame) => !frame.includes("Compactingconversation"))
    expect(frontScreen(harness)).not.toMatch(/^\s*▱+ 0%\s*$/m)
    replies[2]!.reject(new Error("Previous session failed"))
    await waitFor(() => !harness.appState()?.compactionProgress?.[current.id])
    expect(harness.appState()?.error).toBeUndefined()
  } finally {
    replies.forEach((reply) => reply.resolve(new Response(null, { status: 204 })))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

test.each(
  ["before-started", "streaming"].flatMap((phase) =>
    ["ended", "failed", "cancelled"].map((terminal) => ({ phase, terminal })),
  ),
)(
  "manual compact survives idle SSE during $phase and closes on $terminal with HTTP pending",
  async ({ phase, terminal }) => {
    const current = session("compact-idle", "Compact idle")
    const fallback = agentsFetch()
    const response = Promise.withResolvers<Response>()
    let emit: (event: GlobalEvent) => void = () => {}
    let requestID: string | undefined
    let interrupted = false
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const url = new URL(value.url)
        if (url.pathname === "/session") return Response.json([current])
        if (url.pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (url.pathname === "/session/status") return Response.json({})
        if (url.pathname === `/api/session/${current.id}/message`)
          return Response.json({
            data: [{ id: "compact-idle-user", type: "user", text: "Keep this conversation", time: { created: 1 } }],
            cursor: {},
          })
        if (url.pathname === `/api/session/${current.id}/compact`) {
          requestID = url.searchParams.get("requestID") ?? undefined
          return response.promise
        }
        if (url.pathname === `/api/session/${current.id}/interrupt`) {
          interrupted = true
          return new Response(null, { status: 204 })
        }
        return fallback(value)
      },
    })
    const properties = () => ({
      sessionID: current.id,
      requestID,
      messageID: "compact-idle-attempt",
      reason: "manual" as const,
      timestamp: Date.now(),
    })
    const idle = () =>
      emit({ payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } } } })
    try {
      await waitFor(
        () => harness.appState()?.loading === false && harness.appState()?.messages[current.id]?.length === 1,
      )
      for (const character of "/compact") harness.stdin.write(character)
      harness.stdin.write("\r")
      await waitFor(() => requestID !== undefined)
      await waitForFrame(harness, (frame) => frame.includes("Compactingconversation"))
      if (phase === "streaming") {
        emit({ payload: { type: "session.next.compaction.started", properties: properties() } })
        emit({
          payload: { type: "session.next.compaction.delta", properties: { ...properties(), text: "x".repeat(400) } },
        })
        await waitFor(() => /[▰▱]+\s+8%/.test(frontScreen(harness)))
      }
      const progress = harness.appState()?.compactionProgress?.[current.id]
      idle()
      expect(harness.appState()?.compactionProgress?.[current.id]).toBe(progress)
      await Bun.sleep(150)
      expect(frontScreen(harness)).toContain("Compacting conversation")
      expect(frontScreen(harness)).toMatch(phase === "streaming" ? /[▰▱]+\s+8%/ : /▱+\s+0%/)
      if (phase === "before-started")
        emit({ payload: { type: "session.next.compaction.started", properties: properties() } })
      if (terminal === "ended") {
        emit({
          payload: {
            type: "session.next.compaction.ended",
            properties: { ...properties(), text: "Saved summary", recent: "" },
          },
        })
        emit({
          payload: {
            type: "session.next.hook.started",
            properties: {
              sessionID: current.id,
              timestamp: Date.now(),
              hookID: "compact-post-hook",
              hookName: "PostCompact",
              hookEvent: "PostCompact",
            },
          },
        })
        await waitForFrame(harness, (frame) => frame.includes("RunningPostCompacthooks"))
      }
      if (terminal === "failed")
        emit({
          payload: { type: "session.next.compaction.failed", properties: { ...properties(), error: "Summary failed" } },
        })
      if (terminal === "cancelled") {
        harness.stdin.write("\u001b")
        await waitFor(() => interrupted)
      }
      idle()
      await waitFor(() => harness.appState()?.compactionProgress?.[current.id] === undefined)
      await waitForFrame(
        harness,
        (frame) => !frame.includes("Compactingconversation") && !frame.includes("RunningPostCompacthooks"),
      )
      if (terminal === "ended") {
        expect(harness.appState()?.compactionCompletion?.[current.id]?.messageID).toBe(properties().messageID)
        await waitForFrame(harness, (frame) => !/[▰▱]+\d+%/.test(frame))
      }
      expect(frontScreen(harness)).not.toMatch(/[▰▱]+\s+\d+%/)
      expect(harness.appState()?.error).toBe(terminal === "failed" ? "Compaction failed: Summary failed" : undefined)
    } finally {
      response.resolve(new Response(null, { status: 204 }))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test("older compact Ended and idle cannot finish a newer pending request", async () => {
  const current = session("compact-idle-overlap", "Compact idle overlap")
  const fallback = agentsFetch()
  const responses = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
  const requestIDs: string[] = []
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const url = new URL(value.url)
      if (url.pathname === "/session") return Response.json([current])
      if (url.pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === `/api/session/${current.id}/message`)
        return Response.json({
          data: [
            { id: "compact-idle-overlap-user", type: "user", text: "Keep this conversation", time: { created: 1 } },
          ],
          cursor: {},
        })
      if (url.pathname === `/api/session/${current.id}/compact`) {
        requestIDs.push(url.searchParams.get("requestID")!)
        return responses[requestIDs.length - 1]!.promise
      }
      return fallback(value)
    },
  })
  const properties = (index: number) => ({
    sessionID: current.id,
    requestID: requestIDs[index],
    messageID: `compact-idle-${index}`,
    reason: "manual" as const,
    timestamp: Date.now(),
  })
  const idle = () =>
    emit({ payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } } } })
  try {
    await waitFor(() => harness.appState()?.loading === false && harness.appState()?.messages[current.id]?.length === 1)
    for (const index of [0, 1]) {
      for (const character of "/compact") harness.stdin.write(character)
      harness.stdin.write("\r")
      await waitFor(() => requestIDs.length === index + 1)
      if (index === 0) emit({ payload: { type: "session.next.compaction.started", properties: properties(0) } })
    }
    emit({
      payload: {
        type: "session.next.compaction.ended",
        properties: { ...properties(0), text: "First summary", recent: "" },
      },
    })
    idle()
    expect(harness.appState()?.compactionProgress?.[current.id]).toBeDefined()
    emit({ payload: { type: "session.next.compaction.started", properties: properties(1) } })
    emit({
      payload: { type: "session.next.compaction.delta", properties: { ...properties(1), text: "x".repeat(400) } },
    })
    await waitFor(() => /[▰▱]+\s+8%/.test(frontScreen(harness)))
    const progress = harness.appState()?.compactionProgress?.[current.id]
    emit({
      payload: {
        type: "session.next.compaction.ended",
        properties: { ...properties(0), text: "First summary", recent: "" },
      },
    })
    idle()
    responses[0]!.resolve(new Response(null, { status: 204 }))
    await Bun.sleep(150)
    expect(harness.appState()?.compactionProgress?.[current.id]).toBe(progress)
    expect(frontScreen(harness)).toMatch(/[▰▱]+\s+8%/)
    emit({
      payload: {
        type: "session.next.compaction.ended",
        properties: { ...properties(1), text: "Second summary", recent: "" },
      },
    })
    idle()
    await waitFor(() => harness.appState()?.compactionProgress?.[current.id] === undefined)
    await waitForFrame(harness, (frame) => !frame.includes("Compactingconversation"))
    expect(harness.appState()?.error).toBeUndefined()
  } finally {
    responses.forEach((response) => response.resolve(new Response(null, { status: 204 })))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("compact in a paused Agent view targets that child and preserves its model across reconnect", async () => {
  const response = Promise.withResolvers<Response>()
  const requests: string[] = []
  const compacts: Request[] = []
  const childModel = { providerID: "test", id: "child-model", variant: "high" }
  let emit: (event: GlobalEvent) => void = () => {}
  let reconnect: (() => void) | undefined
  const harness = renderChildAgentApp(1, true, false, {
    stopOnInterrupt: true,
    requests,
    childModel,
    compact: (request) => {
      compacts.push(request)
      return response.promise
    },
    events: {
      subscribe: async (handler, onReconnect) => {
        emit = handler
        reconnect = onReconnect
        return () => {}
      },
    },
  })
  const child = harness.children[0]!
  try {
    await waitForFrame(harness, (frame) => frame.includes("CHILD_FOOTER_1"))
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    await clickFrameText(harness, "explore  CHILD_FOOTER_1")
    await waitForFrame(harness, (frame) => frame.includes("Message@explore") && frame.includes("Childprompt1"))
    harness.stdin.write("\u001b")
    await waitFor(() => harness.appState()?.inactiveSessions?.[child.id] === true)
    await waitForFrame(harness, (frame) => frame.includes("Viewing@explore") && !frame.includes("esctointerrupt"))
    requests.length = 0
    for (const character of "/compact") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitFor(() => compacts.length === 1)
    expect(new URL(compacts[0]!.url).pathname).toBe(`/api/session/${child.id}/compact`)
    expect(requests.filter((request) => request.endsWith("/model"))).toEqual([])
    expect(harness.appState()?.sessions.find((session) => session.id === child.id)?.model).toEqual(childModel)
    expect(harness.appState()?.sessionID).toBe(harness.root.id)
    expect(harness.appState()?.compactionProgress?.[harness.root.id]).toBeUndefined()
    await waitForFrame(harness, (frame) => frame.includes("Compactingconversation"))
    reconnect?.()
    await waitFor(() => harness.appState()?.inactiveSessions?.[child.id] === true)
    expect(harness.appState()?.compactionProgress?.[child.id]).toBeDefined()
    expect(frontScreen(harness)).toContain("Compacting conversation")
    const properties = {
      sessionID: child.id,
      requestID: new URL(compacts[0]!.url).searchParams.get("requestID")!,
      messageID: "compact-viewed-child",
      reason: "manual" as const,
      timestamp: Date.now(),
    }
    emit({ payload: { type: "session.next.compaction.started", properties } })
    emit({ payload: { type: "session.next.compaction.delta", properties: { ...properties, text: "x".repeat(400) } } })
    await waitFor(() => /[▰▱]+\s+8%/.test(frontScreen(harness)))
    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Startchildwork") && !frame.includes("Message@explore"))
    expect(frontScreen(harness)).not.toContain("Compacting conversation")
    expect(harness.appState()?.compactionProgress?.[harness.root.id]).toBeUndefined()
    emit({
      payload: {
        type: "session.next.compaction.ended",
        properties: { ...properties, text: "Child summary saved", recent: "" },
      },
    })
    emit({ payload: { type: "session.status", properties: { sessionID: child.id, status: { type: "idle" } } } })
    await waitFor(() => harness.appState()?.compactionProgress?.[child.id] === undefined)
    expect(harness.appState()?.compactionCompletion?.[child.id]?.messageID).toBe(properties.messageID)
    expect(harness.appState()?.compactionCompletion?.[harness.root.id]).toBeUndefined()
    expect(frontScreen(harness)).not.toMatch(/[▰▱]+\s+\d+%/)
    expect(harness.appState()?.sessions.find((session) => session.id === child.id)?.model).toEqual(childModel)
    expect(compacts).toHaveLength(1)
    expect(harness.appState()?.error).toBeUndefined()
  } finally {
    response.resolve(new Response(null, { status: 204 }))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test.each(["fast", "streamed"])(
  "compact completion %s stays visible without holding input or busy state",
  async (mode) => {
    const harness = renderCompactCompletionApp()
    try {
      await harness.start()
      const properties = harness.properties(0)
      harness.emit({ payload: { type: "session.next.compaction.started", properties } })
      if (mode === "streamed") {
        harness.emit({
          payload: { type: "session.next.compaction.delta", properties: { ...properties, text: "x".repeat(400) } },
        })
        await waitFor(() => /[▰▱]+\s+8%/.test(frontScreen(harness)))
      }
      harness.emit({
        payload: {
          type: "session.next.compaction.ended",
          properties: { ...properties, text: "Saved summary", recent: "" },
        },
      })
      harness.emit({
        payload: { type: "session.status", properties: { sessionID: harness.current.id, status: { type: "idle" } } },
      })
      harness.responses[0]!.resolve(new Response(null, { status: 204 }))
      await waitFor(
        () =>
          harness.appState()?.compactionCompletion?.[harness.current.id] !== undefined &&
          !harness.appState()?.compactionProgress?.[harness.current.id],
      )
      const completion = harness.appState()!.compactionCompletion![harness.current.id]!
      expect(completion.messageID).toBe(properties.messageID)
      expect(completion.responseLengthRef.current).toBe(mode === "streamed" ? 400 : 0)
      expect(harness.appState()?.status[harness.current.id]?.type).toBe("idle")
      expect(harness.appState()?.liveActivity[harness.current.id]).toBeUndefined()
      await waitForFrame(harness, (frame) => /[▰▱]+\d+%/.test(frame))
      expect(frontScreen(harness)).not.toMatch(/[▰▱]+\s+100%/)
      for (const character of "DRAFT_DURING_COMPLETION") harness.stdin.write(character)
      await waitForFrame(harness, (frame) => frame.includes("DRAFT_DURING_COMPLETION"))
      expect(frontScreen(harness)).not.toContain("esc to interrupt")
      await waitForFrame(harness, (frame) => /[▰▱]+100%/.test(frame))
      await waitForFrame(harness, (frame) => !/[▰▱]+\d+%/.test(frame))
      expect(harness.appState()?.compactionCompletion?.[harness.current.id]).toBe(completion)
      expect(harness.requests).toHaveLength(1)
    } finally {
      harness.cleanupCompact()
    }
  },
  15_000,
)

test.each(["failed", "cancelled"])(
  "compact %s never creates a successful completion animation",
  async (terminal) => {
    const harness = renderCompactCompletionApp()
    try {
      await harness.start()
      const properties = harness.properties(0)
      harness.emit({ payload: { type: "session.next.compaction.started", properties } })
      harness.emit({
        payload: { type: "session.next.compaction.delta", properties: { ...properties, text: "x".repeat(400) } },
      })
      await waitFor(() => /[▰▱]+\s+8%/.test(frontScreen(harness)))
      if (terminal === "failed") {
        harness.emit({
          payload: {
            type: "session.next.compaction.failed",
            properties: { ...properties, error: "Expected summary failure" },
          },
        })
        harness.responses[0]!.resolve(Response.json({ message: "Expected HTTP failure" }, { status: 500 }))
      }
      if (terminal === "cancelled") harness.stdin.write("\u001b")
      await waitFor(() => harness.appState()?.compactionProgress?.[harness.current.id] === undefined)
      expect(harness.appState()?.compactionCompletion?.[harness.current.id]).toBeUndefined()
      await waitForFrame(harness, (frame) => !/[▰▱]+\d+%/.test(frame))
      expect(frontScreen(harness)).not.toMatch(/[▰▱]+\s+100%/)
      harness.emit({
        payload: {
          type: "session.next.compaction.ended",
          properties: { ...properties, text: "Late summary", recent: "" },
        },
      })
      await Bun.sleep(100)
      expect(harness.appState()?.compactionCompletion?.[harness.current.id]).toBeUndefined()
    } finally {
      harness.cleanupCompact()
    }
  },
  15_000,
)

test("compact completion belongs to its attempt and never replays after new work", async () => {
  const harness = renderCompactCompletionApp()
  try {
    await harness.start()
    harness.emit({ payload: { type: "session.next.compaction.started", properties: harness.properties(0) } })
    await harness.start()
    harness.emit({
      payload: {
        type: "session.next.compaction.ended",
        properties: { ...harness.properties(0), text: "Old summary", recent: "" },
      },
    })
    await Bun.sleep(100)
    expect(harness.appState()?.compactionCompletion?.[harness.current.id]).toBeUndefined()
    harness.emit({ payload: { type: "session.next.compaction.started", properties: harness.properties(1) } })
    harness.emit({
      payload: {
        type: "session.next.compaction.delta",
        properties: { ...harness.properties(1), text: "x".repeat(400) },
      },
    })
    await waitFor(() => /[▰▱]+\s+8%/.test(frontScreen(harness)))
    const ended = {
      payload: {
        type: "session.next.compaction.ended" as const,
        properties: { ...harness.properties(1), text: "Current summary", recent: "" },
      },
    }
    harness.emit(ended)
    await waitFor(
      () =>
        harness.appState()?.compactionCompletion?.[harness.current.id]?.messageID === harness.properties(1).messageID,
    )
    const completion = harness.appState()!.compactionCompletion![harness.current.id]!
    harness.emit(ended)
    await Bun.sleep(100)
    expect(harness.appState()?.compactionCompletion?.[harness.current.id]).toBe(completion)
    await harness.start()
    expect(harness.appState()?.compactionCompletion?.[harness.current.id]).toBeUndefined()
    const next = harness.appState()?.compactionProgress?.[harness.current.id]
    expect(next?.messageID).toBeUndefined()
    expect(next?.responseLengthRef.current).toBe(0)
    expect(next?.responding).toBe(false)
    await waitForFrame(harness, (frame) => /▱+0%/.test(frame))
    await Bun.sleep(200)
    expect(harness.appState()?.compactionProgress?.[harness.current.id]).toBe(next)
    expect(next?.responseLengthRef.current).toBe(0)
    expect(frontScreen(harness)).toMatch(/▱+\s+0%/)
    harness.emit(ended)
    harness.emit({ payload: { type: "session.next.compaction.started", properties: harness.properties(1) } })
    await Bun.sleep(100)
    expect(harness.appState()?.compactionCompletion?.[harness.current.id]).toBeUndefined()
    harness.emit({ payload: { type: "session.next.compaction.started", properties: harness.properties(2) } })
    harness.emit({
      payload: {
        type: "session.next.compaction.ended",
        properties: { ...harness.properties(2), text: "Newest summary", recent: "" },
      },
    })
    await waitFor(
      () =>
        harness.appState()?.compactionCompletion?.[harness.current.id]?.messageID === harness.properties(2).messageID,
    )
    harness.emit({
      payload: {
        type: "session.next.step.started",
        properties: {
          sessionID: harness.current.id,
          assistantMessageID: "completion-next-step",
          timestamp: Date.now(),
          agent: "general",
          model: { providerID: "test", id: "model" },
        },
      },
    })
    await waitFor(() => harness.appState()?.compactionCompletion?.[harness.current.id] === undefined)
    expect(harness.appState()?.liveActivity[harness.current.id]?.assistantMessageID).toBe("completion-next-step")
    const automatic = {
      ...harness.properties(2),
      messageID: "completion-next-auto",
      requestID: undefined,
      reason: "auto" as const,
    }
    harness.emit({ payload: { type: "session.next.compaction.started", properties: automatic } })
    harness.emit({
      payload: {
        type: "session.next.compaction.ended",
        properties: { ...automatic, text: "Next automatic summary", recent: "" },
      },
    })
    await waitFor(
      () => harness.appState()?.compactionCompletion?.[harness.current.id]?.messageID === automatic.messageID,
    )
    expect(harness.appState()?.compactionCompletion?.[harness.current.id]?.messageID).toBe(automatic.messageID)
    expect(harness.requests).toHaveLength(3)
  } finally {
    harness.cleanupCompact()
  }
}, 15_000)

test("restored compact history and replayed events do not manufacture completion animation", async () => {
  const harness = renderCompactCompletionApp([
    {
      id: "historical-compact",
      type: "compaction",
      summary: "Historical summary",
      recent: "",
      reason: "manual",
      time: { created: 2 },
    },
  ])
  try {
    await waitFor(
      () =>
        harness.appState()?.loading === false &&
        harness
          .appState()
          ?.messages[harness.current.id]?.some((message) => message.info.id === "historical-compact") === true,
    )
    const properties = {
      sessionID: harness.current.id,
      messageID: "historical-compact",
      reason: "manual" as const,
      timestamp: 2,
    }
    harness.emit({ payload: { type: "session.next.compaction.started", properties } })
    harness.emit({
      payload: {
        type: "session.next.compaction.ended",
        properties: { ...properties, text: "Historical summary", recent: "" },
      },
    })
    await Bun.sleep(150)
    expect(harness.appState()?.compactionCompletion?.[harness.current.id]).toBeUndefined()
    expect(harness.appState()?.compactionProgress?.[harness.current.id]).toBeUndefined()
    expect(frontScreen(harness)).not.toMatch(/[▰▱]+\s+\d+%/)
    expect(harness.requests).toHaveLength(0)
  } finally {
    harness.cleanupCompact()
  }
}, 15_000)

function renderCompactCompletionApp(
  history: unknown[] = [],
  interrupt?: (request: Request) => Promise<Response>,
  initialUser = true,
) {
  const current = session("compact-completion", "Compact completion")
  const fallback = agentsFetch()
  const requests: Request[] = []
  const responses: ReturnType<typeof Promise.withResolvers<Response>>[] = []
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    trackActions: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const url = new URL(value.url)
      if (url.pathname === "/session") return Response.json([current])
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === `/session/${current.id}`) return Response.json(current)
      if (url.pathname === `/api/session/${current.id}/message`)
        return Response.json({
          data: [
            ...(initialUser
              ? [{ id: "completion-user", type: "user", text: "Keep this conversation", time: { created: 1 } }]
              : []),
            ...history,
          ],
          cursor: {},
        })
      if (url.pathname === `/api/session/${current.id}/compact`) {
        requests.push(value)
        const response = Promise.withResolvers<Response>()
        responses.push(response)
        return response.promise
      }
      if (url.pathname === `/api/session/${current.id}/interrupt` || url.pathname === `/session/${current.id}/abort`)
        return interrupt ? interrupt(value) : new Response(null, { status: 204 })
      return fallback(value)
    },
  })
  return {
    ...harness,
    current,
    requests,
    responses,
    emit: (event: GlobalEvent) => emit(event),
    properties: (index: number) => ({
      sessionID: current.id,
      messageID: `completion-${index}`,
      reason: "manual" as const,
      timestamp: Date.now(),
      requestID: new URL(requests[index]!.url).searchParams.get("requestID")!,
    }),
    start: async () => {
      await waitFor(
        () => harness.appState()?.loading === false && Boolean(harness.appState()?.messages[current.id]?.length),
      )
      const count = requests.length
      for (const character of "/compact") harness.stdin.write(character)
      harness.stdin.write("\r")
      await waitFor(() => requests.length === count + 1)
    },
    cleanupCompact: () => {
      responses.forEach((response) => response.resolve(new Response(null, { status: 204 })))
      harness.instance.unmount()
      harness.instance.cleanup()
    },
  }
}

test("compact retry displays its real countdown without resetting progress and clears on resumed output", async () => {
  const harness = renderCompactCompletionApp()
  try {
    await harness.start()
    const properties = harness.properties(0)
    harness.emit({ payload: { type: "session.next.compaction.started", properties } })
    harness.emit({
      payload: { type: "session.next.compaction.delta", properties: { ...properties, text: "x".repeat(400) } },
    })
    await waitFor(() => /[▰▱]+\s+8%/.test(frontScreen(harness)))
    const reference = harness.appState()!.compactionProgress![harness.current.id]!.responseLengthRef
    const retry = () =>
      harness.emit({
        payload: {
          type: "session.next.retried",
          properties: {
            sessionID: harness.current.id,
            compactionMessageID: properties.messageID,
            timestamp: Date.now(),
            attempt: 2,
            maxRetries: 3,
            delayMs: 2_000,
            error: { message: "overloaded", isRetryable: true },
          },
        },
      })
    retry()
    await waitForFrame(harness, (frame) => frame.includes("Retryingin2seconds") && frame.includes("attempt2/3"))
    await waitForFrame(harness, (frame) => frame.includes("Retryingin1second"))
    await waitForFrame(harness, (frame) => frame.includes("Retrying…(attempt2/3)"))
    expect(frontScreen(harness)).not.toContain("Retrying in 0")
    expect(harness.appState()?.compactionProgress?.[harness.current.id]?.responseLengthRef).toBe(reference)
    expect(frontScreen(harness)).toMatch(/[▰▱]+\s+8%/)
    expect(harness.appState()?.liveActivity[harness.current.id]?.retry).toBeUndefined()
    harness.emit({
      payload: { type: "session.next.compaction.delta", properties: { ...properties, text: "y".repeat(400) } },
    })
    await waitForFrame(harness, (frame) => frame.includes("Compactingconversation") && !frame.includes("Retrying"))
    await waitFor(() => /[▰▱]+\s+15%/.test(frontScreen(harness)))
    expect(harness.appState()?.compactionProgress?.[harness.current.id]?.retry).toBeUndefined()
    retry()
    await waitForFrame(harness, (frame) => frame.includes("Retrying"))
    harness.emit({
      payload: {
        type: "session.next.compaction.ended",
        properties: { ...properties, text: "Summary saved", recent: "" },
      },
    })
    retry()
    await waitForFrame(harness, (frame) => frame.includes("Conversationcompacted") && !frame.includes("Retrying"))
    expect(harness.appState()?.compactionProgress?.[harness.current.id]?.retry).toBeUndefined()
    expect(harness.appState()?.compactionCompletion?.[harness.current.id]?.responseLengthRef).toBe(reference)
  } finally {
    harness.cleanupCompact()
  }
})

test("compact retry belongs only to the current attempt and session", async () => {
  const harness = renderCompactCompletionApp()
  const retry = (messageID: string, sessionID = harness.current.id) =>
    harness.emit({
      payload: {
        type: "session.next.retried",
        properties: {
          sessionID,
          compactionMessageID: messageID,
          timestamp: Date.now(),
          attempt: 1,
          maxRetries: 2,
          delayMs: 60_000,
          error: { message: "overloaded", isRetryable: true },
        },
      },
    })
  try {
    await harness.start()
    const first = harness.properties(0)
    harness.emit({ payload: { type: "session.next.compaction.started", properties: first } })
    retry(first.messageID)
    await waitForFrame(harness, (frame) => frame.includes("Retrying"))
    await harness.start()
    retry(first.messageID)
    expect(harness.appState()?.compactionProgress?.[harness.current.id]?.retry).toBeUndefined()
    const second = harness.properties(1)
    harness.emit({ payload: { type: "session.next.compaction.started", properties: second } })
    retry(first.messageID)
    retry(second.messageID, "different-session")
    expect(harness.appState()?.compactionProgress?.[harness.current.id]?.retry).toBeUndefined()
    expect(harness.appState()?.liveActivity["different-session"]).toBeUndefined()
    retry(second.messageID)
    await waitForFrame(harness, (frame) => frame.includes("Retrying"))
    harness.emit({
      payload: { type: "session.next.compaction.ended", properties: { ...first, text: "Old summary", recent: "" } },
    })
    expect(harness.appState()?.compactionProgress?.[harness.current.id]?.retry).toBeDefined()
    harness.emit({
      payload: { type: "session.next.compaction.failed", properties: { ...second, error: "overload exhausted" } },
    })
    retry(second.messageID)
    await waitForFrame(harness, (frame) => !frame.includes("Retrying") && frame.includes("overloadexhausted"))
    expect(harness.appState()?.compactionProgress?.[harness.current.id]).toBeUndefined()
  } finally {
    harness.cleanupCompact()
  }
})

test.each(["success", "failed"] as const)(
  "Esc during compact retry reports only confirmed %s cancellation",
  async (outcome) => {
    const reply = Promise.withResolvers<Response>()
    const calls: string[] = []
    let canStop = false
    const harness = renderCompactCompletionApp([], async (request) => {
      calls.push(new URL(request.url).pathname)
      if (canStop) return new Response(null, { status: 204 })
      return new URL(request.url).pathname.endsWith("/interrupt") ? reply.promise : Response.json(false)
    })
    try {
      await harness.start()
      const properties = harness.properties(0)
      harness.emit({ payload: { type: "session.next.compaction.started", properties } })
      const retry = () =>
        harness.emit({
          payload: {
            type: "session.next.retried",
            properties: {
              sessionID: harness.current.id,
              compactionMessageID: properties.messageID,
              timestamp: Date.now(),
              attempt: 1,
              maxRetries: 2,
              delayMs: 60_000,
              error: { message: "overloaded", isRetryable: true },
            },
          },
        })
      retry()
      await waitForFrame(harness, (frame) => frame.includes("Retrying"))
      harness.stdin.write("\u001b")
      await waitFor(() => calls.length === 1)
      harness.stdin.write("\u001b")
      await Bun.sleep(50)
      expect(calls).toHaveLength(1)
      expect(frontScreen(harness)).not.toContain("Interrupted")
      reply.resolve(new Response(null, { status: outcome === "success" ? 204 : 500 }))
      if (outcome === "success") {
        await waitForFrame(harness, (frame) => frame.includes("Interrupted") && !frame.includes("Retrying"))
        expect(frontScreen(harness).match(/Interrupted/g)).toHaveLength(1)
        expect(harness.appState()?.compactionProgress?.[harness.current.id]).toBeUndefined()
        expect(harness.appState()?.compactionCompletion?.[harness.current.id]).toBeUndefined()
        retry()
        expect(harness.appState()?.compactionProgress?.[harness.current.id]).toBeUndefined()
      } else {
        await waitForFrame(harness, (frame) => frame.includes("Failedtointerrupt") && frame.includes("Retrying"))
        expect(frontScreen(harness)).not.toContain("Interrupted")
        retry()
        expect(harness.appState()?.compactionProgress?.[harness.current.id]?.retry).toBeDefined()
        canStop = true
        harness.stdin.write("\u001b")
        await waitForFrame(harness, (frame) => frame.includes("Interrupted") && !frame.includes("Retrying"))
        expect(frontScreen(harness).match(/Interrupted/g)).toHaveLength(1)
      }
    } finally {
      reply.resolve(new Response(null, { status: 204 }))
      harness.cleanupCompact()
    }
  },
)

test.each(["first", "updated"].flatMap((retry) => ["failed", "success"].map((outcome) => ({ retry, outcome }))))(
  "compact $retry retry arriving during $outcome cancellation keeps the confirmed state",
  async ({ retry, outcome }) => {
    const reply = Promise.withResolvers<Response>()
    let calls = 0
    const harness = renderCompactCompletionApp([], async (request) => {
      calls++
      return new URL(request.url).pathname.endsWith("/interrupt") ? reply.promise : Response.json(false)
    })
    try {
      await harness.start()
      const properties = harness.properties(0)
      harness.emit({ payload: { type: "session.next.compaction.started", properties } })
      if (retry === "updated") {
        harness.emit({
          payload: {
            type: "session.next.retried",
            properties: {
              sessionID: harness.current.id,
              compactionMessageID: properties.messageID,
              timestamp: Date.now(),
              attempt: 1,
              maxRetries: 3,
              delayMs: 10_000,
              error: { message: "First overload", isRetryable: true },
            },
          },
        })
        await waitForFrame(harness, (frame) => frame.includes("Retrying") && frame.includes("attempt1/3"))
      }
      harness.stdin.write("\u001b")
      await waitFor(() => calls === 1)
      const arriving = {
        sessionID: harness.current.id,
        compactionMessageID: properties.messageID,
        timestamp: Date.now(),
        attempt: retry === "first" ? 1 : 2,
        maxRetries: 3,
        delayMs: 60_000,
        error: { message: "Overload during cancellation", isRetryable: true },
      }
      harness.emit({ payload: { type: "session.next.retried", properties: arriving } })
      reply.resolve(new Response(null, { status: outcome === "success" ? 204 : 500 }))
      if (outcome === "failed") {
        await waitForFrame(harness, (frame) => frame.includes("Failedtointerrupt"))
        expect(harness.appState()?.compactionProgress?.[harness.current.id]?.retry).toEqual({
          attempt: arriving.attempt,
          maxRetries: arriving.maxRetries,
          delayMs: arriving.delayMs,
          startedAt: arriving.timestamp,
          error: arriving.error.message,
        })
        await waitForFrame(
          harness,
          (frame) => frame.includes(`attempt${arriving.attempt}/3`) && /Retryingin(?:5\d|60)seconds/.test(frame),
        )
        expect(frontScreen(harness)).not.toContain("Interrupted")
      } else {
        await waitForFrame(harness, (frame) => frame.includes("Interrupted") && !frame.includes("Retrying"))
        expect(harness.appState()?.compactionProgress?.[harness.current.id]).toBeUndefined()
        harness.emit({ payload: { type: "session.next.retried", properties: { ...arriving, attempt: 3 } } })
        harness.emit({
          payload: {
            type: "session.next.title.updated",
            properties: {
              sessionID: harness.current.id,
              timestamp: Date.now(),
              previousTitle: harness.current.title,
              title: "Late retry observed",
            },
          },
        })
        await waitFor(
          () =>
            harness.appState()?.sessions.find((session) => session.id === harness.current.id)?.title ===
            "Late retry observed",
        )
        expect(harness.appState()?.compactionProgress?.[harness.current.id]).toBeUndefined()
        expect(harness.appState()?.liveActivity[harness.current.id]?.retry).toBeUndefined()
        expect(frontScreen(harness).match(/Interrupted/g)).toHaveLength(1)
      }
    } finally {
      reply.resolve(new Response(null, { status: 204 }))
      harness.cleanupCompact()
    }
  },
)

test("retry cancellation still adds feedback when historical Interrupted messages are reloaded", async () => {
  const reply = Promise.withResolvers<Response>()
  const historical = {
    type: "assistant",
    id: "historical-interrupted",
    agent: "general",
    model: { providerID: "test", id: "model" },
    content: [],
    time: { created: 2, completed: 3 },
    error: { type: "unknown", message: "Provider turn interrupted" },
  }
  const harness = renderCompactCompletionApp([historical], () => reply.promise)
  try {
    await harness.start()
    const before = harness
      .appState()!
      .messages[harness.current.id]!.find((message) => message.info.id === "historical-interrupted")!.info
    const properties = harness.properties(0)
    harness.emit({ payload: { type: "session.next.compaction.started", properties } })
    harness.emit({
      payload: {
        type: "session.next.retried",
        properties: {
          sessionID: harness.current.id,
          compactionMessageID: properties.messageID,
          timestamp: Date.now(),
          attempt: 1,
          maxRetries: 2,
          delayMs: 60_000,
          error: { message: "overloaded", isRetryable: true },
        },
      },
    })
    await waitForFrame(harness, (frame) => frame.includes("Retrying"))
    harness.stdin.write("\u001b")
    historical.time.completed = 4
    harness.emit({
      payload: {
        type: "session.next.synthetic",
        properties: {
          sessionID: harness.current.id,
          messageID: "refresh-history",
          timestamp: Date.now(),
          text: "",
          metadata: { modelVisible: false },
        },
      },
    })
    await waitFor(
      () =>
        harness
          .appState()
          ?.messages[harness.current.id]?.find((message) => message.info.id === "historical-interrupted")?.info !==
        before,
    )
    expect(
      harness.appState()!.messages[harness.current.id]!.find((message) => message.info.id === "historical-interrupted")!
        .info,
    ).not.toBe(before)
    reply.resolve(new Response(null, { status: 204 }))
    await waitForFrame(
      harness,
      (frame) => (frame.match(/Interrupted/g)?.length ?? 0) === 2 && !frame.includes("Retrying"),
    )
    expect(frontScreen(harness).match(/Interrupted/g)).toHaveLength(2)
  } finally {
    reply.resolve(new Response(null, { status: 204 }))
    harness.cleanupCompact()
  }
})

test.each(["pending refresh", "new step"] as const)(
  "confirmed provider retry cancellation preserves %s",
  async (scenario) => {
    const current = session("retry-refresh-pending", "Retry refresh pending")
    const fallback = agentsFetch()
    const refresh = Promise.withResolvers<Response>()
    const interruptReply = Promise.withResolvers<Response>()
    let stopped = false
    let calls = 0
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === "/session/status")
          return stopped ? refresh.promise : Response.json({ [current.id]: { type: "busy" } })
        if (pathname === `/api/session/${current.id}/interrupt`) {
          calls++
          stopped = true
          return scenario === "new step" && calls === 1 ? interruptReply.promise : new Response(null, { status: 204 })
        }
        return fallback(value)
      },
    })
    try {
      await waitFor(() => harness.appState()?.loading === false)
      emit({
        payload: {
          type: "session.next.retried",
          properties: {
            sessionID: current.id,
            timestamp: Date.now(),
            attempt: 1,
            maxRetries: 2,
            delayMs: 60_000,
            error: { message: "overloaded", isRetryable: true },
          },
        },
      })
      await waitForFrame(harness, (frame) => frame.includes("Retrying"))
      harness.stdin.write("\u001b")
      if (scenario === "new step") {
        await waitFor(() => calls === 1)
        emit({
          payload: {
            type: "session.next.step.started",
            properties: {
              sessionID: current.id,
              assistantMessageID: "new-turn-after-cancel",
              timestamp: Date.now(),
            },
          },
        })
        interruptReply.resolve(new Response(null, { status: 204 }))
      }
      await waitForFrame(harness, (frame) => frame.includes("Interrupted") && !frame.includes("Retrying"))
      if (scenario === "new step") {
        expect(harness.appState()?.liveActivity[current.id]?.assistantMessageID).toBe("new-turn-after-cancel")
        expect(harness.appState()?.status[current.id]?.type).toBe("busy")
        harness.stdin.write("\u001b")
        await waitFor(() => calls === 2)
        await waitFor(() => harness.appState()?.liveActivity[current.id] === undefined)
      }
      expect(harness.appState()?.liveActivity[current.id]).toBeUndefined()
      expect(harness.appState()?.status[current.id]?.type).toBe("idle")
      harness.stdin.write("\u001b")
      await Bun.sleep(100)
      expect(calls).toBe(scenario === "new step" ? 2 : 1)
      expect(frontScreen(harness).match(/Interrupted/g)).toHaveLength(1)
    } finally {
      interruptReply.resolve(new Response(null, { status: 204 }))
      refresh.resolve(Response.json({}))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test.each(["idle", "busy"] as const)("Escape cancels %s pending input and stops the spinner", async (status) => {
  let calls = 0
  const harness = renderCompactCompletionApp([], async (request) => {
    calls++
    expect(new URL(request.url).searchParams.getAll("inputIDs")).toEqual(["admitted-only"])
    return Response.json({ cancelled: ["admitted-only"] })
  })
  try {
    await waitFor(() => harness.appState()?.loading === false)
    harness.emit({
      payload: {
        type: "session.next.prompt.admitted",
        properties: {
          sessionID: harness.current.id,
          messageID: "admitted-only",
          timestamp: Date.now(),
          delivery: "queue",
        },
      },
    })
    harness.emit({
      payload: { type: "session.status", properties: { sessionID: harness.current.id, status: { type: status } } },
    })
    await waitFor(() => harness.appState()?.pendingInputs[harness.current.id]?.length === 1)
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Interrupted") && !frame.includes("esctointerrupt"))
    expect(calls).toBe(1)
    expect(harness.appState()?.pendingInputs[harness.current.id]).toBeUndefined()
    expect(harness.appState()?.liveActivity[harness.current.id]).toBeUndefined()
    harness.stdin.write("\u001b")
    await Bun.sleep(100)
    expect(calls).toBe(1)
  } finally {
    harness.cleanupCompact()
  }
})

test.each(["success", "failure"] as const)(
  "pending input cancellation %s preserves input arriving during interruption",
  async (outcome) => {
    const colorLevel = chalk.level
    chalk.level = 3
    const reply = Promise.withResolvers<Response>()
    let calls = 0
    const harness = renderCompactCompletionApp([], async (request) => {
      if (new URL(request.url).pathname.endsWith("/abort")) return Response.json(false)
      calls++
      return reply.promise
    })
    try {
      await waitFor(() => harness.appState()?.loading === false)
      harness.emit({
        payload: {
          type: "session.next.prompt.admitted",
          properties: {
            sessionID: harness.current.id,
            messageID: "old-pending",
            timestamp: Date.now(),
            delivery: "steer",
          },
        },
      })
      await waitFor(() => harness.appState()?.pendingInputs[harness.current.id]?.length === 1)
      harness.stdin.write("\u001b")
      await waitFor(() => calls === 1)
      harness.emit({
        payload: {
          type: "session.next.prompt.admitted",
          properties: {
            sessionID: harness.current.id,
            messageID: "new-pending",
            timestamp: Date.now(),
            delivery: "queue",
          },
        },
      })
      await waitFor(() => harness.appState()?.pendingInputs[harness.current.id]?.length === 2)
      reply.resolve(
        outcome === "success" ? Response.json({ cancelled: ["old-pending"] }) : new Response(null, { status: 500 }),
      )
      await waitForFrame(harness, (frame) =>
        frame.includes(outcome === "success" ? "Interrupted" : "Failedtointerrupt"),
      )
      expect(harness.appState()?.pendingInputs[harness.current.id]?.map((input) => input.id)).toEqual(
        outcome === "success" ? ["new-pending"] : ["old-pending", "new-pending"],
      )
      expect(frontScreen(harness)).toContain("esc to interrupt")
      if (outcome === "failure") {
        expect(frontScreen(harness)).not.toContain("Interrupted")
        const ink = instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
          frontFrame: Frame
          stylePool: StylePool
        }
        const lines = frontScreen(harness).split("\n")
        const row = lines.findIndex((line) => line.includes("Failed to interrupt"))
        const cell = cellAt(ink.frontFrame.screen, lines[row]!.indexOf("Failed"), row)!
        expect(
          ink.stylePool
            .get(cell.styleId)
            .map((style) => style.code)
            .join(" "),
        ).toContain(`38;2;${getTheme("dark").error.slice(4, -1).replaceAll(",", ";")}`)
      }
    } finally {
      reply.resolve(new Response(null, { status: 204 }))
      harness.cleanupCompact()
      chalk.level = colorLevel
    }
  },
)

test.each(["model", "admission"] as const)(
  "interrupt fences delayed %s requests and allows the next input",
  async (phase) => {
    const current = session("interrupt-send-boundary", "Interrupt send boundary")
    const fallback = agentsFetch()
    const pending = Promise.withResolvers<Response>()
    const stopped = Promise.withResolvers<Response>()
    const prompts: Array<{ id: string; prompt: { text: string } }> = []
    const cancellations: string[][] = []
    let switching = false
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      trackActions: true,
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const url = new URL(value.url)
        if (url.pathname === "/session") return Response.json([current])
        if (url.pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (url.pathname === "/session/status") return Response.json({})
        if (url.pathname === `/api/session/${current.id}/model`) {
          switching = true
          return phase === "model" ? pending.promise : Response.json({})
        }
        if (url.pathname === `/api/session/${current.id}/prompt`) {
          const body = await value.json()
          prompts.push(body)
          return phase === "admission" && prompts.length === 1
            ? pending.promise
            : Response.json({ data: { id: body.id } })
        }
        if (url.pathname === `/api/session/${current.id}/interrupt`) {
          cancellations.push(url.searchParams.getAll("inputIDs"))
          return stopped.promise
        }
        return fallback(value)
      },
    })
    try {
      await waitFor(() => harness.appState()?.loading === false)
      await harness.appActions()!.send("Old input")
      await waitFor(() => (phase === "model" ? switching : prompts.length === 1))
      const interrupt = harness.appActions()!.abortSession(current.id)
      await harness.appActions()!.send("New input", current.id)
      await Bun.sleep(50)
      expect(prompts).toHaveLength(phase === "model" ? 0 : 1)
      if (phase === "admission") expect(cancellations).toEqual([])
      pending.resolve(Response.json({ data: { id: prompts[0]?.id } }))
      await waitFor(() => cancellations.length === 1)
      expect(cancellations[0]).toEqual(phase === "model" ? [] : [prompts[0]!.id])
      stopped.resolve(Response.json({ cancelled: cancellations[0] }))
      expect(await interrupt).toBe(true)
      await waitFor(() => prompts.at(-1)?.prompt.text === "New input")
      expect(prompts.map((prompt) => prompt.prompt.text)).toEqual(
        phase === "model" ? ["New input"] : ["Old input", "New input"],
      )
      expect(harness.appState()?.pendingInputs[current.id]?.map((input) => input.id)).toEqual([prompts.at(-1)!.id])
    } finally {
      pending.resolve(Response.json({}))
      stopped.resolve(Response.json({ cancelled: [] }))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test("interrupt removes only confirmed inputs and preserves programmatic admissions", async () => {
  const harness = renderCompactCompletionApp([], async () => Response.json({ cancelled: ["user-pending"] }))
  try {
    await waitFor(() => harness.appState()?.loading === false)
    for (const id of ["user-pending", "programmatic-pending"])
      harness.emit({
        payload: {
          type: "session.next.prompt.admitted",
          properties: {
            sessionID: harness.current.id,
            messageID: id,
            timestamp: Date.now(),
            delivery: "queue",
          },
        },
      })
    await waitFor(() => harness.appState()?.pendingInputs[harness.current.id]?.length === 2)
    expect(await harness.appActions()!.abortSession(harness.current.id)).toBe(true)
    await waitFor(() => harness.appState()?.pendingInputs[harness.current.id]?.length === 1)
    expect(harness.appState()?.pendingInputs[harness.current.id]?.map((input) => input.id)).toEqual([
      "programmatic-pending",
    ])
  } finally {
    harness.cleanupCompact()
  }
})

test.each([
  { command: "/color invalid-color", message: 'Invalid color "invalid-color"', error: true },
  { command: "/model unavailable-model", message: "Model 'unavailable-model' is not available", error: true },
  { command: "/btw", message: "Usage: /btw", error: false },
])("local command output uses error red only for failures: $command", async ({ command, message, error }) => {
  const colorLevel = chalk.level
  chalk.level = 3
  const harness = renderCompactCompletionApp()
  try {
    await waitFor(() => harness.appState()?.loading === false)
    for (const character of command) harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes(message.replaceAll(" ", "")))
    const ink = instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
      frontFrame: Frame
      stylePool: StylePool
    }
    const lines = frontScreen(harness).split("\n")
    const row = lines.findIndex((line) => line.includes(message))
    const cell = cellAt(ink.frontFrame.screen, lines[row]!.indexOf(message), row)!
    const styles = ink.stylePool
      .get(cell.styleId)
      .map((style) => style.code)
      .join(" ")
    expect(styles.includes(`38;2;${getTheme("dark").error.slice(4, -1).replaceAll(",", ";")}`)).toBe(error)
  } finally {
    harness.cleanupCompact()
    chalk.level = colorLevel
  }
})

test.each([true, false])(
  "local interruption stays with its cancelled turn across subsequent prompts and history refresh: initialUser=%s",
  async (initialUser) => {
    const history: unknown[] = []
    const harness = renderCompactCompletionApp(history, undefined, initialUser)
    try {
      await waitFor(
        () => harness.appState()?.loading === false && Boolean(harness.appState()?.messages[harness.current.id]),
      )
      harness.emit({
        payload: {
          type: "session.next.retried",
          properties: {
            sessionID: harness.current.id,
            timestamp: Date.now(),
            attempt: 1,
            maxRetries: 2,
            delayMs: 60_000,
            error: { message: "overloaded", isRetryable: true },
          },
        },
      })
      await waitForFrame(harness, (frame) => frame.includes("Retrying"))
      harness.stdin.write("\u001b")
      await waitForFrame(harness, (frame) => frame.includes("Interrupted") && !frame.includes("Retrying"))
      for (const index of [1, 2, 3, 4, 5, 6]) {
        const timestamp = Date.now()
        history.push({
          type: "user",
          id: `following-user-${index}`,
          text: `Following prompt ${index}`,
          time: { created: timestamp },
        })
        harness.emit({
          payload: {
            type: "session.next.prompted",
            properties: {
              sessionID: harness.current.id,
              messageID: `following-user-${index}`,
              timestamp,
              prompt: { text: `Following prompt ${index}` },
              delivery: "steer",
            },
          },
        })
        harness.emit({
          payload: {
            type: "session.next.step.started",
            properties: {
              sessionID: harness.current.id,
              assistantMessageID: `following-assistant-${index}`,
              timestamp: timestamp + 1,
              agent: "general",
              model: { providerID: "test", id: "model" },
            },
          },
        })
        harness.emit({
          payload: {
            type: "session.next.text.started",
            properties: {
              sessionID: harness.current.id,
              assistantMessageID: `following-assistant-${index}`,
              textID: `following-text-${index}`,
              timestamp: timestamp + 1,
            },
          },
        })
        harness.emit({
          payload: {
            type: "session.next.text.delta",
            properties: {
              sessionID: harness.current.id,
              assistantMessageID: `following-assistant-${index}`,
              textID: `following-text-${index}`,
              timestamp: timestamp + 1,
              delta: `Following reply ${index}\n`,
            },
          },
        })
        await Bun.sleep(100)
        history.push({
          type: "assistant",
          id: `following-assistant-${index}`,
          agent: "general",
          model: { providerID: "test", id: "model" },
          content: [{ type: "text", id: `following-text-${index}`, text: `Following reply ${index}` }],
          time: { created: timestamp + 1, completed: timestamp + 2 },
        })
        harness.emit({
          payload: {
            type: "session.next.step.ended",
            properties: {
              sessionID: harness.current.id,
              assistantMessageID: `following-assistant-${index}`,
              timestamp: timestamp + 2,
              finish: "stop",
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            },
          },
        })
        harness.emit({
          payload: { type: "session.status", properties: { sessionID: harness.current.id, status: { type: "idle" } } },
        })
        await waitForFrame(harness, (frame) => frame.includes(`Followingreply${index}`))
        await waitFor(() => harness.appState()?.liveActivity[harness.current.id] === undefined)
        await Bun.sleep(100)
        const frame = frontScreen(harness)
        expect(frame.match(/Interrupted/g)?.length ?? 0).toBeLessThanOrEqual(1)
        if (index === 1) expect(frame.match(/Interrupted/g)).toHaveLength(1)
        expect(frame.indexOf("Interrupted")).toBeLessThan(frame.indexOf(`Following prompt ${index}`))
      }
    } finally {
      harness.cleanupCompact()
    }
  },
)

test.each(["0", "1"])(
  "cancelled optimistic prompt stays before completed followups: fullscreen=%s",
  async (fullscreen) => {
    const previous = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    const current = session("cancelled-optimistic-order", "Cancelled optimistic order")
    const fallback = agentsFetch()
    const history: SessionMessage[] = []
    const admissions: Array<{ id: string; prompt: { text: string } }> = []
    let emit: (event: GlobalEvent) => void = () => {}
    let busy = false
    let reads = 0
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      trackActions: true,
      rows: 60,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}`) return Response.json(current)
        if (pathname === "/session/status") return Response.json(busy ? { [current.id]: { type: "busy" } } : {})
        if (pathname === `/api/session/${current.id}/message`) {
          reads++
          return Response.json({ data: history, cursor: {} })
        }
        if (pathname === `/api/session/${current.id}/prompt`) {
          admissions.push(await value.json())
          busy = true
          return new Response(null, { status: 204 })
        }
        if (pathname === `/api/session/${current.id}/interrupt`) {
          busy = false
          return Response.json({ cancelled: new URL(value.url).searchParams.getAll("inputIDs") })
        }
        return fallback(value)
      },
    })
    try {
      await waitFor(() => harness.appState()?.loading === false)
      await harness.appActions()!.send("CANCELLED_BEFORE_PROMOTION")
      await waitFor(() => admissions.length === 1)
      await waitForFrame(harness, (frame) => frame.includes("CANCELLED_BEFORE_PROMOTION"))
      harness.stdin.write("\u001b")
      await waitForFrame(harness, (frame) => frame.includes("Interrupted"))
      expect(history).toHaveLength(0)
      const cancelledID = admissions[0]!.id
      for (const index of [1, 2, 3]) {
        await harness.appActions()!.send(`FOLLOWUP_PROMPT_${index}`)
        await waitFor(() => admissions.length === index + 1)
        const admission = admissions[index]!
        const timestamp = Date.now()
        history.push({ type: "user", id: admission.id, text: admission.prompt.text, time: { created: timestamp } })
        emit({
          payload: {
            type: "session.next.prompted",
            properties: {
              sessionID: current.id,
              messageID: admission.id,
              timestamp,
              prompt: { text: admission.prompt.text },
              delivery: "steer",
            },
          },
        })
        emit({
          payload: {
            type: "session.next.step.started",
            properties: {
              sessionID: current.id,
              assistantMessageID: `followup-assistant-${index}`,
              timestamp: timestamp + 1,
              agent: "general",
              model: { providerID: "test", id: "model" },
            },
          },
        })
        emit({
          payload: {
            type: "session.next.text.started",
            properties: {
              sessionID: current.id,
              assistantMessageID: `followup-assistant-${index}`,
              textID: `followup-text-${index}`,
              timestamp: timestamp + 1,
            },
          },
        })
        emit({
          payload: {
            type: "session.next.text.delta",
            properties: {
              sessionID: current.id,
              assistantMessageID: `followup-assistant-${index}`,
              textID: `followup-text-${index}`,
              timestamp: timestamp + 1,
              delta: `FOLLOWUP_REPLY_${index}\n`,
            },
          },
        })
        await waitForFrame(harness, (frame) => frame.includes(`FOLLOWUP_PROMPT_${index}`))
        const streaming = frontScreen(harness)
        expect(streaming).toContain("Interrupted")
        expect(streaming.indexOf("Interrupted")).toBeLessThan(streaming.indexOf(`FOLLOWUP_PROMPT_${index}`))
        const beforeRefresh = reads
        history.push({
          type: "assistant",
          id: `followup-assistant-${index}`,
          agent: "general",
          model: { providerID: "test", id: "model" },
          content: [{ type: "text", id: `followup-text-${index}`, text: `FOLLOWUP_REPLY_${index}` }],
          time: { created: timestamp + 1, completed: timestamp + 2 },
        })
        busy = false
        emit({
          payload: {
            type: "session.next.step.ended",
            properties: {
              sessionID: current.id,
              assistantMessageID: `followup-assistant-${index}`,
              timestamp: timestamp + 2,
              finish: "stop",
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            },
          },
        })
        emit({ payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } } } })
        await waitFor(() => reads > beforeRefresh && harness.appState()?.liveActivity[current.id] === undefined)
        await waitForFrame(harness, (frame) => frame.includes(`FOLLOWUP_REPLY_${index}`))
        const completed = frontScreen(harness)
        expect(completed.match(/Interrupted/g)).toHaveLength(1)
        expect(completed).toContain("CANCELLED_BEFORE_PROMOTION")
        expect(completed).toContain("FOLLOWUP_PROMPT_1")
        expect(completed.indexOf("CANCELLED_BEFORE_PROMOTION")).toBeLessThan(completed.indexOf("Interrupted"))
        expect(completed.indexOf("Interrupted")).toBeLessThan(completed.indexOf("FOLLOWUP_PROMPT_1"))
        expect(harness.appState()?.messages[current.id]?.map((bundle) => bundle.info.id)).toEqual([
          cancelledID,
          ...history.map((message) => message.id),
        ])
        expect(history.some((message) => message.id === cancelledID)).toBe(false)
      }
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previous
    }
  },
)

test.each(["same-turn", "next-user", "later-step"] as const)(
  "late durable interruption matches only its local feedback: %s",
  async (scenario) => {
    const history: unknown[] = []
    const reply = Promise.withResolvers<Response>()
    let interrupts = 0
    const harness = renderCompactCompletionApp(history, async () => {
      interrupts++
      return reply.promise
    })
    try {
      await waitFor(
        () =>
          harness.appState()?.loading === false && Boolean(harness.appState()?.messages[harness.current.id]?.length),
      )
      harness.emit({
        payload: { type: "session.status", properties: { sessionID: harness.current.id, status: { type: "busy" } } },
      })
      harness.emit({
        payload: {
          type: "session.next.retried",
          properties: {
            sessionID: harness.current.id,
            timestamp: Date.now(),
            attempt: 1,
            maxRetries: 2,
            delayMs: 60_000,
            error: { message: "overloaded", isRetryable: true },
          },
        },
      })
      await waitForFrame(harness, (frame) => frame.includes("Retrying"))
      harness.stdin.write("\u001b")
      await waitFor(() => interrupts === 1)
      const created = Date.now()
      if (scenario === "next-user") {
        history.push({ type: "user", id: "next-user", text: "A different turn", time: { created } })
        harness.emit({
          payload: {
            type: "session.next.synthetic",
            properties: {
              sessionID: harness.current.id,
              messageID: "reload-next-user",
              timestamp: created,
              text: "",
              metadata: { modelVisible: false },
            },
          },
        })
        await waitFor(() =>
          Boolean(harness.appState()?.messages[harness.current.id]?.some((message) => message.info.id === "next-user")),
        )
      }
      reply.resolve(new Response(null, { status: 204 }))
      await waitForFrame(harness, (frame) => frame.includes("Interrupted") && !frame.includes("Retrying"))
      expect(frontScreen(harness).match(/Interrupted/g)).toHaveLength(1)
      await Bun.sleep(20)
      const timestamp = scenario === "later-step" ? Date.now() : created
      history.push({
        type: "assistant",
        id: "late-interrupted",
        agent: "general",
        model: { providerID: "test", id: "model" },
        content: [],
        time: { created: timestamp, completed: Date.now() },
        error: { type: "unknown", message: "Provider turn interrupted" },
      })
      // The server created this assistant before cancellation, but its SSE and
      // durable projection can reach the TUI after the interrupt HTTP response.
      harness.emit({
        payload: {
          type: "session.next.step.started",
          properties: {
            sessionID: harness.current.id,
            assistantMessageID: "late-interrupted",
            timestamp,
          },
        },
      })
      harness.emit({
        payload: {
          type: "session.next.step.failed",
          properties: {
            sessionID: harness.current.id,
            assistantMessageID: "late-interrupted",
            timestamp: Date.now(),
            error: { type: "unknown", message: "Provider turn interrupted" },
          },
        },
      })
      harness.emit({
        payload: { type: "session.status", properties: { sessionID: harness.current.id, status: { type: "idle" } } },
      })
      await waitFor(
        () =>
          harness
            .appState()
            ?.messages[
              harness.current.id
            ]?.some((message) => message.info.id === "late-interrupted" && message.info.role === "assistant" && Boolean(message.info.error)) ===
          true,
      )
      const count = scenario === "same-turn" ? 1 : 2
      await waitForFrame(harness, (frame) => (frame.match(/Interrupted/g)?.length ?? 0) === count)
      expect(frontScreen(harness).match(/Interrupted/g)).toHaveLength(count)
      expect(
        harness.appState()?.messages[harness.current.id]?.filter((message) => message.info.id === "late-interrupted"),
      ).toHaveLength(1)
    } finally {
      reply.resolve(new Response(null, { status: 204 }))
      harness.cleanupCompact()
    }
  },
)

test.each(["delta", "ended", "unrelated"] as const)(
  "compact recovery clears only its cancellation failure: %s",
  async (recovery) => {
    const harness = renderCompactCompletionApp([], async (request) =>
      new URL(request.url).pathname.endsWith("/interrupt") ? new Response(null, { status: 500 }) : Response.json(false),
    )
    try {
      await harness.start()
      const properties = harness.properties(0)
      harness.emit({ payload: { type: "session.next.compaction.started", properties } })
      harness.emit({
        payload: {
          type: "session.next.retried",
          properties: {
            sessionID: harness.current.id,
            compactionMessageID: properties.messageID,
            timestamp: Date.now(),
            attempt: 1,
            maxRetries: 2,
            delayMs: 60_000,
            error: { message: "overloaded", isRetryable: true },
          },
        },
      })
      await waitForFrame(harness, (frame) => frame.includes("Retrying"))
      harness.stdin.write("\u001b")
      await waitForFrame(harness, (frame) => frame.includes("Failedtointerrupt"))
      if (recovery === "unrelated") {
        harness.emit({
          payload: {
            type: "permission.asked",
            properties: {
              id: "unrelated-permission",
              sessionID: harness.current.id,
              permission: "read",
              patterns: ["a"],
              always: [],
              metadata: {},
            },
          },
        })
        // A separate action owns this error; finishing compaction must not clear it.
        await harness.appActions()!.abortSession("different-session")
        expect(harness.appState()?.error).toContain("Failed to interrupt")
      }
      if (recovery === "delta")
        harness.emit({
          payload: { type: "session.next.compaction.delta", properties: { ...properties, text: "Recovered summary" } },
        })
      else
        harness.emit({
          payload: {
            type: "session.next.compaction.ended",
            properties: { ...properties, text: "Recovered summary", recent: "" },
          },
        })
      if (recovery === "unrelated") expect(harness.appState()?.error).toContain("Failed to interrupt")
      else await waitFor(() => harness.appState()?.error === undefined)
      expect(frontScreen(harness)).not.toContain("Interrupted")
    } finally {
      harness.cleanupCompact()
    }
  },
)

test.each(
  ["manual", "automatic"].flatMap((mode) =>
    ["completed", "new compact", "new error"].map((replacement) => ({ mode, replacement })),
  ),
)(
  "late cancellation failure preserves $replacement after the original $mode compact completes",
  async ({ mode, replacement }) => {
    const reply = Promise.withResolvers<Response>()
    let calls = 0
    const harness = renderCompactCompletionApp([], async (request) => {
      calls++
      return new URL(request.url).pathname.endsWith("/interrupt") ? reply.promise : Response.json(false)
    })
    try {
      if (mode === "manual") await harness.start()
      else
        await waitFor(
          () =>
            harness.appState()?.loading === false && Boolean(harness.appState()?.messages[harness.current.id]?.length),
        )
      const first =
        mode === "manual"
          ? harness.properties(0)
          : {
              sessionID: harness.current.id,
              messageID: "automatic-cancel-summary",
              reason: "auto" as const,
              timestamp: Date.now(),
            }
      harness.emit({ payload: { type: "session.next.compaction.started", properties: first } })
      const cancellation = harness.appActions()!.abortSession(harness.current.id)
      await waitFor(() => calls === 1)
      harness.emit({
        payload: {
          type: "session.next.compaction.ended",
          properties: { ...first, text: "Summary saved before cancellation failed", recent: "" },
        },
      })
      await waitFor(() =>
        Boolean(
          harness.appState()?.messages[harness.current.id]?.some((message) => message.info.id === first.messageID),
        ),
      )
      if (replacement === "new compact") {
        if (mode === "manual") await harness.start()
        const second =
          mode === "manual"
            ? harness.properties(1)
            : {
                sessionID: harness.current.id,
                messageID: "next-automatic-cancel-summary",
                reason: "auto" as const,
                timestamp: Date.now(),
              }
        harness.emit({ payload: { type: "session.next.compaction.started", properties: second } })
        harness.emit({
          payload: {
            type: "session.next.retried",
            properties: {
              sessionID: harness.current.id,
              compactionMessageID: second.messageID,
              timestamp: Date.now(),
              attempt: 1,
              maxRetries: 3,
              delayMs: 60_000,
              error: { message: "Second compact overload", isRetryable: true },
            },
          },
        })
        await waitForFrame(harness, (frame) => frame.includes("Retrying"))
      }
      if (replacement === "new error") {
        harness.emit({
          payload: {
            type: "session.error",
            properties: {
              sessionID: harness.current.id,
              error: { name: "UnknownError", data: { message: "NEW_PROVIDER_FAILURE" } },
            },
          },
        })
        await waitForFrame(harness, (frame) => frame.includes("NEW_PROVIDER_FAILURE"))
      }
      reply.resolve(new Response(null, { status: 500 }))
      expect(await cancellation).toBe(false)
      expect(calls).toBe(2)
      // Observe a render after the HTTP promise settles before asserting the
      // absence of an error; the action resolves before React commits it.
      harness.emit({
        payload: {
          type: "session.next.title.updated",
          properties: {
            sessionID: harness.current.id,
            timestamp: Date.now(),
            previousTitle: harness.current.title,
            title: "Cancellation response observed",
          },
        },
      })
      await waitFor(
        () =>
          harness.appState()?.sessions.find((session) => session.id === harness.current.id)?.title ===
          "Cancellation response observed",
      )
      if (replacement === "new error") expect(harness.appState()?.error).toContain("NEW_PROVIDER_FAILURE")
      else expect(harness.appState()?.error).toBeUndefined()
      if (replacement === "new compact") {
        expect(harness.appState()?.compactionProgress?.[harness.current.id]?.messageID).toBe(
          mode === "manual" ? harness.properties(1).messageID : "next-automatic-cancel-summary",
        )
        expect(harness.appState()?.compactionProgress?.[harness.current.id]?.retry?.error).toBe(
          "Second compact overload",
        )
      }
      expect(frontScreen(harness)).not.toContain("Failedtointerrupt")
      expect(frontScreen(harness)).not.toContain("Interrupted")
    } finally {
      reply.resolve(new Response(null, { status: 204 }))
      harness.cleanupCompact()
    }
  },
)

test("late cancellation confirmation does not clear a newer compact or prevent cancelling it", async () => {
  const reply = Promise.withResolvers<Response>()
  let calls = 0
  const harness = renderCompactCompletionApp([], async () =>
    ++calls === 1 ? reply.promise : new Response(null, { status: 204 }),
  )
  try {
    await harness.start()
    const first = harness.properties(0)
    harness.emit({ payload: { type: "session.next.compaction.started", properties: first } })
    harness.stdin.write("\u001b")
    await waitFor(() => calls === 1)
    await harness.start()
    const second = harness.properties(1)
    harness.emit({ payload: { type: "session.next.compaction.started", properties: second } })
    harness.emit({
      payload: {
        type: "session.next.retried",
        properties: {
          sessionID: harness.current.id,
          compactionMessageID: second.messageID,
          timestamp: Date.now(),
          attempt: 1,
          maxRetries: 2,
          delayMs: 60_000,
          error: { message: "overloaded", isRetryable: true },
        },
      },
    })
    reply.resolve(new Response(null, { status: 204 }))
    await waitForFrame(harness, (frame) => frame.includes("Interrupted") && frame.includes("Retrying"))
    expect(harness.appState()?.compactionProgress?.[harness.current.id]?.messageID).toBe(second.messageID)
    expect(harness.appState()?.compactionProgress?.[harness.current.id]?.retry).toBeDefined()
    harness.stdin.write("\u001b")
    await waitFor(() => calls === 2)
    await waitForFrame(harness, (frame) => !frame.includes("Retrying"))
    expect(harness.appState()?.compactionProgress?.[harness.current.id]).toBeUndefined()
  } finally {
    reply.resolve(new Response(null, { status: 204 }))
    harness.cleanupCompact()
  }
})

test.each(["provider", "compact"] as const)(
  "child %s retry cancellation displays Interrupted only in the child transcript",
  async (mode) => {
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderChildAgentApp(1, true, false, {
      stopOnInterrupt: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
    })
    const child = harness.children[0]!
    try {
      await waitForFrame(harness, (frame) => frame.includes("CHILD_FOOTER_1"))
      instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
      await clickFrameText(harness, "explore  CHILD_FOOTER_1")
      await waitForFrame(harness, (frame) => frame.includes("Message@explore"))
      if (mode === "compact")
        emit({
          payload: {
            type: "session.next.compaction.started",
            properties: {
              sessionID: child.id,
              messageID: "child-retry-summary",
              timestamp: Date.now(),
              reason: "manual",
            },
          },
        })
      emit({
        payload: {
          type: "session.next.retried",
          properties: {
            sessionID: child.id,
            timestamp: Date.now(),
            attempt: 1,
            maxRetries: 3,
            delayMs: 60_000,
            ...(mode === "compact" ? { compactionMessageID: "child-retry-summary" } : {}),
            error: { message: "child overloaded", isRetryable: true },
          },
        },
      })
      await waitForFrame(harness, (frame) => frame.includes("Retrying"))
      harness.stdin.write("\u001b")
      await waitForFrame(harness, (frame) => frame.includes("Interrupted") && !frame.includes("Retrying"))
      expect(harness.interrupts).toEqual([`/api/session/${child.id}/interrupt`])
      expect(frontScreen(harness).match(/Interrupted/g)).toHaveLength(1)
      harness.stdin.write("\u001b[D")
      await waitForFrame(harness, (frame) => frame.includes("Startchildwork") && !frame.includes("Message@explore"))
      expect(frontScreen(harness)).not.toContain("Interrupted")
      expect(harness.appState()?.compactionProgress?.[harness.root.id]).toBeUndefined()
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
)

test("automatic compact progress resets the spinner counter and preserves normal response activity", async () => {
  const current = session("compact-automatic", "Automatic compaction")
  const fallback = agentsFetch()
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === `/session/${current.id}/message`)
        return Response.json([userMessage(current.id, "Automatic compact context")])
      return fallback(value)
    },
  })
  const compactEvent = (
    type: "session.next.compaction.started" | "session.next.compaction.delta",
    sessionID = current.id,
    text = "",
  ) =>
    emit({
      payload: {
        type,
        properties: { timestamp: Date.now(), sessionID, messageID: "automatic-summary", reason: "auto", text },
      },
    } as GlobalEvent)
  try {
    await waitForFrame(harness, (frame) => frame.includes("Automaticcompactcontext"))
    emit({
      payload: {
        type: "session.next.reasoning.delta",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          assistantMessageID: "prior-answer",
          reasoningID: "prior-reasoning",
          delta: "x".repeat(4000),
        },
      },
    })
    await waitForFrame(harness, (frame) => frame.includes("1.0ktokens"))
    const normal = harness.appState()?.liveActivity[current.id]
    expect(normal?.responseLengthRef.current).toBe(4000)
    compactEvent("session.next.compaction.started")
    await waitForFrame(harness, (frame) => frame.includes("Compactingconversation") && !frame.includes("1.0ktokens"))
    expect(harness.appState()?.compactionProgress?.[current.id]?.responseLengthRef.current).toBe(0)
    compactEvent("session.next.compaction.delta", current.id, "x".repeat(40))
    await waitFor(() => harness.appState()?.compactionProgress?.[current.id]?.responseLengthRef.current === 40)
    expect(frontScreen(harness)).not.toContain("10 tokens")
    expect(normal?.responseLengthRef.current).toBe(4000)
    compactEvent("session.next.compaction.started", "other-session")
    compactEvent("session.next.compaction.delta", "other-session", "x".repeat(8000))
    expect(harness.appState()?.compactionProgress?.[current.id]?.responseLengthRef.current).toBe(40)
    expect(frontScreen(harness)).not.toContain("2.0k")
    emit({
      payload: {
        type: "session.error",
        properties: {
          sessionID: current.id,
          error: { name: "UnknownError", data: { message: "Automatic compaction failed" } },
        },
      },
    })
    await waitForFrame(harness, (frame) => !frame.includes("Compactingconversation") && frame.includes("1.0ktokens"))
    expect(harness.appState()?.compactionProgress?.[current.id]).toBeUndefined()
    expect(harness.appState()?.liveActivity[current.id]).toBe(normal)
    expect(harness.appState()?.error).toBe("Compaction failed: Automatic compaction failed")
    expect(frontScreen(harness)).toContain("Compaction failed: Automatic compaction failed")
    emit({ payload: { type: "session.status", properties: { sessionID: "other-session", status: { type: "idle" } } } })
    await waitFor(() => !harness.appState()?.compactionProgress?.["other-session"])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 20_000)

for (const fullscreen of ["0", "1"])
  test(`automatic compact keeps restore hooks visible until the next turn in fullscreen=${fullscreen}`, async () => {
    const previous = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    const current = session("compact-restore", "Compact restore")
    const fallback = agentsFetch()
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === "/session/status") return Response.json({ [current.id]: { type: "busy" } })
        if (pathname === `/session/${current.id}/message`)
          return Response.json([userMessage(current.id, "Preserve restore context")])
        return fallback(value)
      },
    })
    const properties = {
      timestamp: Date.now(),
      sessionID: current.id,
      messageID: "restore-summary",
      reason: "auto" as const,
    }
    try {
      await waitForFrame(harness, (frame) => frame.includes("Preserverestorecontext"))
      emit({ payload: { type: "session.next.compaction.started", properties } })
      emit({ payload: { type: "session.next.compaction.delta", properties: { ...properties, text: "x".repeat(400) } } })
      await waitForFrame(harness, (frame) => frame.includes("Compactingconversation") && frame.includes("8%"))
      const progress = harness.appState()?.compactionProgress?.[current.id]
      emit({
        payload: {
          type: "session.next.compaction.ended",
          properties: { ...properties, text: "Restored summary", recent: "" },
        },
      })
      expect(harness.appState()?.compactionProgress?.[current.id]).toBe(progress)
      await Bun.sleep(100)
      expect(frontScreen(harness)).toContain("Conversation compacted")
      expect(harness.appState()?.compactionCompletion?.[current.id]?.messageID).toBe(properties.messageID)
      for (const hookEvent of ["SessionStart", "PostCompact"] as const) {
        emit({
          payload: {
            type: "session.next.hook.started",
            properties: {
              timestamp: Date.now(),
              sessionID: current.id,
              hookID: hookEvent,
              hookName: hookEvent,
              hookEvent,
            },
          },
        })
        await waitForFrame(harness, (frame) => frame.includes(`Running${hookEvent}hooks`))
      }
      emit({
        payload: {
          type: "session.next.step.started",
          properties: {
            timestamp: Date.now(),
            sessionID: current.id,
            assistantMessageID: "restored-answer",
            agent: "general",
            model: { providerID: "test", id: "model" },
          },
        },
      })
      await waitForFrame(
        harness,
        (frame) => !frame.includes("RunningPostCompacthooks") && !frame.includes("Compactingconversation"),
      )
      expect(harness.appState()?.compactionProgress?.[current.id]).toBeUndefined()
      expect(harness.appState()?.compactionCompletion?.[current.id]).toBeUndefined()
      expect(harness.appState()?.liveActivity[current.id]?.mode).toBe("requesting")
      expect(harness.appState()?.error).toBeUndefined()
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previous
    }
  }, 15_000)

test.each([
  ...["event-first", "response-first", "newer-error", "no-event"].map((order) => ({ order, committed: false })),
  ...["event-first", "response-first", "newer-error"].map((order) => ({ order, committed: true })),
])(
  "compact failure has one notification across SSE and HTTP: $order committed=$committed",
  async ({ order, committed }) => {
    const current = session("compact-error-dedup", "Compact error dedup")
    const fallback = agentsFetch()
    const response = Promise.withResolvers<Response>()
    const history = Promise.withResolvers<Response>()
    const properties = {
      sessionID: current.id,
      messageID: "compact-attempt",
      reason: "manual" as const,
      timestamp: Date.now(),
    }
    let emit: (event: GlobalEvent) => void = () => {}
    let requested = false
    let failed = false
    let requestID: string | undefined
    const prefix = committed ? "Conversation compacted; cleanup failed: " : "Compaction failed: "
    const detail = committed
      ? "The summary is saved. You can continue the conversation."
      : "Conversation history is preserved. Retry with /compact."
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      trackActions: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/api/session/${current.id}/message`)
          return failed
            ? history.promise
            : Response.json({
                data: [
                  { id: "compact-original-user", type: "user", text: "Keep this conversation", time: { created: 1 } },
                ],
                cursor: {},
              })
        if (pathname === `/api/session/${current.id}/compact`) {
          requested = true
          requestID = new URL(value.url).searchParams.get("requestID") ?? undefined
          return response.promise
        }
        return fallback(value)
      },
    })
    const fail = () => {
      failed = true
      emit({
        payload: {
          type: "session.next.compaction.failed",
          properties: { ...properties, requestID, committed, error: "Specific summary provider failure" },
        },
      })
    }
    try {
      await waitFor(
        () => harness.appState()?.loading === false && harness.appState()?.messages[current.id]?.length === 1,
      )
      const compact = harness.appActions()!.compact()
      await waitFor(() => requested)
      expect(requestID).toBeString()
      if (order !== "no-event")
        emit({ payload: { type: "session.next.compaction.started", properties: { ...properties, requestID } } })
      if (order === "event-first" || order === "newer-error") {
        fail()
        await waitFor(() => harness.appState()?.error === `${prefix}Specific summary provider failure`)
      }
      if (order === "newer-error")
        emit({
          payload: {
            type: "session.error",
            properties: {
              sessionID: current.id,
              error: { name: "UnknownError", data: { message: "New unrelated session failure" } },
            },
          },
        })
      response.resolve(Response.json({ message: "Unexpected server error" }, { status: 500 }))
      await compact
      if (order === "no-event") {
        await waitFor(() => harness.appState()?.error?.includes("Unexpected server error") === true)
        expect(harness.appState()?.error).toContain("Unexpected server error")
        expect(frontScreen(harness)).not.toContain("Conversation history is preserved")
        return
      }
      if (order === "response-first") fail()
      await waitFor(
        () =>
          harness.appState()?.error ===
          (order === "newer-error" ? "New unrelated session failure" : `${prefix}Specific summary provider failure`),
      )
      expect(harness.appState()?.error).not.toContain("Unexpected server error")
      history.resolve(
        Response.json({
          data: [
            { id: "compact-original-user", type: "user", text: "Keep this conversation", time: { created: 1 } },
            {
              id: `${properties.messageID}_failed`,
              type: "synthetic",
              sessionID: current.id,
              text: `${prefix}Specific summary provider failure\n${detail}`,
              metadata: {
                modelVisible: false,
                displayRole: "assistant",
                compactionFailure: { reason: "manual", committed },
              },
              time: { created: Date.now() },
            },
          ],
          cursor: {},
        }),
      )
      await waitFor(() =>
        frontScreen(harness).includes(committed ? "The summary is saved" : "Conversation history is preserved"),
      ).catch((error) => {
        throw new Error(
          `${error}\n${frontScreen(harness)}\n${JSON.stringify(harness.appState()?.messages[current.id])}`,
        )
      })
      await waitFor(
        () => harness.appState()?.error === (order === "newer-error" ? "New unrelated session failure" : undefined),
      )
      expect(frontScreen(harness).split(prefix)).toHaveLength(2)
      expect(frontScreen(harness)).not.toContain("Unexpected server error")
      if (committed) expect(frontScreen(harness)).not.toMatch(/Compaction failed:|Retry with \/compact/)
    } finally {
      response.resolve(Response.json({ message: "Unexpected server error" }, { status: 500 }))
      history.resolve(Response.json({ data: [], cursor: {} }))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test.each([
  "started-before-retry",
  "started-after-retry",
  "http-before-started",
  "failure-before-retry",
  "unknown-failure",
  "legacy-event",
  "escape-retry",
  "switch-session",
  "new-attempt-failure",
  "new-attempt-without-started",
])(
  "overlapping keyboard compact requests retain their own failures: %s",
  async (order) => {
    const current = session("compact-overlap", "Compact overlap")
    const other = session("compact-overlap-other", "Other compact session")
    const fallback = agentsFetch()
    const first = Promise.withResolvers<Response>()
    const second = Promise.withResolvers<Response>()
    const target = order === "switch-session" ? other.id : current.id
    let requested = 0
    const requestIDs: string[] = []
    let interrupted = false
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      trackActions: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current, other])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${other.id}` && value.method === "GET") return Response.json(other)
        if (pathname === `/api/session/${current.id}/message` || pathname === `/api/session/${other.id}/message`)
          return Response.json({
            data: [{ id: `${pathname}-user`, type: "user", text: "Keep this conversation", time: { created: 1 } }],
            cursor: {},
          })
        if (pathname === `/api/session/${current.id}/interrupt`) {
          interrupted = true
          return new Response(null, { status: 204 })
        }
        if (pathname === `/api/session/${current.id}/compact` || pathname === `/api/session/${other.id}/compact`) {
          requested++
          const requestID = new URL(value.url).searchParams.get("requestID")
          if (!requestID) throw new Error("Compact request is missing its correlation ID")
          requestIDs.push(requestID)
          return requested === 1 ? first.promise : second.promise
        }
        return fallback(value)
      },
    })
    const properties = {
      sessionID: current.id,
      messageID: "compact-A",
      reason: "manual" as const,
      timestamp: Date.now(),
      requestID: undefined as string | undefined,
    }
    try {
      await waitFor(
        () => harness.appState()?.loading === false && harness.appState()?.messages[current.id]?.length === 1,
      )
      for (const character of "/compact") harness.stdin.write(character)
      harness.stdin.write("\r")
      await waitFor(() => requested === 1)
      if (order !== "legacy-event") properties.requestID = requestIDs[0]
      if (
        order !== "started-after-retry" &&
        order !== "http-before-started" &&
        order !== "failure-before-retry" &&
        order !== "unknown-failure"
      )
        emit({ payload: { type: "session.next.compaction.started", properties } })
      if (order === "failure-before-retry") {
        emit({
          payload: { type: "session.next.compaction.failed", properties: { ...properties, error: "OLD_A_ERROR" } },
        })
        first.resolve(Response.json({ message: "OLD_A_HTTP" }, { status: 500 }))
        await waitFor(
          () =>
            harness.appState()?.error?.includes("OLD_A_ERROR") === true &&
            !harness.appState()?.compactionProgress?.[current.id],
        )
      }
      if (order === "http-before-started") {
        first.resolve(Response.json({ message: "OLD_A_HTTP" }, { status: 500 }))
        await waitFor(
          () =>
            harness.appState()?.error?.includes("OLD_A_HTTP") === true &&
            !harness.appState()?.compactionProgress?.[current.id],
        )
      }
      if (order === "escape-retry") {
        harness.stdin.write("\u001b")
        await waitFor(() => interrupted)
      }
      if (order === "switch-session") await harness.appActions()!.openSession(other.id)
      for (const character of "/compact") harness.stdin.write(character)
      harness.stdin.write("\r")
      await waitFor(() => requested === 2)
      if (order === "started-after-retry" || order === "http-before-started")
        emit({ payload: { type: "session.next.compaction.started", properties } })
      if (order === "new-attempt-failure")
        emit({
          payload: {
            type: "session.next.compaction.started",
            properties: {
              ...properties,
              sessionID: target,
              messageID: "compact-B",
              requestID: requestIDs[1],
            },
          },
        })
      emit({ payload: { type: "session.next.compaction.failed", properties: { ...properties, error: "OLD_A_ERROR" } } })
      first.resolve(Response.json({ message: "OLD_A_HTTP" }, { status: 500 }))
      if (order === "new-attempt-failure" || order === "new-attempt-without-started")
        emit({
          payload: {
            type: "session.next.compaction.failed",
            properties: {
              ...properties,
              sessionID: target,
              messageID: "compact-B",
              requestID: requestIDs[1],
              error: "CURRENT_B_SPECIFIC",
            },
          },
        })
      second.resolve(Response.json({ message: "CURRENT_B_HTTP" }, { status: 500 }))
      const expected =
        order === "new-attempt-failure" || order === "new-attempt-without-started"
          ? "CURRENT_B_SPECIFIC"
          : "CURRENT_B_HTTP"
      await waitFor(() => harness.appState()?.error?.includes(expected) === true).catch((error) => {
        throw new Error(
          `${error}\n${JSON.stringify({ requested, interrupted, error: harness.appState()?.error ?? null })}\n${frontScreen(harness)}`,
        )
      })
      expect(requested).toBe(2)
      expect(requestIDs[0]).not.toBe(requestIDs[1])
      expect(harness.appState()?.sessionID).toBe(target)
      expect(harness.appState()?.error).not.toContain("OLD_A")
      expect(frontScreen(harness)).toContain(expected)
      if (order === "new-attempt-failure" || order === "new-attempt-without-started")
        expect(harness.appState()?.error).not.toContain("CURRENT_B_HTTP")
    } finally {
      first.resolve(Response.json({ message: "Cleanup A" }, { status: 500 }))
      second.resolve(Response.json({ message: "Cleanup B" }, { status: 500 }))
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  },
  15_000,
)

test("compact failure events report the owning attempt and ignore stale or unrelated events", async () => {
  const current = session("compact-event-failure", "Compact event failure")
  const child = { ...session("compact-child-failure", "Compact child failure"), parentID: current.id }
  const fallback = agentsFetch()
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current, child])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === `/session/${child.id}` && value.method === "GET") return Response.json(child)
      if (pathname === "/session/status")
        return Response.json({ [current.id]: { type: "busy" }, [child.id]: { type: "busy" } })
      if (pathname === `/session/${current.id}/message`)
        return Response.json([userMessage(current.id, "Preserve failure context")])
      return fallback(value)
    },
  })
  const properties = {
    timestamp: Date.now(),
    sessionID: current.id,
    messageID: "summary-first",
    reason: "auto" as const,
  }
  try {
    await waitForFrame(harness, (frame) => frame.includes("Preservefailurecontext"))
    emit({ payload: { type: "session.next.compaction.started", properties } })
    emit({ payload: { type: "session.next.compaction.delta", properties: { ...properties, text: "x".repeat(400) } } })
    await waitForFrame(harness, (frame) => frame.includes("Compactingconversation") && frame.includes("8%"))
    const progress = harness.appState()?.compactionProgress?.[current.id]
    emit({ payload: { type: "session.next.compaction.started", properties } })
    expect(harness.appState()?.compactionProgress?.[current.id]).toBe(progress)
    emit({ payload: { type: "session.next.compaction.started", properties: { ...properties, sessionID: child.id } } })
    emit({
      payload: {
        type: "session.next.compaction.failed",
        properties: { ...properties, sessionID: child.id, error: "Child summary unavailable" },
      },
    })
    expect(harness.appState()?.compactionProgress?.[child.id]).toBeUndefined()
    expect(harness.appState()?.compactionProgress?.[current.id]).toBe(progress)
    expect(harness.appState()?.error).toBeUndefined()
    emit({
      payload: { type: "session.next.compaction.started", properties: { ...properties, messageID: "summary-retry" } },
    })
    await waitFor(() => harness.appState()?.compactionProgress?.[current.id]?.messageID === "summary-retry")
    emit({
      payload: { type: "session.next.compaction.delta", properties: { ...properties, text: "stale summary delta" } },
    })
    emit({
      payload: { type: "session.next.compaction.failed", properties: { ...properties, error: "Stale summary error" } },
    })
    expect(harness.appState()?.compactionProgress?.[current.id]?.responseLengthRef.current).toBe(0)
    expect(harness.appState()?.error).toBeUndefined()
    emit({
      payload: {
        type: "session.next.compaction.failed",
        properties: { ...properties, messageID: "summary-retry", error: "Summary provider unavailable" },
      },
    })
    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Compactionfailed:Summaryproviderunavailable") && !frame.includes("Compactingconversation"),
    )
    expect(harness.appState()?.compactionProgress?.[current.id]).toBeUndefined()
    expect(harness.appState()?.error).toBe("Compaction failed: Summary provider unavailable")
    emit({
      payload: {
        type: "session.error",
        properties: {
          sessionID: child.id,
          error: { name: "UnknownError", data: { message: "Unrelated child error" } },
        },
      },
    })
    emit({
      payload: {
        type: "session.error",
        properties: {
          sessionID: current.id,
          error: { name: "MessageAbortedError", data: { message: "Interrupted" } },
        },
      },
    })
    await Bun.sleep(100)
    expect(harness.appState()?.error).toBe("Compaction failed: Summary provider unavailable")
    emit({
      payload: {
        type: "session.error",
        properties: {
          sessionID: current.id,
          error: { name: "UnknownError", data: { message: "Provider request preparation failed" } },
        },
      },
    })
    await waitForFrame(harness, (frame) => frame.includes("Providerrequestpreparationfailed"))
    expect(harness.appState()?.error).toBe("Provider request preparation failed")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("compact reconnect clears missed terminal status but preserves an in-flight manual request", async () => {
  const current = session("compact-reconnect", "Compact reconnect")
  const fallback = agentsFetch()
  const pending = Promise.withResolvers<Response>()
  let emit: (event: GlobalEvent) => void = () => {}
  let reconnect: (() => void) | undefined
  let statusReads = 0
  let busy = true
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler, onReconnect) => {
        emit = handler
        reconnect = onReconnect
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/session/status") {
        statusReads++
        return Response.json(busy ? { [current.id]: { type: "busy" } } : {})
      }
      if (pathname === `/session/${current.id}/message`)
        return Response.json([userMessage(current.id, "Preserve reconnect context")])
      if (pathname === `/api/session/${current.id}/compact`) return pending.promise
      return fallback(value)
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Preservereconnectcontext"))
    emit({
      payload: {
        type: "session.next.compaction.started",
        properties: {
          timestamp: Date.now(),
          sessionID: current.id,
          messageID: "reconnect-summary",
          reason: "auto",
        },
      },
    })
    await waitForFrame(harness, (frame) => frame.includes("Compactingconversation"))
    busy = false
    expect(reconnect).toBeDefined()
    reconnect?.()
    await waitForFrame(harness, (frame) => !frame.includes("Compactingconversation"))
    expect(harness.appState()?.compactionProgress?.[current.id]).toBeUndefined()
    expect(harness.appState()?.status[current.id]?.type).toBe("idle")
    for (const character of "/compact") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Compactingconversation"))
    const before = statusReads
    reconnect?.()
    await waitFor(() => statusReads > before)
    expect(harness.appState()?.compactionProgress?.[current.id]?.phase).toBe("compact")
    pending.resolve(new Response(null, { status: 204 }))
    await waitForFrame(harness, (frame) => !frame.includes("Compactingconversation"))
  } finally {
    pending.resolve(new Response(null, { status: 204 }))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

for (const fullscreen of ["0", "1"])
  test(`loop submits the native recurring prompt in fullscreen=${fullscreen}`, async () => {
    const before = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    const current = session("loop-command", "Loop command")
    const base = agentsFetch()
    const prompts: unknown[] = []
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const url = new URL(value.url)
        if (/^\/api\/session\/[^/]+\/shell$/.test(url.pathname)) return Promise.resolve(Response.json({ data: [] }))
        if (url.pathname === "/session") return Response.json([current])
        if (url.pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (url.pathname === `/session/${current.id}/goal`) return Response.json(null)
        if (url.pathname.endsWith("/prompt")) {
          prompts.push(await value.json())
          return Response.json({ id: "loop-input" })
        }
        return base(value)
      },
    })
    try {
      await waitFor(() => harness.appState()?.sessionID === current.id && harness.appState()?.models.length !== 0)
      harness.stdin.write("/loop")
      await waitForFrame(harness, (frame) => frame.includes("/loop"))
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => frame.includes("Usage:/loop"))
      expect(prompts).toHaveLength(0)
      for (const char of "/loop 5m check the deploy") {
        harness.stdin.write(char)
        await Bun.sleep(3)
      }
      harness.stdin.write("\r")
      await waitFor(() => prompts.length === 1)
      expect(JSON.stringify(prompts[0])).toContain("CronCreate")
      expect(JSON.stringify(prompts[0])).toContain("immediately execute the parsed prompt now")
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (before === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = before
    }
  }, 15000)

for (const fullscreen of ["0", "1"])
  for (const columns of [80, 120])
    test(`history search keeps native selection and preview synchronized in fullscreen=${fullscreen}, columns=${columns}`, async () => {
      const before = process.env.CLAUDE_CODE_NO_FLICKER
      process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
      const current = session("history-native", "History native")
      const base = agentsFetch()
      const messages = Array.from({ length: 10 }, (_, index) => ({
        info: {
          id: `history-${index}`,
          sessionID: current.id,
          role: "user",
          agent: "general",
          model: { providerID: "test", modelID: "model" },
          time: { created: Date.now() - (10 - index) * 60000 },
        },
        parts: [
          {
            id: `part-history-${index}`,
            sessionID: current.id,
            messageID: `history-${index}`,
            type: "text",
            text: `Historical prompt ${index}\nPreview body ${index}`,
          },
        ],
      }))
      const harness = renderTestApp({
        args: { sessionID: current.id },
        trackState: true,
        columns,
        rows: 24,
        fetch: async (request, init) => {
          const value = request instanceof Request ? request : new Request(request, init)
          const pathname = new URL(value.url).pathname
          if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
          if (pathname === "/session") return Response.json([current])
          if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
          if (pathname === `/session/${current.id}/goal`) return Response.json(null)
          if (pathname === `/session/${current.id}/message`) return Response.json(messages)
          return base(value)
        },
      })
      try {
        await waitFor(() => harness.appState()?.messages[current.id]?.length === 10)
        harness.stdin.write("\u0012")
        await waitForFrame(
          harness,
          (frame) => frame.includes("Searchprompts") && frame.split("Searchprompts").at(-1)!.includes("Previewbody9"),
        )
        expect(
          frontScreen(harness)
            .split("Search prompts")
            .at(-1)!
            .split("\n")
            .filter((line) => line.includes(figures.pointer) && line.includes("Historical prompt")),
        ).toHaveLength(1)
        harness.stdin.write("\u0013")
        await waitForFrame(
          harness,
          (frame) =>
            frame.includes("Searchprompts·thisproject") &&
            frame.split("Searchprompts").at(-1)!.includes("Previewbody9"),
        )
        harness.stdin.write("\u0013")
        await waitForFrame(
          harness,
          (frame) =>
            frame.includes("Searchprompts·everywhere") && frame.split("Searchprompts").at(-1)!.includes("Previewbody9"),
        )
        for (let i = 0; i < 9; i++) harness.stdin.write("\u001b[A")
        await waitForFrame(harness, (frame) => frame.split("Searchprompts").at(-1)!.includes("Previewbody0"))
        for (let i = 0; i < 9; i++) harness.stdin.write("\u001b[B")
        await waitForFrame(harness, (frame) => frame.split("Searchprompts").at(-1)!.includes("Previewbody9"))
        harness.stdin.write("\u001b[A")
        await waitForFrame(
          harness,
          (frame) =>
            frame.split("Searchprompts").at(-1)!.includes("Previewbody8") &&
            !frame.split("Searchprompts").at(-1)!.includes("Previewbody9"),
        )
        harness.stdin.write("\r")
        await waitForFrame(harness, (frame) => !frame.includes("Searchprompts") && frame.includes("Historicalprompt8"))
        harness.stdin.write("\u0012")
        await waitForFrame(harness, (frame) => frame.includes("Searchprompts"))
        harness.stdin.write("\u001b")
        await waitForFrame(harness, (frame) => !frame.includes("Searchprompts") && frame.includes("Historicalprompt8"))
      } finally {
        harness.instance.unmount()
        harness.instance.cleanup()
        if (before === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
        else process.env.CLAUDE_CODE_NO_FLICKER = before
      }
    }, 15000)

for (const fullscreen of ["0", "1"])
  test(`goal replacement uses native confirmation and submits only after accepting in fullscreen=${fullscreen}`, async () => {
    const before = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    const current = session("goal-command", "Goal command")
    const base = agentsFetch()
    const goal = {
      objective: "Existing objective",
      status: "active",
      tokenBudget: null,
      tokensUsed: 123,
      startTime: Date.now(),
      accumulatedActiveMs: 0,
      createdAt: 12345,
      updatedAt: Date.now(),
      turnsExecuted: 2,
      blockedAttempts: 0,
      lastBlockReason: null,
      lastBlockedTurn: -1,
      budgetReported: false,
    }
    const commands: Array<{ arguments: string; replace?: number }> = []
    const prompts: unknown[] = []
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${current.id}/goal`) {
          if (value.method === "GET") return Response.json(goal)
          const command = (await value.json()) as { arguments: string; replace?: number }
          commands.push(command)
          if (command.replace !== goal.createdAt)
            return Response.json({
              goal,
              message: "A goal is already in progress.",
              needsConfirmation: true,
              shouldQuery: false,
            })
          return Response.json({
            goal: { ...goal, objective: command.arguments },
            message: "Goal set.",
            shouldQuery: true,
            needsConfirmation: false,
          })
        }
        if (pathname.endsWith("/prompt")) {
          prompts.push(await value.json())
          return Response.json({ id: "goal-input" })
        }
        return base(value)
      },
    })
    const submit = async () => {
      for (const char of "/goal New objective") {
        harness.stdin.write(char)
        await Bun.sleep(3)
      }
      harness.stdin.write("\r")
      await waitForFrame(
        harness,
        (frame) => frame.includes("Replaceactivegoal?") && frame.includes("No,keepthecurrentgoal"),
      )
    }
    try {
      await waitFor(() => harness.appState()?.sessionID === current.id && harness.appState()?.models.length !== 0)
      await submit()
      expect(prompts).toHaveLength(0)
      harness.stdin.write("\u001b")
      await waitForFrame(
        harness,
        (frame) => frame.includes("Keptthecurrentgoal") && !frame.includes("Replaceactivegoal?"),
      )
      expect(commands).toHaveLength(1)
      await submit()
      harness.stdin.write("\r")
      await waitFor(() => prompts.length === 1)
      expect(commands.at(-1)).toEqual({ arguments: "New objective", replace: goal.createdAt })
      expect(JSON.stringify(prompts[0])).toContain("New objective")
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (before === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = before
    }
  }, 15000)

for (const fullscreen of ["0", "1"])
  test(`goal indicator and completion card match the transcript lifecycle in fullscreen=${fullscreen}`, async () => {
    const before = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    const current = session("goal-card", "Goal card")
    const base = agentsFetch()
    const goal = {
      objective: "Check the latest news",
      status: "active",
      tokenBudget: null,
      tokensUsed: 15000,
      startTime: Date.now() - 15000,
      accumulatedActiveMs: 0,
      createdAt: 12345,
      updatedAt: Date.now(),
      turnsExecuted: 1,
      blockedAttempts: 0,
      lastBlockReason: null,
      lastBlockedTurn: -1,
      budgetReported: false,
    }
    const completed = assistantMessage(current.id, "", 900, 100, 0, "Goal complete", "completion", "GoalTool", {
      status: "complete",
      reason: "Verified the news against original sources.",
    })
    completed.parts.find((part) => part.type === "tool")!.state!.metadata = {
      goal: { ...goal, status: "complete", accumulatedActiveMs: 240000 },
    }
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      columns: 120,
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === `/session/${current.id}/goal`) {
          if (value.method === "POST") {
            goal.status = "complete"
            return Response.json({ goal, message: "Goal complete.", shouldQuery: false, needsConfirmation: false })
          }
          return Response.json(goal)
        }
        if (pathname === `/session/${current.id}/message`) return Response.json([completed])
        return base(value)
      },
    })
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    try {
      await waitForFrame(harness, (frame) => frame.includes("/goalactive(") && frame.includes("Goalachieved"))
      const rows = frontScreen(harness).split("\n")
      const badge = rows.findIndex((line) => line.includes("/goal active"))
      expect(rows[badge]!.indexOf("/goal active")).toBeGreaterThan(85)
      expect(rows.slice(badge + 1).some((line) => line.includes("❯"))).toBe(true)
      expect(frontScreen(harness)).not.toContain("Reason:")
      expect(frontScreen(harness)).toContain("Goal achieved (4m · 1 turn · 16k tokens)")
      await clickFrameText(harness, "Goal achieved")
      await waitForFrame(harness, (frame) => frame.includes("Reason:Verifiedthenewsagainstoriginalsources."))
      expect(frontScreen(harness)).toContain("Goal: Check the latest news")
      await clickFrameText(harness, "Goal achieved")
      await waitForFrame(harness, (frame) => !frame.includes("Reason:"))
      harness.stdin.write("/goal complete")
      harness.stdin.write("\r")
      await waitForFrame(harness, (frame) => !frame.includes("/goalactive") && frame.includes("Goalachieved"))
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (before === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = before
    }
  }, 15000)

test.each(["0", "1"])(
  "main running spinner starts in column zero without moving message indentation in fullscreen=%s",
  async (fullscreen) => {
    const previous = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    const current = session("spinner-left-edge", "Spinner left edge")
    const base = agentsFetch()
    let emit: (event: GlobalEvent) => void = () => {}
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      rows: 30,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}`) return Response.json(current)
        if (pathname === `/session/${current.id}/message`)
          return Response.json([
            userMessage(current.id, "SPINNER_USER"),
            assistantMessage(current.id, "SPINNER_BODY", 100, 10, 0),
          ])
        return base(value)
      },
    })
    try {
      await waitForFrame(harness, (frame) => frame.includes("SPINNER_BODY") && frame.includes("MessageStodex"))
      const before = frontScreen(harness).split("\n")
      const userColumn = before.find((line) => line.includes("SPINNER_USER"))!.indexOf("SPINNER_USER")
      const bodyColumn = before.find((line) => line.includes("SPINNER_BODY"))!.indexOf("SPINNER_BODY")
      emit({
        directory: "D:\\techCode",
        payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "busy" } } },
      })
      await waitForFrame(harness, (frame) => frame.includes("…") && frame.includes("esctointerrupt"))
      const during = frontScreen(harness).split("\n")
      const spinner = during.find((line) => line.includes("…"))!
      expect(spinner.search(/\S/)).toBe(0)
      expect(during.find((line) => line.includes("SPINNER_USER"))!.indexOf("SPINNER_USER")).toBe(userColumn)
      expect(during.find((line) => line.includes("SPINNER_BODY"))!.indexOf("SPINNER_BODY")).toBe(bodyColumn)
      expect(during.find((line) => line.includes("Message Stodex"))!.search(/\S/)).toBe(0)
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previous
    }
  },
)

test.each(["0", "1"])(
  "model and copy headers follow terminal resizing without a state change in fullscreen=%s",
  async (fullscreen) => {
    const previous = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    let notifications: ReturnType<typeof useNotifications> | undefined
    const harness = renderTestApp({
      columns: 80,
      rows: 28,
      fetch: agentsFetch(),
      onNotifications: (value) => {
        notifications = value
      },
    })
    try {
      const label = "DeepSeek V4 Flash (New)"
      await waitForFrame(harness, (frame) => frame.includes("MessageStodex") && frame.includes("DeepSeekV4Flash(New)"))
      for (const columns of [160, 60, 200, 80]) {
        harness.stdout.columns = columns
        harness.stdout.emit("resize")
        await waitFor(() => {
          const line = frontScreen(harness)
            .split("\n")
            .findLast((line) => line.includes(label))
          return line?.trimEnd().length === columns - 2
        })
      }
      const copied = "copied 20 chars to clipboard"
      notifications!.addNotification({
        key: "selection-copied",
        text: copied,
        color: "suggestion",
        priority: "immediate",
        timeoutMs: 2000,
      })
      await waitForFrame(harness, (frame) => frame.includes("copied20charstoclipboard"))
      for (const columns of [140, 65, 100]) {
        harness.stdout.columns = columns
        harness.stdout.emit("resize")
        await waitFor(() => {
          const line = frontScreen(harness)
            .split("\n")
            .findLast((line) => line.includes(copied))
          return line?.trimEnd().length === columns - 2
        })
      }
      await waitForFrame(harness, (frame) => !frame.includes("copied20charstoclipboard"))
      expect(
        frontScreen(harness)
          .split("\n")
          .findLast((line) => line.includes(label))
          ?.trimEnd().length,
      ).toBe(98)
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previous
    }
  },
  15000,
)

test.each([80, 120].flatMap((columns) => [true, false].map((recap) => ({ columns, recap }))))(
  "fullscreen transcript meets the model or copy header without an extra blank row: %j",
  async ({ columns, recap }) => {
    const fullscreen = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = "1"
    const current = session("recap-header-spacing", "Recap header spacing")
    const base = agentsFetch()
    let emit: (event: GlobalEvent) => void = () => {}
    let notifications: ReturnType<typeof useNotifications> | undefined
    let messages: ReturnType<typeof assistantMessage>[] = []
    const harness = renderTestApp({
      args: { sessionID: current.id },
      columns,
      rows: 24,
      trackState: true,
      onNotifications: (value) => {
        notifications = value
      },
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}`) return Response.json(current)
        if (pathname === "/global/config") return Response.json({ showRecaps: recap, showTurnDuration: true })
        if (pathname === `/session/${current.id}/message`) return Response.json(messages)
        if (pathname.endsWith("/btw")) return Response.json("The work is complete. Choose the next topic.")
        return base(value)
      },
    })
    try {
      await waitFor(() => harness.appState()?.sessionID === current.id && harness.appState()?.showRecaps === recap)
      emit({
        directory: "D:\\techCode",
        payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "busy" } } },
      })
      await waitFor(() => harness.appState()?.status[current.id]?.type === "busy")
      messages = [
        assistantMessage(
          current.id,
          Array.from({ length: 40 }, (_, index) => `History line ${index}`).join("\n"),
          100,
          100,
          0,
        ),
      ]
      emit({
        directory: "D:\\techCode",
        payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } } },
      })
      emit({
        directory: "D:\\techCode",
        payload: { type: "message.updated", properties: { info: messages[0]!.info } },
      } as GlobalEvent)
      for (const part of messages[0]!.parts)
        emit({
          directory: "D:\\techCode",
          payload: { type: "message.part.updated", properties: { part } },
        } as GlobalEvent)
      await waitForFrame(harness, (frame) =>
        recap
          ? frame.includes("recap:Theworkiscomplete.") && frame.includes("disablerecapsin/config")
          : frame.includes("Workedfor") && frame.includes("done"),
      )
      let settled = ""
      await waitFor(() => {
        const frame = frontScreen(harness)
        if (frame === settled) return true
        settled = frame
        return false
      })
      const before = frontScreen(harness).split("\n")
      const completion = before.findIndex((line) => line.includes("Worked for"))
      const header = before.findLastIndex((line) => line.includes("DeepSeek V4 Flash (New)"))
      const prompt = before.findIndex((line) => line.includes("Message Stodex"))
      if (recap) expect(before[header - 1]?.trimEnd().endsWith("/config)")).toBe(true)
      if (!recap) expect(before[header - 1]).toContain("Worked for")
      expect(before[header + 1]?.trim()).toBe("─".repeat(columns))
      expect(prompt).toBe(header + 2)
      expect(before[prompt + 2]).toContain("manual mode on")
      expect(before[prompt + 2]?.trimEnd().endsWith("0%")).toBe(true)
      notifications!.addNotification({
        key: "selection-copied",
        text: "copied 20 chars to clipboard",
        color: "suggestion",
        priority: "immediate",
        timeoutMs: 500,
      })
      await waitForFrame(harness, (frame) => frame.includes("copied20charstoclipboard"))
      const copying = frontScreen(harness).split("\n")
      expect(copying[header]?.trim()).toBe("copied 20 chars to clipboard")
      expect(copying.slice(completion).filter((_, index) => index !== header - completion)).toEqual(
        before.slice(completion).filter((_, index) => index !== header - completion),
      )
      await waitForFrame(
        harness,
        (frame) => !frame.includes("copied20charstoclipboard") && frame.includes("DeepSeekV4Flash(New)"),
      )
      expect(frontScreen(harness).split("\n").slice(completion)).toEqual(before.slice(completion))
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      if (fullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    }
  },
)

test("external Web admission times the new turn before its user history hydrates", async () => {
  const current = session("external-turn-clock", "External turn clock")
  const base = agentsFetch()
  const completedAt = Date.now()
  const firstUser = userMessage(current.id, "Previous CLI prompt", "first")
  firstUser.info.time.created = completedAt - 65253
  const firstReply = assistantMessage(current.id, "Previous CLI result", 100, 10, 0, undefined, "first")
  firstReply.info.time = { created: completedAt - 58272, completed: completedAt - 57072 }
  firstReply.info.parentID = firstUser.info.id
  const nextUser = userMessage(current.id, "New Web prompt", "second")
  nextUser.info.time.created = completedAt - 5040
  const nextReply = assistantMessage(current.id, "New Web result", 100, 10, 0, undefined, "second")
  nextReply.info.time = { created: completedAt - 1103, completed: completedAt }
  nextReply.info.parentID = nextUser.info.id
  let messages: (ReturnType<typeof userMessage> | ReturnType<typeof assistantMessage>)[] = [firstUser, firstReply]
  let busy = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: current.id }, trackState: true,
    events: { subscribe: async handler => { emit = handler; return () => {} } },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}`) return Response.json(current)
      if (pathname === "/global/config") return Response.json({ showRecaps: false, showTurnDuration: true })
      if (pathname === "/session/status") return Response.json(busy ? { [current.id]: { type: "busy" } } : {})
      if (pathname === `/session/${current.id}/message`) return Response.json(messages)
      return base(value)
    },
  })
  try {
    await waitForFrame(harness, frame => frame.includes("PreviousCLIresult"))
    busy = true
    emit({ directory: current.directory, payload: {
      id: "event-clock-admitted",
      type: "session.next.prompt.admitted",
      properties: { sessionID: current.id, messageID: nextUser.info.id, timestamp: nextUser.info.time.created, delivery: "steer" },
    } })
    await waitFor(() => harness.appState()?.pendingInputs[current.id]?.length === 1)
    await waitForFrame(harness, frame => frame.includes("esctointerrupt"))
    // The first render sees only the completed old prompt. The next user's
    // transcript arrives later, just as it does when Web admits this turn.
    expect(harness.appState()?.messages[current.id]?.findLast(message => message.info.role === "user")?.info.id)
      .toBe(firstUser.info.id)
    emit({ directory: current.directory, payload: {
      type: "session.next.prompt.decided",
      properties: { sessionID: current.id, messageID: nextUser.info.id, timestamp: nextUser.info.time.created, decision: "release" },
    } } as GlobalEvent)
    emit({ directory: current.directory, payload: {
      type: "session.status", properties: { sessionID: current.id, status: { type: "busy" } },
    } })
    for (const message of [nextUser, nextReply]) {
      emit({ directory: current.directory, payload: { type: "message.updated", properties: { info: message.info } } } as GlobalEvent)
      for (const part of message.parts)
        emit({ directory: current.directory, payload: { type: "message.part.updated", properties: { part } } } as GlobalEvent)
    }
    messages = [firstUser, firstReply, nextUser, nextReply]
    busy = false
    emit({ directory: current.directory, payload: {
      type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } },
    } })
    const frame = await waitForFrame(harness, value => value.includes("Workedfor5s"))
    expect(frame).not.toContain("Workedfor1m5s")
    expect(frame.match(/Workedfor/g)).toHaveLength(1)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15000)

for (const enabled of [true, false])
  test(`turn recap is generated after completion and respects its config enabled=${enabled}`, async () => {
    const current = session("recap-completion", "Recap completion")
    const base = agentsFetch()
    let emit: (event: GlobalEvent) => void = () => {}
    let messages: ReturnType<typeof assistantMessage>[] = []
    const requests: string[] = []
    const harness = renderTestApp({
      args: { sessionID: current.id },
      trackState: true,
      events: {
        subscribe: async (handler) => {
          emit = handler
          return () => {}
        },
      },
      fetch: async (request, init) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
        if (pathname === "/session") return Response.json([current])
        if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
        if (pathname === "/global/config") return Response.json({ showRecaps: enabled, showTurnDuration: true })
        if (pathname === `/session/${current.id}/goal`) return Response.json(null)
        if (pathname === `/session/${current.id}/message`) return Response.json(messages)
        if (pathname.endsWith("/btw")) {
          requests.push(await value.text())
          return Response.json("The news review is complete. Choose the next topic.")
        }
        return base(value)
      },
    })
    try {
      await waitFor(() => harness.appState()?.sessionID === current.id && harness.appState()?.showRecaps === enabled)
      emit({
        directory: "D:\\techCode",
        payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "busy" } } },
      })
      await waitFor(() => harness.appState()?.status[current.id]?.type === "busy")
      messages = [assistantMessage(current.id, "The news review is complete.", 100, 100, 0)]
      emit({
        directory: "D:\\techCode",
        payload: { type: "session.status", properties: { sessionID: current.id, status: { type: "idle" } } },
      })
      emit({
        directory: "D:\\techCode",
        payload: { type: "message.updated", properties: { info: messages[0]!.info } },
      } as GlobalEvent)
      for (const part of messages[0]!.parts)
        emit({
          directory: "D:\\techCode",
          payload: { type: "message.part.updated", properties: { part } },
        } as GlobalEvent)
      await waitForFrame(harness, (frame) => frame.includes("Workedfor") && frame.includes("done"))
      if (enabled) {
        await waitForFrame(
          harness,
          (frame) => frame.includes("recap:Thenewsreviewiscomplete.") && frame.includes("disablerecapsin/config"),
        )
        expect(requests).toHaveLength(1)
        expect(requests[0]).toContain("under 40 words")
        expect(JSON.parse(requests[0]!).maxOutputTokens).toBeUndefined()
      } else {
        expect(requests).toHaveLength(0)
        expect(frontScreen(harness)).not.toContain("recap:")
      }
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
  }, 15000)

test("turn completion waits for running Agents and remains singular across host notification turns", async () => {
  let emit: (event: GlobalEvent) => void = () => {}
  const statuses: Record<string, "busy" | "idle"> = {
    "footer-root": "idle",
    "footer-child-0": "busy",
    "footer-child-1": "busy",
  }
  const harness = renderChildAgentApp(2, true, false, {
    events: {
      subscribe: async (handler) => {
        emit = handler
        return () => {}
      },
    },
    statuses,
  })
  const status = (sessionID: string, type: "busy" | "idle") => {
    statuses[sessionID] = type
    emit({
      directory: "D:\\techCode",
      payload: { type: "session.status", properties: { sessionID, status: { type } } },
    })
  }
  const publish = (message: ReturnType<typeof assistantMessage>) => {
    emit({
      directory: "D:\\techCode",
      payload: { type: "message.updated", properties: { info: message.info } },
    } as GlobalEvent)
    message.parts.forEach((part) =>
      emit({
        directory: "D:\\techCode",
        payload: { type: "message.part.updated", properties: { part } },
      } as GlobalEvent),
    )
  }
  try {
    await waitForFrame(harness, (frame) => frame.includes("2localagents"))
    status(harness.root.id, "busy")
    await waitFor(() => harness.appState()?.status[harness.root.id]?.type === "busy")
    status(harness.root.id, "idle")
    await waitForFrame(harness, (frame) => frame.includes("CHILD_FOOTER_2") && !frame.includes("Waitingfor"))
    publish(assistantMessage(harness.root.id, "First Agent notification handled.", 100, 10, 0, undefined, "notice-1"))
    await Bun.sleep(150)
    expect(frontScreen(harness)).not.toContain("Worked for")

    status(harness.root.id, "busy")
    await waitFor(() => harness.appState()?.status[harness.root.id]?.type === "busy")
    status(harness.root.id, "idle")
    publish(assistantMessage(harness.root.id, "Second Agent notification handled.", 100, 10, 0, undefined, "notice-2"))
    await Bun.sleep(150)
    expect(frontScreen(harness)).not.toContain("Worked for")

    harness.children.forEach((child) => status(child.id, "idle"))
    await waitForFrame(harness, (frame) => !frame.includes("Waitingfor"))
    expect(frontScreen(harness)).not.toContain("Worked for")

    status(harness.root.id, "busy")
    await waitFor(() => harness.appState()?.status[harness.root.id]?.type === "busy")
    publish(assistantMessage(harness.root.id, "Final response after Agent results.", 100, 10, 0, undefined, "final"))
    status(harness.root.id, "idle")
    const completed = await waitForFrame(
      harness,
      (frame) => frame.includes("Workedfor") && !frame.includes("Waitingfor"),
    )
    expect(completed.match(/Workedfor/g)).toHaveLength(1)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15000)

test("recap preferences round-trip through the native settings boundary", async () => {
  const { createSettingsBoundary } = await import("../src-ink/claude-config-panel")
  const patches: Array<{ scope: string; patch: Record<string, unknown> }> = []
  const boundary = createSettingsBoundary({ global: {}, project: {} }, [], [], async (scope, patch) => {
    patches.push({ scope, patch })
  })
  boundary.saveGlobalConfig((config) => ({ ...config, showRecaps: false, showTurnDuration: false }))
  expect(patches).toEqual([{ scope: "global", patch: { showRecaps: false, showTurnDuration: false } }])
  const restored = createSettingsBoundary({ global: patches[0]!.patch, project: {} }, [], [], async () => {})
  expect(restored.getGlobalConfig().showRecaps).toBe(false)
  expect(restored.getGlobalConfig().showTurnDuration).toBe(false)
})

test("a new turn aborts an unfinished recap without blocking input", async () => {
  const current = session("recap-abort", "Recap abort")
  const base = agentsFetch()
  let emit: (event: GlobalEvent) => void = () => {}
  let requested = false
  let aborted = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (/^\/api\/session\/[^/]+\/shell$/.test(pathname)) return Promise.resolve(Response.json({ data: [] }))
      if (pathname === "/session") return Response.json([current])
      if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
      if (pathname === "/global/config") return Response.json({ showRecaps: true })
      if (pathname === `/session/${current.id}/goal`) return Response.json(null)
      if (pathname.endsWith("/btw")) {
        requested = true
        return new Promise<Response>((resolve, reject) => {
          value.signal.addEventListener(
            "abort",
            () => {
              aborted = true
              reject(value.signal.reason)
            },
            { once: true },
          )
        })
      }
      return base(value)
    },
  })
  const status = (type: "busy" | "idle") =>
    emit({
      directory: "D:\\techCode",
      payload: { type: "session.status", properties: { sessionID: current.id, status: { type } } },
    })
  try {
    await waitFor(() => harness.appState()?.sessionID === current.id && harness.appState()?.showRecaps === true)
    status("busy")
    await waitFor(() => harness.appState()?.status[current.id]?.type === "busy")
    const message = assistantMessage(current.id, "Finished the first task.", 100, 100, 0)
    emit({
      directory: "D:\\techCode",
      payload: { type: "message.updated", properties: { info: message.info } },
    } as GlobalEvent)
    for (const part of message.parts)
      emit({
        directory: "D:\\techCode",
        payload: { type: "message.part.updated", properties: { part } },
      } as GlobalEvent)
    status("idle")
    await waitFor(() => requested)
    status("busy")
    await waitFor(() => aborted)
    harness.stdin.write("next task")
    await waitForFrame(harness, (frame) => frame.includes("nexttask"))
    expect(frontScreen(harness)).not.toContain("recap:")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15000)

for (const fullscreen of ["0", "1"]) {
  for (const pending of ["bootstrap", "history"] as const) {
    test(`ctrl+o waits for ${pending} before freezing the transcript (fullscreen=${fullscreen})`, async () => {
      const previous = process.env.CLAUDE_CODE_NO_FLICKER
      process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
      const current = session("transcript-late-history", "Late transcript history")
      const gate = Promise.withResolvers<void>()
      const fallback = agentsFetch()
      let emit: (event: GlobalEvent) => void = () => {}
      const harness = renderTestApp({
        args: { sessionID: current.id },
        trackState: true,
        events: {
          subscribe: async (handler) => {
            emit = handler
            return () => {}
          },
        },
        fetch: async (request, init) => {
          const value = request instanceof Request ? request : new Request(request, init)
          const pathname = new URL(value.url).pathname
          if (pathname === "/config/providers" && pending === "bootstrap") await gate.promise
          if (pathname === "/session") return Response.json([current])
          if (pathname === `/session/${current.id}` && value.method === "GET") return Response.json(current)
          if (pathname === `/session/${current.id}/message`) {
            await gate.promise
            return Response.json([userMessage(current.id, "RESTORED_TRANSCRIPT_HISTORY")])
          }
          return fallback(value)
        },
      })
      try {
        await waitFor(() => frontScreen(harness).includes("Message Stodex"))
        if (pending === "history") await waitFor(() => harness.appState()?.sessionID === current.id)
        harness.stdin.write("\u000f")
        await waitFor(() => frontScreen(harness).includes("Showing detailed transcript"))
        expect(frontScreen(harness)).toContain("Loading conversations…")
        gate.resolve()
        await waitFor(() => frontScreen(harness).includes("RESTORED_TRANSCRIPT_HISTORY"))
        expect(frontScreen(harness)).not.toContain("Loading conversations…")
        const later = assistantMessage(current.id, "NEXT_TRANSCRIPT_TURN", 100, 10, 0, undefined, "late-turn")
        emit({
          directory: "D:\\techCode",
          payload: { type: "message.updated", properties: { info: later.info } },
        } as GlobalEvent)
        for (const part of later.parts) {
          emit({
            directory: "D:\\techCode",
            payload: { type: "message.part.updated", properties: { part } },
          } as GlobalEvent)
        }
        await waitFor(
          () => harness.appState()?.messages[current.id]?.some((item) => item.info.id === later.info.id) === true,
        )
        await Bun.sleep(50)
        expect(frontScreen(harness)).toContain("RESTORED_TRANSCRIPT_HISTORY")
        expect(frontScreen(harness)).not.toContain("NEXT_TRANSCRIPT_TURN")
        for (let index = 0; index < 3; index++) {
          harness.stdin.write("\u000f")
          await waitFor(
            () =>
              frontScreen(harness).includes("Message Stodex") && frontScreen(harness).includes("NEXT_TRANSCRIPT_TURN"),
          )
          harness.stdin.write("\u000f")
          await waitFor(
            () =>
              frontScreen(harness).includes("Showing detailed transcript") &&
              frontScreen(harness).includes("NEXT_TRANSCRIPT_TURN"),
          )
        }
      } finally {
        gate.resolve()
        harness.instance.unmount()
        harness.instance.cleanup()
        if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
        else process.env.CLAUDE_CODE_NO_FLICKER = previous
      }
    }, 15_000)
  }
}
