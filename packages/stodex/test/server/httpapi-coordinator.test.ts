import { describe, expect, setSystemTime, test } from "bun:test"
import { Schema } from "effect"
import { Database } from "bun:sqlite"
import path from "node:path"
import {
  cancelCoordinatorExecution,
  createCoordinatorExecution,
  claimCoordinatorDispatch,
  confirmCoordinatorDispatch,
  listCoordinatorJobs,
  orphanStaleCoordinatorJobs,
  readTaskGraph,
  readTaskRuntime,
  writeTaskRuntime,
  issueTaskDispatch,
  registerCoordinatorJob,
  startCoordinatorJob,
  finishCoordinatorJob,
  validateTaskGraph,
  writeTaskGraph,
  type TaskGraph,
} from "../../src/tool/coordinator-state"
import { readCoordinatorSnapshot } from "../../src/server/routes/instance/httpapi/handlers/coordinator"
import { CoordinatorState } from "../../src/server/routes/instance/httpapi/groups/coordinator"
import { tmpdir } from "../fixture/fixture"

describe("coordinator HTTP snapshot", () => {
  test("legacy launch descriptions cannot override a published scope", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: "scope-revision", mode: "ensure", description: "5 题全黄" })
    writeTaskGraph(execution, { ...graph("task", "Delivery"), description: "2 黄 + 3 绿" })
    const database = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    try {
      // Reproduce a legacy row whose description was never updated.
      database.query("UPDATE coordinator_execution SET description = ? WHERE id = ?").run("5 题全黄", execution.id)
      expect(readCoordinatorSnapshot(directory.path, "scope-revision").execution?.description).toBe("2 黄 + 3 绿")
      writeTaskGraph(execution, graph("task", "Delivery"))
      database.query("UPDATE coordinator_execution SET description = ? WHERE id = ?").run("5 题全黄", execution.id)
      expect(readCoordinatorSnapshot(directory.path, "scope-revision").execution?.description).toBeUndefined()
      expect(database.query("SELECT description FROM coordinator_execution WHERE id = ?").get(execution.id)).toEqual({ description: "5 题全黄" })
    } finally { database.close() }
  })
  test("completed job status does not imply acceptance and durable gate results carry their reason", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: "acceptance", mode: "ensure" })
    const taskGraph = graph("task", "Research")
    writeTaskGraph(execution, taskGraph)
    const runtime = readTaskRuntime(execution, taskGraph)
    const key = issueTaskDispatch(execution.id, "task", runtime.tasks.task!, "worker")
    writeTaskRuntime(execution, runtime)
    expect(claimCoordinatorDispatch(directory.path, key, "worker", "acceptance-job").ok).toBe(true)
    const ownership = registerCoordinatorJob({ execution, id: "acceptance-job", dispatch_key: key, task_id: "task", role: "worker" })
    confirmCoordinatorDispatch(directory.path, key, "acceptance-job")
    startCoordinatorJob(execution, "acceptance-job", ownership.owner_epoch)
    finishCoordinatorJob(execution, "acceptance-job", "completed", "PASS", ownership.owner_epoch)
    expect(readCoordinatorSnapshot(directory.path, "acceptance").jobs[0]).toMatchObject({ status: "completed", acceptance: "unknown" })
    const rejected = readTaskRuntime(execution, taskGraph)
    rejected.tasks.task!.job_results = { "acceptance-job": { accepted: false, reason: "Missing independent evidence" } }
    writeTaskRuntime(execution, rejected)
    expect(readCoordinatorSnapshot(directory.path, "acceptance").jobs[0]).toMatchObject({ status: "completed", acceptance: "rejected", acceptanceReason: "Missing independent evidence" })
    const accepted = readTaskRuntime(execution, taskGraph)
    accepted.tasks.task!.job_results = { "acceptance-job": { accepted: true } }
    writeTaskRuntime(execution, accepted)
    expect(readCoordinatorSnapshot(directory.path, "acceptance").jobs[0]?.acceptance).toBe("accepted")
  })

  test("keeps a cancelling parallel workflow active until its last job has finished", async () => {
    await using directory = await tmpdir()
    const sessionID = "cancelling-visible"
    const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: sessionID, mode: "ensure" })
    const taskGraph = graph("task", "Finish current work")
    writeTaskGraph(execution, taskGraph)
    const runtime = readTaskRuntime(execution, taskGraph)
    const key = issueTaskDispatch(execution.id, "task", runtime.tasks.task!, "worker")
    writeTaskRuntime(execution, runtime)
    expect(claimCoordinatorDispatch(directory.path, key, "worker", "stopping-job").ok).toBe(true)
    const ownership = registerCoordinatorJob({ execution, id: "stopping-job", dispatch_key: key, task_id: "task", role: "worker" })
    expect(confirmCoordinatorDispatch(directory.path, key, "stopping-job")).toBe(true)
    startCoordinatorJob(execution, "stopping-job", ownership.owner_epoch)
    const other = createCoordinatorExecution({ project_directory: directory.path, session_id: sessionID, mode: "new", allow_parallel: true })
    expect(cancelCoordinatorExecution(execution).status).toBe("cancelling")
    const stopping = readCoordinatorSnapshot(directory.path, sessionID)
    expect(stopping.execution?.id).toBe(other.id)
    expect(stopping.executions.map((run) => run.execution.id)).toContain(execution.id)
    expect(stopping.executions.find((run) => run.execution.id === execution.id)?.jobs[0]?.status).toBe("running")
    expect(readCoordinatorSnapshot(directory.path, sessionID, execution.id).executions[0]?.execution.status).toBe("cancelling")
    expect(readCoordinatorSnapshot(directory.path, "another-session").executions).toEqual([])
    expect(finishCoordinatorJob(execution, "stopping-job", "cancelled", undefined, ownership.owner_epoch)).toBe(true)
    expect(cancelCoordinatorExecution(execution).status).toBe("cancelled")
    expect(readCoordinatorSnapshot(directory.path, sessionID).executions.map((run) => run.execution.id)).toEqual([other.id])
    const history = readCoordinatorSnapshot(directory.path, sessionID, undefined, "include")
    expect(history.executions.find((run) => run.execution.id === execution.id)?.execution.status).toBe("cancelled")
  })

  test("planning-only cancellation retains its durable finish time across later reads", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: "planning-stop", mode: "ensure" })
    const before = Date.now()
    cancelCoordinatorExecution(execution)
    const first = readCoordinatorSnapshot(directory.path, "planning-stop")
    expect(first.execution?.status).toBe("cancelled")
    expect(first.execution?.finishedAt).toBeGreaterThanOrEqual(before)
    expect(first.jobs).toEqual([])
    cancelCoordinatorExecution(execution)
    const second = readCoordinatorSnapshot(directory.path, "planning-stop")
    expect(second.execution?.finishedAt).toBe(first.execution?.finishedAt)
  })
  test.each(["orphaned", "error"] as const)(
    "keeps a protected live job running until its durable %s transition",
    async (terminal) => {
      const now = Date.now()
      setSystemTime(now)
      try {
        await using directory = await tmpdir()
        const execution = createCoordinatorExecution({
          project_directory: directory.path,
          session_id: "live-job-snapshot",
          mode: "ensure",
        })
        const taskGraph = graph("task", "Live job")
        writeTaskGraph(execution, taskGraph)
        const runtime = readTaskRuntime(execution, taskGraph)
        const key = issueTaskDispatch(execution.id, "task", runtime.tasks.task!, "worker")
        writeTaskRuntime(execution, runtime)
        expect(claimCoordinatorDispatch(directory.path, key, "worker", "live-job").ok).toBe(true)
        const ownership = registerCoordinatorJob({
          execution, id: "live-job", dispatch_key: key, task_id: "task", role: "worker",
        })
        expect(confirmCoordinatorDispatch(directory.path, key, "live-job")).toBe(true)
        startCoordinatorJob(execution, "live-job", ownership.owner_epoch)
        const unchangedRuntime = readTaskRuntime(execution, taskGraph)

        setSystemTime(now + 120_001)
        // The diagnostic projection can expire while Reactor still owns the live job.
        expect(listCoordinatorJobs(execution)[0]?.status).toBe("error")
        expect(orphanStaleCoordinatorJobs(execution, new Set(["live-job"]))).toBe(0)
        const live = readCoordinatorSnapshot(directory.path, "live-job-snapshot")
        expect(live.jobs[0]).toMatchObject({ id: "live-job", status: "running", startedAt: now })
        expect(live.jobs[0]?.finishedAt).toBeUndefined()
        expect(live.jobs[0]?.error).toBeUndefined()
        expect(live.executions[0]?.jobs).toEqual(live.jobs)
        setSystemTime(now + 180_001)
        expect(readCoordinatorSnapshot(directory.path, "live-job-snapshot").jobs).toEqual(live.jobs)
        expect(readTaskRuntime(execution, taskGraph)).toEqual(unchangedRuntime)

        const finishedAt = Date.now()
        if (terminal === "orphaned") expect(orphanStaleCoordinatorJobs(execution, new Set())).toBe(1)
        if (terminal === "error")
          expect(finishCoordinatorJob(execution, "live-job", "error", "Provider unavailable", ownership.owner_epoch)).toBe(true)
        const finished = readCoordinatorSnapshot(directory.path, "live-job-snapshot")
        expect(finished.jobs[0]).toMatchObject({
          id: "live-job", status: terminal, finishedAt,
          error: terminal === "orphaned" ? "Coordinator job owner lease expired" : "Provider unavailable",
        })
        expect(finished.executions[0]?.jobs).toEqual(finished.jobs)
        expect(Schema.decodeUnknownSync(CoordinatorState)(finished)).toEqual(finished)
        setSystemTime(finishedAt + 600_000)
        expect(readCoordinatorSnapshot(directory.path, "live-job-snapshot").jobs).toEqual(finished.jobs)
        expect(readTaskRuntime(execution, taskGraph)).toEqual(unchangedRuntime)
      } finally {
        setSystemTime()
      }
    },
  )

  test("reports scheduler waits from durable state and preserves job failures and timestamps", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: "waits", mode: "ensure" })
    const graph: TaskGraph = { tasks: [
      { id: "build", title: "Build", type: "lesson", phase: 1, outputs: ["shared/"] },
      { id: "dependent", title: "Dependent", type: "lesson", phase: 1, dependencies: ["build"], outputs: [] },
      { id: "conflict", title: "Conflict", type: "lesson", phase: 1, outputs: ["shared/output.txt"] },
      { id: "next", title: "Next", type: "lesson", phase: 2, outputs: [] },
    ] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    issueTaskDispatch(execution.id, "build", runtime.tasks.build!, "worker")
    writeTaskRuntime(execution, runtime)
    const snapshot = readCoordinatorSnapshot(directory.path, "waits")
    expect(snapshot.tasks.map((task) => task.waitReason)).toEqual([
      "Waiting for worker dispatch", "Waiting for dependencies", "Waiting for shared output files", "Waiting for the previous phase",
    ])
    const state = runtime.tasks.build!.state
    if (state.kind !== "worker_issued") throw new Error("Missing worker dispatch")
    expect(claimCoordinatorDispatch(directory.path, state.key, "worker", "waits-worker").ok).toBe(true)
    const ownership = registerCoordinatorJob({ execution, id: "waits-worker", dispatch_key: state.key, task_id: "build", role: "worker" })
    finishCoordinatorJob(execution, "waits-worker", "error", "Provider unavailable", ownership.owner_epoch)
    const result = readCoordinatorSnapshot(directory.path, "waits")
    expect(result.jobs[0]).toMatchObject({ id: "waits-worker", status: "error", error: "Provider unavailable" })
    expect(typeof result.jobs[0]?.createdAt).toBe("number")
    expect(typeof result.jobs[0]?.finishedAt).toBe("number")
    expect(Schema.decodeUnknownSync(CoordinatorState)(result)).toEqual(result)
    const after = readTaskRuntime(execution, graph).revision
    readCoordinatorSnapshot(directory.path, "waits")
    expect(readTaskRuntime(execution, graph).revision).toBe(after)
  })

  test.each([42, true, {}, [], null, undefined, "", "  "].map((name) => ({ name })))(
    "keeps legacy phase name %j readable without changing the stored graph",
    async (sample) => {
      await using directory = await tmpdir()
      const legacy = {
        phases: [{ id: 1, name: sample.name }],
        tasks: [{ id: "research", type: "lesson", title: "Research", phase: 1, outputs: [] }],
      } as unknown as TaskGraph
      expect(validateTaskGraph(legacy)).toEqual([])
      const execution = createCoordinatorExecution({
        project_directory: directory.path,
        session_id: "legacy-phase-name",
        mode: "ensure",
        label: "legacy-phase-name",
      })
      writeTaskGraph(execution, legacy)
      const snapshot = readCoordinatorSnapshot(directory.path, "legacy-phase-name", undefined, "include")
      expect(snapshot.tasks[0]?.phase).toBe(1)
      expect(snapshot.tasks[0]?.phaseName).toBeUndefined()
      expect(snapshot.executions[0]?.tasks[0]?.phaseName).toBeUndefined()
      expect(Schema.decodeUnknownSync(CoordinatorState)(Schema.encodeSync(CoordinatorState)(snapshot))).toEqual(snapshot)
      expect<unknown>(readTaskGraph(execution)?.phases?.[0]?.name).toEqual(sample.name)
    },
  )

  test("preserves phase IDs when display names repeat or match the All selector", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "phase-identities",
      mode: "ensure",
      label: "phase-identities",
    })
    writeTaskGraph(execution, {
      phases: [{ id: 0, name: "Review" }, { id: 1, name: " Review " }, { id: 2, name: "All" }],
      tasks: [0, 1, 2].map((phase) => ({ id: `task-${phase}`, type: "lesson", title: "Research", phase, outputs: [] })),
    })
    const snapshot = readCoordinatorSnapshot(directory.path, "phase-identities")
    expect(snapshot.tasks.map((task) => [task.phase, task.phaseName])).toEqual([[0, "Review"], [1, "Review"], [2, "All"]])
    expect(Schema.decodeUnknownSync(CoordinatorState)(Schema.encodeSync(CoordinatorState)(snapshot))).toEqual(snapshot)
  })

  test("returns every active Static Workflow in one session and keeps each run isolated", async () => {
    await using directory = await tmpdir()
    const sessionID = "session-parallel-static"
    const first = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: sessionID,
      mode: "ensure",
      label: "csp-preliminary-design",
      description: "CSP-S 初赛提题与核验",
      start_paused: true,
    })
    writeTaskGraph(first, { ...graph("first-task", "初赛任务"), description: "CSP-S 初赛提题与核验" })

    const second = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: sessionID,
      mode: "new",
      label: "CSP-S复赛",
      allow_parallel: true,
      start_paused: true,
    })
    writeTaskGraph(second, graph("second-task", "复赛任务"))

    const otherSession = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "session-other",
      mode: "ensure",
      label: "其他会话",
      start_paused: true,
    })
    writeTaskGraph(otherSession, graph("other-task", "不应出现"))

    const cancelled = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: sessionID,
      mode: "new",
      label: "已取消历史",
      allow_parallel: true,
      start_paused: true,
    })
    expect(cancelCoordinatorExecution(cancelled).status).toBe("cancelled")

    const snapshot = readCoordinatorSnapshot(directory.path, sessionID)

    // 旧单项字段仍指向当前绑定，新的 executions 才是 CCB 面板使用的活跃 run 列表。
    expect(snapshot.execution?.id).toBe(cancelled.id)
    expect(new Set(snapshot.executions.map((item) => item.execution.id))).toEqual(new Set([first.id, second.id]))
    expect(snapshot.executions.map((item) => item.execution.id)).not.toContain(cancelled.id)
    expect(snapshot.executions.map((item) => item.execution.id)).not.toContain(otherSession.id)
    expect(snapshot.executions.find((item) => item.execution.id === first.id)?.tasks.map((task) => task.id)).toEqual([
      "first-task",
    ])
    expect(snapshot.executions.find((item) => item.execution.id === second.id)?.tasks.map((task) => task.id)).toEqual([
      "second-task",
    ])

    const selected = readCoordinatorSnapshot(directory.path, sessionID, first.id)
    expect(selected.execution?.id).toBe(first.id)
    expect(selected.execution).toMatchObject({ label: "csp-preliminary-design", description: "CSP-S 初赛提题与核验" })
    expect(selected.tasks[0]).toMatchObject({ phase: 1, phaseName: "Research" })
    expect(selected.executions.map((item) => item.execution.id)).toEqual([first.id])

    const history = readCoordinatorSnapshot(directory.path, sessionID, undefined, "include")
    expect(new Set(history.executions.map((item) => item.execution.id))).toEqual(new Set([first.id, second.id, cancelled.id]))
    expect(history.executions.find((item) => item.execution.id === cancelled.id)?.execution.status).toBe("cancelled")
    expect(history.executions.map((item) => item.execution.id)).not.toContain(otherSession.id)
  })
})

function graph(id: string, title: string): TaskGraph {
  return { phases: [{ id: 1, name: "Research" }], tasks: [{ id, type: "lesson", title, phase: 1, outputs: [] }] }
}
