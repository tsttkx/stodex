import { expect, spyOn, test } from "bun:test"
import React from "react"
import chalk from "chalk"
import { PassThrough } from "node:stream"
import { Box, Text, instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import type { GlobalEvent } from "@stodex-ai/sdk/v2"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import type { StylePool } from "../../ink/src/core/screen"
import { WorkflowsPanel } from "../src-ccb/workflow/panel/WorkflowsPanel"
import { WorkflowNavigationContext, type WorkflowNavigation } from "../src-ccb/workflow/panel/navigation"
import { WorkflowStatusRows } from "../src-ink/workflow/WorkflowStatusRows"
import { CoordinatorTaskPanel } from "../src-ink/CoordinatorAgentStatus"
import type { LocalWorkflowTask } from "../src-ink/tasks/types"
import type { RunProgress } from "../src-ccb/workflow/progress/store"
import { TuiApp } from "../src-ink/app"
import { AppStateProvider, useAppState, type MessageBundle } from "../src-ink/state"
import { TuiConfig } from "../src-ink/config"
import type { TuiInput } from "../src-ink/types"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"
import { DEFAULT_BINDINGS } from "../src-ink/claude/defaultBindings"

const loadBindings = () => ({ bindings: parseBindings(DEFAULT_BINDINGS), warnings: [] })
const subscribeToChanges = () => () => {}

test("cancelling Static Workflow stays in the active list until cancellation completes", async () => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const state = { status: "cancelling" }
  fixture.input.fetch = async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : request.toString())
    if (url.pathname === "/experimental/dynamic-workflow/state") return Response.json({ runs: [], named: [] })
    if (url.pathname === "/experimental/coordinator/state") {
      const run = {
        execution: { id: "stopping-run", label: "stopping-run", status: state.status, graphRevision: 1, createdAt: 1 },
        tasks: [{ id: "finish", title: "Finish", status: "running", phase: 1, phaseName: "Finish", waitReason: "Workflow stopping" }],
        jobs: [{ id: "stopping-agent", taskID: "finish", role: "worker", status: state.status === "cancelling" ? "running" : "cancelled" }],
      }
      return Response.json({ ...run, executions: state.status === "cancelling" || url.searchParams.has("history") ? [run] : [] })
    }
    return read(request, init)
  }
  const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>, 130, 30)
  try {
    await waitFor(harness, (text) => text.includes("Message Stodex"))
    await press(harness, "/workflow")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    expect(harness.frame()).toContain("stopping-run")
    expect(harness.frame()).not.toContain("stopped")
    state.status = "cancelled"
    fixture.events.emit?.({ directory: fixture.root.directory, payload: {
      type: "coordinator.updated", properties: { directory: fixture.root.directory, executionID: "stopping-run", status: "cancelled" },
    } })
    await waitFor(harness, (text) => text.includes("No active workflows"))
    await press(harness, "h")
    await waitFor(harness, (text) => text.includes("Workflow history") && text.includes("stopping-run"))
    expect(harness.frame()).toContain("stopped")
  } finally {
    harness.cleanup()
  }
})

test.each([0, 2])("Static planning remains running after graph revision %s while paused Agents keep their own state", async (graphRevision) => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const planning = ["coordinator", "architect"].map((role) => ({
    ...fixture.root, id: `planning-${role}`, parentID: fixture.root.id,
    metadata: { staticWorkflow: { executionID: "planning-status", role, status: "running" } },
  }))
  fixture.input.fetch = async (request, init) => {
    const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
    if (pathname === "/session") return Response.json([fixture.root, ...planning])
    if (pathname === "/session/status") return Response.json(Object.fromEntries(planning.map((session) => [session.id, { type: "busy" }])))
    if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ runs: [], named: [] })
    if (pathname === "/experimental/coordinator/state") return Response.json({
      execution: { id: "planning-status", label: "planning-status", status: "paused", graphRevision, createdAt: 1 },
      tasks: [{ id: "held", title: "Held work", phase: 1, phaseName: "Foundation", status: "waiting" }],
      jobs: [{ id: "held-agent", taskID: "held", role: "worker", status: "paused" }],
    })
    return read(request, init)
  }
  const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>, 140, 30)
  try {
    await waitFor(harness, (text) => text.includes("planning-status"))
    expect(harness.frame()).not.toContain("Ⅱ")
    await press(harness, "/workflow")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    expect(harness.frame()).toContain("3 agents · running")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Phases"))
    expect(harness.frame()).toContain("• coordinator")
    expect(harness.frame()).toContain("• architect")
    expect(harness.frame()).toContain("Ⅱ worker #1")
    await press(harness, "\r")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Running · coordinator"))
    expect(harness.frame()).not.toContain("Paused · coordinator")
  } finally { harness.cleanup() }
}, 30000)

test("Static Agent rows distinguish production, task review, and phase review without replacing the task title", async () => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  fixture.input.fetch = async (request, init) => {
    const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
    if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ runs: [], named: [] })
    if (pathname === "/experimental/coordinator/state") return Response.json({
      execution: { id: "review-identity", label: "review-identity", status: "active", graphRevision: 2, createdAt: 1 },
      tasks: [{ id: "same-task", title: "相同任务标题", phase: 1, phaseName: "Validation", status: "review_ready" }],
      jobs: [
        { id: "worker-second", taskID: "same-task", role: "worker", status: "completed", createdAt: 3 },
        { id: "reviewer-first", taskID: "same-task", role: "reviewer", status: "completed", createdAt: 2 },
        { id: "First run-child-1", taskID: "same-task", role: "worker", status: "completed", createdAt: 1 },
        { id: "reviewer-second", taskID: "same-task", role: "reviewer", status: "running", createdAt: 4 },
        { id: "phase-review", taskID: "phase-1", role: "architect", status: "running", createdAt: 5 },
      ],
    })
    return read(request, init)
  }
  const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>, 150, 32)
  try {
    await waitFor(harness, (text) => text.includes("review-identity"))
    await press(harness, "/workflow")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Phases"))
    for (const label of ["worker #1", "worker #2", "reviewer #1", "reviewer #2"])
      expect(harness.frame()).toContain(`${label} · 相同任务标题`)
    expect(harness.frame()).toContain("architect #1 · Validation")
    expect(harness.frame()).toContain("Validation 3/5")
    await press(harness, "\r")
    await press(harness, "\x1b[B")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Scope · Task review"))
    expect(harness.frame()).toContain("Completed · reviewer #1")
    expect(harness.frame()).toContain("Task · review ready")
    await press(harness, "\x1b[B")
    await press(harness, "\x1b[B")
    await press(harness, "\x1b[B")
    await waitFor(harness, (text) => text.includes("Scope · Phase review"))
    expect(harness.frame()).toContain("Running · architect #1")
  } finally { harness.cleanup() }
}, 30000)

test("Static Workflow Agent detail does not offer or trigger question recovery on q", async () => {
  const run = { ...workflow("Original workflow"), kind: "static" as const }
  const calls: string[] = []
  const adapter = {
    runs: [run],
    activeRunId: run.runId,
    kill: () => { calls.push("kill") },
    killAgent: () => { calls.push("killAgent"); return true },
    restartAgent: () => { calls.push("restartAgent") },
    pause: () => { calls.push("pause") },
    relaunch: async () => { calls.push("relaunch"); return run.runId },
  }
  const panel = mount(<WorkflowsPanel onDone={() => { calls.push("done") }} adapter={adapter} />, 120, 24)
  try {
    await press(panel, "\r")
    await press(panel, "\r")
    await waitFor(panel, (text) => text.includes("Outcome"))
    expect(panel.frame()).not.toContain("q 继续回答")
    await press(panel, "q")
    await press(panel, "q")
    expect(calls).toEqual([])
    expect(panel.frame()).toContain("Outcome")
    expect(panel.frame()).not.toContain("q 继续回答")
  } finally { panel.cleanup() }
})

test.each(["r", "n"])("terminal Dynamic Workflow %s launches once and opens the resulting run", async (key) => {
  const run = { ...workflow("Recover workflow"), kind: "dynamic" as const, status: "failed" as const }
  const pending = Promise.withResolvers<string>()
  const calls: unknown[] = []
  const adapter = {
    runs: [run], startAtList: true, loadHistory: async () => {},
    relaunch: async (runId: string, mode: "resume" | "rerun") => {
      calls.push({ runId, mode })
      return pending.promise
    },
  }
  const panel = mount(<WorkflowsPanel onDone={() => {}} adapter={adapter} />, 100, 24)
  try {
    await press(panel, "h")
    await waitFor(panel, (text) => text.includes("r resume") && text.includes("n rerun"))
    await press(panel, key)
    await press(panel, key)
    expect(calls).toEqual([{ runId: run.runId, mode: key === "r" ? "resume" : "rerun" }])
    const runId = key === "r" ? run.runId : "wfr_new_run"
    adapter.runs = [{ ...run, runId, status: "failed" }]
    panel.rerender(<WorkflowsPanel onDone={() => {}} adapter={adapter} />)
    pending.resolve(runId)
    await waitFor(panel, (text) => text.includes("Phases") && text.includes("Recover workflow"))
    await press(panel, "\x1b")
    await waitFor(panel, (text) => text.includes("h history"))
  } finally { panel.cleanup() }
})

test("terminal Static Workflow does not expose Dynamic resume or rerun", async () => {
  const calls: string[] = []
  const run = { ...workflow("Static history"), kind: "static" as const, status: "completed" as const }
  const panel = mount(<WorkflowsPanel onDone={() => {}} adapter={{
    runs: [run], startAtList: true, loadHistory: async () => {},
    relaunch: async (_id, mode) => { calls.push(mode); return run.runId },
  }} />, 100, 24)
  try {
    await press(panel, "h")
    await waitFor(panel, (text) => text.includes("Static history"))
    expect(panel.frame()).not.toContain("n rerun")
    await press(panel, "r")
    await press(panel, "n")
    expect(calls).toHaveLength(0)
  } finally { panel.cleanup() }
})

test("a pending relaunch survives the permission overlay and returns to the new Workflow", async () => {
  const run = { ...workflow("Approval recovery"), kind: "dynamic" as const, status: "failed" as const }
  const pending = Promise.withResolvers<string>()
  const navigation: { current: WorkflowNavigation | undefined } = { current: undefined }
  const calls: string[] = []
  const adapter = {
    runs: [run], startAtList: true, loadHistory: async () => {},
    relaunch: async (_id: string, mode: "resume" | "rerun") => { calls.push(mode); return pending.promise },
  }
  const view = () => <WorkflowNavigationContext.Provider value={navigation}>
    <WorkflowsPanel onDone={() => {}} adapter={adapter} />
  </WorkflowNavigationContext.Provider>
  const panel = mount(view(), 100, 24)
  try {
    await press(panel, "h")
    await press(panel, "n")
    expect(calls).toEqual(["rerun"])
    panel.rerender(<Text>Run workflow?</Text>)
    await waitFor(panel, (text) => text.includes("Run workflow?"))
    panel.rerender(view())
    await waitFor(panel, (text) => text.includes("Workflow history"))
    await press(panel, "n")
    expect(calls).toHaveLength(1)
    adapter.runs = [{ ...run, runId: "wfr_approved" }]
    panel.rerender(view())
    pending.resolve("wfr_approved")
    await waitFor(panel, (text) => text.includes("Phases") && text.includes("Approval recovery"))
    expect(navigation.current?.activeRunId).toBe("wfr_approved")
    expect(navigation.current?.pendingLaunch).toBeUndefined()
  } finally { panel.cleanup() }
})

test.each(["dynamic", "static", "monitor", "bash"] as const)(
  "terminal title tracks background %s while the host is idle",
  async (kind) => {
    const previousTitle = process.title
    const fixture = appFixture()
    const read = fixture.input.fetch!
    const state = { status: "running" as "running" | "completed" | "failed" | "killed" | "paused" }
    fixture.input.fetch = async (request, init) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/experimental/dynamic-workflow/state")
        return Response.json({ named: [], runs: kind === "dynamic" ? [{ ...fixture.run, status: state.status }] : [] })
      if (pathname === "/experimental/coordinator/state" && kind === "static")
        return Response.json({
          execution: {
            id: "background-title-static",
            label: "Background Static",
            status: state.status === "running" ? "active" : state.status === "killed" ? "cancelled" : state.status,
            graphRevision: 1,
            createdAt: fixture.run.startedAt,
          },
          tasks: [],
          jobs: [],
        })
      if (pathname === `/api/session/${fixture.root.id}/shell`)
        return Response.json({
          data:
            kind === "monitor" || kind === "bash"
              ? [
                  {
                    id: "background-title-shell",
                    sessionID: fixture.root.id,
                    kind,
                    command: "BACKGROUND_TITLE_TEST",
                    description: "Background title test",
                    status: state.status,
                    startTime: fixture.run.startedAt,
                  },
                ]
              : [],
        })
      return read(request, init)
    }
    const harness = mount(
      <ClaudeAppStateProvider>
        <AppStateProvider input={fixture.input}>
          <TuiApp input={fixture.input} onExit={() => {}} />
        </AppStateProvider>
      </ClaudeAppStateProvider>,
      100,
      30,
    )
    const title = () =>
      process.platform === "win32"
        ? process.title
        : [...harness.writes.join("").matchAll(/\x1b\]0;([^\x07]*)\x07/g)].at(-1)?.[1]
    const refresh = () => {
      if (kind === "dynamic")
        fixture.events.emit?.({
          directory: fixture.root.directory,
          payload: {
            type: "dynamic-workflow.updated",
            properties: { directory: fixture.root.directory, runId: fixture.run.runId },
          },
        })
      if (kind === "static")
        fixture.events.emit?.({
          directory: fixture.root.directory,
          payload: {
            type: "coordinator.updated",
            properties: {
              directory: fixture.root.directory,
              executionID: "background-title-static",
              status: state.status,
            },
          },
        })
    }
    try {
      await waitFor(harness, () => /^[◐◓◑◒] Workflow navigation$/.test(title() ?? ""))
      await press(harness, "\x1b[O")
      const blurredTitle = title()
      await waitFor(harness, () => title() !== blurredTitle && /^[◐◓◑◒] /.test(title() ?? ""))
      for (const key of kind === "static" || kind === "dynamic" ? "/workflow" : "/tasks") await press(harness, key, 10)
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes(kind === "static" || kind === "dynamic" ? "h history" : "BACKGROUND_TITLE_TEST"))
      expect(title()).toMatch(/^[◐◓◑◒] Workflow navigation$/)
      await press(harness, "\x1b")
      for (const status of [
        "completed",
        "failed",
        "killed",
        ...(kind === "static" ? ["paused" as const] : []),
      ] as const) {
        state.status = status
        refresh()
        await waitFor(harness, () => title() === "✳ Workflow navigation")
        state.status = "running"
        refresh()
        await waitFor(harness, () => /^[◐◓◑◒] Workflow navigation$/.test(title() ?? ""))
      }
    } finally {
      harness.cleanup()
      if (process.platform === "win32") process.title = previousTitle
    }
  },
  30000,
)

test("completed Workflow phases and tasks use checks", async () => {
  const run = workflow("Completed workflow")
  run.status = "completed"
  run.agentCount = 1
  run.declaredPhases = ["Research"]
  run.agents = [{ ...run.agents[0]!, phase: "Research", status: "done", resultKind: "ok", label: "Research result" }]
  const panel = mount(<WorkflowsPanel onDone={() => {}} adapter={{ runs: [run], retainedRunId: run.runId }} />, 100, 24)
  try {
    await waitFor(panel, (text) => text.includes("Phases"))
    expect(panel.frame()).toContain("✓ Research 1/1")
    expect(panel.frame()).toContain("✓ Research result")
    expect(panel.frame()).not.toContain("● Research")
    await press(panel, "\x1b[C")
    await press(panel, "\x1b[C")
    expect(panel.frame()).toContain("✓ Completed")
  } finally {
    panel.cleanup()
  }
})

