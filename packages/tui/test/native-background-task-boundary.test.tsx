import { describe, expect, test } from "bun:test"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React from "react"
import figures from "figures"
import stripAnsi from "strip-ansi"
import { BackgroundTasksDialog } from "../src-claude/components/tasks/BackgroundTasksDialog"
import { AppStoreContext, getDefaultAppState } from "../src-claude/state/AppState"
import { createStore } from "../src-claude/state/store"
import type { TaskStateBase } from "../src-claude/tasks/base"
import type { LocalShellTaskState } from "../src-claude/tasks/LocalShellTask/guards"
import type { TaskState } from "../src-claude/tasks/types"

const base = (id: string): Omit<TaskStateBase, "type"> => ({
  id,
  status: "running",
  description: id,
  startTime: Date.now(),
  outputFile: "",
  outputOffset: 0,
  notified: false,
})

const unattachedTasks: TaskState[] = [
  { ...base("legacy-workflow"), type: "local_workflow", workflowName: "legacy-workflow", workflowFile: "legacy.js" },
  { ...base("legacy-monitor"), type: "monitor_mcp", serverName: "unused", resourceUri: "unused://monitor" },
  {
    ...base("legacy-remote"),
    type: "remote_agent",
    remoteTaskType: "remote-agent",
    sessionId: "unused",
    command: "unused",
    title: "legacy-remote",
    todoList: [],
    log: [],
    pollStartedAt: 0,
  },
]

const copied = await import("../src-ccb/components/tasks/BackgroundTasksDialog")

describe.each([
  { name: "native", component: BackgroundTasksDialog },
  { name: "copied compatibility entry", component: copied.BackgroundTasksDialog },
])("$name", ({ component }) => {
  test.each(unattachedTasks)(
    "native dialog ignores unattached $type rows without opening a missing detail page",
    async (task) => {
      const harness = mount([task])
      try {
        expect(await frame(harness, "Notaskscurrentlyrunning")).not.toContain(task.description)
        harness.stdin.write("\r")
        expect(await frame(harness, "Notaskscurrentlyrunning")).toContain("Backgroundtasks")
        harness.stdin.write("\u001b")
        await waitFor(() => harness.closed.length === 1)
        expect(harness.store.getState().tasks[task.id]).toBe(task)
      } finally {
        harness.cleanup()
      }
    },
  )

  test.each(unattachedTasks)("a stale initial $type detail id leaves the native list usable", async (task) => {
    const harness = mount([task, shell("first-shell", 1), shell("second-shell", 2)], task.id)
    try {
      const text = await frame(harness, "Backgroundtasks")
      expect(text).toContain("first-shell")
      expect(text).toContain("second-shell")
      expect(text).not.toContain(task.description)
      harness.stdin.write("\r")
      await frame(harness, "Shelldetails")
      harness.stdin.write("\u001b[D")
      await frame(harness, "Backgroundtasks")
      expect(harness.closed).toHaveLength(0)
    } finally {
      harness.cleanup()
    }
  })

  test("native shell navigation and stop update only the native task store", async () => {
    const harness = mount([shell("first-shell", 1), shell("second-shell", 2), ...unattachedTasks])
    try {
      await frame(harness, "Backgroundtasks")
      harness.stdin.write("\u001b[B")
      await frame(harness, figures.pointer + "first-shell")
      harness.stdin.write("\r")
      await frame(harness, "Shelldetails")
      harness.stdin.write("\u001b[D")
      await frame(harness, "Backgroundtasks")
      harness.stdin.write("x")
      await waitFor(() => harness.store.getState().tasks["first-shell"]?.status === "killed")
      expect(harness.store.getState().tasks["second-shell"]?.status).toBe("running")
      for (const task of unattachedTasks) expect(harness.store.getState().tasks[task.id]).toBe(task)
      expect(harness.closed).toHaveLength(0)
    } finally {
      harness.cleanup()
    }
  })

  test("native shell monitors retain their existing details and single-task return behavior", async () => {
    const harness = mount([{ ...shell("shell-monitor", 1), kind: "monitor" }])
    try {
      await frame(harness, "Monitordetails")
      harness.stdin.write("\u001b[D")
      await waitFor(() => harness.closed.length === 1)
    } finally {
      harness.cleanup()
    }
  })

  test("native agent, teammate and dream rows remain available alongside local shells", async () => {
    const harness = mount([
      shell("local-shell", 1),
      {
        ...base("local-agent"),
        type: "local_agent",
        agentId: "local-agent",
        agentType: "general",
        prompt: "Read local source",
        retrieved: false,
        lastReportedToolCount: 0,
        lastReportedTokenCount: 0,
        isBackgrounded: true,
        pendingMessages: [],
        retain: false,
        diskLoaded: false,
      },
      {
        ...base("local-dream"),
        type: "dream",
        phase: "starting",
        sessionsReviewing: 1,
        filesTouched: [],
        turns: [],
        priorMtime: 0,
      },
      {
        ...base("local-teammate"),
        type: "in_process_teammate",
        prompt: "Inspect local source",
        identity: {
          agentId: "local-teammate",
          agentName: "local-teammate",
          teamName: "local-team",
          planModeRequired: false,
          parentSessionId: "local-parent",
        },
        awaitingPlanApproval: false,
        permissionMode: "default",
        pendingUserMessages: [],
        isIdle: false,
        shutdownRequested: false,
        lastReportedToolCount: 0,
        lastReportedTokenCount: 0,
      },
    ])
    try {
      const text = await frame(harness, "Localagents")
      expect(text).toContain("local-shell")
      expect(text).toContain("local-agent")
      expect(text).toContain("local-dream")
      expect(text).toContain("Team:local-team")
      expect(text).toContain("local-teammate")
    } finally {
      harness.cleanup()
    }
  })

  function shell(id: string, startTime: number): LocalShellTaskState {
    return {
      ...base(id),
      type: "local_bash",
      command: id,
      startTime,
      isBackgrounded: true,
      shellCommand: null,
      completionStatusSentInAttachment: false,
      lastReportedTotalLines: 0,
    }
  }

  function mount(tasks: TaskState[], initialDetailTaskId?: string) {
    const BackgroundTasksDialog = component
    const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = "0"
    const store = createStore({
      ...getDefaultAppState(),
      tasks: Object.fromEntries(tasks.map((task) => [task.id, task])),
    })
    const closed: Array<string | undefined> = []
    const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 30, isTTY: true })
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    })
    const chunks: string[] = []
    stdout.on("data", (chunk) => chunks.push(chunk.toString()))
    const instance = renderSync(
      <KeybindingSetup
        loadBindings={() => ({
          bindings: parseBindings([
            {
              context: "Confirmation",
              bindings: { up: "confirm:previous", down: "confirm:next", enter: "confirm:yes", escape: "confirm:no" },
            },
          ]),
          warnings: [],
        })}
        subscribeToChanges={() => () => {}}
      >
        <ThemeProvider initialState="dark">
          <AppStoreContext value={store}>
            <BackgroundTasksDialog
              onDone={(message) => closed.push(message)}
              initialDetailTaskId={initialDetailTaskId}
            />
          </AppStoreContext>
        </ThemeProvider>
      </KeybindingSetup>,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        patchConsole: false,
      },
    )
    return {
      stdin,
      stdout,
      chunks,
      closed,
      store,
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
    throw new Error("Native background task update timed out")
  }
})
