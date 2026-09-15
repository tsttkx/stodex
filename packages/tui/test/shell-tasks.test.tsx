import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import React, { useState } from "react"
import stripAnsi from "strip-ansi"
import { ShellDetailDialog } from "../src-ink/tasks/ShellDetailDialog"
import { BackgroundTasksDialog } from "../src-ink/tasks/BackgroundTasksDialog"
import { BackgroundTaskStatus, pillLabel } from "../src-ink/tasks/BackgroundTaskStatus"
import type { LocalShellTask } from "../src-ink/tasks/types"
import { useBackgroundShells } from "../src-ink/tasks/useBackgroundShells"
import { MonitorPermission } from "../src-ink/dialogs"
import { UserAgentNotificationMessage } from "../src-claude/components/messages/UserAgentNotificationMessage"
import { renderToolResultMessage } from "../src-claude/tools/MonitorTool/UI"
import { presentationToolFor } from "../src-claude/stodex/presentation-tools"
import type { AppState } from "../src-ink/state"
import { createStore } from "../src-ink/store"
import { captureTransientError, clearTransientError } from "../src-ink/transient-error"

const shell: LocalShellTask = {
  type: "local_bash",
  id: "shell-one",
  sessionID: "session",
  kind: "bash",
  status: "running",
  command: "while ($true) { Start-Sleep -Seconds 3600 }",
  description: "Watch logs",
  startTime: Date.now() - 1000,
}
const emptyOutput = async () => ({ content: "", bytesTotal: 0 })

test("Monitor permission places its description below the script and retains Yes/No and amendment", async () => {
  const command =
    "printf '%s\\n' 'MONITOR_UI_TEST started'\nn=1\nwhile [ \"$n\" -le 9 ]; do\n  sleep 10\n  printf '%s\\n' \"heartbeat $n\"\n  n=$((n + 1))\ndone"
  for (const [key, expected] of [
    ["\r", "once"],
    ["\u001b", "reject"],
    ["amend", "once"],
  ]) {
    const replies: string[] = []
    const feedback: Array<string | undefined> = []
    const harness = renderPanel(
      <MonitorPermission
        input={{ command, description: "MONITOR_UI_TEST heartbeats" }}
        request={{
          id: "permission",
          sessionID: "session",
          permission: "bash",
          patterns: [command],
          always: [],
          metadata: {
            securityCheck: true,
            reason: "Contains shell syntax (string) that cannot be statically analyzed",
          },
        }}
        onReply={(reply, message) => {
          replies.push(reply)
          feedback.push(message)
        }}
      />,
    )
    try {
      const output = await waitForFrame(harness, (text) => text.includes("Tab to amend"))
      expect(output.indexOf("MONITOR_UI_TEST heartbeats")).toBeGreaterThan(output.indexOf("done"))
      expect(output).toContain("Contains shell syntax (string) that cannot be statically analyzed")
      expect(output).toContain("Do you want to proceed?")
      expect(output).toContain("1. Yes")
      expect(output).toContain("2. No")
      expect(output).not.toContain("don't ask")
      expect(output).toContain("Esc to cancel")
      if (key === "amend") {
        harness.stdin.write("\t")
        await waitForFrame(harness, (text) => text.includes("and tell Stodex what to do next"))
        harness.stdin.write("report failures")
        await waitForFrame(harness, (text) => text.includes("report failures"))
        harness.stdin.write("\r")
      } else harness.stdin.write(key)
      await waitFor(() => replies.length === 1)
      expect(replies).toEqual([expected])
      if (key === "amend") expect(feedback).toEqual(["report failures"])
    } finally {
      harness.close()
    }
  }
})