test.each(["static", "dynamic"] as const)("%s Workflow lists use normal text with selection and status colors", async (kind) => {
  const level = chalk.level
  chalk.level = 3
  const run = workflow("List colors")
  run.kind = kind
  run.declaredPhases = ["Research", "Design"]
  run.agents = [
    { ...run.agents[0]!, phase: "Research", label: "First Agent", model: "grok-4.6", tokenCount: 12000, status: "done", resultKind: "ok" },
    { ...run.agents[1]!, phase: "Research", label: "Second Agent", model: "grok-4.6", tokenCount: 13000 },
  ]
  const harness = mount(<WorkflowsPanel onDone={() => {}} adapter={{ runs: [run] }} />, 100, 24)
  const styles = (label: string) => {
    const lines = harness.frame().split("\n")
    const row = lines.findIndex((line) => line.includes(label))
    expect(row).toBeGreaterThanOrEqual(0)
    return JSON.stringify(harness.ink.stylePool.get(cellAt(harness.ink.frontFrame.screen, lines[row]!.indexOf(label), row)!.styleId))
  }
  try {
    await waitFor(harness, (text) => text.includes("Second Agent"))
    expect(styles("Design")).toBe(styles("Second Agent"))
    expect(styles("Second Agent")).not.toMatch(/38;2|\\u001b\[2m/)
    expect(styles("Research 1/2")).toContain("38;2;177;185;249")
    expect(styles("✓")).toContain("38;2;78;186;101")
    await press(harness, "\x1b[C")
    expect(styles("First Agent")).toContain("38;2;177;185;249")
    expect(styles("Second Agent")).not.toMatch(/38;2|\\u001b\[2m/)
    await press(harness, "\x1b[C")
    expect(styles("Second Agent")).not.toMatch(/38;2|\\u001b\[2m/)
  } finally {
    harness.cleanup()
    chalk.level = level
  }
})

test("the ordinary Agent footer keeps its completed green dot", async () => {
  const level = chalk.level
  chalk.level = 3
  const footer = mount(
    <CoordinatorTaskPanel
      tasks={[
        {
          type: "local_agent",
          id: "child",
          isBackgrounded: true,
          name: "general-purpose",
          description: "AGENT_STALL_UI_TEST",
          status: "completed",
          startTime: 0,
          endTime: 107000,
          tokenCount: 3900,
          toolUseCount: 0,
          queuedCount: 0,
        },
      ]}
      onViewMain={() => {}}
      onViewAgent={() => {}}
    />,
    100,
    8,
  )
  try {
    await waitFor(footer, (text) => text.includes("AGENT_STALL_UI_TEST"))
    const lines = footer.frame().split("\n")
    const row = lines.findIndex((line) => line.includes("general-purpose"))
    const column = lines[row]!.indexOf("●")
    expect(column).toBeGreaterThanOrEqual(0)
    expect(lines[row]).not.toContain("✓")
    const cell = cellAt(footer.ink.frontFrame.screen, column, row)!
    expect(JSON.stringify(footer.ink.stylePool.get(cell.styleId))).toContain("38;2;78;186;101")
  } finally {
    footer.cleanup()
    chalk.level = level
  }
})

test.each(["static", "dynamic"] as const)(
  "%s Workflow pages share aligned frames and screenshot columns",
  async (kind) => {
    const run = workflow("bilibili-recsys-design")
    run.kind = kind
    run.description = "调研B站热搜数据与推荐系统方案，产出可落地MVP设计（不写代码）"
    run.declaredPhases = ["Research", "Design", "Critique"]
    run.agentCount = 4
    run.agents = ["research:hotsearch", "research:recsys", "research:repo", "research:stack"].map((label, index) => ({
      ...run.agents[index]!,
      label,
      phase: "Research",
      model: "grok-4.6",
      tokenCount: 0,
      toolCount: 4,
      startedAt: Date.now() - 45000,
      updatedAt: Date.now() - 32000,
      prompt: [
        "Investigate public Bilibili data sources.",
        "",
        ...Array.from({ length: 12 }, (_, i) => `PROMPT_LINE_${i}`),
      ].join("\n"),
      activity: Array.from({ length: 4 }, (_, i) => ({ label: `WebSearch(source ${i})`, status: "running" })),
    }))
    const harness = mount(<WorkflowsPanel availableRows={28} onDone={() => {}} adapter={{ runs: [run] }} />, 120, 28)
    const geometry = () => {
      const lines = harness.frame().split("\n")
      const top = lines.findIndex((line) => line.includes("╭"))
      const bottom = lines.findIndex((line) => line.includes("╰"))
      const left = lines[top]!.indexOf("╭")
      const right = lines[top]!.indexOf("╮")
      const divider = lines[top]!.indexOf("┬")
      expect(lines[bottom]!.indexOf("╰")).toBe(left)
      expect(lines[bottom]!.indexOf("╯")).toBe(right)
      for (const line of lines.slice(top + 1, bottom)) {
        expect(line[left]).toBe("│")
        expect(line[divider]).toBe("│")
        expect(line[right]).toBe("│")
      }
      expect(lines[bottom + 1]!.indexOf("↑/↓")).toBe(left)
      expect(lines[1]!.indexOf(run.workflowName)).toBe(left)
      return { lines, top, bottom, left, right, divider }
    }
    try {
      await waitFor(harness, (text) => text.includes("Phases"))
      const phases = geometry()
      expect(phases.lines[phases.top]!.indexOf("Phases")).toBe(phases.left + 2)
      expect(phases.lines[phases.top + 1]!.indexOf("❯ 1 Research")).toBe(phases.left + 2)
      const models = phases.lines.filter((line) => line.includes("grok-4.6")).map((line) => line.indexOf("grok-4.6"))
      expect(models).toHaveLength(4)
      expect(new Set(models).size).toBe(1)
      await Bun.write(`../../.tmp/workflow-aligned-${kind}-phases.txt`, harness.frame())
      await press(harness, "\x1b[C")
      const agents = geometry()
      expect(agents.divider).toBe(phases.divider)
      expect(agents.right).toBe(phases.right)
      expect(agents.lines[agents.top + 1]!.indexOf("❯• research:hotsearch")).toBe(agents.divider + 2)
      await Bun.write(`../../.tmp/workflow-aligned-${kind}-agents.txt`, harness.frame())
      await press(harness, "\x1b[C")
      const detail = geometry()
      expect(detail.right).toBe(phases.right)
      expect(detail.top).toBe(phases.top)
      expect(detail.bottom).toBe(phases.bottom)
      expect(detail.lines.find((line) => line.includes("Prompt ·"))!.indexOf("Prompt")).toBe(detail.divider + 2)
      expect(detail.lines.find((line) => line.includes("• WebSearch"))!.indexOf("• WebSearch")).toBe(detail.divider + 4)
      expect(harness.frame()).toContain("… 12 more lines")
      await Bun.write(`../../.tmp/workflow-aligned-${kind}-detail.txt`, harness.frame())
      await press(harness, "\x1b[C")
      expect(harness.frame()).toContain("↵ expand")
      expect(harness.frame()).not.toContain("collapse")
      await press(harness, "\r")
      const expanded = geometry()
      expect(expanded.divider).toBe(detail.divider)
      expect(expanded.top).toBe(detail.top)
      expect(expanded.bottom).toBe(detail.bottom)
      expect(expanded.lines[expanded.bottom]).toContain(" of ")
      expect(expanded.lines[expanded.bottom + 1]).not.toContain(" of ")
      expect(harness.frame()).not.toContain("… 12 more lines")
      await Bun.write(`../../.tmp/workflow-aligned-${kind}-expanded.txt`, harness.frame())
      await press(harness, "\x1bOC")
      expect(harness.frame()).toContain("collapse")
      await press(harness, "\x1b")
      expect(harness.frame()).toContain("↵ expand")
      expect(geometry().divider).toBe(detail.divider)
    } finally {
      harness.cleanup()
    }
  },
  // Four page snapshots, disk artifacts and keyboard transitions each retain their own bounded waits.
  15000,
)

test.each([
  { runtimeError: false, status: undefined },
  { runtimeError: true, status: undefined },
  { runtimeError: false, status: "failed" },
  { runtimeError: false, status: "recovering" },
  { runtimeError: false, status: "cancelled" },
  { runtimeError: false, status: undefined, staleError: true },
])("Static planning displays terminal causes without treating recovery as failure: %j", async ({ runtimeError, status, staleError }) => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const child = {
    ...fixture.root, id: "planning-coordinator", parentID: fixture.root.id, title: "Plan (@coordinator subagent)",
    metadata: { staticWorkflow: { executionID: "failed-plan", role: "coordinator", status: "running" } },
  }
  const execution = { id: "failed-plan", label: "csp-s-final-exam", status: "paused", graphRevision: 0, createdAt: Date.now() - 10_000 }
  fixture.input.fetch = async (request, init) => {
    const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
    if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ runs: [], named: [] })
    if (pathname === "/experimental/coordinator/state") return Response.json({ execution, tasks: [], jobs: [] })
    if (pathname === `/session/${fixture.root.id}/children`) return Response.json([child])
    if (pathname === `/session/${child.id}`) return Response.json(child)
    if (pathname === `/session/${child.id}/message`) return Response.json([{
      info: { id: "planning-failure", sessionID: child.id, role: "assistant", parentID: "planning-prompt",
        modelID: "test", providerID: "test", mode: "coordinator", agent: "coordinator",
        path: { cwd: fixture.root.directory, root: fixture.root.directory }, time: { created: 1, completed: 2 },
        cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [...(staleError ? [{ id: "stale-read", messageID: "planning-failure", sessionID: child.id, type: "tool", callID: "recovered-read", tool: "read",
        state: { status: "error", input: {}, error: "RECOVERED_OLD_READ_ERROR", time: { start: 0, end: 1 } },
      }] : []), { id: "planning-tool", messageID: "planning-failure", sessionID: child.id, type: "tool", callID: "notify-failure", tool: "coordinator_planning",
        state: { status: "completed", title: "Static Workflow failed", input: { action: "notify_main", kind: "failed", message: "PATH_CONFLICT: requested directory differs from the bound workspace." },
          output: "Notification delivered", metadata: status ? { status } : {}, time: { start: 1, end: 2 } },
      }, ...(runtimeError ? [{ id: "runtime-tool", messageID: "planning-failure", sessionID: child.id, type: "tool", callID: "failed-read", tool: "read",
        state: { status: "error", input: {}, error: "ACTUAL_RUNTIME_FAILURE", time: { start: 2, end: 3 } },
      }] : [])],
    }])
    if (pathname === "/session/status") return Response.json({ [child.id]: { type: "busy" } })
    return read(request, init)
  }
  const harness = mount(
    <ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
      <TuiApp input={fixture.input} onExit={() => {}} />
    </AppStateProvider></ClaudeAppStateProvider>, 130, 30,
  )
  try {
    await waitFor(harness, (text) => text.includes("◯ csp-s-final-exam"))
    child.metadata.staticWorkflow.status = status === "recovering" ? "running" : status === "cancelled" ? "cancelled" : "failed"
    if (status === "cancelled") execution.status = "cancelled"
    fixture.events.emit?.({ directory: fixture.root.directory, payload: { type: "session.updated", properties: { info: child } } })
    if (status !== "cancelled") await waitFor(harness, (text) => text.includes(status === "recovering" ? "◯ csp-s-final-exam" : "✗ csp-s-final-exam"))
    for (const key of "/workflow") await press(harness, key, 10)
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    if (status !== "recovering") {
      await waitFor(harness, (text) => text.includes("No active workflows"))
      await press(harness, "h")
      await waitFor(harness, (text) => text.includes("Workflow history") && text.includes("csp-s-final-exam"))
    }
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Phases") && text.includes(status === "recovering" || status === "cancelled" ? "coordinator" : "failed"))
    await press(harness, "\r")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Outcome") && text.includes(status === "recovering" ? "Still running" : status === "cancelled" ? "No outcome available" : runtimeError ? "ACTUAL_RUNTIME_FAILURE" : "PATH_CONFLICT"))
    if (status === "recovering" || status === "cancelled") expect(harness.frame()).not.toContain("PATH_CONFLICT")
    expect(execution.status).toBe(status === "cancelled" ? "cancelled" : "paused")
    expect(fixture.requests.some((path) => path.includes("control"))).toBe(false)
  } finally { harness.cleanup() }
}, 30_000)

test("failed Workflow footer shows its terminal glyph and frozen elapsed time", async () => {
  const task: LocalWorkflowTask = {
    type: "local_workflow", id: "failed-plan", workflowKind: "static", workflowName: "csp-s-final-exam",
    description: "Planning failed", summary: "0/2 agents", status: "failed",
    startTime: 1_000, endTime: 31_000, agentCount: 2,
  }
  const harness = mount(<WorkflowStatusRows tasks={[task]} onOpen={() => {}} />, 110, 8)
  try {
    await waitFor(harness, (text) => text.includes("✗ csp-s-final-exam") && text.includes("30s"))
    expect(harness.frame()).not.toContain("◯")
    expect(harness.frame()).not.toContain("x to stop")
  } finally { harness.cleanup() }
})

test.each(["static", "dynamic"] as const)("%s footer reserves counters and ellipsizes CJK text", async (kind) => {
  const task: LocalWorkflowTask = {
    type: "local_workflow",
    id: "run",
    workflowKind: kind,
    workflowName: "近7天中国平台热点舆论调研",
    description: "从近7天热点中筛选主题，采集中国主要内容平台的公开舆论并综合分析".repeat(4),
    summary: "11/11 agents",
    status: "killed",
    startTime: 0,
    endTime: 2_080_000,
    tokenCount: 668600,
    agentCount: 11,
  }
  const harness = mount(<WorkflowStatusRows tasks={[task]} onOpen={() => {}} />, 110, 8)
  try {
    await waitFor(harness, (text) => text.includes("◯"))
    const line = harness
      .frame()
      .split("\n")
      .find((line) => line.includes("◯"))!
    expect(line).toContain("◯ 近7天中国平台热点舆论调研")
    expect(line).toContain("… ")
    expect(line).toContain("11/11 agents done · 34m 40s · ↓ 668.6k tokens")
    expect(line.trimEnd().endsWith("tokens")).toBe(true)
    expect(
      harness
        .frame()
        .split("\n")
        .filter((line) => line.trim()),
    ).toHaveLength(1)
    await Bun.write(`../../.tmp/workflow-footer-${kind}.txt`, harness.frame())
  } finally {
    harness.cleanup()
  }
})

test.each([40, 60, 180])("Workflow footer keeps a long name on one line at %s columns", async (columns) => {
  const task: LocalWorkflowTask = {
    type: "local_workflow",
    id: "run",
    workflowKind: "dynamic",
    workflowName: "近7天中国平台热点舆论调研".repeat(10),
    description: "调研",
    summary: "11/11 agents",
    status: "running",
    startTime: 0,
    endTime: 2_080_000,
    tokenCount: 668600,
    agentCount: 11,
  }
  const harness = mount(
    <Box paddingX={2}>
      <WorkflowStatusRows tasks={[task]} selectedID="run" onOpen={() => {}} />
    </Box>,
    columns,
    8,
  )
  try {
    await waitFor(harness, (text) => text.includes("◯"))
    const lines = harness
      .frame()
      .split("\n")
      .filter((line) => line.trim())
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("❯ ◯")
    expect(lines[0]).toContain("… ")
    expect(lines[0]).toContain("11/11 agents")
    if (columns >= 60) expect(lines[0]).toContain("↓ 668.6k tokens")
  } finally {
    harness.cleanup()
  }
})

test.each(["static", "dynamic"] as const)("%s Workflow footer and Agent detail display million tokens", async (kind) => {
  const task: LocalWorkflowTask = {
    type: "local_workflow", id: "million-tokens", workflowKind: kind, workflowName: "million-tokens",
    summary: "46/50 agents", status: "running", startTime: 0, endTime: 6_883_000,
    tokenCount: 1_810_600, agentCount: 50,
  }
  const footer = mount(<WorkflowStatusRows tasks={[task]} onOpen={() => {}} />, 110, 8)
  try {
    await waitFor(footer, (text) => text.includes("46/50 agents done · 1h 54m 43s · ↓ 1.8m tokens"))
    expect(footer.frame()).not.toContain("1810.6k")
    expect(footer.frame().split("\n").filter((line) => line.trim())).toHaveLength(1)
  } finally { footer.cleanup() }

  const run = workflow("Million tokens")
  run.kind = kind
  run.agents = [{ ...run.agents[0]!, tokenCount: 1_810_600 }]
  const panel = mount(<WorkflowsPanel onDone={() => {}} adapter={{ runs: [run] }} />, 120, 24)
  try {
    await waitFor(panel, (text) => text.includes("Phases"))
    await press(panel, "\r")
    await press(panel, "\r")
    await waitFor(panel, (text) => text.includes("1.8m tok"))
    expect(panel.frame()).not.toContain("1810.6k")
  } finally { panel.cleanup() }
})

test("Workflow shows declared pending stages while its prerequisite agent is still running", async () => {
  const fixture = appFixture()
  fixture.run.declaredPhases = ["Select", "Research", "Synthesize"]
  fixture.run.agentCount = 1
  fixture.run.agents = [{ ...fixture.run.agents[0]!, phase: "Select", label: "Topic selection" }]
  const harness = mount(
    <ClaudeAppStateProvider>
      <AppStateProvider input={fixture.input}>
        <TuiApp input={fixture.input} onExit={() => {}} />
      </AppStateProvider>
    </ClaudeAppStateProvider>,
    100,
    24,
  )
  try {
    await waitFor(harness, (text) => text.includes("First run"))
    await press(harness, "/workflow")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    expect(harness.frame()).not.toContain("Phases")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Phases"))
    expect(harness.frame()).toContain("Select 0/1")
    expect(harness.frame()).toContain("2 Research")
    expect(harness.frame()).toContain("3 Synthesize")
    expect(harness.frame()).not.toContain("All")
    await press(harness, "\x1b[B")
    expect(harness.frame()).toContain("Research · 0 agents")
    expect(harness.frame()).toContain("No agents yet.")
    for (const key of ["\x1b[C", "\x1bOC", "\r"]) {
      await press(harness, key)
      expect(harness.frame()).toContain("❯ 2 Research")
      expect(harness.frame()).toContain("No agents yet.")
      expect(harness.frame()).not.toContain("f filter")
    }
    await press(harness, "\x1b[D")
    await waitFor(harness, (text) => text.includes("h history") && !text.includes("Phases"))
    await press(harness, "\x1b")
    await waitFor(harness, (text) => text.includes("Message Stodex") && !text.includes("Phases"))
  } finally {
    harness.cleanup()
  }
})

test("Dynamic Workflow shows provider retry events and clears the wait when streaming resumes", async () => {
  const fixture = appFixture()
  fixture.run.agents = [fixture.run.agents[0]!]
  fixture.run.agentCount = 1
  const childID = fixture.run.agents[0]!.sessionId!
  const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>, 110, 28)
  try {
    await waitFor(harness, (text) => text.includes("First run"))
    await press(harness, "/workflow")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Phases"))
    await press(harness, "\x1b[C")
    await waitFor(harness, (text) => text.includes("f filter"))
    await press(harness, "\x1b[C")
    await waitFor(harness, (text) => text.includes("Prompt"))
    fixture.events.emit?.({ directory: fixture.root.directory, payload: {
      type: "session.next.retried", properties: {
        sessionID: childID, timestamp: Date.now(), attempt: 1, maxRetries: 3, delayMs: 30_000,
        error: { message: "Rate limit reset pending", isRetryable: true, statusCode: 429 },
      },
    } })
    await waitFor(harness, (text) => text.includes("Rate limit reset pending") && text.includes("retry in"))
    fixture.events.emit?.({ directory: fixture.root.directory, payload: {
      type: "session.next.text.started", properties: {
        sessionID: childID, timestamp: Date.now(), messageID: "msg_resumed", textID: "text_resumed",
      },
    } })
    await waitFor(harness, (text) => !text.includes("Rate limit reset pending"))
  } finally { harness.cleanup() }
}, 30000)

