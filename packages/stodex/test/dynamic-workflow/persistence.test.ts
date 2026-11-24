import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"
import {
  cleanupDynamicWorkflowRuns,
  dynamicWorkflowRunsDirectory,
  listPersistedDynamicWorkflowRuns,
  persistDynamicWorkflowRuns,
  readDynamicWorkflowRun,
  writeDynamicWorkflowRun,
} from "../../src/dynamic-workflow/persistence"
import {
  createDynamicWorkflowProgressBus,
  createDynamicWorkflowProgressStore,
  type DynamicWorkflowRunProgress,
} from "../../src/dynamic-workflow/progress"

test("legacy trace pairs restore as steps without invented inputs or ambiguous durations", async () => {
  await using tmp = await tmpdir()
  const row = { node: "n_code", title: "Code", scope: "root" }
  await writeDynamicWorkflowRun(tmp.path, {
    runId: "legacy-trace", workflowName: "studio-history", status: "completed", startedAt: 1, updatedAt: 12,
    phases: [], declaredPhases: [], currentPhase: null, agents: [], agentCount: 0,
    nodeTrace: [
      { ...row, time: 1, status: "running" }, { ...row, time: 3, status: "completed" },
      { ...row, time: 6, status: "running" }, { ...row, time: 7, status: "running" },
      { ...row, time: 9, status: "completed" }, { ...row, time: 12, status: "failed", detail: "invalid input" },
    ],
  })
  const saved = await readDynamicWorkflowRun(tmp.path, "legacy-trace")
  expect(saved?.nodeTrace?.map(step => [step.startedAt, step.time, step.status, step.input])).toEqual([
    [1, 3, "completed", undefined], [undefined, 9, "completed", undefined], [undefined, 12, "failed", undefined],
  ])
})

test.each(["../escaped", "..\\escaped"])("rejects snapshot writes outside the run directory: %s", async (runId) => {
  await using tmp = await tmpdir()
  const outside = path.join(tmp.path, ".stodex", "escaped", "state.json")
  await Bun.write(outside, "preserve unrelated data")
  await expect(writeDynamicWorkflowRun(tmp.path, {
    runId, workflowName: "invalid-path", status: "completed", startedAt: 1, updatedAt: 2,
    phases: [], declaredPhases: [], currentPhase: null, agents: [], agentCount: 0,
  })).rejects.toThrow("Invalid workflow run ID")
  expect(await Bun.file(outside).text()).toBe("preserve unrelated data")
})

test.each(["../escaped", "..\\escaped"])("does not load a snapshot outside the run directory: %s", async (runId) => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, ".stodex", "escaped", "state.json"), JSON.stringify({
    schemaVersion: 1,
    run: {
      runId, hostSessionID: "ses_parent", workflowName: "foreign-data", status: "completed",
      startedAt: 1, updatedAt: 2, phases: [], declaredPhases: [], currentPhase: null, agents: [], agentCount: 0,
    },
  }))
  expect(await readDynamicWorkflowRun(tmp.path, runId)).toBeUndefined()
})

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

test("same-run terminal snapshots are serialized and retain the newest write", async () => {
  await using tmp = await tmpdir()
  await Promise.all(Array.from({ length: 50 }, (_, index) => writeDynamicWorkflowRun(tmp.path, {
    runId: "resumed",
    workflowName: "Reusable run",
    status: "completed",
    startedAt: 1,
    updatedAt: index,
    phases: [],
    declaredPhases: [],
    currentPhase: null,
    agents: [],
    agentCount: 0,
    returnValue: index,
  })))
  expect(await listPersistedDynamicWorkflowRuns(tmp.path)).toMatchObject([
    { runId: "resumed", updatedAt: 49, returnValue: 49 },
  ])
})

test("ignores malformed and mismatched persisted run snapshots", async () => {
  await using tmp = await tmpdir()
  const root = dynamicWorkflowRunsDirectory(tmp.path)
  await Promise.all([
    Bun.write(path.join(root, "invalid", "state.json"), JSON.stringify({
      schemaVersion: 1,
      run: { runId: "invalid", status: "unknown" },
    })),
    Bun.write(path.join(root, "expected", "state.json"), JSON.stringify({
      schemaVersion: 1,
      run: {
        runId: "different",
        workflowName: "Wrong owner",
        status: "completed",
        phases: [],
        declaredPhases: [],
        currentPhase: null,
        agents: [],
        agentCount: 0,
        startedAt: 1,
        updatedAt: 1,
      },
    })),
  ])
  expect(await listPersistedDynamicWorkflowRuns(tmp.path)).toEqual([])
})

test("invalid directory names do not hide valid history or become cleanup candidates", async () => {
  await using tmp = await tmpdir()
  const run: DynamicWorkflowRunProgress = {
    runId: "wfr_valid", workflowName: "saved-run", status: "completed", startedAt: 1, updatedAt: 2,
    phases: [], declaredPhases: [], currentPhase: null, agents: [], agentCount: 0,
  }
  const invalid = path.join(dynamicWorkflowRunsDirectory(tmp.path), "..foreign", "state.json")
  await writeDynamicWorkflowRun(tmp.path, run)
  await Bun.write(invalid, JSON.stringify({ schemaVersion: 1, run: { ...run, runId: "..foreign" } }))
  expect(await listPersistedDynamicWorkflowRuns(tmp.path)).toEqual([run])
  await cleanupDynamicWorkflowRuns(tmp.path, 0)
  expect(await readDynamicWorkflowRun(tmp.path, run.runId)).toBeUndefined()
  expect(await Bun.file(invalid).exists()).toBe(true)
})