test("Monitor uses native start and notification rows for events, normal end, failure and stop", async () => {
  expect(
    presentationToolFor("Monitor").renderToolUseMessage({ description: "MONITOR_UI_TEST" }, { verbose: false }),
  ).toBe("MONITOR_UI_TEST")
  const summaries = [
    ["", 'Monitor event: "A &amp; B"'],
    ["completed", 'Monitor "MONITOR_UI_TEST" stream ended'],
    ["failed", 'Monitor "MONITOR_UI_TEST" script failed (exit 2)'],
    ["killed", 'Monitor "MONITOR_UI_TEST" stopped'],
  ]
  const harness = renderPanel(
    <>
      {renderToolResultMessage({ taskId: "monitor-one", timeoutMs: 20_000 })}
      {summaries.map(([status, summary]) => (
        <UserAgentNotificationMessage
          key={summary}
          addMargin
          param={{
            type: "text",
            text: `<task-notification><task-id>monitor-one</task-id>${status ? `<status>${status}</status>` : ""}<summary>${summary}</summary><event>private event body</event></task-notification>`,
          }}
        />
      ))}
    </>,
  )
  try {
    const output = await frame(harness)
    expect(output).toContain("Monitor started · task monitor-one · timeout 20s")
    for (const [, summary] of summaries) expect(output).toContain(summary!.replace("&amp;", "&"))
    expect(output).not.toContain("private event body")
    expect(output).not.toContain("<task-notification>")
  } finally {
    harness.close()
  }
})

test("official shell footer counts Monitor processes as shells", async () => {
  expect(pillLabel([shell])).toBe("1 shell")
  expect(pillLabel([shell, { ...shell, id: "second" }])).toBe("2 shells")
  expect(pillLabel([{ ...shell, kind: "monitor" }])).toBe("1 shell")
  expect(pillLabel([shell, { ...shell, id: "monitor", kind: "monitor" }])).toBe("2 shells")
  const harness = renderPanel(<BackgroundTaskStatus tasks={[shell]} selected={false} onOpenDialog={() => {}} />)
  try {
    expect(await frame(harness)).toContain("1 shell")
  } finally {
    harness.close()
  }
})

test("official empty Shell details show the command, runtime and all close/stop shortcuts", async () => {
  for (const [key, expected] of [
    ["x", "stop"],
    ["\u001b[D", "back"],
    ["\r", "close"],
    [" ", "close"],
    ["\u001b", "close"],
  ]) {
    const calls: string[] = []
    const harness = renderPanel(
      <ShellDetailDialog
        shell={shell}
        readOutput={emptyOutput}
        onDone={() => calls.push("close")}
        onBack={() => calls.push("back")}
        onKillShell={() => calls.push("stop")}
      />,
    )
    try {
      const output = await waitForFrame(harness, (text) => text.includes("No output available"))
      expect(output).toContain("Shell details")
      expect(output).toContain("Status: running")
      expect(output).toContain("Runtime:")
      expect(output).toContain(shell.command)
      expect(output).toContain("Esc/Enter/Space to close")
      expect(output).toContain("x to stop")
      expect(output).not.toContain("╭")
      harness.stdin.write(key)
      await waitFor(() => calls.length > 0)
      expect(calls).toEqual([expected])
    } finally {
      harness.close()
    }
  }
})

test("a running shell finishes inside the open detail, refreshes final output, and leaves the footer", async () => {
  const calls: string[] = []
  function Panel() {
    const [task, setTask] = useState(shell)
    return (
      <>
        <BackgroundTaskStatus
          tasks={task.status === "running" ? [task] : []}
          selected={false}
          onOpenDialog={() => {}}
        />
        <BackgroundTasksDialog
          tasks={task.status === "running" ? [task] : []}
          shells={[task]}
          readShellOutput={async (current) => ({
            content: current.status === "running" ? "still running" : "last output",
            bytesTotal: 20,
          })}
          onStopShell={() => setTask({ ...shell, status: "killed", endTime: Date.now(), exitCode: 143 })}
          onDone={() => calls.push("close")}
          onLoadAgent={() => {}}
          onStopAgent={() => {}}
          onStopWorkflow={() => {}}
          onStopDream={() => {}}
          onOpenWorkflow={() => {}}
        />
      </>
    )
  }
  const harness = renderPanel(<Panel />)
  try {
    await waitForFrame(harness, (text) => text.includes("still running"))
    harness.stdin.write("x")
    const output = await waitForFrame(harness, (text) => text.includes("last output"))
    expect(output).toContain("killed (exit code: 143)")
    expect(output).not.toContain("1 shell")
    expect(output).not.toContain("x to stop")
    expect(calls).toEqual([])
    harness.stdin.write("\u001b[D")
    await waitFor(() => calls.length === 1)
  } finally {
    harness.close()
  }
})