test("failed Dynamic Workflow cold history loads its latest child transcript without switching the host", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join, resolve } = await import("node:path")
  const { createDynamicWorkflowProgressBus, createDynamicWorkflowProgressStore } = await import("../../stodex/src/dynamic-workflow/progress")
  const { writeDynamicWorkflowRun, readDynamicWorkflowRun } = await import("../../stodex/src/dynamic-workflow/persistence")
  const directory = await mkdtemp(join(tmpdir(), "workflow-cold-history-"))
  try {
    const fixture = appFixture()
    const bus = createDynamicWorkflowProgressBus()
    const store = createDynamicWorkflowProgressStore(bus)
    const runId = "cold-failure"
    bus.emit({ type: "run_started", runId, workflowName: "First run", meta: {
      name: "First run", description: "Verify the failed child transcript", phases: [{ title: "Verify", detail: "" }],
    } })
    bus.emit({ type: "phase_started", runId, phase: "Verify" })
    for (const sessionId of ["First run-child-1", "First run-child-2"]) {
      bus.emit({ type: "agent_started", runId, agentId: 1, label: "Failed checker", phase: "Verify", agentType: "general" })
      bus.emit({ type: "agent_done", runId, agentId: 1, label: "Failed checker", phase: "Verify", agentType: "general",
        result: { kind: "dead", reason: "runagent-threw", usage: { outputTokens: 2 }, sessionId },
      })
    }
    bus.emit({ type: "phase_done", runId, phase: "Verify" })
    bus.emit({ type: "run_done", runId, status: "failed", error: "Provider failed" })
    await writeDynamicWorkflowRun(directory, { ...store.get(runId)!, hostSessionID: fixture.root.id })
    const saved = await readDynamicWorkflowRun(directory, runId)
    expect(saved?.agents[0]?.sessionId).toBe("First run-child-2")
    Object.assign(fixture.run, saved)

    const viewedSessions = new Set<string>()
    function ObserveHost() {
      const sessionID = useAppState((state) => state.sessionID)
      React.useEffect(() => { if (sessionID) viewedSessions.add(sessionID) }, [sessionID])
      return null
    }
    // The cold session list contains only the host; neither failed attempt can be matched by session metadata.
    const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
      <ObserveHost />
      <TuiApp input={fixture.input} onExit={() => {}} />
    </AppStateProvider></ClaudeAppStateProvider>, 120, 28)
    try {
      await waitFor(harness, (text) => text.includes("Message Stodex"))
      expect(fixture.requests.some((request) => request.includes("First run-child"))).toBe(false)
      await press(harness, "/workflow")
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("h history"))
      await press(harness, "h")
      await waitFor(harness, (text) => text.includes("Workflow history") && text.includes("First run"))
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("Phases") && text.includes("Failed checker"))
      await press(harness, "\r")
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("REAL_CHILD_PROMPT"))
      expect(fixture.requests).toContain("/session/First run-child-2/message")
      expect(fixture.requests.some((request) => request.includes("First run-child-1"))).toBe(false)
      await press(harness, "\x1b")
      await waitFor(harness, (text) => text.includes("f filter") && !text.includes("Prompt ·"))
      await press(harness, "\x1b")
      await waitFor(harness, (text) => text.includes("Phases") && text.includes("Failed checker"))
      await press(harness, "\x1b")
      await waitFor(harness, (text) => text.includes("Workflow history") && !text.includes("Phases"))
      expect([...viewedSessions]).toEqual([fixture.root.id])
    } finally {
      harness.cleanup()
    }
  } finally {
    if (!resolve(directory).startsWith(resolve(tmpdir(), "workflow-cold-history-"))) throw new Error("Unexpected fixture directory")
    await rm(directory, { recursive: true, force: true })
  }
}, 30000)

test("Workflow retry countdown updates while the agent is quiet and timing stays aligned", async () => {
  const run = workflow("retry-timing")
  const now = Date.now()
  run.kind = "static"
  run.waiting = "Waiting for an agent slot"
  run.agents = [{ ...run.agents[0]!, status: "running", resultKind: undefined,
    currentActivity: { label: "Retry 2: Provider unavailable", retryAt: now + 30_000 },
    timing: { createdAt: now - 7000, startedAt: now - 5000, tools: [{ start: now - 4000, end: now - 2000 }] },
  }]
  const harness = mount(<WorkflowsPanel onDone={() => {}} adapter={{ runs: [run] }} />, 100, 24)
  try {
    await waitFor(harness, (text) => text.includes("Waiting for an agent slot"))
    await press(harness, "\x1b[C")
    await press(harness, "\x1b[C")
    await waitFor(harness, (text) => text.includes("Retry 2: Provider unavailable"))
    const initial = harness.frame().match(/retry in (\d+)s/)?.[1]
    expect(initial).toBeDefined()
    await waitFor(harness, (text) => {
      const next = text.match(/retry in (\d+)s/)?.[1]
      return next !== undefined && next !== initial
    })
    expect(harness.frame()).toContain("Startup 2s")
    expect(harness.frame()).toContain("Tools active 2s")
    expect(harness.frame()).toContain("↵ expand")
    expect(harness.frame().split("\n").length).toBeLessThanOrEqual(24)
    await press(harness, "\r")
    expect(harness.frame()).toContain("collapse")
  } finally {
    harness.cleanup()
  }
})

test.each(["static", "dynamic"] as const)("%s Agent details collapse when the sidebar selection moves", async (kind) => {
  const run = workflow("Sidebar expansion")
  run.kind = kind
  run.declaredPhases = ["Research"]
  run.agentCount = 2
  run.agents = [0, 1].map((index) => ({
    ...run.agents[index]!,
    phase: "Research",
    prompt: Array.from({ length: 35 }, (_, line) => `Agent ${index + 1} prompt line ${line + 1}`).join("\n"),
    outcome: `Agent ${index + 1} outcome`,
  }))
  const harness = mount(<WorkflowsPanel onDone={() => {}} adapter={{ runs: [run] }} />, 110, 30)
  try {
    await waitFor(harness, (text) => text.includes("Phases"))
    await press(harness, "\x1b[C")
    await press(harness, "\x1b[C")
    expect(harness.frame()).toContain("Agent 1 prompt line 1")
    expect(harness.frame()).toContain("↵ expand")
    for (const [key, selected] of [["\x1b[B", 2], ["\x1b[A", 1], ["\x1bOB", 2], ["\x1bOA", 1]] as const) {
      await press(harness, "\r")
      expect(harness.frame()).toContain("collapse")
      await press(harness, "\x1b[6~")
      const range = harness.frame().match(/lines \d+–\d+ of \d+/)?.[0]
      expect(range).toBeDefined()
      expect(range).not.toStartWith("lines 1–")
      await press(harness, key)
      expect(harness.frame()).toContain(`Agent ${selected} prompt line 1`)
      expect(harness.frame()).toContain("↵ expand")
      expect(harness.frame()).not.toContain("collapse")
      expect(harness.frame()).not.toContain(`Agent ${selected} prompt line 10`)
      await press(harness, "\x1b[C")
      expect(harness.frame()).not.toContain("collapse")
    }
    await press(harness, "\r")
    await press(harness, "\x1b[A")
    expect(harness.frame()).toContain("↵ expand")
    expect(harness.frame()).not.toContain("collapse")
    await press(harness, "\x1b")
    await waitFor(harness, (text) => !text.includes("Prompt ·"))
    expect(harness.frame()).not.toContain("Prompt ·")
  } finally {
    harness.cleanup()
  }
}, 30_000)

test("Workflow expansion bounds tool previews and preserves long CJK outcomes without blocking input", async () => {
  const run = workflow("Large output")
  run.agents = [
    {
      ...run.agents[0]!,
      prompt: "Search public sources\nPreserve full evidence",
      activity: [
        {
          label: "WebSearch(热点)",
          status: "completed",
          output: "中文热点调查来源内容".repeat(10000) + "\nREAL_OUTPUT_TAIL",
        },
      ],
      outcome: JSON.stringify({ findings: ["中文结论与证据内容".repeat(6000)], tail: "REAL_OUTCOME" }),
    },
  ]
  const harness = mount(<WorkflowsPanel onDone={() => {}} adapter={{ runs: [run] }} />, 100, 24)
  try {
    await waitFor(harness, (text) => text.includes("Phases"))
    await press(harness, "\x1b[C")
    await press(harness, "\x1b[C")
    expect(harness.frame()).toContain("↵ expand")
    const timings: number[] = []
    for (const key of ["\r", "\x1b[C", "\x1bOC"]) {
      if (key !== "\r") {
        await press(harness, key)
        expect(harness.frame()).toContain("↵ expand")
        expect(harness.frame()).not.toContain("collapse")
      }
      const start = performance.now()
      await press(harness, "\r", 20)
      await waitFor(harness, (text) => text.includes("collapse"))
      timings.push(performance.now() - start)
      expect(timings.at(-1)).toBeLessThan(500)
      await press(harness, "\x1b[D")
      expect(harness.frame()).toContain("expand")
    }
    await press(harness, "\r")
    for (let index = 0; index < 250 && !harness.frame().includes("REAL_OUTCOME"); index++)
      await press(harness, "\x1b[6~", 5)
    expect(harness.frames.some((frame) => frame.includes("more lines"))).toBe(true)
    expect(harness.frames.some((frame) => frame.includes("REAL_OUTPUT_TAIL"))).toBe(false)
    expect(harness.frame()).toContain("REAL_OUTCOME")
    expect(harness.frame()).not.toContain("Running")
    await press(harness, "\x1b[C")
    expect(harness.frame()).toContain("REAL_OUTCOME")
    expect(harness.frames.filter((frame) => !frame.trim())).toEqual([])
    await Bun.write("../../.tmp/workflow-expand-timings.json", JSON.stringify(timings))
  } finally {
    harness.cleanup()
  }
}, 15000)

test("Workflow expansion renders structured tool parameters from the real child-session adapter", async () => {
  const fixture = appFixture()
  fixture.run.agents[0]!.status = "done"
  fixture.run.agents[0]!.resultKind = "ok"
  const read = fixture.input.fetch!
  fixture.input.fetch = async (request, init) => {
    const pathname = decodeURIComponent(new URL(request instanceof Request ? request.url : request.toString()).pathname)
    const response = await read(request, init)
    if (pathname !== "/session/First run-child-1/message") return response
    const history = await response.json() as MessageBundle[]
    return Response.json([...history, {
      info: { id: "child-answer", sessionID: "First run-child-1", role: "assistant", parentID: "child-prompt",
        modelID: "test", providerID: "test", mode: "general", agent: "general", path: { cwd: fixture.root.directory, root: fixture.root.directory },
        time: { created: 2, completed: 3 }, cost: 0, tokens: { input: 20, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [
        { id: "tool-detail", messageID: "child-answer", sessionID: "First run-child-1", type: "tool", callID: "search-detail", tool: "websearch",
          state: { status: "completed", title: "中国热点", input: { query: "中国 热点", options: { limit: 3 } },
            output: "真实工具输出\r\n  保留缩进", metadata: {}, time: { start: 2, end: 3 } },
        },
        { id: "final-detail", messageID: "child-answer", sessionID: "First run-child-1", type: "text", text: '{"recommendation":"真实会话结果"}' },
      ],
    }])
  }
  const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>, 120, 40)
  try {
    await waitFor(harness, (text) => text.includes("First run"))
    await press(harness, "/workflow")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    expect(harness.frame()).not.toContain("Phases")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Phases"))
    await press(harness, "\r")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("REAL_CHILD_PROMPT"))
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("真实会话结果"))
    expect(harness.frame()).toContain("query: 中国 热点")
    expect(harness.frame()).toContain("options: {")
    expect(harness.frame()).toContain("└ 真实工具输出")
    expect(harness.frame()).toContain("Outcome · 3 lines")
    expect(harness.frame()).not.toContain('"query":')
    expect(harness.frame()).not.toContain("Message @")
  } finally {
    harness.cleanup()
  }
}, 15000)

