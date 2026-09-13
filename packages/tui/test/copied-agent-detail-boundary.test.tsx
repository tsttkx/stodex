import { describe, expect, test } from "bun:test"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React from "react"
import stripAnsi from "strip-ansi"
import { AsyncAgentDetailDialog } from "../src-ccb/components/tasks/AsyncAgentDetailDialog"
import { InProcessTeammateDetailDialog } from "../src-ccb/components/tasks/InProcessTeammateDetailDialog"
import { AppStoreContext, getDefaultAppState } from "../src-claude/state/AppState"
import { createStore } from "../src-claude/state/store"
import type { LocalAgentTaskState } from "../src-claude/tasks/LocalAgentTask/guards"
import type { AgentToolResult } from "../src-claude/tools/AgentTool/result"

const base = {
  id: "detail-agent",
  description: "Inspect source",
  startTime: Date.now() - 5_000,
  outputFile: "",
  outputOffset: 0,
  notified: false,
  prompt: "Inspect local source",
  lastReportedToolCount: 0,
  lastReportedTokenCount: 0,
}

type DetailState = Pick<LocalAgentTaskState, "status" | "progress" | "result" | "error">

describe.each([
  {
    name: "copied local Agent detail",
    foreground: false,
    render: (state: DetailState, calls: string[]) => (
      <AsyncAgentDetailDialog
        agent={{
          ...base,
          ...state,
          type: "local_agent",
          agentId: "detail-agent",
          agentType: "general",
          retrieved: false,
          isBackgrounded: true,
          pendingMessages: [],
          retain: false,
          diskLoaded: false,
        }}
        onDone={() => calls.push("done")}
        onBack={() => calls.push("back")}
        onKillAgent={() => calls.push("stop")}
      />
    ),
  },
  {
    name: "copied teammate detail",
    foreground: true,
    render: (state: DetailState, calls: string[]) => (
      <InProcessTeammateDetailDialog
        teammate={{
          ...base,
          ...state,
          type: "in_process_teammate",
          identity: {
            agentId: "detail-agent",
            agentName: "researcher",
            teamName: "local-team",
            planModeRequired: false,
            parentSessionId: "local-parent",
          },
          awaitingPlanApproval: false,
          permissionMode: "default",
          pendingUserMessages: [],
          isIdle: false,
          shutdownRequested: false,
        }}
        onDone={() => calls.push("done")}
        onBack={() => calls.push("back")}
        onKill={() => calls.push("stop")}
        onForeground={() => calls.push("foreground")}
      />
    ),
  },
])("$name", (entry) => {
  test("updates unknown, zero, positive and fallback counts without stale cached text", async () => {
    const harness = mount(entry.render({ status: "running" }, []))
    try {
      expect(await frame(harness, "Inspectlocalsource")).not.toContain("tokens")
      harness.rerender(
        entry.render({ status: "completed", result: result(0), progress: { tokenCount: 12, toolUseCount: 1 } }, []),
      )
      const zero = await frame(harness, "0tokens")
      expect(zero).toContain("Completed")
      expect(zero).not.toContain("12tokens")
      harness.rerender(entry.render({ status: "completed", result: result(17) }, []))
      expect(await frame(harness, "17tokens")).toContain("2tools")
      harness.rerender(
        entry.render({ status: "completed", result: result(), progress: { tokenCount: 9, toolUseCount: 1 } }, []),
      )
      expect(await frame(harness, "9tokens")).not.toContain("17tokens")
      harness.rerender(entry.render({ status: "failed", result: result(), error: "Inspect failed" }, []))
      const unknown = await frame(harness, "Inspectfailed")
      expect(unknown).toContain("Failed")
      expect(unknown).not.toContain("tokens")
    } finally {
      harness.cleanup()
    }
  })

  test.each([
    { key: "\r", expected: "done" },
    { key: " ", expected: "done" },
    { key: "\u001b[D", expected: "back" },
    { key: "x", expected: "stop" },
    { key: "\u001b", expected: "done" },
  ])("keeps the $expected callback for $key", async ({ key, expected }) => {
    const calls: string[] = []
    const harness = mount(
      entry.render(
        {
          status: "running",
          progress: {
            tokenCount: 0,
            toolUseCount: 1,
            recentActivities: [{ toolName: "Read", input: { file_path: "src/check.ts" } }],
          },
        },
        calls,
      ),
    )
    try {
      const text = await frame(harness, "Progress")
      expect(text).toContain("Read")
      expect(text).toContain("Inspectlocalsource")
      expect(text).toContain("0tokens")
      harness.stdin.write(key)
      await waitFor(() => calls.length > 0)
      expect(calls).toEqual([expected])
    } finally {
      harness.cleanup()
    }
  })

  test("keeps foreground ownership and disables task controls after completion", async () => {
    const calls: string[] = []
    const harness = mount(entry.render({ status: "running" }, calls))
    try {
      await frame(harness, "Inspectlocalsource")
      harness.stdin.write("f")
      if (entry.foreground) await waitFor(() => calls.length === 1)
      await Bun.sleep(40)
      expect(calls).toEqual(entry.foreground ? ["foreground"] : [])
      harness.rerender(entry.render({ status: "completed", result: result(0) }, calls))
      const completed = await frame(harness, "Completed")
      expect(completed).not.toContain("xstop")
      expect(completed).not.toContain("fforeground")
      harness.stdin.write("xf")
      await Bun.sleep(40)
      expect(calls).toEqual(entry.foreground ? ["foreground"] : [])
      harness.stdin.write("\u001b[D")
      await waitFor(() => calls.includes("back"))
      expect(calls).toEqual(entry.foreground ? ["foreground", "back"] : ["back"])
    } finally {
      harness.cleanup()
    }
  })
})

function result(totalTokens?: number): AgentToolResult {
  return { agentId: "detail-agent", content: [], totalToolUseCount: 2, totalDurationMs: 100, totalTokens }
}

function mount(node: React.ReactNode) {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "0"
  const store = createStore(getDefaultAppState())
  const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const wrap = (node: React.ReactNode) => (
    <KeybindingSetup
      loadBindings={() => ({
        bindings: parseBindings([
          { context: "Confirmation", bindings: { enter: "confirm:yes", escape: "confirm:no" } },
        ]),
        warnings: [],
      })}
      subscribeToChanges={() => () => {}}
    >
      <ThemeProvider initialState="dark">
        <AppStoreContext value={store}>{node}</AppStoreContext>
      </ThemeProvider>
    </KeybindingSetup>
  )
  const instance = renderSync(wrap(node), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  return {
    stdin,
    stdout,
    chunks,
    rerender: (node: React.ReactNode) => instance.rerender(wrap(node)),
    cleanup() {
      instance.unmount()
      instance.cleanup()
      if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
    },
  }
}

async function frame(harness: ReturnType<typeof mount>, expected: string) {
  let text = ""
  for (let attempts = 0; attempts < 80; attempts++) {
    await Bun.sleep(10)
    const start = harness.chunks.length
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
    await waitFor(() => harness.chunks.length > start)
    text = stripAnsi(harness.chunks.slice(start).join("")).replace(/\s/g, "")
    if (text.includes(expected)) return text
    await Bun.sleep(25)
  }
  throw new Error(`Missing ${expected}: ${text}`)
}

async function waitFor(check: () => boolean) {
  for (let attempts = 0; attempts < 100; attempts++) {
    if (check()) return
    await Bun.sleep(20)
  }
  throw new Error("Copied Agent detail update timed out")
}