test("Monitor variant reuses the detail and limits long output to the source ten-line window", async () => {
  const harness = renderPanel(
    <ShellDetailDialog
      shell={{ ...shell, kind: "monitor", status: "failed", exitCode: 1, endTime: shell.startTime + 2000 }}
      readOutput={async () => ({
        content: Array.from({ length: 80 }, (_, index) => `log-${index}`).join("\n"),
        bytesTotal: 12_000,
      })}
      onDone={() => {}}
    />,
  )
  try {
    const output = await waitForFrame(harness, (text) => text.includes("log-79"))
    expect(output).toContain("Monitor details")
    expect(output).toContain("Script:")
    expect(output).toContain("failed (exit code: 1)")
    expect(output).toContain("Showing 10 lines")
    expect(output).not.toContain("log-69")
    expect(output).not.toContain("x to stop")
  } finally {
    harness.close()
  }
})

test("shell registry polling preserves identical snapshots without rerendering the chat", async () => {
  const counts = { requests: 0, renders: 0 }
  const list = async () => {
    counts.requests++
    return [{ ...shell }]
  }
  const stop = async () => ({ ...shell, status: "killed" as const })
  const store = createStore({ sessionID: shell.sessionID, error: undefined } as AppState)
  captureTransientError(store).set("Provider failure must remain visible")
  let errorUpdates = 0
  store.subscribe(() => {
    errorUpdates++
  })
  const captureError = () => captureTransientError(store)
  function Panel() {
    const { shells } = useBackgroundShells(shell.sessionID, list, stop, captureError)
    counts.renders++
    return <BackgroundTaskStatus tasks={shells} selected={false} onOpenDialog={() => {}} />
  }
  const harness = renderPanel(<Panel />)
  try {
    await waitForFrame(harness, (text) => text.includes("1 shell"))
    const rendered = counts.renders
    await waitFor(() => counts.requests >= 3)
    expect(counts.renders).toBe(rendered)
    expect(store.getState().error).toBe("Provider failure must remain visible")
    expect(errorUpdates).toBe(0)
  } finally {
    harness.close()
  }
})

test.each(["own error", "newer provider error"])("recovered shell polling handles %s ownership", async (owner) => {
  const newerProviderError = owner === "newer provider error"
  const recovered = Promise.withResolvers<LocalShellTask[]>()
  let requests = 0
  const harness = renderShellRegistry(async () => {
    requests++
    if (requests === 1) throw new Error("Shell list unavailable")
    return recovered.promise
  })
  try {
    await waitFor(() => harness.store.getState().error === "Shell list unavailable")
    if (newerProviderError) captureTransientError(harness.store).set("New provider failure")
    await waitFor(() => requests === 2)
    recovered.resolve([])
    await waitFor(() => harness.renders() >= 2)
    expect(harness.store.getState().error).toBe(newerProviderError ? "New provider failure" : undefined)
  } finally {
    recovered.resolve([])
    harness.close()
  }
})

test.each(["interaction", "session"])("late shell polling failure cannot affect a newer %s", async (boundary) => {
  const pending = Promise.withResolvers<LocalShellTask[]>()
  let requests = 0
  let signal: AbortSignal | undefined
  const harness = renderShellRegistry(async (_sessionID, requestSignal) => {
    requests++
    if (requests !== 1) return []
    signal = requestSignal
    return pending.promise
  })
  try {
    await waitFor(() => requests === 1)
    harness.begin(boundary === "session" ? "new-session" : undefined)
    captureTransientError(harness.store).set("Current provider failure")
    pending.reject(new Error("Old shell list failure"))
    await waitFor(() => requests >= 2 && harness.renders() >= 2)
    expect(signal?.aborted).toBe(boundary === "session")
    expect(harness.store.getState().error).toBe("Current provider failure")
  } finally {
    pending.resolve([])
    harness.close()
  }
})