test.each(["static", "dynamic"] as const)("%s expanded detail matches the structured Workflow reference", async (kind) => {
  const colorLevel = chalk.level
  chalk.level = 3
  const run = workflow("bilibili-recsys-design")
  run.kind = kind
  run.status = "killed"
  run.description = "调研 B 站热搜数据与推荐系统方案，产出可落地 MVP 设计（不写代码）"
  run.declaredPhases = ["Research"]
  run.agentCount = 4
  run.updatedAt = run.startedAt + 2_079_000
  run.agents = ["hotsearch", "recsys", "repo", "stack"].map((name, index) => ({
    id: index + 1, label: `research:${name}`, phase: "Research", status: "done", resultKind: "ok",
    model: "grok-4.6", tokenCount: 12600, toolCount: 9,
    prompt: ["你是落地技术栈调研员。目标：做一个本地运行的推荐系统。", "",
      "禁止写文件。请比较并给出推荐：", "1. Python CLI 与本地 HTML。", "2. 请求头、超时、重试。",
      "3. JSON 文件缓存是否足够。", "4. 终端表格与本地 HTML。", "5. 使用 fixture 数据避免真实请求。", "",
      "给出一个明确推荐栈，而不是并列一堆框架。"].join("\n"),
    activity: [
      ...Array.from({ length: 6 }, (_, index) => ({ label: `OlderTool(${index})`, status: "completed", output: "OLD_ACTIVITY" })),
      { label: "WebSearch(httpx vs requests timeout retry Windows Python)", status: "completed",
        input: { query: "httpx vs requests timeout retry Windows Python" },
        output: Array.from({ length: 60 }, (_, index) => `Search result ${index + 1}`).join("\n") },
      { label: "WebFetch(Extract trending endpoints and compare available sources)", status: "completed",
        input: { url: "https://example.test/hot.md", prompt: "提取接口、字段与限制。" },
        output: "Hot-search routes:\n  GET /hotword\n  返回关键词列表。" },
      { label: "StructuredOutput(stack)", status: "completed" },
    ],
    outcome: JSON.stringify({ lens: "stack", findings: ["保留终端表格与本地 HTML 输出。", "请求设置超时与有限重试。"],
      constraints: ["禁止修改文件", "使用隔离测试数据"], sources: ["https://example.test/hot.md"],
      recommendation: "保持实现范围清晰。", count: 3, verified: true }, null, 2),
  }))
  const harness = mount(<WorkflowsPanel availableRows={62} onDone={() => {}}
    adapter={{ runs: [run], retainedRunId: run.runId }} />, 150, 62)
  try {
    await waitFor(harness, (text) => text.includes("Phases"))
    await press(harness, "\x1b[C")
    for (let index = 0; index < 3; index++) await press(harness, "\x1b[B", 10)
    await press(harness, "\x1b[C")
    await press(harness, "\x1b[C")
    expect(harness.frame()).not.toContain("collapse")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes('"recommendation"'))
    const styles = () => {
      const lines = harness.frame().split("\n")
      const row = lines.findIndex((line) => line.includes('"lens"'))
      const key = lines[row]!.indexOf('"lens"')
      const value = lines[row]!.indexOf('"stack"')
      return [key, value].map((column) => JSON.stringify(harness.ink.stylePool.get(
        cellAt(harness.ink.frontFrame.screen, column, row)!.styleId,
      )))
    }
    for (let index = 0; index < 40 && styles()[0] === styles()[1]; index++) await Bun.sleep(25)
    const text = harness.frame()
    expect(text).toContain("· stopped")
    expect(text).toContain("✓ research:stack")
    expect(text).toContain("Prompt · 10 lines")
    expect(text).toContain("Activity · last 3 of 9 tool calls")
    expect(text).toContain("    query: httpx")
    expect(text).toContain("    url: https://example.test/hot.md")
    expect(text).toContain("    └ Search result 1")
    expect(text).toContain("      … 52 more lines")
    expect(text).toContain("Outcome · 17 lines")
    expect(text).not.toContain("OlderTool")
    expect(text).not.toContain("Search result 9")
    expect(text).not.toContain('"query":')
    expect(styles()[0]).not.toBe(styles()[1])
    await Bun.write(`../../.tmp/workflow-reference-${kind}-expanded.txt`, text)
    const screen = harness.ink.frontFrame.screen
    await Bun.write(`../../.tmp/workflow-reference-${kind}-expanded.cells.json`, JSON.stringify({
      width: screen.width, height: screen.height,
      rows: Array.from({ length: screen.height }, (_, y) => Array.from({ length: screen.width }, (_, x) => {
        const cell = cellAt(screen, x, y)
        return cell ? { char: cell.char, style: harness.ink.stylePool.get(cell.styleId) } : undefined
      })),
    }))
    await press(harness, "\x1bOC")
    expect(harness.frame()).toContain("collapse")
    await press(harness, "\x1b")
    await waitFor(harness, (text) => text.includes("↵ expand"))
    expect(harness.frame()).toContain("↵ expand")
  } finally {
    harness.cleanup()
    chalk.level = colorLevel
  }
}, 15000)

test.each(["1", "0"])(
  "background Workflow navigation keeps every frame populated (fullscreen=%s)",
  async (fullscreen) => {
    const previous = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    const refresh = Promise.withResolvers<void>()
    const fixture = appFixture(refresh.promise)
    const harness = mount(
      <ClaudeAppStateProvider>
        <AppStateProvider input={fixture.input}>
          <TuiApp input={fixture.input} onExit={() => {}} />
        </AppStateProvider>
      </ClaudeAppStateProvider>,
      100,
      30,
    )
    try {
      await waitFor(harness, (text) => text.includes("40 agents") && text.includes("First run"))
      // Empty prompt → task summary → the actual Workflow row.
      await press(harness, "\x1b[B")
      await press(harness, "\x1b[B")
      harness.frames.length = 0
      harness.writes.length = 0
      await press(harness, "\x1b[C")
      await waitFor(harness, (text) => text.includes("Phases") && text.includes("Agent-01"))
      expect(harness.frame()).not.toContain("Workflow detail")
      for (let index = 0; index < 3; index++) {
        await press(harness, "\r")
        expect(harness.frame()).toContain("❯• Agent-01")
        await press(harness, "\x1b[C")
        await waitFor(harness, (text) => text.includes("Prompt ·") && text.includes("REAL_CHILD_PROMPT"))
        expect(harness.frame()).toContain("Activity")
        expect(harness.frame()).not.toContain("Message @")
        await press(harness, index === 1 ? "\x1bOC" : "\x1b[C")
        expect(harness.frame()).not.toContain("collapse")
        await press(harness, "\r")
        expect(harness.frame()).toContain("collapse")
        await press(harness, "\x1b[C")
        expect(harness.frame()).toContain("collapse")
        await press(harness, "\x1b[D")
        expect(harness.frame()).toContain("expand")
        await press(harness, "\x1b")
        await waitFor(harness, (text) => !text.includes("Prompt ·"))
        await press(harness, "\x1b[D")
        expect(harness.frame()).toContain("❯ 1 Phase-1")
      }
      expect(harness.frames.length).toBeGreaterThan(0)
      expect(harness.frames.filter((frame) => !frame.trim())).toEqual([])
      if (fullscreen === "1") expect(harness.writes.join("")).not.toContain("\x1b[2J")
      expect(
        fixture.requests.filter((path) => path === "/session/First run-child-1/message").length,
      ).toBeLessThanOrEqual(1)
      await press(harness, fullscreen === "1" ? "\x1b[D" : "\x1b")
      await waitFor(harness, (text) => text.includes("Message Stodex"))
      expect(harness.frame()).not.toContain("Background")
    } finally {
      refresh.resolve()
      harness.cleanup()
      if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previous
    }
  },
  30000,
)

test.each([
  [100, 24],
  [60, 18],
  [40, 12],
])(
  "Workflow detail scrolls and returns at %s×%s",
  async (columns, rows) => {
    const run = workflow("Only run")
    run.declaredPhases = ["Research"]
    run.agents = run.agents.map((agent) => ({
      ...agent,
      phase: "Research",
      prompt: Array.from({ length: 60 }, (_, i) => `PROMPT_ROW_${i} 中文内容`).join("\n"),
      toolCount: 1,
      activity: [{ label: "Read(README.md)", status: "completed", output: "REAL_TOOL_OUTPUT" }],
      outcome: "REAL_OUTCOME",
    }))
    const opened: number[] = []
    const killed: number[] = []
    const harness = mount(
      <WorkflowsPanel
        availableRows={rows}
        onDone={() => {}}
        adapter={{
          runs: [run],
          onAgentOpen: (_run, agent) => {
            opened.push(agent.id)
          },
          killAgent: (_run, agent) => {
            killed.push(agent)
            return true
          },
        }}
      />,
      columns,
      rows,
    )
    try {
      await waitFor(harness, (text) => text.includes("Research"))
      await press(harness, "\x1b[C")
      for (let index = 0; index < 39; index++) await press(harness, "\x1b[B", 15)
      expect(harness.frame()).toContain("Agent-40")
      await press(harness, "\r")
      expect(opened).toEqual([40])
      expect(harness.frame()).toContain("Prompt")
      expect(harness.frame()).toContain("esc back")
      await press(harness, "\r")
      expect(harness.frame()).toContain("collapse")
      for (let index = 0; index < 160 && !harness.frame().includes("REAL_OUTCOME"); index++)
        await press(harness, "\x1b[6~", 15)
      expect(harness.frame()).toContain("REAL_OUTCOME")
      await press(harness, "\x1b")
      await waitFor(harness, (text) => text.includes("expand"))
      expect(harness.frame()).toContain("expand")
      await press(harness, "x")
      expect(harness.frame()).toContain("Agent-40")
      expect(harness.frame()).toContain("confirm")
      await press(harness, "\x1b")
      expect(killed).toEqual([])
      await press(harness, "x")
      await press(harness, "\r")
      expect(killed).toEqual([40])
      await Bun.write(`../../.tmp/workflow-official-${columns}x${rows}.txt`, harness.frame())
    } finally {
      harness.cleanup()
    }
  },
  30000,
)

test.each(["/workflow", "/tasks"])(
  "Workflow navigation survives question and permission dialogs from %s",
  async (command) => {
    const previous = process.env.CLAUDE_CODE_NO_FLICKER
    process.env.CLAUDE_CODE_NO_FLICKER = "1"
    const fixture = appFixture()
    const harness = mount(
      <ClaudeAppStateProvider>
        <AppStateProvider input={fixture.input}>
          <TuiApp input={fixture.input} onExit={() => {}} />
        </AppStateProvider>
      </ClaudeAppStateProvider>,
      100,
      24,
    )
    try {
      await waitFor(harness, (text) => text.includes("First run"))
      for (const character of command) await press(harness, character, 10)
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes(command === "/tasks" ? "Background" : "h history"))
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("Phases") && text.includes("Agent-01"))
      await press(harness, "\x1b[B")
      await press(harness, "\x1b[C")
      for (let index = 0; index < 7; index++) await press(harness, "\x1b[B", 15)
      expect(harness.frame()).toContain("❯• Agent-18")
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("Prompt ·"))
      for (const kind of ["question", "permission"]) {
        if (kind === "question")
          fixture.events.emit?.({
            directory: fixture.root.directory,
            payload: {
              type: "question.asked",
              properties: {
                id: "navigation-question",
                sessionID: fixture.root.id,
                questions: [
                  {
                    header: "Continue",
                    question: "Keep reviewing the workflow?",
                    options: [
                      { label: "Yes", description: "Continue review" },
                      { label: "No", description: "Stop review" },
                    ],
                    multiple: false,
                  },
                ],
                tool: { messageID: "navigation-message", callID: "navigation-call" },
              },
            },
          })
        if (kind === "permission")
          fixture.events.emit?.({
            directory: fixture.root.directory,
            payload: {
              type: "permission.asked",
              properties: {
                id: "navigation-permission",
                sessionID: fixture.root.id,
                permission: "bash",
                patterns: ["bun test"],
                metadata: {},
                always: [],
              },
            },
          })
        await waitFor(harness, (text) =>
          text.includes(kind === "question" ? "Keep reviewing the workflow?" : "PowerShell command"),
        )
        await press(harness, "\r")
        await waitFor(harness, (text) => text.includes("Prompt ·"))
        expect(harness.frame()).toContain("Agent-18")
        expect(harness.frame()).toContain("Phase-2 · 10 agents")
      }
      await press(harness, "\x1b")
      await waitFor(harness, (text) => text.includes("❯• Agent-18"))
      await press(harness, "\x1b")
      await waitFor(harness, (text) => text.includes("❯ 2 Phase-2"))
      await press(harness, "\x1b")
      await waitFor(harness, (text) => text.includes(command === "/tasks" ? "Background" : "h history"))
    } finally {
      harness.cleanup()
      if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previous
    }
  },
  30000,
)

test.each(["static", "dynamic"] as const)("%s Workflow returns to its entry point with Left and Esc", async (kind) => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  if (kind === "static") fixture.input.fetch = async (request, init) => {
    const path = new URL(request instanceof Request ? request.url : request.toString()).pathname
    if (path === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
    if (path === "/experimental/coordinator/state") return Response.json({
      execution: { id: "static-origin", label: "First run", status: "active", graphRevision: 1, createdAt: Date.now() },
      tasks: [{ id: "task", title: "Review", phase: 1 }],
      jobs: [{ id: "First run-child-1", taskID: "task", role: "worker", status: "running" }],
    })
    return read(request, init)
  }
  const harness = mount(
    <ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
      <TuiApp input={fixture.input} onExit={() => {}} />
    </AppStateProvider></ClaudeAppStateProvider>, 100, 24,
  )
  try {
    await waitFor(harness, (text) => text.includes("First run"))
    for (const back of ["\x1b[D", "\x1b"]) {
      for (const key of "/tasks") await press(harness, key, 10)
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("Background"))
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("Phases"))
      await press(harness, back)
      await waitFor(harness, (text) => text.includes("Background") && !text.includes("Phases"))
      await press(harness, "\x1b")
      await waitFor(harness, (text) => text.includes("Message Stodex"))
      await press(harness, "\x1b[B")
      await press(harness, "\x1b[B")
      await press(harness, "\x1b[C")
      await waitFor(harness, (text) => text.includes("Phases"))
      await press(harness, back)
      await waitFor(harness, (text) => text.includes("Message Stodex") && !text.includes("Phases"))
      expect(harness.frame()).not.toContain("Background")
    }
    expect(harness.frames.filter((frame) => !frame.trim())).toEqual([])
  } finally {
    harness.cleanup()
  }
}, 30000)

