import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"
import {
  cleanupDynamicWorkflowRuns,
  dynamicWorkflowRunsDirectory,
  listPersistedDynamicWorkflowRuns,
  writeDynamicWorkflowRun,
} from "../../src/dynamic-workflow/persistence"
import type { DynamicWorkflowRunProgress } from "../../src/dynamic-workflow/progress"

test("history restoration includes all 50 retained runs and preserves their host session", async () => {
  await using tmp = await tmpdir()
  await Promise.all(Array.from({ length: 51 }, (_, index) => writeDynamicWorkflowRun(tmp.path, {
    runId: `run-${index}`, workflowName: `Research ${index}`, hostSessionID: `session-${index % 2}`,
    status: "completed", startedAt: 1, updatedAt: index + 1, phases: [], declaredPhases: [], currentPhase: null,
    agents: [], agentCount: 0,
  })))
  const runs = await listPersistedDynamicWorkflowRuns(tmp.path)
  expect(runs).toHaveLength(50)
  expect(runs[0]).toMatchObject({ runId: "run-50", hostSessionID: "session-0" })
  expect(runs.at(-1)?.runId).toBe("run-1")
  expect(await Bun.file(path.join(dynamicWorkflowRunsDirectory(tmp.path), "run-0", "state.json")).exists()).toBe(true)
})

test("history cleanup preserves active snapshots, resumed runs and unrelated directories", async () => {
  await using tmp = await tmpdir()
  const root = dynamicWorkflowRunsDirectory(tmp.path)
  const run = (
    runId: string,
    status: DynamicWorkflowRunProgress["status"],
    updatedAt: number,
  ): DynamicWorkflowRunProgress => ({
    runId,
    workflowName: runId,
    status,
    startedAt: 1,
    updatedAt,
    phases: [],
    declaredPhases: [],
    currentPhase: null,
    agents: [],
    agentCount: 0,
  })
  await Promise.all([
    writeDynamicWorkflowRun(tmp.path, run("old", "completed", 2)),
    writeDynamicWorkflowRun(tmp.path, run("recent", "failed", 4)),
    writeDynamicWorkflowRun(tmp.path, run("running", "running", 1)),
    writeDynamicWorkflowRun(tmp.path, run("resumed", "completed", 1)),
    Bun.write(path.join(root, "new", "script.js"), 'return "still running"'),
    Bun.write(path.join(root, "unknown", "state.json"), "invalid"),
  ])
  await cleanupDynamicWorkflowRuns(tmp.path, 1, (runId) => runId === "resumed")
  expect(await Bun.file(path.join(root, "old", "state.json")).exists()).toBe(false)
  expect(await Bun.file(path.join(root, "recent", "state.json")).exists()).toBe(true)
  for (const name of ["running", "resumed", "unknown"]) {
    expect(await Bun.file(path.join(root, name, "state.json")).exists()).toBe(true)
  }
  expect(await Bun.file(path.join(root, "new", "script.js")).text()).toBe('return "still running"')
})

test("a finished run becomes eligible for cleanup after its live binding is released", async () => {
  await using tmp = await tmpdir()
  const live = new Set(["resumed"])
  await writeDynamicWorkflowRun(tmp.path, {
    runId: "resumed",
    workflowName: "Reusable run",
    status: "completed",
    startedAt: 1,
    updatedAt: 2,
    phases: [],
    declaredPhases: [],
    currentPhase: null,
    agents: [],
    agentCount: 0,
  })
  const snapshot = path.join(dynamicWorkflowRunsDirectory(tmp.path), "resumed", "state.json")
  await cleanupDynamicWorkflowRuns(tmp.path, 0, (runId) => live.has(runId))
  expect(await Bun.file(snapshot).exists()).toBe(true)
  live.clear()
  await cleanupDynamicWorkflowRuns(tmp.path, 0, (runId) => live.has(runId))
  expect(await Bun.file(snapshot).exists()).toBe(false)
})