test.each(["interaction", "session"])("late shell stop failure cannot affect a newer %s", async (boundary) => {
  const pending = Promise.withResolvers<LocalShellTask>()
  let stops = 0
  const harness = renderShellRegistry(
    async () => [shell],
    async () => {
      stops++
      return pending.promise
    },
  )
  try {
    await waitForFrame(harness, (text) => text.includes("1 shell"))
    harness.stop(shell)
    expect(stops).toBe(1)
    harness.begin(boundary === "session" ? "new-session" : undefined)
    captureTransientError(harness.store).set("Current provider failure")
    pending.reject(new Error("Old stop failure"))
    await frame(harness)
    expect(harness.store.getState().error).toBe("Current provider failure")
  } finally {
    pending.resolve({ ...shell, status: "killed" })
    harness.close()
  }
})

test("a late successful shell stop cannot clear a newer stop failure", async () => {
  const old = Promise.withResolvers<LocalShellTask>()
  let stops = 0
  const harness = renderShellRegistry(
    async () => [shell],
    async () => {
      stops++
      if (stops === 1) return old.promise
      throw new Error("Current stop failure")
    },
  )
  try {
    await waitForFrame(harness, (text) => text.includes("1 shell"))
    harness.stop(shell)
    harness.begin()
    harness.stop(shell)
    await waitFor(() => harness.store.getState().error === "Current stop failure")
    old.resolve({ ...shell, status: "killed" })
    await frame(harness)
    expect(harness.store.getState().error).toBe("Current stop failure")
  } finally {
    old.resolve({ ...shell, status: "killed" })
    harness.close()
  }
})

test("a late failed shell stop cannot replace the current error's recovery owner", async () => {
  const old = Promise.withResolvers<LocalShellTask>()
  let stops = 0
  const harness = renderShellRegistry(
    async () => [shell],
    async () => {
      stops++
      if (stops === 1) return old.promise
      if (stops === 2) throw new Error("Current stop failure")
      return { ...shell, status: "killed" }
    },
  )
  try {
    await waitForFrame(harness, (text) => text.includes("1 shell"))
    harness.stop(shell)
    harness.begin()
    harness.stop(shell)
    await waitFor(() => harness.store.getState().error === "Current stop failure")
    old.reject(new Error("Late obsolete failure"))
    await frame(harness)
    expect(harness.store.getState().error).toBe("Current stop failure")
    harness.stop(shell)
    await waitForFrame(harness, (text) => !text.includes("1 shell"))
    expect(harness.store.getState().error).toBeUndefined()
  } finally {
    old.resolve({ ...shell, status: "killed" })
    harness.close()
  }
})

test.each(["own error", "newer provider error"])(
  "a successful shell stop retry handles %s ownership",
  async (owner) => {
    const newerProviderError = owner === "newer provider error"
    const recovered = Promise.withResolvers<LocalShellTask>()
    let stops = 0
    const harness = renderShellRegistry(
      async () => [shell],
      async () => {
        stops++
        if (stops === 1) throw new Error("Stop temporarily unavailable")
        return recovered.promise
      },
    )
    try {
      await waitForFrame(harness, (text) => text.includes("1 shell"))
      harness.stop(shell)
      await waitFor(() => harness.store.getState().error === "Stop temporarily unavailable")
      harness.stop(shell)
      if (newerProviderError) captureTransientError(harness.store).set("New provider failure")
      recovered.resolve({ ...shell, status: "killed" })
      await waitForFrame(harness, (text) => !text.includes("1 shell"))
      expect(stops).toBe(2)
      expect(harness.store.getState().error).toBe(newerProviderError ? "New provider failure" : undefined)
    } finally {
      recovered.resolve({ ...shell, status: "killed" })
      harness.close()
    }
  },
)