test.each(["static", "dynamic"] as const)("%s Workflow uses latest context in the footer and detail, including decreases", async (kind) => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const child = { ...fixture.root, id: "First run-child-1", parentID: fixture.root.id, title: "Inspect", agent: "general" }
  fixture.run.agents = [{ ...fixture.run.agents[0]!, tokenCount: 700000, toolCount: 8 }]
  fixture.run.agentCount = 1
  const snapshot = { tokenCount: 12500, revision: 1 }
  let usageFailure = false
  const payloads: unknown[] = []
  fixture.input.fetch = async (request, init) => {
    const path = decodeURIComponent(new URL(request instanceof Request ? request.url : request.toString()).pathname)
    if (path === "/session") return Response.json([fixture.root, child])
    if (path === `/session/${child.id}`) return Response.json(child)
    if (path === "/session/usage") {
      payloads.push(request instanceof Request ? await request.json() : JSON.parse(String(init?.body)))
      if (usageFailure) throw new Error("usage refresh failed")
      return Response.json({ [child.id]: { tokenCount: snapshot.tokenCount, toolCount: 8 } })
    }
    if (kind === "static" && path === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
    if (kind === "static" && path === "/experimental/coordinator/state") return Response.json({
      execution: { id: "context-run", label: "First run", status: "active", graphRevision: 1, createdAt: 1 },
      tasks: [{ id: "context-task", title: "Inspect", phase: 1 }],
      jobs: [{ id: child.id, taskID: "context-task", role: "worker", status: "running" }],
    })
    const response = await read(request, init)
    if (path !== `/session/${child.id}/message`) return response
    return Response.json([...(await response.json() as MessageBundle[]), ...[700000, 10000].map((input, index) => ({
      info: { id: `context-${index}`, sessionID: child.id, role: "assistant", parentID: "child-prompt",
        modelID: "test", providerID: "test", mode: "general", agent: "general", path: { cwd: fixture.root.directory, root: fixture.root.directory },
        time: { created: 2 + index, completed: 3 + index }, cost: 0,
        tokens: { input, output: 1000, reasoning: 500, cache: { read: 900, write: 100 } },
      }, parts: [],
    }))])
  }
  const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>, 110, 24)
  try {
    await waitFor(harness, (text) => text.includes("↓ 12.5k tokens"))
    expect(fixture.requests.some((path) => path.includes(`${child.id}/message`))).toBe(false)
    await press(harness, "\x1b[B")
    await press(harness, "\x1b[B")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("12.5k tok") && text.includes("Phases"))
    await press(harness, "\r")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("REAL_CHILD_PROMPT") && text.includes("12.5k tok"))
    expect(harness.frame()).not.toContain("700.0k")
    usageFailure = true
    fixture.events.emit?.({ directory: fixture.root.directory, payload: { type: "message.updated", properties: { info: {
      id: "context-current", sessionID: child.id, role: "assistant", parentID: "child-prompt",
      modelID: "test", providerID: "test", mode: "general", agent: "general",
      path: { cwd: fixture.root.directory, root: fixture.root.directory }, usageKnown: true,
      time: { created: 10, completed: 11 }, cost: 0,
      tokens: { input: 1000, output: 500, reasoning: 200, cache: { read: 700, write: 100 } },
    } } } })
    await waitFor(harness, (text) => text.includes("2.5k tok"))
    await Bun.sleep(350)
    expect(harness.frame()).toContain("2.5k tok")
    expect(harness.frame()).not.toContain("12.5k tok")
    usageFailure = false
    snapshot.tokenCount = 4500
    snapshot.revision++
    fixture.events.emit?.({ directory: fixture.root.directory, payload: { type: "session.updated", properties: {
      info: { ...child, time: { created: 1, updated: snapshot.revision } },
    } } })
    await waitFor(harness, (text) => text.includes("4.5k tok"))
    for (let index = 0; index < 3; index++) await press(harness, "\x1b[D")
    await waitFor(harness, (text) => text.includes("Message Stodex") && text.includes("↓ 4.5k tokens"))
    expect(payloads.length).toBeGreaterThan(0)
    expect(payloads.every((payload) => (payload as { mode?: string }).mode === "context")).toBe(true)
  } finally { harness.cleanup() }
}, 15000)

test("Dynamic live usage refreshes without session events and preserves the model label across completion", async () => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const child = {
    ...fixture.root, id: "First run-child-1", parentID: fixture.root.id, title: "Inspect", agent: "general",
    model: { providerID: "deepseek", id: "deepseek-flash" },
    metadata: { dynamicWorkflow: { workflowID: fixture.run.runId, agentID: 1 } },
  }
  fixture.run.agents = [{ ...fixture.run.agents[0]!, label: "Inspect" }]
  fixture.run.agentCount = 1
  const snapshot = { tokenCount: 0, toolCount: 0, usageKnown: false }
  let calls = 0
  let fail = false
  fixture.input.fetch = async (request, init) => {
    const path = new URL(request instanceof Request ? request.url : request.toString()).pathname
    if (path === "/session") return Response.json([fixture.root, child])
    if (path === "/session/usage") {
      calls++
      if (fail) throw new Error("temporary usage outage")
      return Response.json({ [child.id]: snapshot })
    }
    if (path === `/session/${child.id}`) return Response.json(child)
    return read(request, init)
  }
  const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>, 120, 26)
  try {
    await waitFor(harness, (text) => text.includes("Message Stodex"))
    await press(harness, "/workflow")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("deepseek-flash") && text.includes("— tok"))
    Object.assign(snapshot, { tokenCount: 115800, usageKnown: true })
    await waitFor(harness, (text) => text.includes("115.8k tok"))
    fail = true
    const before = calls
    await Bun.sleep(2400)
    expect(calls).toBeGreaterThan(before)
    expect(harness.frame()).toContain("115.8k tok")
    fail = false
    snapshot.tokenCount = 0
    await waitFor(harness, (text) => text.includes("0 tok") && !text.includes("115.8k tok"))
    fixture.run.agents[0] = {
      ...fixture.run.agents[0]!, status: "done", resultKind: "ok", model: "deepseek/deepseek-flash",
    }
    fixture.events.emit?.({ directory: fixture.root.directory, payload: {
      type: "dynamic-workflow.updated", properties: { runs: [fixture.run], named: [] },
    } } as GlobalEvent)
    await Bun.sleep(350)
    expect(harness.frame()).toContain("1/1")
    expect(harness.frame()).toContain("deepseek-flash")
    expect(harness.frame()).not.toContain("deepseek/deepseek-flash")
    expect(fixture.requests.some((path) => path.includes(`${child.id}/message`))).toBe(false)
  } finally { harness.cleanup() }
  await Bun.sleep(250)
  const stopped = calls
  await Bun.sleep(2200)
  expect(calls).toBe(stopped)
}, 20000)

test.each(["static", "dynamic"] as const)("%s terminal Agents stay finished when cached session activity arrives late", async (kind) => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const children = ["Completed", "Failed", "Stopped"].map((label, index) => ({
    ...fixture.root, id: `First run-child-${index + 1}`, parentID: fixture.root.id, title: label, agent: "general",
    ...(kind === "dynamic" ? { metadata: { dynamicWorkflow: { workflowID: fixture.run.runId, agentID: index + 1 } } } : {}),
  }))
  fixture.run.agents = children.map((child, index) => ({
    id: index + 1, label: child.title, phase: "Review", sessionId: child.id,
    status: "done", resultKind: index === 0 ? "ok" : index === 1 ? "dead" : "stopped",
  }))
  fixture.run.agentCount = 3
  fixture.run.declaredPhases = ["Review"]
  fixture.input.fetch = async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : request.toString())
    if (url.pathname === "/session") return Response.json([fixture.root, ...children])
    if (url.pathname === "/session/status") return Response.json(Object.fromEntries(children.map((child) => [child.id, { type: "busy" }])))
    if (kind === "static" && url.pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
    if (kind === "static" && url.pathname === "/experimental/coordinator/state") return Response.json({
      execution: { id: "terminal-agents", label: "First run", status: "active", graphRevision: 1, createdAt: 1 },
      tasks: children.map((child, index) => ({ id: `task-${index}`, title: child.title, status: ["completed", "blocked", "cancelled"][index], phase: 1, phaseName: "Review" })),
      jobs: children.map((child, index) => ({ id: child.id, taskID: `task-${index}`, role: "worker", status: ["completed", "error", "cancelled"][index], acceptance: index === 0 ? "accepted" : undefined, createdAt: 1, startedAt: 2, finishedAt: 3 })),
    })
    return read(request, init)
  }
  const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>, 110, 28)
  try {
    await waitFor(harness, (text) => text.includes("First run"))
    await press(harness, "/workflow")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Phases"))
    expect(harness.frame()).toContain(kind === "static" ? "✓ worker #1 · Completed" : "✓ Completed")
    expect(harness.frame()).toContain(kind === "static" ? "1/3 tasks · 3 agents" : "3/3 agents")
    await press(harness, "\x1b[C")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("REAL_CHILD_PROMPT"))
    expect(harness.frame()).not.toContain("Running")
    expect(harness.frame()).not.toContain("Still running")
    children.forEach((child) => fixture.events.emit?.({ directory: fixture.root.directory, payload: {
      type: "session.status", properties: { sessionID: child.id, status: { type: "retry", attempt: 2, message: "Late retry", next: Date.now() + 60_000 } },
    } }))
    await press(harness, "\x1b[B")
    await waitFor(harness, (text) => text.includes("Failed"))
    expect(harness.frame()).not.toContain("Running")
    expect(harness.frame()).not.toContain("Late retry")
    await press(harness, "\x1b[B")
    expect(harness.frame()).toContain("Stopped")
    expect(harness.frame()).not.toContain("Running")
    expect(harness.frame()).toContain(kind === "static" ? "1/3 tasks · 3 agents" : "3/3 agents")
  } finally { harness.cleanup() }
}, 30000)

test("Static Workflow keeps retries and restores counters without loading every child transcript", async () => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const requests: string[] = []
  const input: TuiInput = {
    ...fixture.input,
    fetch: async (request, init) => {
      const path = decodeURIComponent(new URL(request instanceof Request ? request.url : request.toString()).pathname)
      requests.push(path)
      if (path === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      if (path === "/experimental/coordinator/state")
        return Response.json({
          execution: {
            id: "static-retries",
            status: "active",
            label: "Static retries",
            graphRevision: 1,
            createdAt: Date.now() - 3000,
          },
          tasks: [{ id: "t-1", title: "Review", phase: 1 }, { id: "t-2", title: "Publish", phase: 2, phaseName: "Release", waitReason: "Waiting for the previous phase" }],
          jobs: [1, 2, 3].map((index) => ({
            id: `First run-child-${index}`,
            taskID: "t-1",
            role: "worker",
            status: index === 3 ? "completed" : "failed",
            startedAt: Date.now() - 2000,
            finishedAt: Date.now() - 1000,
          })),
        })
      if (path === "/session/usage")
        return Response.json(
          Object.fromEntries(
            [1, 2, 3].map((index) => [`First run-child-${index}`, { tokenCount: 12500, toolCount: 3 }]),
          ),
        )
      return read(request, init)
    },
  }
  const harness = mount(
    <ClaudeAppStateProvider>
      <AppStateProvider input={input}>
        <TuiApp input={input} onExit={() => {}} />
      </AppStateProvider>
    </ClaudeAppStateProvider>,
    100,
    30,
  )
  try {
    await waitFor(harness, (text) => text.includes("Static retries"))
    for (const key of "/workflow") await press(harness, key, 10)
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    expect(harness.frame()).not.toContain("Phases")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("12.5k tok"))
    expect(harness.frame()).toContain("✗ worker #1 · Review")
    expect(harness.frame()).toContain("✗ worker #2 · Review")
    expect(harness.frame()).toContain("○ worker #3 · Review")
    expect(harness.frame()).not.toContain("验收未确认")
    expect(harness.frame()).toContain("Release")
    expect(harness.frame()).toContain("Waiting for the previous phase")
    expect(harness.frame()).not.toContain("t-1")
    expect(requests.filter((path) => /First run-child-.*\/message$/.test(path))).toEqual([])
    await press(harness, "\x1b[C")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("REAL_CHILD_PROMPT"))
    expect(harness.frame()).toContain("12.5k tok")
    expect(requests.filter((path) => /First run-child-.*\/message$/.test(path)).toSorted()).toEqual([
      "/api/session/First run-child-1/message",
      "/session/First run-child-1/message",
    ])
    expect(requests.some((path) => path.includes("control"))).toBe(false)
  } finally {
    harness.cleanup()
  }
}, 30000)

test("background updates cannot switch the Workflow being inspected", async () => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const second = workflow("Second run")
  const state = { runs: [fixture.run, second], fetches: 0 }
  fixture.input.fetch = async (request, init) => {
    const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
    if (pathname === "/experimental/dynamic-workflow/state") {
      state.fetches++
      return Response.json({ runs: state.runs, named: [] })
    }
    return read(request, init)
  }
  const harness = mount(
    <ClaudeAppStateProvider>
      <AppStateProvider input={fixture.input}>
        <TuiApp input={fixture.input} onExit={() => {}} />
      </AppStateProvider>
    </ClaudeAppStateProvider>,
    120,
    30,
  )
  try {
    await waitFor(harness, (text) => text.includes("First run"))
    for (const key of "/workflow") await press(harness, key, 10)
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    expect(harness.frame()).not.toContain("Phases")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Phases"))
    await press(harness, "\r")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("REAL_CHILD_PROMPT"))
    await press(harness, "\r")
    const previousFetches = state.fetches
    state.runs = [second, fixture.run]
    fixture.events.emit?.({
      directory: fixture.root.directory,
      payload: {
        type: "dynamic-workflow.updated",
        properties: { directory: fixture.root.directory, runId: second.runId },
      },
    })
    await waitFor(harness, () => state.fetches > previousFetches)
    expect(harness.frame()).toContain("First run")
    expect(harness.frame()).toContain("collapse")
    expect(harness.frame()).not.toContain("Second run")
    expect(harness.frames.filter((frame) => !frame.trim())).toEqual([])
  } finally {
    harness.cleanup()
  }
}, 30000)

test("empty and changing run lists stay visible and stop uses the confirmed Agent identity", async () => {
  const first = workflow("First")
  const second = workflow("Second")
  const killed: number[] = []
  const model = { runs: [first, second], listeners: new Set<() => void>() }
  function LivePanel() {
    const runs = React.useSyncExternalStore(
      (listener) => {
        model.listeners.add(listener)
        return () => {
          model.listeners.delete(listener)
        }
      },
      () => model.runs,
    )
    return (
      <WorkflowsPanel
        availableRows={24}
        onDone={() => {}}
        adapter={{
          runs,
          killAgent: (_run, id) => {
            killed.push(id)
            return true
          },
        }}
      />
    )
  }
  const harness = mount(<LivePanel />, 100, 24)
  try {
    await waitFor(harness, (text) => text.includes("First"))
    await press(harness, "\t")
    expect(harness.frame()).toContain("Second")
    await press(harness, "\r")
    await press(harness, "x")
    model.runs = [{ ...second, agents: second.agents.slice(1) }]
    model.listeners.forEach((listener) => listener())
    await press(harness, "\r")
    expect(killed).toEqual([1])
    model.runs = []
    model.listeners.forEach((listener) => listener())
    await waitFor(harness, (text) => text.includes("No active workflows"))
    expect(harness.frame()).toContain("esc back")
  } finally {
    harness.cleanup()
  }
})

test("closing the panel cancels late refresh UI effects", async () => {
  const refresh = Promise.withResolvers<void>()
  const closed: Array<string | undefined> = []
  function Host() {
    const [visible, setVisible] = React.useState(true)
    return visible ? (
      <WorkflowsPanel
        availableRows={20}
        adapter={{ runs: [workflow("Refresh")], load: () => refresh.promise }}
        onDone={(message) => {
          closed.push(message)
          setVisible(false)
        }}
      />
    ) : (
      <Box>
        <Text>MAIN_AFTER_CLOSE</Text>
      </Box>
    )
  }
  const harness = mount(<Host />, 100, 24)
  try {
    await waitFor(harness, (text) => text.includes("Refresh"))
    await press(harness, "\x1b")
    await waitFor(harness, (text) => text.includes("MAIN_AFTER_CLOSE"))
    refresh.reject(new Error("late refresh failure"))
    await Bun.sleep(100)
    expect(closed).toEqual([undefined])
    expect(harness.frame()).toContain("MAIN_AFTER_CLOSE")
  } finally {
    refresh.resolve()
    harness.cleanup()
  }
})

test("pause, restart and status filters retain the selected Agent identity", async () => {
  const calls: unknown[] = []
  const gate = Promise.withResolvers<void>()
  function Host() {
    const [run, setRun] = React.useState<RunProgress>(() => ({
      ...workflow("Controls"),
      agents: [
        { id: 7, label: "Live Agent", phase: "Phase-1", status: "running", sessionId: "child-live" },
        { id: 8, label: "Completed Agent", phase: "Phase-1", status: "done", resultKind: "ok" },
        { id: 9, label: "Failed Agent", phase: "Phase-1", status: "done", resultKind: "dead" },
        { id: 10, label: "Stopped Agent", phase: "Phase-1", status: "done", resultKind: "stopped" },
      ],
      agentCount: 4,
    }))
    return (
      <WorkflowsPanel
        onDone={(message) => calls.push(message)}
        adapter={{
          runs: [run],
          pause: async (target) => {
            calls.push(["pause", target.runId])
            await gate.promise
            setRun((value) => ({ ...value, status: value.status === "paused" ? "running" : "paused" }))
          },
          restartAgent: (id, agentId, sessionId) => {
            calls.push(["restart", id, agentId, sessionId])
          },
        }}
      />
    )
  }
  const harness = mount(<Host />, 130, 24)
  try {
    await waitFor(harness, (text) => text.includes("p pause"))
    await press(harness, "p")
    await press(harness, "p")
    expect(calls).toEqual([["pause", "Controls"]])
    gate.resolve()
    await waitFor(harness, (text) => text.includes("p resume"))
    await press(harness, "p")
    await waitFor(harness, (text) => text.includes("p pause"))
    await press(harness, "\r")
    await press(harness, "r")
    expect(calls.at(-1)).toEqual(["restart", "Controls", 7, "child-live"])
    for (const label of ["Live Agent", "Completed Agent", "Failed Agent", "Stopped Agent"]) {
      await press(harness, "f")
      expect(harness.frame()).toContain(label)
      if (label !== "Live Agent") {
        await press(harness, "x")
        expect(harness.frame()).not.toContain("Kill agent")
      }
      for (const other of ["Live Agent", "Completed Agent", "Failed Agent", "Stopped Agent"].filter(
        (item) => item !== label,
      ))
        expect(harness.frame()).not.toContain(other)
    }
    await press(harness, "r")
    expect(calls.filter((call) => Array.isArray(call) && call[0] === "restart")).toHaveLength(1)
    await press(harness, "f")
    expect(harness.frame()).toContain("Live Agent")
  } finally {
    gate.resolve()
    harness.cleanup()
  }
})