test("persists running lifecycle snapshots so interrupted runs can be recovered", async () => {
  await using tmp = await tmpdir()
  const bus = createDynamicWorkflowProgressBus()
  const store = createDynamicWorkflowProgressStore(bus)
  const unsubscribe = persistDynamicWorkflowRuns(tmp.path, bus, store)

  bus.emit({ type: "run_started", runId: "wfr_running", workflowName: "active-review", meta: null })
  bus.emit({ type: "phase_started", runId: "wfr_running", phase: "Inspect" })

  const snapshot = path.join(dynamicWorkflowRunsDirectory(tmp.path), "wfr_running", "state.json")
  for (let attempt = 0; attempt < 50 && !(await Bun.file(snapshot).exists()); attempt++) await Bun.sleep(10)
  expect(await listPersistedDynamicWorkflowRuns(tmp.path)).toMatchObject([
    { runId: "wfr_running", status: "running", currentPhase: "Inspect" },
  ])
  unsubscribe()
})

test.skipIf(process.platform !== "win32")("publishes a snapshot after a Windows reader releases its replacement lock", async () => {
  await using tmp = await tmpdir()
  const run: DynamicWorkflowRunProgress = {
    runId: "wfr_transient_lock", workflowName: "locked-run", status: "running", startedAt: 1, updatedAt: 1,
    phases: [], declaredPhases: [], currentPhase: null, agents: [], agentCount: 0,
  }
  await writeDynamicWorkflowRun(tmp.path, run)
  const file = path.join(dynamicWorkflowRunsDirectory(tmp.path), run.runId, "state.json")
  const original = await Bun.file(file).text()
  const release = await lockReplacement(file)
  const next = { ...run, status: "completed" as const, updatedAt: 2 }
  const result = writeDynamicWorkflowRun(tmp.path, next).then(() => "written", error => error)
  try {
    await Bun.sleep(150)
    expect(await Bun.file(file).text()).toBe(original)
    release()
    expect(await result).toBe("written")
    expect(await readDynamicWorkflowRun(tmp.path, run.runId)).toEqual(next)
  } finally { release(); await result }
})

test.skipIf(process.platform !== "win32")("persistent Windows replacement denial rejects and preserves the old snapshot", async () => {
  await using tmp = await tmpdir()
  const run: DynamicWorkflowRunProgress = {
    runId: "wfr_persistent_lock", workflowName: "locked-run", status: "running", startedAt: 1, updatedAt: 1,
    phases: [], declaredPhases: [], currentPhase: null, agents: [], agentCount: 0,
  }
  await writeDynamicWorkflowRun(tmp.path, run)
  const file = path.join(dynamicWorkflowRunsDirectory(tmp.path), run.runId, "state.json")
  const original = await Bun.file(file).text()
  const release = await lockReplacement(file)
  const next = { ...run, status: "failed" as const, updatedAt: 2 }
  try {
    await expect(writeDynamicWorkflowRun(tmp.path, next)).rejects.toMatchObject({ code: "EPERM" })
    expect(await Bun.file(file).text()).toBe(original)
  } finally { release() }
  await writeDynamicWorkflowRun(tmp.path, next)
  expect(await readDynamicWorkflowRun(tmp.path, run.runId)).toEqual(next)
})

test.skipIf(process.platform !== "win32")("replacement retry keeps concurrent snapshots in their original write order", async () => {
  await using tmp = await tmpdir()
  const run: DynamicWorkflowRunProgress = {
    runId: "wfr_ordered_lock", workflowName: "locked-run", status: "running", startedAt: 1, updatedAt: 1,
    phases: [], declaredPhases: [], currentPhase: null, agents: [], agentCount: 0,
  }
  await writeDynamicWorkflowRun(tmp.path, run)
  const file = path.join(dynamicWorkflowRunsDirectory(tmp.path), run.runId, "state.json")
  const original = await Bun.file(file).text()
  const release = await lockReplacement(file)
  const finished: number[] = []
  const pending = [2, 3, 4].map(updatedAt => writeDynamicWorkflowRun(tmp.path, { ...run, updatedAt })
    .then(() => { finished.push(updatedAt) }, error => error))
  try {
    await Bun.sleep(150)
    expect(finished).toEqual([])
    expect(await Bun.file(file).text()).toBe(original)
    release()
    expect(await Promise.all(pending)).toEqual([undefined, undefined, undefined])
    expect(finished).toEqual([2, 3, 4])
    expect(await readDynamicWorkflowRun(tmp.path, run.runId)).toMatchObject({ updatedAt: 4 })
  } finally { release(); await Promise.all(pending) }
})

async function lockReplacement(file: string) {
  const { dlopen, ptr } = await import("bun:ffi")
  const kernel = dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "ptr" },
    GetFileType: { args: ["ptr"], returns: "u32" },
    CloseHandle: { args: ["ptr"], returns: "i32" },
  })
  // Permit reads and writes, but deliberately omit FILE_SHARE_DELETE so the
  // production atomic rename encounters a real Windows sharing violation.
  const handle = kernel.symbols.CreateFileW(ptr(Buffer.from(file + "\0", "utf16le")), 0x80000000, 3, null, 3, 0x80, null)
  expect(kernel.symbols.GetFileType(handle)).toBe(1)
  let closed = false
  return () => {
    if (closed) return
    closed = true
    kernel.symbols.CloseHandle(handle)
    kernel.close()
  }
}