test("a slow shell output refresh keeps the prior output and never overlaps reads", async () => {
  const reads = { count: 0, signal: undefined as AbortSignal | undefined }
  const pending: { resolve?: (value: { content: string; bytesTotal: number }) => void } = {}
  const readOutput = async (_: LocalShellTask, signal?: AbortSignal) => {
    reads.count++
    if (reads.count === 1) return { content: "previous output", bytesTotal: 15 }
    reads.signal = signal
    return new Promise<{ content: string; bytesTotal: number }>((resolve) => {
      pending.resolve = resolve
    })
  }
  const harness = renderPanel(<ShellDetailDialog shell={shell} readOutput={readOutput} onDone={() => {}} />)
  try {
    await waitForFrame(harness, (text) => text.includes("previous output"))
    await waitFor(() => reads.count === 2)
    // Advance through another real refresh interval while the transport is pending.
    await Bun.sleep(1100)
    const output = await frame(harness)
    expect(output).toContain("previous output")
    expect(output).not.toContain("Loading output")
    expect(reads.count).toBe(2)
  } finally {
    harness.close()
    expect(reads.signal?.aborted).toBe(true)
    pending.resolve?.({ content: "late output", bytesTotal: 11 })
  }
})

function renderShellRegistry(
  list: Parameters<typeof useBackgroundShells>[1],
  stop: Parameters<typeof useBackgroundShells>[2] = async (task) => ({ ...task, status: "killed" }),
) {
  const store = createStore({ sessionID: shell.sessionID, error: undefined } as AppState)
  const captureError = () => captureTransientError(store)
  const controls = { renders: 0, stop: (_task: LocalShellTask) => {}, select: (_sessionID: string) => {} }
  function Panel() {
    const [sessionID, setSessionID] = useState(shell.sessionID)
    const registry = useBackgroundShells(sessionID, list, stop, captureError)
    controls.renders++
    controls.stop = registry.stopShell
    controls.select = setSessionID
    return (
      <BackgroundTaskStatus
        tasks={registry.shells.filter((task) => task.status === "running")}
        selected={false}
        onOpenDialog={() => {}}
      />
    )
  }
  return {
    ...renderPanel(<Panel />),
    store,
    renders: () => controls.renders,
    stop: (task: LocalShellTask) => controls.stop(task),
    begin: (sessionID?: string) => {
      clearTransientError(store)
      if (sessionID === undefined) return
      store.setState((state) => ({ ...state, sessionID }))
      controls.select(sessionID)
    },
  }
}

function renderPanel(node: React.ReactNode) {
  const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 32, isTTY: true })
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
          {
            context: "Select",
            bindings: { up: "select:previous", down: "select:next", enter: "select:accept", escape: "select:cancel" },
          },
        ]),
        warnings: [],
      })}
      subscribeToChanges={() => () => {}}
    >
      <ThemeProvider initialState="dark">{node}</ThemeProvider>
    </KeybindingSetup>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  return {
    stdout,
    stdin,
    chunks,
    close: () => {
      instance.unmount()
      instance.cleanup()
    },
  }
}

async function frame(harness: ReturnType<typeof renderPanel>) {
  await Bun.sleep(10)
  const start = harness.chunks.length
  instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
  await waitFor(() => harness.chunks.length > start)
  // Ink writes blank cells as cursor-right moves during a full redraw.
  return stripAnsi(
    harness.chunks
      .slice(start)
      .join("")
      .replace(/\u001b\[(\d*)C/g, (_, count) => " ".repeat(Number(count || 1))),
  )
}

async function waitForFrame(harness: ReturnType<typeof renderPanel>, check: (text: string) => boolean) {
  let last = ""
  for (let i = 0; i < 80; i++) {
    last = await frame(harness)
    if (check(last)) return last
    await Bun.sleep(25)
  }
  throw new Error(`Missing frame: ${last}`)
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 160; i++) {
    if (check()) return
    await Bun.sleep(25)
  }
  throw new Error("Timed out waiting for UI")
}