test("a Dynamic child recovered before its progress row keeps its role identity and can be stopped", async () => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const child = {
    ...fixture.root,
    id: "ses_internal_child",
    parentID: fixture.root.id,
    title: "Session ses_internal_child",
    agent: "explore",
    metadata: {
      dynamicWorkflow: {
        workflowID: fixture.run.runId,
        hostSessionID: fixture.root.id,
        agentID: 42,
      },
    },
  }
  fixture.run.agents = []
  fixture.run.agentCount = 1
  fixture.run.declaredPhases = []
  const controls: Array<Record<string, unknown>> = []
  fixture.input.fetch = async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : request.toString())
    if (url.pathname === "/session") return Response.json([fixture.root, child])
    if (url.pathname === "/session/status")
      return Response.json({ [fixture.root.id]: { type: "idle" }, [child.id]: { type: "busy" } })
    if (url.pathname.endsWith("/dynamic-workflow/control")) {
      controls.push(request instanceof Request ? await request.json() : JSON.parse(String(init?.body)))
      return Response.json({ ok: true })
    }
    return read(request, init)
  }
  const harness = mount(
    <ClaudeAppStateProvider>
      <AppStateProvider input={fixture.input}>
        <TuiApp input={fixture.input} onExit={() => {}} />
      </AppStateProvider>
    </ClaudeAppStateProvider>,
    120,
    30,
  )
  try {
    await waitFor(harness, (text) => text.includes(fixture.run.workflowName))
    for (const key of "/workflow") await press(harness, key, 10)
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    await press(harness, "\r")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("explore"))
    expect(harness.frame()).not.toContain("Session ses_internal_child")
    await press(harness, "x")
    await waitFor(harness, (text) => text.includes('Kill agent "explore"?'))
    await press(harness, "\r")
    await waitFor(harness, () => controls.length === 1)
    expect(controls).toEqual([{
      action: "kill_agent",
      runId: fixture.run.runId,
      agentId: 42,
      sessionID: fixture.root.id,
    }])
  } finally {
    harness.cleanup()
  }
}, 30000)

test("a legacy Dynamic child without an Agent ID stops through its real Session", async () => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const child = {
    ...fixture.root,
    id: "ses_legacy_dynamic_child",
    parentID: fixture.root.id,
    title: "Session ses_legacy_dynamic_child",
    agent: "general",
    metadata: { dynamicWorkflow: { workflowID: fixture.run.runId, hostSessionID: fixture.root.id } },
  }
  fixture.run.agents = []
  fixture.run.agentCount = 1
  fixture.run.declaredPhases = []
  const interrupted: string[] = []
  const workflowControls: string[] = []
  fixture.input.fetch = async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : request.toString())
    if (url.pathname === "/session") return Response.json([fixture.root, child])
    if (url.pathname === "/session/status")
      return Response.json({ [fixture.root.id]: { type: "idle" }, [child.id]: { type: "busy" } })
    if (url.pathname === `/api/session/${child.id}/interrupt`) {
      interrupted.push(url.pathname)
      return new Response(null, { status: 204 })
    }
    if (url.pathname.endsWith("/dynamic-workflow/control")) workflowControls.push(url.pathname)
    return read(request, init)
  }
  const harness = mount(
    <ClaudeAppStateProvider>
      <AppStateProvider input={fixture.input}>
        <TuiApp input={fixture.input} onExit={() => {}} />
      </AppStateProvider>
    </ClaudeAppStateProvider>,
    120,
    30,
  )
  try {
    await waitFor(harness, (text) => text.includes(fixture.run.workflowName))
    for (const key of "/workflow") await press(harness, key, 10)
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    await press(harness, "\r")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("general"))
    await press(harness, "x")
    await press(harness, "\r")
    await waitFor(harness, () => interrupted.length === 1)
    expect(interrupted).toEqual([`/api/session/${child.id}/interrupt`])
    expect(workflowControls).toEqual([])
  } finally {
    harness.cleanup()
  }
}, 30000)

test("x stops the selected Workflow footer row", async () => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const controls: Array<Record<string, unknown>> = []
  let reject = false
  fixture.input.fetch = async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : request.toString())
    if (url.pathname.endsWith("/dynamic-workflow/control")) {
      controls.push(request instanceof Request ? await request.json() : JSON.parse(String(init?.body)))
      return Response.json(reject ? { ok: false, reason: "Workflow stop rejected" } : { ok: true })
    }
    return read(request, init)
  }
  const harness = mount(
    <ClaudeAppStateProvider>
      <AppStateProvider input={fixture.input}>
        <TuiApp input={fixture.input} onExit={() => {}} />
      </AppStateProvider>
    </ClaudeAppStateProvider>,
    120,
    30,
  )
  try {
    await waitFor(harness, (text) => text.includes(fixture.run.workflowName))
    await press(harness, "\x1b[B")
    await press(harness, "\x1b[B")
    await waitFor(harness, (text) => text.includes("x to stop"))
    await press(harness, "x")
    await waitFor(harness, () => controls.length === 1)
    expect(controls).toEqual([{
      action: "kill",
      runId: fixture.run.runId,
      sessionID: fixture.root.id,
    }])
    reject = true
    await press(harness, "x")
    await waitFor(harness, (text) => text.includes("Workflow stop rejected"))
    expect(controls).toHaveLength(2)
  } finally {
    harness.cleanup()
  }
}, 30000)

test("x stops planning-only Static Workflow and freezes header and agent clocks despite stale busy events", async () => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const now = Date.now()
  const execution = { id: "planning-stop", label: "planning-stop", status: "paused", graphRevision: 0, createdAt: now - 40_000, finishedAt: undefined as number | undefined }
  const child = {
    ...fixture.root, id: "planning-child", parentID: fixture.root.id,
    time: { created: now - 30_000, updated: now - 10_000 },
    metadata: { staticWorkflow: { executionID: execution.id, role: "coordinator", status: "running" } },
  }
  const controls: unknown[] = []
  fixture.input.fetch = async (request, init) => {
    const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
    if (pathname === "/session") return Response.json([fixture.root, child])
    if (pathname === "/session/status") return Response.json({ [child.id]: { type: "busy" } })
    if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ runs: [], named: [] })
    if (pathname === "/experimental/coordinator/state") return Response.json({ execution, tasks: [], jobs: [], executions: [{ execution, tasks: [], jobs: [] }] })
    if (pathname === "/experimental/coordinator/control") {
      controls.push(request instanceof Request ? await request.json() : JSON.parse(String(init?.body)))
      execution.status = "cancelled"
      execution.finishedAt = now
      return Response.json({ ok: true, status: "cancelled" })
    }
    return read(request, init)
  }
  const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>, 130, 30)
  try {
    await waitFor(harness, (text) => text.includes("planning-stop"))
    for (const key of "/workflow") await press(harness, key, 10)
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("x stop workflow"))
    await press(harness, "x")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("stopped"))
    expect(controls).toEqual([{ action: "cancel_execution", executionID: execution.id, sessionID: fixture.root.id }])
    expect(harness.frame()).toContain("40s")
    expect(harness.frame()).toContain("30s")
    expect(harness.frame()).not.toContain("x stop workflow")
    await Bun.sleep(1200)
    expect(harness.frame()).toContain("40s")
    expect(harness.frame()).toContain("30s")
    expect(harness.frame()).not.toContain("31s")
  } finally { harness.cleanup() }
}, 30000)

test("Static controls target the existing coordinator and surface rejected controls", async () => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const controls: Array<Record<string, unknown>> = []
  const state = { status: "active" }
  fixture.input.fetch = async (request, init) => {
    const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
    if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ runs: [], named: [] })
    if (pathname === "/experimental/coordinator/state")
      return Response.json({
        execution: {
          id: "static-controls",
          status: state.status,
          label: "Static controls",
          graphRevision: 1,
          createdAt: 1,
        },
        tasks: [{ id: "actual-task", title: "Inspect", phase: 1 }],
        jobs: [{ id: "actual-child", taskID: "actual-task", role: "worker", status: "running", startedAt: 1 }],
      })
    if (pathname === "/experimental/coordinator/control") {
      const value = request instanceof Request ? await request.json() : JSON.parse(String(init?.body))
      controls.push(value)
      if (value.action === "pause") state.status = "paused"
      if (value.action === "resume") state.status = "active"
      return Response.json(
        value.action === "cancel_task" ? { ok: false, reason: "Task already completed" } : { ok: true },
      )
    }
    return read(request, init)
  }
  const harness = mount(
    <ClaudeAppStateProvider>
      <AppStateProvider input={fixture.input}>
        <TuiApp input={fixture.input} onExit={() => {}} />
      </AppStateProvider>
    </ClaudeAppStateProvider>,
    130,
    30,
  )
  try {
    await waitFor(harness, (text) => text.includes("Static controls"))
    for (const key of "/workflow") await press(harness, key, 10)
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    expect(harness.frame()).not.toContain("Phases")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("p pause"))
    await press(harness, "p")
    await waitFor(harness, (text) => text.includes("p resume"))
    await press(harness, "p")
    await waitFor(harness, (text) => text.includes("p pause"))
    await press(harness, "\r")
    await press(harness, "r")
    await waitFor(harness, () => controls.some((item) => item.action === "retry_task"))
    expect(controls[2]).toMatchObject({
      action: "retry_task",
      executionID: "static-controls",
      taskID: "actual-task",
      expectedJobID: "actual-child",
    })
    await press(harness, "x")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Task already completed"))
    expect(controls.map((item) => item.action)).toEqual(["pause", "resume", "retry_task", "cancel_task"])
    expect(controls[3]).toMatchObject({ expectedJobID: "actual-child" })
    expect(fixture.requests.some((item) => item.includes("dynamic-workflow/control"))).toBe(false)
  } finally {
    harness.cleanup()
  }
}, 30000)

test.each(["completed", "cancelled"])(
  "a non-selected Static run remains inspectable after it is %s",
  async (status) => {
    const fixture = appFixture()
    const read = fixture.input.fetch!
    const snapshot = (id: string, label: string) => ({
      execution: { id, label, status: "active", graphRevision: 1, createdAt: Date.now() - 50000 },
      tasks: [{ id: `${id}-task`, title: `${label} task`, phase: 1 }],
      jobs: [
        {
          id: `${id}-child`,
          taskID: `${id}-task`,
          role: "worker",
          status: "running",
          startedAt: Date.now() - 49000,
          finishedAt: 0,
        },
      ],
    })
    const first = snapshot("static-first", "First Static")
    const second = snapshot("static-second", "Second Static")
    const fetches: string[] = []
    fixture.input.fetch = async (request, init) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (url.pathname === "/experimental/dynamic-workflow/state") return Response.json({ runs: [], named: [] })
      if (url.pathname === "/experimental/coordinator/state") {
        const id = url.searchParams.get("executionID")
        if (id) {
          fetches.push(id)
          return Response.json(id === first.execution.id ? first : second)
        }
        return Response.json({
          ...second,
          executions: first.execution.status === "active" ? [first, second] : [second],
        })
      }
      return read(request, init)
    }
    const harness = mount(
      <ClaudeAppStateProvider>
        <AppStateProvider input={fixture.input}>
          <TuiApp input={fixture.input} onExit={() => {}} />
        </AppStateProvider>
      </ClaudeAppStateProvider>,
      130,
      30,
    )
    try {
      await waitFor(harness, (text) => text.includes("First Static") && text.includes("Second Static"))
      first.execution.status = status
      first.jobs[0]!.status = status
      first.jobs[0]!.finishedAt = first.execution.createdAt + 42000
      fixture.events.emit?.({
        directory: fixture.root.directory,
        payload: {
          type: "coordinator.updated",
          properties: { directory: fixture.root.directory, executionID: first.execution.id, status },
        },
      })
      await waitFor(
        harness,
        (text) => text.includes(`${status === "completed" ? "✓" : "◯"} First Static`) && text.includes("42s"),
      )
      expect(fetches).toEqual([first.execution.id])
      for (const key of "/workflow") await press(harness, key, 10)
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("h history"))
      expect(harness.frame()).not.toContain("Phases")
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("Phases") && text.includes("Second Static"))
      expect(harness.frame()).not.toContain("First Static")
      await press(harness, "\x1b")
      await waitFor(harness, (text) => text.includes("h history"))
      await press(harness, "\x1b")
      await waitFor(harness, (text) => text.includes("Message Stodex"))
      await press(harness, "\x1b[B")
      await press(harness, "\x1b[B")
      await press(harness, "\x1b[B")
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("Phases") && text.includes("First Static"))
      expect(harness.frame()).not.toContain("x stop")
      expect(harness.frames.filter((frame) => !frame.trim())).toEqual([])
    } finally {
      harness.cleanup()
    }
  },
  30000,
)

test.each(["completed", "killed"] as const)(
  "the footer retains a %s run with frozen elapsed time and opens its own view",
  async (status) => {
    const colorLevel = chalk.level
    chalk.level = 3
    const fixture = appFixture()
    const harness = mount(
      <ClaudeAppStateProvider>
        <AppStateProvider input={fixture.input}>
          <TuiApp input={fixture.input} onExit={() => {}} />
        </AppStateProvider>
      </ClaudeAppStateProvider>,
      130,
      30,
    )
    try {
      await waitFor(harness, (text) => text.includes("First run"))
      fixture.run.status = status
      fixture.run.updatedAt = fixture.run.startedAt + 42000
      fixture.run.agents = fixture.run.agents.map((agent) => ({
        ...agent,
        status: "done",
        resultKind: status === "completed" ? "ok" : "stopped",
      }))
      fixture.events.emit?.({
        directory: fixture.root.directory,
        payload: {
          type: "dynamic-workflow.updated",
          properties: { directory: fixture.root.directory, runId: fixture.run.runId },
        },
      })
      await waitFor(
        harness,
        (text) => text.includes("42s") && text.includes(`${status === "completed" ? "✓" : "◯"} First run`),
      )
      const lines = harness.frame().split("\n")
      const row = lines.findIndex((line) => line.includes(`${status === "completed" ? "✓" : "◯"} First run`))
      const column = lines[row]!.indexOf(status === "completed" ? "✓" : "◯")
      const cell = cellAt(harness.ink.frontFrame.screen, column, row)!
      expect(JSON.stringify(harness.ink.stylePool.get(cell.styleId))).toContain(
        status === "completed" ? "38;2;78;186;101" : "38;2;255;107;128",
      )
      expect(harness.frame()).not.toContain("Waiting for 1")
      await press(harness, "\x1b[B")
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("Phases") && text.includes("First run"))
      expect(harness.frame()).toContain("42s")
      if (status === "killed") expect(harness.frame()).not.toContain("✓ Phase-")
      expect(harness.frame()).not.toContain("p pause")
      expect(harness.frame()).not.toContain("x stop")
      await press(harness, "\r")
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes(status === "completed" ? "Completed" : "Stopped"))
      expect(harness.frames.filter((frame) => !frame.trim())).toEqual([])
    } finally {
      harness.cleanup()
      chalk.level = colorLevel
    }
  },
  30000,
)

test.each(["static", "dynamic"] as const)("%s Workflow keeps its English name, phase, and Agent label separate from Chinese summary", async (kind) => {
  const fixture = appFixture()
  fixture.run.workflowName = "bilibili-recsys-design"
  fixture.run.description = "调研 B站热搜数据与推荐系统方案，产出可落地设计"
  fixture.run.runId = "wfr_internal_identifier"
  fixture.run.agentCount = 1
  fixture.run.declaredPhases = ["Research"]
  fixture.run.agents = [{ ...fixture.run.agents[0]!, label: "research:hotsearch", phase: "Research" }]
  const read = fixture.input.fetch!
  fixture.input.fetch = async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : request.toString())
    if (kind === "static" && url.pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
    if (kind === "static" && url.pathname === "/experimental/coordinator/state") return Response.json({
      execution: { id: fixture.run.runId, label: fixture.run.workflowName, description: fixture.run.description, status: "active", graphRevision: 1, createdAt: Date.now() },
      tasks: [{ id: "internal-task-id", title: "research:hotsearch", phase: 1, phaseName: "Research" }],
      jobs: [{ id: "First run-child-1", taskID: "internal-task-id", role: "worker", status: "running" }],
    })
    return read(request, init)
  }
  const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>, 140, 30)
  try {
    await waitFor(harness, (text) => text.includes(fixture.run.workflowName))
    expect(harness.frame()).toContain(fixture.run.description)
    expect(harness.frame()).not.toContain(fixture.run.runId)
    await Bun.write(`../../.tmp/workflow-naming-${kind}-footer.txt`, harness.frame())
    await press(harness, "/workflow")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    expect(harness.frame()).toContain(`${fixture.run.workflowName}  ${fixture.run.description}`)
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Phases"))
    expect(harness.frame()).toContain(fixture.run.description)
    expect(harness.frame()).toContain("Research 0/1")
    expect(harness.frame()).toContain("research:hotsearch")
    expect(harness.frame()).not.toContain("Phase 1")
    expect(harness.frame()).not.toContain(fixture.run.runId)
    await press(harness, "\r")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("REAL_CHILD_PROMPT"))
    expect(harness.frame()).toContain("Research · 1 agents")
    expect(harness.frame()).toContain("research:hotsearch")
    await Bun.write(`../../.tmp/workflow-naming-${kind}-detail.txt`, harness.frame())
  } finally {
    harness.cleanup()
  }
}, 30000)

test.each([
  { name: "Review", display: "Review", second: "Review" },
  { name: "All", display: "All", second: "Design" },
  { name: 42, display: "Phase 0", second: "Design" },
].flatMap((sample) => [false, true].map((all) => ({ ...sample, all }))))(
  "Static phase IDs preserve filtering and navigation with display metadata %j",
  async (sample) => {
    const fixture = appFixture()
    const read = fixture.input.fetch!
    const phase = { name: sample.name }
    fixture.input.fetch = async (request, init) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      if (pathname === "/experimental/coordinator/state") return Response.json({
        execution: { id: "phase-identities", label: "phase-identities", description: "Review phase identity", status: "active", graphRevision: 1, createdAt: fixture.run.startedAt },
        tasks: [
          { id: "source", title: "source-review", phase: 0, phaseName: phase.name },
          { id: "result", title: "result-review", phase: 1, phaseName: sample.second },
          ...(sample.all ? [{ id: "plan", title: "planning" }] : []),
        ],
        jobs: [
          { id: "First run-child-1", taskID: "source", role: "worker", status: "running" },
          { id: "First run-child-2", taskID: "result", role: "worker", status: "running" },
          ...(sample.all ? [{ id: "planning-child", taskID: "plan", role: "architect", status: "running" }] : []),
        ],
      })
      return read(request, init)
    }
    const harness = mount(
      <ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
        <TuiApp input={fixture.input} onExit={() => {}} />
      </AppStateProvider></ClaudeAppStateProvider>,
      100,
      28,
    )
    try {
      await waitFor(harness, (text) => text.includes("phase-identities"))
      await press(harness, "/workflow")
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("h history"))
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("Phases"))
      if (sample.all) {
        expect(harness.frame()).toContain("All · 3 agents")
        expect(harness.frame()).toContain("source-review")
        expect(harness.frame()).toContain("result-review")
        expect(harness.frame()).toContain("planning")
        await press(harness, "\x1b[B")
      }
      expect(harness.frame()).toContain(`${sample.display} · 1 agents`)
      expect(harness.frame()).toContain(`${sample.display} 0/1`)
      expect(harness.frame()).toContain(`${sample.second} 0/1`)
      expect(harness.frame()).toContain("source-review")
      expect(harness.frame()).not.toContain("result-review")
      await Bun.write(`../../.tmp/workflow-phase-fix-${sample.display.replaceAll(" ", "-")}-${sample.all}.txt`, harness.frame())

      await press(harness, "\x1b[C")
      await press(harness, "\x1b[C")
      await waitFor(harness, (text) => text.includes("REAL_CHILD_PROMPT"))
      expect(harness.frame()).toContain(`${sample.display} · 1 agents`)
      expect(harness.frame()).toContain("source-review")
      expect(harness.frame()).not.toContain("result-review")
      await press(harness, "\x1b[D")
      await press(harness, "\x1b[D")
      expect(harness.frame()).toContain("Phases")

      phase.name = "Renamed phase"
      fixture.events.emit?.({
        directory: fixture.root.directory,
        payload: { type: "coordinator.updated", properties: { directory: fixture.root.directory, executionID: "phase-identities", status: "active" } },
      })
      await waitFor(harness, (text) => text.includes("Renamed phase · 1 agents"))
      expect(harness.frame()).toContain("source-review")
      expect(harness.frame()).not.toContain("result-review")
      await press(harness, "\x1b[B")
      expect(harness.frame()).toContain(`${sample.second} · 1 agents`)
      expect(harness.frame()).toContain("result-review")
      expect(harness.frame()).not.toContain("source-review")
    } finally {
      harness.cleanup()
    }
  },
  30000,
)

test.each([false, true])("/workflow opens the compact list and history stays on that list (fullscreen=%s)", async (fullscreen) => {
  const previous = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = fullscreen ? "1" : "0"
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const finished = { ...fixture.run, runId: "finished-run", workflowName: "Finished research", status: "completed" }
  const other = { ...fixture.run, runId: "other-run", workflowName: "Another active run" }
  fixture.input.fetch = async (request, init) => {
    const path = new URL(request instanceof Request ? request.url : request.toString()).pathname
    if (path === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [fixture.run, other, finished] })
    return read(request, init)
  }
  const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>, 130, 30)
  try {
    await waitFor(harness, (text) => text.includes("First run"))
    await press(harness, "/workflow")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    expect(harness.frame()).toContain("Workflows")
    expect(harness.frame()).toContain("Another active run")
    expect(harness.frame()).not.toContain("Finished research")
    expect(harness.frame()).not.toContain("Phases")
    await Bun.write(`../../.tmp/workflow-list-${fullscreen}.txt`, harness.frame())
    await press(harness, "\x1b[B")
    expect(harness.frame()).toContain("❯ Another active run")
    await press(harness, "\x1b[C")
    await waitFor(harness, (text) => text.includes("Phases") && text.includes("Another active run"))
    expect(harness.frame()).not.toContain("h history")
    await press(harness, "h")
    expect(harness.frame()).toContain("Phases")
    expect(harness.frame()).not.toContain("Workflow history")
    await press(harness, "\x1b[D")
    await waitFor(harness, (text) => text.includes("h history"))
    expect(harness.frame()).toContain("❯ Another active run")
    await press(harness, "h")
    await waitFor(harness, (text) => text.includes("Workflow history") && text.includes("Finished research"))
    expect(harness.frame()).not.toContain("Phases")
    expect(harness.frame()).not.toContain("Another active run")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Phases") && text.includes("Finished research"))
    await press(harness, "\x1b")
    await waitFor(harness, (text) => text.includes("Workflow history") && text.includes("h active"))
    await press(harness, "h")
    await waitFor(harness, (text) => text.includes("h history"))
    expect(harness.frame()).not.toContain("Finished research")
    await press(harness, "\x1b")
    await waitFor(harness, (text) => text.includes("Message Stodex") && !text.includes("h history"))
    expect(harness.frames.filter((frame) => !frame.trim())).toEqual([])
  } finally {
    harness.cleanup()
    if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previous
  }
}, 30000)

test.each([48, 120])("Workflow list keeps both groups and scrolls the selected run into view at %s columns", async (columns) => {
  const runs = Array.from({ length: 45 }, (_, index) => ({
    ...workflow(`Run-${String(index + 1).padStart(2, "0")}`), kind: index < 2 ? "static" as const : "dynamic" as const,
  }))
  const harness = mount(<WorkflowsPanel onDone={() => {}} availableRows={22} adapter={{
    runs, startAtList: true, loadHistory: async () => {},
  }} />, columns, 24)
  try {
    await waitFor(harness, (text) => text.includes("h history"))
    expect(harness.frame()).toContain("Static · user-defined workflow")
    expect(harness.frame()).toContain("Dynamic · model-generated workflow")
    for (let index = 0; index < 44; index++) await press(harness, "\x1b[B", 10)
    await waitFor(harness, (text) => text.includes("❯ Run-45"))
    expect(harness.frame()).not.toContain("Run-01")
    expect(harness.frame()).toContain("Esc to close")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Phases") && text.includes("Run-45"))
    await press(harness, "\x1b[D")
    await waitFor(harness, (text) => text.includes("❯ Run-45") && text.includes("h history"))
    await press(harness, "h")
    await waitFor(harness, (text) => text.includes("No workflow history"))
    await press(harness, "h")
    await waitFor(harness, (text) => text.includes("❯ Run-01"))
  } finally {
    harness.cleanup()
  }
})

test.each([
  { legacy: false, retiring: false, cancelling: false },
  { legacy: true, retiring: false, cancelling: false },
  { legacy: false, retiring: true, cancelling: false },
  { legacy: false, retiring: true, cancelling: true },
])("a background refresh cannot discard a pending Static Workflow history response (%j)", async ({ legacy, retiring, cancelling }) => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const response = Promise.withResolvers<Response>()
  const requested = Promise.withResolvers<void>()
  const retiredResponse = Promise.withResolvers<Response>()
  const retiredRequested = Promise.withResolvers<void>()
  const liveCommitted = Promise.withResolvers<void>()
  const active = { execution: { id: "active-static", label: "Active Static", status: "active", graphRevision: 1, createdAt: 1 }, tasks: [], jobs: [] }
  const historical = { ...active, execution: { ...active.execution, id: "old-static", label: "Historical Static", status: "completed" } }
  const retired = { ...active, execution: { ...active.execution, id: "retiring-static", label: "Retiring Static", status: cancelling ? "cancelling" : "active" } }
  let activeFetches = 0
  let refreshing = false
  function ObserveRefresh() {
    const label = useAppState((state) => state.coordinator?.execution?.label)
    React.useEffect(() => {
      if (label === "Refreshed Static") liveCommitted.resolve()
    }, [label])
    return null
  }
  fixture.input.fetch = async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : request.toString())
    if (url.pathname === "/experimental/coordinator/state") {
      if (url.searchParams.get("executionID") === retired.execution.id) {
        retiredRequested.resolve()
        return retiredResponse.promise
      }
      if (url.searchParams.get("history") === "include") {
        requested.resolve()
        return response.promise
      }
      activeFetches++
      const snapshot = refreshing ? { ...active, execution: { ...active.execution, label: "Refreshed Static" } } : active
      return Response.json({ ...snapshot, ...(legacy ? {} : { executions: [snapshot, ...(!refreshing && retiring ? [retired] : [])] }) })
    }
    if (url.pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
    return read(request, init)
  }
  const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <ObserveRefresh />
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>, 130, 30)
  try {
    await waitFor(harness, (text) => text.includes("Active Static"))
    await press(harness, "/workflow")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    await press(harness, "h")
    await requested.promise
    const before = activeFetches
    refreshing = true
    fixture.events.emit?.({ directory: fixture.root.directory, payload: {
      type: "coordinator.updated", properties: { directory: fixture.root.directory, executionID: active.execution.id, status: "active" },
    } })
    await waitFor(harness, () => activeFetches > before)
    if (retiring) await retiredRequested.promise
    response.resolve(Response.json({ ...active, executions: [active, historical, ...(retiring ? [retired] : [])] }))
    await waitFor(harness, (text) => text.includes("Historical Static"))
    retiredResponse.resolve(Response.json({ ...retired, execution: { ...retired.execution, status: "completed" }, executions: [] }))
    await liveCommitted.promise
    await waitFor(harness, (text) => text.includes("Historical Static"))
    expect(harness.frame()).not.toContain("Active Static")
    await press(harness, "h")
    await waitFor(harness, (text) => text.includes("Refreshed Static"))
    expect(harness.frame()).not.toContain("Historical Static")
  } finally {
    response.resolve(Response.json({ ...active, executions: [active, historical] }))
    retiredResponse.resolve(Response.json({ ...retired, executions: [] }))
    harness.cleanup()
  }
}, 15000)

test("an unselected Workflow footer expires while idle and a fresh session has no earlier history", async () => {
  const fixture = appFixture()
  const view = () => <ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>
  const harness = mount(view(), 130, 30)
  const clock = spyOn(Date, "now")
  try {
    await waitFor(harness, (text) => text.includes("First run"))
    fixture.run.status = "completed"
    fixture.events.emit?.({ directory: fixture.root.directory, payload: {
      type: "dynamic-workflow.updated", properties: { directory: fixture.root.directory, runId: fixture.run.runId },
    } })
    await waitFor(harness, (text) => text.includes("✓ First run"))
    clock.mockReturnValue(Date.now() + 31_000)
    await waitFor(harness, (text) => text.includes("Message Stodex") && !text.includes("First run"))
  } finally {
    clock.mockRestore()
    harness.cleanup()
  }
  fixture.root.id = "fresh-session"
  fixture.input.args = { sessionID: fixture.root.id }
  const fresh = mount(view(), 130, 30)
  try {
    await waitFor(fresh, (text) => text.includes("Message Stodex"))
    for (const key of "/workflow") await press(fresh, key, 10)
    await press(fresh, "\r")
    await waitFor(fresh, (text) => text.includes("h history"))
    expect(fresh.frame()).toContain("No active workflows in this session.")
    expect(fresh.frame()).not.toContain("Phases")
    await Bun.write("../../.tmp/workflow-list-empty.txt", fresh.frame())
    await press(fresh, "\x1b[C")
    await press(fresh, "\r")
    expect(fresh.frame()).not.toContain("Phases")
    await press(fresh, "h")
    await waitFor(fresh, (text) => text.includes("No workflow history"))
    expect(fresh.frame()).not.toContain("First run")
    await press(fresh, "\x1b")
    await waitFor(fresh, (text) => text.includes("Message Stodex") && !text.includes("h active"))
  } finally {
    fresh.cleanup()
  }
}, 30000)

test.each(["dynamic", "static"] as const)("%s completed footer expires, stays pinned, and remains in session history", async (kind) => {
  const fixture = appFixture()
  const read = fixture.input.fetch!
  const staticRun = {
    execution: { id: fixture.run.runId, label: "First run", status: "active", graphRevision: 1, createdAt: fixture.run.startedAt },
    tasks: [{ id: "task", title: "Finished task", phase: 1 }],
    jobs: [{ id: "First run-child-1", taskID: "task", role: "worker", status: "running", startedAt: fixture.run.startedAt, finishedAt: 0 }],
  }
  const historyQueries: string[] = []
  fixture.input.fetch = async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : request.toString())
    if (url.pathname === "/experimental/coordinator/state" && kind === "static") {
      if (url.searchParams.get("history")) historyQueries.push(url.searchParams.get("sessionID")!)
      return Response.json({ ...staticRun, executions: [staticRun] })
    }
    if (url.pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: kind === "dynamic"
      ? [fixture.run, { ...fixture.run, runId: "unrelated", workflowName: "OTHER_SESSION_HISTORY", hostSessionID: "other-session" }]
      : [] })
    return read(request, init)
  }
  const view = () => <ClaudeAppStateProvider><AppStateProvider input={fixture.input}>
    <TuiApp input={fixture.input} onExit={() => {}} />
  </AppStateProvider></ClaudeAppStateProvider>
  const harness = mount(view(), 160, 30)
  const clock = spyOn(Date, "now")
  try {
    await waitFor(harness, (text) => text.includes("First run"))
    fixture.run.status = "completed"
    staticRun.execution.status = "completed"
    staticRun.jobs[0]!.status = "completed"
    staticRun.jobs[0]!.finishedAt = Date.now()
    fixture.run.agents = fixture.run.agents.map((agent) => ({ ...agent, status: "done", resultKind: "ok" }))
    fixture.events.emit?.({ directory: fixture.root.directory, payload: kind === "dynamic"
      ? { type: "dynamic-workflow.updated", properties: { directory: fixture.root.directory, runId: fixture.run.runId } }
      : { type: "coordinator.updated", properties: { directory: fixture.root.directory, executionID: fixture.run.runId, status: "completed" } } })
    await waitFor(harness, (text) => text.includes("✓ First run"))
    await press(harness, "\x1b[B")
    clock.mockReturnValue(Date.now() + 60_000)
    await Bun.sleep(1100)
    expect(harness.frame()).toContain("✓ First run")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Phases") && text.includes("First run"))
    await press(harness, "\r")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("REAL_CHILD_PROMPT"))
    await Bun.sleep(1100)
    expect(harness.frame()).toContain("First run")
    for (let index = 0; index < 3; index++) await press(harness, "\x1b[D")
    await waitFor(harness, (text) => text.includes("Message Stodex") && !text.includes("First run"))
    for (const key of "/workflow") await press(harness, key, 10)
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("h history"))
    await press(harness, "h")
    await waitFor(harness, (text) => text.includes("Workflow history") && text.includes("First run"))
    expect(harness.frame()).not.toContain("x stop")
    expect(harness.frame()).not.toContain("OTHER_SESSION_HISTORY")
    if (kind === "static") expect(historyQueries).toContain(fixture.root.id)
    expect(harness.frame()).not.toContain("Phases")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("Phases"))
    await press(harness, "\r")
    await press(harness, "\r")
    await waitFor(harness, (text) => text.includes("REAL_CHILD_PROMPT"))
  } finally {
    clock.mockRestore()
    harness.cleanup()
  }
  const resumed = mount(view(), 160, 30)
  try {
    await waitFor(resumed, (text) => text.includes("Message Stodex"))
    expect(resumed.frame()).not.toContain("First run")
    for (const key of "/workflow") await press(resumed, key, 10)
    await press(resumed, "\r")
    await waitFor(resumed, (text) => text.includes("h history"))
    await press(resumed, "h")
    await waitFor(resumed, (text) => text.includes("Workflow history") && text.includes("First run"))
    expect(resumed.frame()).not.toContain("OTHER_SESSION_HISTORY")
  } finally {
    resumed.cleanup()
  }
}, 30000)

test.each(["dynamic", "static"] as const)(
  "%s save matches the scope/name dialog and emits a reusable command result",
  async (kind) => {
    const fixture = appFixture()
    fixture.run.workflowName = "bilibili-recsys-design"
    const read = fixture.input.fetch!
    const writes: Array<{ runId: string; name: string; scope: string }> = []
    const saved = Promise.withResolvers<void>()
    const extension = kind === "dynamic" ? "js" : "json"
    const folder = kind === "dynamic" ? "workflows" : "static-workflows"
    fixture.input.fetch = async (request, init) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/path")
        return Response.json({
          home: "C:\\Users\\PC",
          config: "C:\\Users\\PC\\.config\\stodex",
          directory: fixture.root.directory,
        })
      if (kind === "static" && pathname === "/experimental/dynamic-workflow/state")
        return Response.json({ runs: [], named: [] })
      if (kind === "static" && pathname === "/experimental/coordinator/state")
        return Response.json({
          execution: {
            id: "static-save",
            label: fixture.run.workflowName,
            status: "active",
            createdAt: 1,
            graphRevision: 1,
          },
          tasks: [{ id: "task", title: "Research", phase: 1 }],
          jobs: [{ id: "First run-child-1", taskID: "task", role: "worker", status: "running", startedAt: 1 }],
        })
      if (pathname.endsWith("/save")) {
        expect(pathname).toBe(`/experimental/${kind === "dynamic" ? "dynamic-workflow" : "coordinator"}/save`)
        const payload = request instanceof Request ? await request.json() : JSON.parse(String(init?.body))
        writes.push(payload)
        await saved.promise
        return Response.json({
          ok: true,
          path: `C:\\Users\\PC\\.config\\stodex\\${folder}\\${payload.name}.${extension}`,
        })
      }
      return read(request, init)
    }
    const harness = mount(
      <ClaudeAppStateProvider>
        <AppStateProvider input={fixture.input}>
          <TuiApp input={fixture.input} onExit={() => {}} />
        </AppStateProvider>
      </ClaudeAppStateProvider>,
      130,
      30,
    )
    try {
      await waitFor(harness, (text) => text.includes(fixture.run.workflowName))
      for (const key of "/workflow") await press(harness, key, 10)
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("h history"))
      expect(harness.frame()).not.toContain("Phases")
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("Phases") && text.includes("s save"))
      await press(harness, "\r")
      await press(harness, "\r")
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("collapse"))
      await press(harness, "s")
      await waitFor(harness, (text) => text.includes(`Save ${kind} workflow`))
      expect(harness.frame()).toContain(`Project scope · .stodex/${folder}/bilibili-recsys-design.${extension}`)
      expect(harness.frame()).toContain("Enter to save · Tab to toggle scope · Esc to cancel")
      await press(harness, "\t")
      await waitFor(harness, (text) => text.includes(`User scope · ~\\.config\\stodex\\${folder}`))
      for (const key of "-copy") await press(harness, key, 10)
      expect(harness.frame()).toContain("> bilibili-recsys-design-copy")
      await press(harness, "\x1b")
      await waitFor(harness, (text) => text.includes("collapse"))
      expect(writes).toEqual([])
      await press(harness, "s")
      await press(harness, "\t")
      await press(harness, "\r", 0)
      await press(harness, "\r", 0)
      await waitFor(harness, (text) => text.includes("Saving…") && writes.length === 1)
      expect(writes).toEqual([
        {
          runId: kind === "dynamic" ? fixture.run.runId : "static-save",
          name: "bilibili-recsys-design",
          scope: "personal",
          sessionID: fixture.root.id,
        },
      ])
      // The save can finish while a higher-priority permission temporarily replaces its form.
      fixture.events.emit?.({
        directory: fixture.root.directory,
        payload: {
          type: "permission.asked",
          properties: {
            id: "save-permission",
            sessionID: fixture.root.id,
            permission: "bash",
            patterns: ["bun test"],
            metadata: {},
            always: [],
          },
        },
      })
      await waitFor(harness, (text) => text.includes("PowerShell command"))
      saved.resolve()
      await press(harness, "\r")
      await waitFor(
        harness,
        (text) =>
          text.replace(/\s+/g, " ").includes("Invoke as /bilibili-recsys-design") && text.includes("Message Stodex"),
      )
      expect(harness.frame()).toContain(`${kind === "dynamic" ? "Dynamic" : "Static"} workflow saved to`)
      expect(harness.frame()).toContain("/workflow")
      expect(harness.frame()).not.toContain("/workflows")
      expect(harness.frame()).not.toContain(".claude")
      expect(harness.frame()).toContain(
        `C:\\Users\\PC\\.config\\stodex\\${folder}\\bilibili-recsys-design.${extension}`,
      )
      if (kind === "dynamic") expect(harness.frame()).toContain('workflow({name: "bilibili-recsys-design"})')
      if (kind === "static") expect(harness.frame()).not.toContain("workflow({name:")
      expect(writes).toHaveLength(1)
      expect(harness.frames.filter((frame) => !frame.trim())).toEqual([])
      await Bun.write(`../../.tmp/workflow-save-${kind}-result.txt`, harness.frame())
    } finally {
      saved.resolve()
      harness.cleanup()
    }
  },
  30000,
)

test.each([
  [100, 24],
  [60, 18],
])(
  "Workflow save preserves a failed draft and allows an edited retry at %s×%s",
  async (columns, rows) => {
    const run = workflow("research")
    const writes: string[] = []
    const results: string[] = []
    const harness = mount(
      <WorkflowsPanel
        availableRows={rows}
        onDone={(message) => {
          if (message) results.push(message)
        }}
        adapter={{
          runs: [run],
          save: {
            paths: async () => ({ home: "C:\\Users\\PC", config: "D:\\StodexConfig" }),
            write: async (input) => {
              writes.push(input.name)
              if (writes.length === 1) throw new Error("Workflow already exists")
              return `D:\\project\\.stodex\\workflows\\${input.name}.js`
            },
          },
        }}
      />,
      columns,
      rows,
    )
    try {
      await waitFor(harness, (text) => text.includes("Phases"))
      await press(harness, "s")
      await waitFor(harness, (text) => text.includes("Save dynamic workflow"))
      await press(harness, "\t")
      await waitFor(harness, (text) => text.includes("User scope · D:\\StodexConfig"))
      await press(harness, "\t")
      expect(harness.frame()).toContain("Project scope")
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("Workflow already exists"))
      expect(results).toEqual([])
      expect(harness.frame()).toContain("> research")
      // Editing arrow keys belong to the input, not the Workflow's nested navigation.
      await press(harness, "\x1b[D")
      await press(harness, "\x1b[C")
      for (const key of "-new") await press(harness, key, 10)
      expect(harness.frame()).toContain("> research-new")
      expect(harness.frame()).not.toContain("already exists")
      await press(harness, "\r")
      await waitFor(harness, () => results.length === 1)
      expect(writes).toEqual(["research", "research-new"])
      expect(results[0]).toContain("Invoke as /research-new")
      expect(harness.frames.filter((frame) => !frame.trim())).toEqual([])
    } finally {
      harness.cleanup()
    }
  },
  30000,
)

test.each(["help", "settings"])(
  "save rejects the active command or alias /%s and allows renaming",
  async (name) => {
    const fixture = appFixture()
    fixture.run.workflowName = name
    const read = fixture.input.fetch!
    const writes: string[] = []
    fixture.input.fetch = async (request, init) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/path")
        return Response.json({
          home: "C:\\Users\\PC",
          config: "C:\\Users\\PC\\.config\\stodex",
          directory: fixture.root.directory,
        })
      if (pathname.endsWith("/save")) {
        const payload = request instanceof Request ? await request.json() : JSON.parse(String(init?.body))
        writes.push(payload.name)
        return Response.json({ ok: true, path: `D:\\project\\.stodex\\workflows\\${payload.name}.js` })
      }
      return read(request, init)
    }
    const harness = mount(
      <ClaudeAppStateProvider>
        <AppStateProvider input={fixture.input}>
          <TuiApp input={fixture.input} onExit={() => {}} />
        </AppStateProvider>
      </ClaudeAppStateProvider>,
      130,
      30,
    )
    try {
      await waitFor(harness, (text) => text.includes(`◯ ${name}`))
      for (const key of "/workflow") await press(harness, key, 10)
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("h history"))
      expect(harness.frame()).not.toContain("Phases")
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes("Phases"))
      await press(harness, "s")
      await waitFor(harness, (text) => text.includes("Save dynamic workflow"))
      await press(harness, "\r")
      await waitFor(harness, (text) => text.includes(`Command /${name} already exists`))
      expect(writes).toEqual([])
      expect(harness.frame()).toContain(`> ${name}`)
      for (const key of "-workflow") await press(harness, key, 10)
      await press(harness, "\r")
      await waitFor(harness, (text) => text.replace(/\s+/g, " ").includes(`Invoke as /${name}-workflow`))
      expect(writes).toEqual([`${name}-workflow`])
      expect(harness.frames.filter((frame) => !frame.trim())).toEqual([])
    } finally {
      harness.cleanup()
    }
  },
  30000,
)

function appFixture(refresh?: Promise<void>) {
  const root = {
    id: "workflow-root",
    slug: "workflow-root",
    projectID: "project",
    directory: "D:\\techCode",
    title: "Workflow navigation",
    version: "1",
    time: { created: 1, updated: 1 },
  }
  const events: { emit?: (event: GlobalEvent) => void } = {}
  const requests: string[] = []
  const run = workflow("First run")
  Object.assign(run, { hostSessionID: root.id })
  const input: TuiInput = {
    url: "http://stodex.test",
    args: { sessionID: root.id },
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: {
      subscribe: async (handler) => {
        events.emit = handler
        return () => {}
      },
    },
    fetch: async (request) => {
      const pathname = decodeURIComponent(
        new URL(request instanceof Request ? request.url : request.toString()).pathname,
      )
      requests.push(pathname)
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/session") return Response.json([root])
      if (pathname.endsWith("/goal")) return Response.json(null)
      if (pathname === "/session/status") return Response.json({ [root.id]: { type: "idle" } })
      if (pathname === `/api/session/${root.id}/shell`) return Response.json({ data: [] })
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") {
        if (refresh && requests.filter((path) => path === pathname).length > 1) await refresh
        return Response.json({ named: [], runs: [run] })
      }
      const child = pathname.match(/^\/session\/(First run-child-\d+)(\/message)?$/)
      if (child && !child[2])
        return Response.json({ ...root, id: child[1], parentID: root.id, title: "Child", agent: "general" })
      if (child)
        return Response.json([
          {
            info: {
              id: "child-prompt",
              sessionID: child[1],
              role: "user",
              time: { created: 1 },
              agent: "general",
              model: { providerID: "test", modelID: "test" },
            },
            parts: [
              {
                id: "child-text",
                sessionID: child[1],
                messageID: "child-prompt",
                type: "text",
                text: "REAL_CHILD_PROMPT\nSecond prompt line",
              },
            ],
          },
        ])
      return Response.json([])
    },
  }
  return { root, input, requests, events, run }
}

function workflow(name: string): RunProgress {
  return {
    runId: name,
    workflowName: name,
    status: "running",
    phases: [],
    declaredPhases: ["Phase-1", "Phase-2", "Phase-3", "Phase-4"],
    currentPhase: null,
    agents: Array.from({ length: 40 }, (_, index) => ({
      id: index + 1,
      label: `Agent-${String(index + 1).padStart(2, "0")}`,
      phase: `Phase-${Math.floor(index / 10) + 1}`,
      status: "running",
      sessionId: `${name}-child-${index + 1}`,
    })),
    agentCount: 40,
    startedAt: Date.now(),
    updatedAt: Date.now(),
  }
}

function mount(view: React.ReactNode, columns: number, rows: number) {
  const stdout = Object.assign(new PassThrough(), { columns, rows, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const frames: string[] = []
  const writes: string[] = []
  stdout.on("data", (chunk) => {
    writes.push(String(chunk))
  })
  const frame = () => {
    const screen = (
      instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame } | undefined
    )?.frontFrame.screen
    if (!screen) return ""
    return Array.from({ length: screen.height }, (_, y) =>
      Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? "").join(""),
    ).join("\n")
  }
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={subscribeToChanges}>
        {view}
      </KeybindingSetup>
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      onFrame: () => {
        frames.push(frame())
      },
    },
  )
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as {
    frontFrame: Frame
    stylePool: StylePool
    setAltScreenActive: (active: boolean) => void
  }
  ink.setAltScreenActive(true)
  return {
    stdin,
    stdout,
    ink,
    frames,
    writes,
    frame,
    rerender: (view: React.ReactNode) => instance.rerender(
      <ThemeProvider initialState="dark">
        <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={subscribeToChanges}>{view}</KeybindingSetup>
      </ThemeProvider>,
    ),
    cleanup: () => {
      instance.unmount()
      instance.cleanup()
    },
  }
}

async function press(harness: ReturnType<typeof mount>, key: string, delay = 100) {
  harness.stdin.write(key)
  await Bun.sleep(delay)
}

async function waitFor(harness: ReturnType<typeof mount>, check: (text: string) => boolean) {
  for (let index = 0; index < 80; index++) {
    if (check(harness.frame())) {
      await Bun.sleep(50)
      return
    }
    await Bun.sleep(50)
  }
  throw new Error(`Timed out waiting for frame:\n${harness.frame()}\nOutput: ${harness.writes.join("").slice(-6000)}`)
}
