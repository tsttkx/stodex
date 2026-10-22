import { describe, expect, test } from "bun:test"
import {
  bindCoordinatorSession,
  attachCoordinatorExecution,
  claimCoordinatorDispatch,
  confirmCoordinatorDispatch,
  claimCoordinatorWakes,
  clarifyCoordinatorTask,
  setTaskBlocked,
  commitTaskArtifact,
  completeCoordinatorWake,
  coordinatorConcurrencySlotAvailable,
  coordinatorSessionScope,
  CoordinatorLeaseConflictError,
  createCoordinatorExecution,
  enqueueCoordinatorWake,
  estimateTaskGraphCost,
  heartbeatCoordinatorJob,
  finishCoordinatorJob,
  failCoordinatorOutbox,
  getCoordinatorExecution,
  importLegacyCoordinatorExecution,
  issuePhaseDispatch,
  issueTaskDispatch,
  listCoordinatorDispatchActions,
  listCoordinatorExecutions,
  listCoordinatorJobs,
  listCoordinatorJobUsage,
  listCoordinatorOutbox,
  listCoordinatorDeadLetters,
  observeTaskDispatch,
  orphanStaleCoordinatorJobs,
  publishTaskGraph,
  readTaskGraphSnapshot,
  readTaskGraph,
  readTaskRuntime,
  readCoordinatorEvents,
  readCoordinatorInspectionCache,
  readCoordinatorReviewDecision,
  registerCoordinatorJob,
  recordCoordinatorJobUsage,
  releaseCoordinatorLease,
  renewCoordinatorLease,
  resolveCoordinatorExecution,
  requestCoordinatorJobCancellation,
  resolveCoordinatorDeadLetter,
  retryCoordinatorDeadLetter,
  retryCoordinatorTask,
  runtimeGraphConflicts,
  setTaskCompleted,
  setTaskInvalidSpecBlocked,
  setCoordinatorSessionScope,
  startCoordinatorJob,
  submitCoordinatorReviewDecision,
  stripLegacyRuntime,
  taskSpecHash,
  validateTaskGraph,
  validateTaskGraphForPublish,
  writeTaskGraph,
  writeTaskRuntime,
  writeCoordinatorInspectionCache,
  useCoordinatorExecution,
  type CoordinatorExecution,
  type TaskGraph,
} from "../../src/tool/coordinator-state"
import { coordinatorMigrations } from "../../src/tool/coordinator-migrations"
import { openCoordinatorDatabase } from "../../src/tool/coordinator-database.bun"
import { drainCoordinatorMainOutbox, drainCoordinatorOutbox } from "../../src/tool/coordinator-outbox"
import { tmpdir } from "../fixture/fixture"
import fs from "fs"
import path from "path"
import { pathToFileURL } from "url"
import { Database } from "bun:sqlite"
import { Effect } from "effect"

function prepareWorkerJobs(execution: CoordinatorExecution, count: number, prefix: string) {
  const graph: TaskGraph = {
    tasks: Array.from({ length: count }, (_, index) => ({
      id: `t-${String(index + 1).padStart(3, "0")}`,
      type: "lesson",
      title: `${prefix}-${index + 1}`,
      outputs: [],
    })),
  }
  writeTaskGraph(execution, graph)
  const runtime = readTaskRuntime(execution, graph)
  const jobs = graph.tasks.map((task, index) => ({
    id: `${prefix}-job-${index + 1}`,
    taskID: task.id,
    dispatch: issueTaskDispatch(execution.id, task.id, runtime.tasks[task.id]!, "worker"),
  }))
  writeTaskRuntime(execution, runtime)
  jobs.forEach((job) => {
    const claim = claimCoordinatorDispatch(execution.project_directory, job.dispatch, "worker", job.id)
    if (!claim.ok) throw new Error(claim.reason)
  })
  return jobs
}

describe("coordinator task state", () => {
  test("migrates legacy runtime fields and removes them from the static graph", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "session-migration",
      mode: "ensure",
    })
    const graph: TaskGraph = {
      tasks: [
        {
          id: "t-001",
          type: "lesson",
          title: "Completed lesson",
          outputs: [],
          status: "completed",
          retry_count: 2,
        },
        {
          id: "t-002",
          type: "lesson",
          title: "Review lesson",
          outputs: [],
          status: "pending_review",
          dispatch_seq: 3,
          active_dispatch: {
            key: "t-002#3",
            role: "reviewer",
            state: "claimed",
            issued_at: 10,
            job_id: "review-job",
            claimed_at: 20,
          },
        },
      ],
    }
    writeTaskGraph(execution, graph)

    const runtime = readTaskRuntime(execution, graph)
    expect(runtime.tasks["t-001"]?.state.kind).toBe("completed")
    expect(runtime.tasks["t-001"]?.retry_count).toBe(2)
    expect(runtime.tasks["t-002"]?.state).toEqual({
      kind: "reviewer_claimed",
      key: "t-002#3",
      issued_at: 10,
      job_id: "review-job",
      claimed_at: 20,
    })

    expect(stripLegacyRuntime(graph)).toHaveLength(2)
    writeTaskRuntime(execution, runtime)
    writeTaskGraph(execution, graph)
    const storedGraph = readTaskGraph(execution)
    expect(storedGraph?.tasks[0]?.status).toBeUndefined()
    expect(storedGraph?.tasks[1]?.active_dispatch).toBeUndefined()
    expect(readTaskRuntime(execution, storedGraph!).tasks["t-002"]?.state.kind).toBe("reviewer_claimed")
  })

  test("upgrades the removed post-review wait state to completed", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "session-removed-review-wait",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Lesson", outputs: [] }] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    runtime.tasks["t-001"]!.state = {
      kind: "awaiting_human_approval",
      review_report: "PASS",
      since: 123,
    } as unknown as (typeof runtime.tasks)[string]["state"]
    writeTaskRuntime(execution, runtime)

    const upgraded = readTaskRuntime(execution, graph)
    expect(upgraded.tasks["t-001"]!.state).toEqual({
      kind: "completed",
      completed_at: 123,
    })
    const database = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    const normalized = database
      .query("SELECT state_kind, data FROM coordinator_task_runtime WHERE execution_id = ? AND task_id = ?")
      .get(execution.id, "t-001") as { state_kind: string; data: string }
    const aggregate = database
      .query("SELECT data FROM coordinator_runtime WHERE execution_id = ?")
      .get(execution.id) as { data: string }
    database.close()

    expect(normalized.state_kind).toBe("completed")
    expect(JSON.parse(normalized.data).state).toEqual({ kind: "completed", completed_at: 123 })
    expect(JSON.parse(aggregate.data).tasks["t-001"].state).toEqual({ kind: "completed", completed_at: 123 })
    expect(readTaskRuntime(execution, graph).revision).toBe(upgraded.revision)
  })

  test("enforces task transition order and terminal completion", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "session-transition",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Lesson", outputs: [] }] }
    const task = readTaskRuntime(execution, graph).tasks["t-001"]!

    expect(() => setTaskCompleted(task)).toThrow("waiting -> completed")
    expect(issueTaskDispatch(execution.id, "t-001", task, "worker")).toBe(`${execution.id}/t-001#1`)
    expect(task.artifact_revision).toBe("current")
    expect(() => issueTaskDispatch(execution.id, "t-001", task, "reviewer")).toThrow("worker_issued -> reviewer_issued")
    observeTaskDispatch(task, "worker-job", 10)
    commitTaskArtifact(task, "worker-job")
    expect(issueTaskDispatch(execution.id, "t-001", task, "reviewer")).toBe(`${execution.id}/t-001#2`)
    expect(task.artifact_revision).toBe("current")
    observeTaskDispatch(task, "review-job", 20)
    setTaskCompleted(task)
    expect(task.state.kind).toBe("completed")
    expect(task.artifact_revision).toBe("current")
    expect(() => issueTaskDispatch(execution.id, "t-001", task, "worker")).toThrow("completed -> worker_issued")
  })

  test("rejects duplicate ids and removal of active runtime tasks", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "session-conflict",
      mode: "ensure",
    })
    const duplicate: TaskGraph = {
      tasks: [
        { id: "t-001", type: "lesson", title: "A", outputs: [] },
        { id: "t-001", type: "lesson", title: "B", outputs: [] },
      ],
    }
    expect(validateTaskGraph({} as TaskGraph)).toEqual(["任务图 tasks 必须是非空数组"])
    expect(validateTaskGraph({ tasks: [null] } as unknown as TaskGraph)).toEqual(["任务 #1: 必须是 JSON 对象"])
    expect(validateTaskGraph(duplicate)).toEqual(["重复任务 ID: t-001"])
    expect(validateTaskGraph({ tasks: [{ id: "../escape", type: "lesson", title: "Unsafe", outputs: [] }] })).toEqual([
      "非法任务 ID: ../escape（必须是安全的跨平台 ASCII 路径段）",
    ])
    expect(
      validateTaskGraph({
        tasks: [
          { id: "t-A", type: "lesson", title: "Upper", outputs: [] },
          { id: "t-a", type: "lesson", title: "Lower", outputs: [] },
        ],
      }),
    ).toEqual(["任务 ID 路径冲突: t-a（跨平台按大小写不敏感处理）"])
    const genericAgentGraph = {
      tasks: [
        {
          id: "w001",
          agent_type: "general",
          inputs: [],
          title: "Generate workbook",
          outputs: ["deliverables/course.xlsx"],
        },
        {
          id: "r001",
          agent_type: "reviewer",
          inputs: ["w001"],
          title: "Review workbook",
          outputs: [],
        },
      ],
    } as unknown as TaskGraph
    expect(validateTaskGraphForPublish(genericAgentGraph)).toEqual([
      "任务 w001: 缺少非空 type；agent_type 是 Agent 调度字段，不能代替任务产物类型",
      "任务 w001: 不支持字段 agent_type；general/explore 等角色只用于 task.subagent_type，不属于任务图",
      "任务 w001: 不支持字段 inputs；任务依赖必须写 dependencies",
      "任务 r001: 缺少非空 type；agent_type 是 Agent 调度字段，不能代替任务产物类型",
      "任务 r001: 禁止在任务图中创建 reviewer 节点；审查由 coordinator 自动派发",
      "任务 r001: 不支持字段 inputs；任务依赖必须写 dependencies",
    ])
    expect(
      validateTaskGraphForPublish({
        tasks: [{ id: "t-001", type: "document", title: "Generate workbook", outputs: [] }],
      }),
    ).toEqual([])
    expect(
      validateTaskGraph({
        tasks: [
          {
            id: "t-001",
            type: "document",
            title: "Generate workbook",
            outputs: [],
            dependencies: [null] as unknown as string[],
          },
        ],
      }),
    ).toEqual(["任务 t-001: dependencies 只能包含非空任务 ID 或带非空 task_id 的对象"])

    // review_mode 同理：非法值在发布关拦下
    expect(
      validateTaskGraph({
        tasks: [
          {
            id: "t-001",
            type: "lesson",
            title: "A",
            outputs: [],
            review_mode: "none" as unknown as "light",
          },
        ],
      }),
    ).toEqual(["任务 t-001: review_mode「none」非法（只能是 gates_only / light / full；省略则按 light）"])
    // review_mode 合法值与省略都不报错
    expect(
      validateTaskGraph({
        tasks: [
          { id: "t-001", type: "lesson", title: "A", outputs: [] },
          { id: "t-002", type: "lesson", title: "B", outputs: [], review_mode: "gates_only" as const },
          { id: "t-003", type: "lesson", title: "C", outputs: [], review_mode: "full" as const },
        ],
      }),
    ).toEqual([])

    const original: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "A", outputs: [] }] }
    const runtime = readTaskRuntime(execution, original)
    issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    expect(runtimeGraphConflicts({ tasks: [] }, runtime)).toEqual([
      "运行中的任务 t-001 已从静态任务图删除（state=worker_issued）",
    ])
  })

  test("requires acceptance criteria task references to point to upstream dependencies", () => {
    const t005 = { id: "t-005", type: "verification", title: "Run integration", outputs: [] }
    const t006 = {
      id: "t-006",
      type: "document",
      title: "Write instructions",
      outputs: [],
      acceptance_criteria: ["安装命令与 t-005 实测结果一致"],
    }

    expect(validateTaskGraphForPublish({ tasks: [t005, t006] })).toEqual([
      "任务 t-006: acceptance_criteria 引用了未通过 dependencies 依赖的任务 t-005；请补 dependencies 或移除跨任务验收条件",
    ])
    expect(validateTaskGraphForPublish({ tasks: [t005, { ...t006, dependencies: ["t-005"] }] })).toEqual([])
    expect(
      validateTaskGraphForPublish({
        tasks: [
          {
            id: "t-004",
            type: "code",
            title: "Register command",
            outputs: [],
            acceptance_criteria: ["命令可被 t-005 直接调用"],
          },
          { ...t005, dependencies: ["t-004"] },
        ],
      }),
    ).toEqual([
      "任务 t-004: acceptance_criteria 引用了未通过 dependencies 依赖的任务 t-005；请补 dependencies 或移除跨任务验收条件",
    ])
    expect(
      validateTaskGraphForPublish({
        tasks: [
          t005,
          { id: "t-006", type: "adapter", title: "Adapt output", outputs: [], dependencies: ["t-005"] },
          {
            id: "t-007",
            type: "document",
            title: "Document result",
            outputs: [],
            dependencies: ["t-006"],
            acceptance_criteria: ["说明与 t-005 的实测结果一致"],
          },
        ],
      }),
    ).toEqual([])
  })

  test("isolates graphs, runtime, task ids, and session bindings between executions", async () => {
    await using directory = await tmpdir()
    const first = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "session-a",
      mode: "ensure",
    })
    const second = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "session-b",
      mode: "ensure",
    })
    const graphA: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "A", outputs: [] }] }
    const graphB: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "B", outputs: [] }] }
    writeTaskGraph(first, graphA)
    writeTaskGraph(second, graphB)
    const runtimeA = readTaskRuntime(first, graphA)
    const runtimeB = readTaskRuntime(second, graphB)

    expect(first.id).not.toBe(second.id)
    expect(first.directory).not.toBe(second.directory)
    expect(readTaskGraph(first)?.tasks[0]?.title).toBe("A")
    expect(readTaskGraph(second)?.tasks[0]?.title).toBe("B")
    expect(issueTaskDispatch(first.id, "t-001", runtimeA.tasks["t-001"]!, "worker")).toStartWith(`${first.id}/`)
    expect(issueTaskDispatch(second.id, "t-001", runtimeB.tasks["t-001"]!, "worker")).toStartWith(`${second.id}/`)
    bindCoordinatorSession(first, "child-a")
    expect(resolveCoordinatorExecution(directory.path, "child-a")?.id).toBe(first.id)
    expect(() => bindCoordinatorSession(second, "child-a")).toThrow("already bound")
  })

  test("rejects stale runtime writes and fences another live scheduler owner", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "session-cas",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Lesson", outputs: [] }] }
    const first = readTaskRuntime(execution, graph)
    const stale = readTaskRuntime(execution, graph)
    issueTaskDispatch(execution.id, "t-001", first.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, first)

    expect(() => writeTaskRuntime(execution, stale)).toThrow("runtime revision conflict")
    const fencedRuntime = readTaskRuntime(execution, graph)
    const leaseA = renewCoordinatorLease(execution, "scheduler-a", 30_000)
    expect(() => renewCoordinatorLease(execution, "scheduler-b", 30_000)).toThrow(CoordinatorLeaseConflictError)
    releaseCoordinatorLease(execution, "scheduler-a")
    const leaseB = renewCoordinatorLease(execution, "scheduler-b", 30_000)
    expect(() => writeTaskRuntime(execution, fencedRuntime, leaseA)).toThrow("lease was fenced")
    expect(() => writeTaskRuntime(execution, fencedRuntime, leaseB)).not.toThrow()
  })

  test("atomically ensures one execution when two terminal processes race", async () => {
    await using directory = await tmpdir()
    const module = pathToFileURL(path.resolve(import.meta.dir, "../../src/tool/coordinator-state.ts")).href
    const script = [
      `import { createCoordinatorExecution } from ${JSON.stringify(module)}`,
      `const execution = createCoordinatorExecution({ project_directory: ${JSON.stringify(directory.path)}, session_id: "shared-session", mode: "ensure" })`,
      `console.log(execution.id)`,
    ].join("\n")
    const execute = async () => {
      const child = Bun.spawn([process.execPath, "-e", script], {
        cwd: path.resolve(import.meta.dir, "../.."),
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      if (code !== 0) throw new Error(stderr)
      return stdout.trim()
    }
    const executions = await Promise.all([execute(), execute()])

    expect(executions[0]).toBe(executions[1])
    expect(resolveCoordinatorExecution(directory.path, "shared-session")?.id).toBe(executions[0])
  })

  test("creates a clean execution even when legacy shared data exists", async () => {
    await using directory = await tmpdir()
    const legacyPlan = path.join(directory.path, ".stodex", "shared", "plan")
    const legacyArtifacts = path.join(directory.path, ".stodex", "shared", "artifacts", "old-task")
    fs.mkdirSync(legacyPlan, { recursive: true })
    fs.mkdirSync(legacyArtifacts, { recursive: true })
    fs.writeFileSync(
      path.join(legacyPlan, "task-graph.json"),
      JSON.stringify({ tasks: [{ id: "old-task", type: "lesson", title: "Old task" }] }),
    )
    fs.writeFileSync(path.join(legacyPlan, "old-plan.md"), "legacy plan")
    fs.writeFileSync(path.join(legacyArtifacts, "deliverable.md"), "legacy artifact")

    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "clean-session",
      mode: "ensure",
    })
    const manifest = JSON.parse(fs.readFileSync(path.join(execution.directory, "manifest.json"), "utf-8"))

    expect(execution.legacy).toBe(false)
    expect(manifest.legacy_import).toBeNull()
    expect(fs.readdirSync(path.join(execution.directory, "plan"))).toEqual([])
    expect(fs.readdirSync(path.join(execution.directory, "artifacts"))).toEqual([])
    expect(fs.readFileSync(path.join(legacyArtifacts, "deliverable.md"), "utf-8")).toBe("legacy artifact")
  })

  test("records one dispatch-bound structured reviewer decision idempotently", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "structured-review",
      mode: "ensure",
      review_protocol: "structured",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Lesson", outputs: [] }] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const task = runtime.tasks["t-001"]!
    issueTaskDispatch(execution.id, "t-001", task, "worker")
    observeTaskDispatch(task, "worker-job", Date.now())
    commitTaskArtifact(task, "worker-job")
    const dispatchKey = issueTaskDispatch(execution.id, "t-001", task, "reviewer")
    writeTaskRuntime(execution, runtime)
    expect(claimCoordinatorDispatch(directory.path, dispatchKey, "reviewer", "review-job").ok).toBe(true)
    const ownership = registerCoordinatorJob({
      execution,
      id: "review-job",
      dispatch_key: dispatchKey,
      task_id: "t-001",
      role: "reviewer",
      artifact_revision: "current",
      provider_id: "test",
    })
    expect(confirmCoordinatorDispatch(directory.path, dispatchKey, "review-job")).toBe(true)
    startCoordinatorJob(execution, "review-job", ownership.owner_epoch)
    bindCoordinatorSession(execution, "review-job")
    setCoordinatorSessionScope({
      execution,
      session_id: "review-job",
      role: "reviewer",
      task_id: "t-001",
      artifact_revision: "current",
    })

    const input = {
      project_directory: directory.path,
      session_id: "review-job",
      verdict: "pass" as const,
      reasons: [],
    }
    const decision = submitCoordinatorReviewDecision(input)
    expect(submitCoordinatorReviewDecision(input)).toEqual(decision)
    expect(readCoordinatorReviewDecision(execution, "review-job")).toEqual(decision)
    expect(() => submitCoordinatorReviewDecision({ ...input, verdict: "fail", reasons: ["changed"] })).toThrow(
      "conflicting verdict",
    )
  })

  test("repairs a stale execution manifest from the SQLite source of truth", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "stale-manifest",
      mode: "ensure",
      start_paused: true,
    })
    const database = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    database.query("UPDATE coordinator_execution SET status = 'completed' WHERE id = ?").run(execution.id)
    database.close()

    expect(getCoordinatorExecution(directory.path, execution.id)?.status).toBe("completed")
    expect(listCoordinatorOutbox(execution)).toEqual([expect.objectContaining({ payload: { kind: "sync_manifest" } })])

    await Effect.runPromise(
      drainCoordinatorOutbox(execution, { cancel: () => Effect.succeed(undefined) }, "manifest-repair"),
    )
    const manifest = JSON.parse(fs.readFileSync(path.join(execution.directory, "manifest.json"), "utf-8"))
    expect(manifest.status).toBe("completed")
    expect(manifest.status_source).toBe("coordinator.sqlite")
    expect(manifest.status_updated_at).toBeString()
  })

  test("imports legacy shared data only through an explicit one-time operation", async () => {
    await using directory = await tmpdir()
    const legacyPlan = path.join(directory.path, ".stodex", "shared", "plan")
    const legacyArtifacts = path.join(directory.path, ".stodex", "shared", "artifacts", "legacy-task")
    fs.mkdirSync(legacyPlan, { recursive: true })
    fs.mkdirSync(legacyArtifacts, { recursive: true })
    fs.writeFileSync(
      path.join(legacyPlan, "task-graph.json"),
      JSON.stringify({ tasks: [{ id: "legacy-task", type: "lesson", title: "Legacy task" }] }),
    )
    fs.writeFileSync(path.join(legacyArtifacts, "deliverable.md"), "legacy artifact")

    const execution = importLegacyCoordinatorExecution({
      project_directory: directory.path,
      session_id: "import-session",
      label: "Legacy import",
    })
    const manifest = JSON.parse(fs.readFileSync(path.join(execution.directory, "manifest.json"), "utf-8"))

    expect(execution.legacy).toBe(true)
    expect(execution.graph_revision).toBe(1)
    using imported = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    expect(imported.query("SELECT revision FROM coordinator_task_graph WHERE execution_id = ?").get(execution.id)).toEqual({ revision: 1 })
    expect(readTaskGraph(execution)?.tasks[0]?.id).toBe("legacy-task")
    expect(fs.readFileSync(path.join(execution.directory, "artifacts", "legacy-task", "deliverable.md"), "utf-8")).toBe(
      "legacy artifact",
    )
    expect(manifest.legacy_import).toMatchObject({ source: ".stodex/shared" })
    expect(manifest.legacy_import.fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(() =>
      importLegacyCoordinatorExecution({
        project_directory: directory.path,
        session_id: "another-import-session",
      }),
    ).toThrow(`already imported into ${execution.id}`)
    expect(resolveCoordinatorExecution(directory.path, "another-import-session")).toBeNull()

    const database = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    database.exec("PRAGMA foreign_keys = ON")
    database.query("DELETE FROM coordinator_execution WHERE id = ?").run(execution.id)
    database.close()
    expect(() =>
      importLegacyCoordinatorExecution({
        project_directory: directory.path,
        session_id: "after-delete-session",
      }),
    ).toThrow(`already imported into ${execution.id}`)
  })

  test("does not leave an execution or binding when explicit legacy import is rejected", async () => {
    await using directory = await tmpdir()
    const legacyPlan = path.join(directory.path, ".stodex", "shared", "plan")
    fs.mkdirSync(legacyPlan, { recursive: true })
    fs.writeFileSync(
      path.join(legacyPlan, "task-graph.json"),
      JSON.stringify({ tasks: [{ id: "legacy-task", type: "lesson", title: "Legacy task" }] }),
    )
    const current = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "active-import-session",
      mode: "ensure",
    })

    expect(() =>
      importLegacyCoordinatorExecution({
        project_directory: directory.path,
        session_id: "active-import-session",
      }),
    ).toThrow("already has unfinished execution")
    expect(resolveCoordinatorExecution(directory.path, "active-import-session")?.id).toBe(current.id)
    expect(listCoordinatorExecutions(directory.path)).toHaveLength(1)
    expect(
      fs
        .readdirSync(path.join(directory.path, ".stodex", "executions"))
        .filter((name) => name.includes(".import-") || name.endsWith(".tmp")),
    ).toEqual([])
  })

  test("allows only one explicit legacy import when two terminal processes race", async () => {
    await using directory = await tmpdir()
    const legacyPlan = path.join(directory.path, ".stodex", "shared", "plan")
    fs.mkdirSync(legacyPlan, { recursive: true })
    fs.writeFileSync(
      path.join(legacyPlan, "task-graph.json"),
      JSON.stringify({ tasks: [{ id: "legacy-task", type: "lesson", title: "Legacy task" }] }),
    )
    const module = pathToFileURL(path.resolve(import.meta.dir, "../../src/tool/coordinator-state.ts")).href
    const execute = async (sessionID: string) => {
      const script = [
        `import { importLegacyCoordinatorExecution } from ${JSON.stringify(module)}`,
        "try {",
        `  const execution = importLegacyCoordinatorExecution({ project_directory: ${JSON.stringify(directory.path)}, session_id: ${JSON.stringify(sessionID)} })`,
        "  console.log(`OK ${execution.id}`)",
        "} catch (error) {",
        "  console.log(`ERROR ${String(error)}`)",
        "}",
      ].join("\n")
      const child = Bun.spawn([process.execPath, "-e", script], {
        cwd: path.resolve(import.meta.dir, "../.."),
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      if (code !== 0) throw new Error(stderr)
      return stdout.trim()
    }
    const results = await Promise.all([execute("import-a"), execute("import-b")])

    expect(results.filter((result) => result.startsWith("OK "))).toHaveLength(1)
    expect(results.filter((result) => result.startsWith("ERROR "))).toHaveLength(1)
    expect(listCoordinatorExecutions(directory.path)).toHaveLength(1)
    expect(listCoordinatorExecutions(directory.path)[0]?.legacy).toBe(true)
  })

  test("guards active replacement and preserves execution history for explicit restore", async () => {
    await using directory = await tmpdir()
    const first = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "history-session",
      mode: "ensure",
    })
    expect(() =>
      createCoordinatorExecution({
        project_directory: directory.path,
        session_id: "history-session",
        mode: "new",
      }),
    ).toThrow("already has unfinished execution")
    const second = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "history-session",
      mode: "new",
      allow_parallel: true,
    })

    expect(listCoordinatorExecutions(directory.path, "history-session").map((item) => item.id)).toEqual([
      second.id,
      first.id,
    ])
    expect(useCoordinatorExecution(directory.path, "history-session", first.id).id).toBe(first.id)
    expect(resolveCoordinatorExecution(directory.path, "history-session")?.id).toBe(first.id)
    expect(() => useCoordinatorExecution(directory.path, "new-terminal", second.id)).toThrow("has no history")
    expect(attachCoordinatorExecution(directory.path, "new-terminal", second.id).id).toBe(second.id)
    expect(resolveCoordinatorExecution(directory.path, "new-terminal")?.id).toBe(second.id)
  })

  test("uses normalized runtime as authority after legacy blob migration", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "normalized-session",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Lesson", outputs: [] }] }
    const runtime = readTaskRuntime(execution, graph)
    issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, runtime)

    const database = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    database
      .query("UPDATE coordinator_runtime SET data = ? WHERE execution_id = ?")
      .run(JSON.stringify({ ...runtime, tasks: {} }), execution.id)
    database.close()

    expect(readTaskRuntime(execution, graph).tasks["t-001"]?.state.kind).toBe("worker_issued")
  })

  test("commits events and outbox only with a successful runtime CAS", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "atomic-mutation-session",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Lesson", outputs: [] }] }
    const current = readTaskRuntime(execution, graph)
    const stale = readTaskRuntime(execution, graph)
    issueTaskDispatch(execution.id, "t-001", current.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, current)

    expect(() =>
      writeTaskRuntime(execution, stale, undefined, {
        events: [{ type: "must_rollback" }],
        outbox: [{ kind: "cancel_job", job_id: "missing-job" }],
      }),
    ).toThrow("runtime revision conflict")
    expect(readCoordinatorEvents(execution)).toHaveLength(0)
    expect(listCoordinatorOutbox(execution)).toHaveLength(0)
  })

  test("shares durable jobs and cancellation requests across terminal processes", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "durable-job-session",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Lesson", outputs: [] }] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const dispatch = issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, runtime)
    expect(claimCoordinatorDispatch(directory.path, dispatch, "worker", "cross-process-job").ok).toBe(true)
    registerCoordinatorJob({
      execution,
      id: "cross-process-job",
      dispatch_key: dispatch,
      task_id: "t-001",
      role: "worker",
      artifact_revision: "current",
    })

    const module = pathToFileURL(path.resolve(import.meta.dir, "../../src/tool/coordinator-state.ts")).href
    const script = [
      `import { getCoordinatorExecution, listCoordinatorJobs, requestCoordinatorJobCancellation } from ${JSON.stringify(module)}`,
      `const execution = getCoordinatorExecution(${JSON.stringify(directory.path)}, ${JSON.stringify(execution.id)})`,
      `if (!execution) throw new Error("missing execution")`,
      `console.log(listCoordinatorJobs(execution)[0]?.id)`,
      `requestCoordinatorJobCancellation(execution, "cross-process-job")`,
    ].join("\n")
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: path.resolve(import.meta.dir, "../.."),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (code !== 0) throw new Error(stderr)

    expect(stdout.trim()).toBe("cross-process-job")
    expect(listCoordinatorJobs(execution)[0]?.cancel_requested_at).toBeNumber()
    expect(heartbeatCoordinatorJob(execution, "cross-process-job")).toEqual({
      active: true,
      cancel_requested: true,
    })
  })

  test("upgrades an existing v3 database with ordered migration identity", async () => {
    await using directory = await tmpdir()
    const local = path.join(directory.path, ".stodex", "local")
    fs.mkdirSync(local, { recursive: true })
    const database = openCoordinatorDatabase(path.join(local, "coordinator.sqlite"))
    database.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE coordinator_schema (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      CREATE TABLE coordinator_migration (
        version INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        checksum TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
      ${coordinatorMigrations[0].sql}
      INSERT INTO coordinator_schema(version, applied_at) VALUES (3, 1);
    `)
    database.close()

    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "v3-upgrade",
      mode: "ensure",
    })
    const upgraded = new Database(path.join(local, "coordinator.sqlite"))
    const versions = upgraded.query("SELECT version, id FROM coordinator_migration ORDER BY version").all() as Array<{
      version: number
      id: string
    }>
    const jobColumns = upgraded.query("PRAGMA table_info(coordinator_job)").all() as Array<{ name: string }>
    const executionColumns = upgraded.query("PRAGMA table_info(coordinator_execution)").all() as Array<{
      name: string
    }>
    const actionColumns = upgraded.query("PRAGMA table_info(coordinator_dispatch_action)").all() as Array<{
      name: string
    }>
    const scopeColumns = upgraded.query("PRAGMA table_info(coordinator_session_scope)").all() as Array<{
      name: string
    }>
    upgraded.close()

    expect(execution.graph_revision).toBe(0)
    expect(execution.last_resumed_revision).toBe(0)
    expect(execution.max_concurrency).toBe(3)
    expect(versions).toEqual([
      { version: 3, id: "coordinator-baseline-v3" },
      { version: 4, id: "coordinator-reactor-v4" },
      { version: 5, id: "coordinator-operations-v5" },
      { version: 6, id: "coordinator-capacity-v6" },
      { version: 7, id: "coordinator-control-v7" },
      { version: 8, id: "coordinator-manifest-sync-v8" },
      { version: 9, id: "coordinator-review-verdict-v9" },
      { version: 10, id: "coordinator-context-v10" },
      { version: 11, id: "coordinator-workdir-v11" },
      { version: 12, id: "coordinator-resume-revision-v12" },
      { version: 13, id: "coordinator-run-concurrency-v13" },
      { version: 14, id: "coordinator-description-v14" },
    ])
    expect(executionColumns.map((column) => column.name)).toContain("last_resumed_revision")
    expect(executionColumns.map((column) => column.name)).toContain("max_concurrency")
    expect(executionColumns.map((column) => column.name)).toContain("description")
    expect(jobColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining(["owner_epoch", "lease_expires_at", "provider_id"]),
    )
    expect(actionColumns.map((column) => column.name)).toEqual(expect.arrayContaining(["workdir", "spec_hash"]))
    expect(scopeColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining(["dispatch_key", "workdir", "spec_hash"]),
    )
  })

  test("v12 migration marks running revisions as already resumed but preserves an initial paused gate", () => {
    const database = new Database(":memory:")
    database.exec(`
      CREATE TABLE coordinator_execution (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        control_epoch INTEGER NOT NULL,
        graph_revision INTEGER NOT NULL
      );
      INSERT INTO coordinator_execution VALUES ('active', 'active', 1, 4);
      INSERT INTO coordinator_execution VALUES ('replanning', 'paused', 2, 3);
      INSERT INTO coordinator_execution VALUES ('initial', 'paused', 1, 2);
    `)
    database.exec(coordinatorMigrations.find((migration) => migration.version === 12)!.sql)
    const rows = database
      .query("SELECT id, last_resumed_revision FROM coordinator_execution ORDER BY id")
      .all() as Array<{ id: string; last_resumed_revision: number }>
    database.close()

    expect(rows).toEqual([
      { id: "active", last_resumed_revision: 4 },
      { id: "initial", last_resumed_revision: 0 },
      { id: "replanning", last_resumed_revision: 3 },
    ])
  })

  test("v10 migration preserves existing structured review decisions", () => {
    const database = new Database(":memory:")
    database.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE coordinator_execution (id TEXT PRIMARY KEY);
      CREATE TABLE coordinator_job (id TEXT PRIMARY KEY);
      CREATE TABLE coordinator_dispatch (key TEXT PRIMARY KEY);
      CREATE TABLE coordinator_review_decision (
        reviewer_job_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        dispatch_key TEXT NOT NULL UNIQUE,
        artifact_revision TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK(verdict IN ('pass', 'fail', 'invalid_spec')),
        reasons TEXT NOT NULL,
        produced_graph_revision INTEGER,
        produced_spec_hash TEXT,
        submitted_at INTEGER NOT NULL
      );
      INSERT INTO coordinator_execution(id) VALUES ('exe');
      INSERT INTO coordinator_review_decision VALUES ('job', 'exe', 't-001', 'dispatch', 'current', 'pass', '[]', 1, 'spec', 10);
    `)
    database.exec(coordinatorMigrations.find((migration) => migration.version === 10)!.sql)
    const row = database
      .query("SELECT verdict, reasons FROM coordinator_review_decision WHERE reviewer_job_id = 'job'")
      .get() as { verdict: string; reasons: string }
    const execution = database.query("SELECT context_protocol FROM coordinator_execution WHERE id = 'exe'").get() as {
      context_protocol: string
    }
    database.close()

    expect(row).toEqual({ verdict: "pass", reasons: "[]" })
    expect(execution.context_protocol).toBe("legacy")
  })

  test("persists capsule usage, exact inspection cache, and soft graph cost warnings", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "capsule-metrics",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    expect(execution.context_protocol).toBe("capsule_v1")
    const legacy = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "legacy-default",
      mode: "new",
      allow_parallel: true,
    })
    expect(legacy.context_protocol).toBe("legacy")

    const graph = {
      tasks: Array.from({ length: 13 }, (_, index) => ({
        id: `t-${String(index + 1).padStart(3, "0")}`,
        type: "item",
        title: `Task ${index + 1}`,
        outputs: [],
      })),
    }
    publishTaskGraph(execution, graph, 0)
    const runtime = readTaskRuntime(execution, graph)
    const dispatch = issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, runtime)
    expect(claimCoordinatorDispatch(directory.path, dispatch, "worker", "usage-job").ok).toBe(true)
    registerCoordinatorJob({
      execution,
      id: "usage-job",
      dispatch_key: dispatch,
      task_id: "t-001",
      role: "worker",
    })
    recordCoordinatorJobUsage(execution, {
      job_id: "usage-job",
      model_turns: 2,
      tokens_input: 100,
      tokens_output: 10,
      tokens_reasoning: 5,
      tokens_cache_read: 20,
      tokens_cache_write: 0,
      cost: 0.01,
      tool_calls: 3,
      read_calls: 1,
      read_bytes: 200,
      tool_usage: { read: 1, bash: 2 },
      context_profile: [{ step: 0 }],
    })
    expect(listCoordinatorJobUsage(execution)).toEqual([
      expect.objectContaining({ job_id: "usage-job", model_turns: 2, tool_usage: { read: 1, bash: 2 } }),
    ])

    const identity = {
      cache_key: "cache-key",
      task_id: "t-001",
      spec_hash: "spec",
      artifact_hash: "artifact",
      verification_hash: "verification",
      policy_version: "capsule-review-v1:light",
    }
    writeCoordinatorInspectionCache(execution, { ...identity, reasons: ["ok"], report: "passed" })
    expect(readCoordinatorInspectionCache(execution, identity)).toEqual(
      expect.objectContaining({ verdict: "pass", reasons: ["ok"], report: "passed" }),
    )
    expect(estimateTaskGraphCost(graph).warnings.length).toBeGreaterThan(0)
    expect(readCoordinatorEvents(execution).some((event) => event.type === "graph_cost_warning")).toBe(true)
  })

  test("rejects unsupported future coordinator schemas before business access", async () => {
    await using directory = await tmpdir()
    createCoordinatorExecution({ project_directory: directory.path, session_id: "future", mode: "ensure" })
    const database = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    database.query("INSERT INTO coordinator_schema(version, applied_at) VALUES (99, ?)").run(Date.now())
    database.close()

    expect(() => listCoordinatorExecutions(directory.path)).toThrow("newer than supported schema 14")
  })

  test("publishes task graphs with CAS and keeps active tasks across revisions", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "graph-cas",
      mode: "ensure",
    })
    const first = publishTaskGraph(
      execution,
      { tasks: [{ id: "t-001", type: "lesson", title: "First", outputs: [] }] },
      0,
    )
    const runtime = readTaskRuntime(execution, first.graph)
    issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, runtime)

    expect(() =>
      publishTaskGraph(execution, { tasks: [{ id: "t-002", type: "lesson", title: "Other", outputs: [] }] }, 1),
    ).toThrow("conflicts with runtime")
    expect(() => publishTaskGraph(execution, first.graph, 0)).toThrow("revision conflict")
    expect(readTaskGraphSnapshot(execution)).toMatchObject({ revision: 1, graph_hash: first.graph_hash })
  })

  test("keeps SQLite task graph reads available and cleans temporary projections after replacement failure", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "graph-projection-failure",
      mode: "ensure",
    })
    const published = publishTaskGraph(
      execution,
      { tasks: [{ id: "t-001", type: "lesson", title: "Projection", outputs: [] }] },
      0,
    )
    const projection = path.join(execution.directory, "plan", "task-graph.json")
    fs.rmSync(projection)
    fs.mkdirSync(projection)

    expect(readTaskGraphSnapshot(execution)).toMatchObject({
      revision: published.revision,
      graph_hash: published.graph_hash,
    })
    expect(fs.readdirSync(path.dirname(projection)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  test("graph inspection never publishes an unvalidated draft or changes its file", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: "draft-inspection", mode: "ensure" })
    const file = path.join(execution.directory, "plan", "task-graph.json")
    const draft: TaskGraph = { tasks: [{ id: "draft", type: "code", title: "Draft", outputs: [], verification_mode: "executable_check" }] }
    const text = JSON.stringify(draft, null, 4)
    fs.writeFileSync(file, text)
    using observer = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    const version = observer.query("PRAGMA data_version").get()
    for (let index = 0; index < 3; index++) expect(readTaskGraphSnapshot(execution)).toBeNull()
    expect(observer.query("SELECT COUNT(*) AS count FROM coordinator_task_graph").get()).toEqual({ count: 0 })
    expect(observer.query("PRAGMA data_version").get()).toEqual(version)
    expect(execution.graph_revision).toBe(0)
    expect(fs.readFileSync(file, "utf8")).toBe(text)
    expect(() => publishTaskGraph(execution, draft, 0, "user")).toThrow("constraints.verifiers")
  })

  test.each(["edited", "partial", "missing"])("graph inspection preserves %s canonical files and reads only the published revision", async state => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: "published-inspection", mode: "ensure" })
    const graph: TaskGraph = { tasks: [{ id: "task", type: "lesson", title: "Published", outputs: [] }] }
    const published = publishTaskGraph(execution, graph, 0, "user")
    const file = path.join(execution.directory, "plan", "task-graph.json")
    const text = state === "partial" ? '{"tasks": [' : JSON.stringify({ tasks: [{ ...graph.tasks[0], title: "Unpublished edit" }] }, null, 4)
    if (state === "missing") fs.rmSync(file)
    else fs.writeFileSync(file, text)
    using observer = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    const version = observer.query("PRAGMA data_version").get()
    for (let index = 0; index < 3; index++) expect(readTaskGraphSnapshot(execution)).toEqual(published)
    expect(observer.query("PRAGMA data_version").get()).toEqual(version)
    expect(state === "missing" ? fs.existsSync(file) : fs.readFileSync(file, "utf8")).toBe(state === "missing" ? false : text)
  })

  test("system graph updates preserve unpublished canonical edits while advancing durable state", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: "system-draft", mode: "ensure" })
    const graph: TaskGraph = { tasks: [{ id: "task", type: "lesson", title: "Published", outputs: [] }] }
    publishTaskGraph(execution, graph, 0, "user")
    const file = path.join(execution.directory, "plan", "task-graph.json")
    const draft = JSON.stringify({ tasks: [{ ...graph.tasks[0], title: "Editing now" }] }, null, 4)
    fs.writeFileSync(file, draft)
    const next = publishTaskGraph(execution, { ...graph, architect_dispatch_total: 1 }, 1)
    expect(next.revision).toBe(2)
    expect(readTaskGraphSnapshot(execution)).toEqual(next)
    expect(fs.readFileSync(file, "utf8")).toBe(draft)
    expect(() => publishTaskGraph(execution, JSON.parse(draft), 1, "user")).toThrow("revision conflict")
    expect(fs.readFileSync(file, "utf8")).toBe(draft)
    expect(publishTaskGraph(execution, JSON.parse(draft), 2, "user").revision).toBe(3)
    expect(JSON.parse(fs.readFileSync(file, "utf8")).tasks[0].title).toBe("Editing now")
  })

  test("system graph updates still project unchanged published files and missing files", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: "system-projection", mode: "ensure" })
    const graph: TaskGraph = { tasks: [{ id: "task", type: "lesson", title: "Published", outputs: [] }] }
    publishTaskGraph(execution, graph, 0, "user")
    const file = path.join(execution.directory, "plan", "task-graph.json")
    const updated = { ...graph, architect_dispatch_total: 1 }
    expect(publishTaskGraph(execution, updated, 1).revision).toBe(2)
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(updated)
    fs.rmSync(file)
    expect(publishTaskGraph(execution, updated, 2).revision).toBe(2)
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(updated)
  })

  test("old explicit legacy imports remain readable without publishing during inspection", async () => {
    await using directory = await tmpdir()
    const legacyPlan = path.join(directory.path, ".stodex", "shared", "plan")
    fs.mkdirSync(legacyPlan, { recursive: true })
    fs.writeFileSync(path.join(legacyPlan, "task-graph.json"), JSON.stringify({ tasks: [{ id: "legacy", type: "lesson", title: "Legacy" }] }))
    const execution = importLegacyCoordinatorExecution({ project_directory: directory.path, session_id: "legacy-read" })
    using observer = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    observer.query("DELETE FROM coordinator_task_graph WHERE execution_id = ?").run(execution.id)
    observer.query("UPDATE coordinator_execution SET graph_revision = 0, graph_hash = NULL WHERE id = ?").run(execution.id)
    const old = getCoordinatorExecution(directory.path, execution.id)!
    const version = observer.query("PRAGMA data_version").get()
    const file = path.join(old.directory, "plan", "task-graph.json")
    const text = fs.readFileSync(file, "utf8")
    expect(readTaskGraphSnapshot(old)).toMatchObject({ revision: 0, graph: { tasks: [{ id: "legacy", outputs: [] }] } })
    expect(observer.query("SELECT COUNT(*) AS count FROM coordinator_task_graph").get()).toEqual({ count: 0 })
    expect(observer.query("PRAGMA data_version").get()).toEqual(version)
    expect(fs.readFileSync(file, "utf8")).toBe(text)
    writeTaskGraph(old, { tasks: [{ id: "legacy", type: "lesson", title: "Normalized legacy", outputs: [] }] })
    expect(old.graph_revision).toBe(1)
    expect(readTaskGraph(old)?.tasks[0]?.title).toBe("Normalized legacy")
  })

  test("only executions predating durable graph storage can recover graph-only histories", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: "pre-v4-graph", mode: "ensure" })
    const file = path.join(execution.directory, "plan", "task-graph.json")
    const graph: TaskGraph = { tasks: [{ id: "old", type: "lesson", title: "Historical graph", outputs: [] }] }
    fs.writeFileSync(file, JSON.stringify(graph))
    expect(readTaskGraphSnapshot(execution)).toBeNull()
    using observer = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    const migration = observer.query("SELECT applied_at FROM coordinator_schema WHERE version = 4").get() as { applied_at: number }
    observer.query("UPDATE coordinator_execution SET created_at = ? WHERE id = ?").run(migration.applied_at - 1, execution.id)
    const historical = getCoordinatorExecution(directory.path, execution.id)!
    const version = observer.query("PRAGMA data_version").get()
    expect(historical.legacy).toBe(false)
    expect(readTaskGraphSnapshot(historical)).toMatchObject({ revision: 0, graph })
    expect(observer.query("SELECT COUNT(*) AS count FROM coordinator_task_graph").get()).toEqual({ count: 0 })
    expect(observer.query("PRAGMA data_version").get()).toEqual(version)
  })

  test("binds every schema 2 task output to the planning manifest deliverables", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "manifest-path-contract",
      mode: "ensure",
    })
    const absolute = (relative: string) => path.join(directory.path, relative).replaceAll("\\", "/")
    const writeManifest = (judgePath: string) =>
      fs.writeFileSync(
        path.join(execution.directory, "plan", "manifest.json"),
        JSON.stringify({
          schema_version: 2,
          deliverables: [
            { path: judgePath, desc: "核心包" },
            { path: absolute("minijudge/judge_cli.py"), desc: "命令行入口" },
            { path: `${absolute("minijudge/tests")}/`, desc: "测试" },
          ],
        }),
      )
    writeManifest(`${absolute("minijudge/judge")}/`)
    const valid: TaskGraph = {
      tasks: [
        {
          id: "t-001",
          type: "code",
          title: "核心加载器",
          outputs: ["minijudge/judge/problem_loader.py"],
        },
        { id: "t-002", type: "code", title: "命令行入口", outputs: ["minijudge/judge_cli.py"] },
        { id: "t-003", type: "test", title: "核心测试", outputs: ["minijudge\\tests\\test_judge.py"] },
      ],
    }
    expect(publishTaskGraph(execution, valid, 0, "user")).toMatchObject({ revision: 1 })

    expect(() =>
      publishTaskGraph(
        execution,
        {
          tasks: [{ ...valid.tasks[0]!, outputs: ["judge/problem_loader.py"] }, valid.tasks[1]!, valid.tasks[2]!],
        },
        1,
        "user",
      ),
    ).toThrow("outputs「judge/problem_loader.py」不在 Manifest deliverables")
    writeManifest(absolute("minijudge/judge"))
    expect(() => publishTaskGraph(execution, valid, 1, "user")).toThrow("因缺少尾部 / 被识别为文件")
    writeManifest(`${absolute("minijudge/judge")}/`)
    expect(() =>
      publishTaskGraph(
        execution,
        {
          tasks: [
            valid.tasks[0]!,
            valid.tasks[1]!,
            { ...valid.tasks[2]!, outputs: ["minijudge-copy/tests/test_judge.py"] },
          ],
        },
        1,
        "user",
      ),
    ).toThrow("outputs「minijudge-copy/tests/test_judge.py」不在 Manifest deliverables")
  })

  test("distinguishes missing, legacy, malformed, and incomplete planning manifests", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "manifest-path-compatibility",
      mode: "ensure",
    })
    const graph = (title: string): TaskGraph => ({
      tasks: [{ id: "t-001", type: "code", title, outputs: ["legacy/output.py"] }],
    })
    const manifestPath = path.join(execution.directory, "plan", "manifest.json")

    expect(publishTaskGraph(execution, graph("Missing manifest"), 0, "user")).toMatchObject({ revision: 1 })
    fs.writeFileSync(manifestPath, "{")
    expect(() => publishTaskGraph(execution, graph("Malformed manifest"), 1, "user")).toThrow(
      "plan/manifest.json 存在但无法解析",
    )
    fs.writeFileSync(manifestPath, JSON.stringify({ schema_version: 1 }))
    expect(publishTaskGraph(execution, graph("Legacy manifest"), 1, "user")).toMatchObject({ revision: 2 })
    fs.writeFileSync(manifestPath, JSON.stringify({ schema_version: 2 }))
    expect(() => publishTaskGraph(execution, graph("Incomplete manifest"), 2, "user")).toThrow(
      "必须声明非空 deliverables",
    )
    fs.writeFileSync(manifestPath, JSON.stringify({ deliverables: [] }))
    expect(() => publishTaskGraph(execution, graph("Missing schema"), 2, "user")).toThrow(
      "schema_version「undefined」不受支持",
    )
  })

  test("keeps an explicitly declared same-name package layout instead of flattening it", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "manifest-explicit-nested-layout",
      mode: "ensure",
    })
    fs.writeFileSync(
      path.join(execution.directory, "plan", "manifest.json"),
      JSON.stringify({
        schema_version: 2,
        deliverables: [
          {
            path: path.join(directory.path, "tetris", "tetris", "board.py").replaceAll("\\", "/"),
            desc: "用户明确声明的同名包文件",
          },
        ],
      }),
    )

    expect(
      publishTaskGraph(
        execution,
        {
          tasks: [
            {
              id: "t-001",
              type: "code",
              title: "显式双层包",
              outputs: ["tetris/tetris/board.py"],
            },
          ],
        },
        0,
        "user",
      ),
    ).toMatchObject({ revision: 1 })
  })

  test("fences an expired job owner and releases its project concurrency slot", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "epoch",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Epoch", outputs: [] }] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const dispatch = issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, runtime)
    claimCoordinatorDispatch(directory.path, dispatch, "worker", "epoch-job")
    const ownership = registerCoordinatorJob({
      execution,
      id: "epoch-job",
      dispatch_key: dispatch,
      task_id: "t-001",
      role: "worker",
    })
    const database = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    database.query("UPDATE coordinator_job SET lease_expires_at = 0 WHERE id = 'epoch-job'").run()
    database.close()

    expect(orphanStaleCoordinatorJobs(execution, new Set(["epoch-job"]))).toBe(0)
    expect(listCoordinatorJobs(execution)[0]?.status).toBe("claimed")
    expect(orphanStaleCoordinatorJobs(execution)).toBe(1)
    expect(finishCoordinatorJob(execution, "epoch-job", "completed", "late", ownership.owner_epoch)).toBe(false)
    expect(listCoordinatorJobs(execution)[0]?.status).toBe("orphaned")
  })

  // 角色上限是**项目级**的（slot 计数不按 execution 过滤）：5 个 worker 跨执行注册，第 5 个
  // 撞的是 worker:4 的角色预算。项目/执行级上限（8）是失控护栏，正常角色配额之和（7）碰不到它。
  // 回归锁（阶段4 交互闭环）：UI 一键澄清的状态机入口——blocked 解冻回 waiting 且清零重试预算
  // （此前失败源于缺信息，不背旧账）；澄清追加而非覆盖；空澄清拒绝。
  test("clarify_task appends the answer and thaws a blocked task with a fresh retry budget", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "clarify-1",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "A", outputs: [] }] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const task = runtime.tasks["t-001"]!
    setTaskBlocked(task, "缺信息：编码方式未定", "needs_input")
    task.retry_count = 3
    writeTaskRuntime(execution, runtime)

    expect(clarifyCoordinatorTask(execution, "t-001", "   ").ok).toBe(false)
    const result = clarifyCoordinatorTask(execution, "t-001", "用 UTF-8 编码")
    expect(result).toMatchObject({ ok: true, state: "waiting" })
    const after = readTaskRuntime(execution, readTaskGraph(execution)!).tasks["t-001"]!
    expect(after.state.kind).toBe("waiting")
    expect(after.retry_count).toBe(0)
    expect(after.clarification).toBe("用 UTF-8 编码")

    clarifyCoordinatorTask(execution, "t-001", "第二条补充")
    expect(readTaskRuntime(execution, readTaskGraph(execution)!).tasks["t-001"]!.clarification).toBe(
      "用 UTF-8 编码\n第二条补充",
    )
  })

  test("clarify_task records context but only retry_task recovers a coded production block", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "coded-block-recovery",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "code", title: "Output", outputs: ["out.txt"] }] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const task = runtime.tasks["t-001"]!
    setTaskBlocked(task, "声明产物 out.txt 不存在", "missing_output")
    task.retry_count = 3
    task.review_failure_count = 2
    task.review_invalid_count = 2
    task.dispatch_recovery_count = 3
    writeTaskRuntime(execution, runtime)

    expect(clarifyCoordinatorTask(execution, "t-001", "文件应写在项目根")).toMatchObject({
      ok: true,
      state: "blocked",
    })
    expect(readTaskRuntime(execution, graph).tasks["t-001"]?.clarification).toBe("文件应写在项目根")

    expect(retryCoordinatorTask(execution, "t-001", "重新创建 out.txt")).toMatchObject({
      ok: true,
      state: "waiting",
    })
    const recovered = readTaskRuntime(execution, graph).tasks["t-001"]!
    expect(recovered.state.kind).toBe("waiting")
    expect(recovered.retry_count).toBe(0)
    expect(recovered.review_failure_count).toBe(0)
    expect(recovered.review_invalid_count).toBe(0)
    expect(recovered.dispatch_recovery_count).toBe(0)
    expect(recovered.clarification).toBe("文件应写在项目根\n重新创建 out.txt")
  })

  test("a blocked task recovers only when its own production or review contract changes", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "blocked-spec-recovery",
      mode: "ensure",
    })
    const graph: TaskGraph = {
      tasks: [
        {
          id: "t-001",
          type: "code",
          title: "Styles",
          outputs: ["src/styles.css"],
          prompt: "创建 src/styles.css",
          acceptance_criteria: ["contains theme variables"],
        },
      ],
    }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const task = runtime.tasks["t-001"]!
    setTaskBlocked(task, "旧路径不存在", "missing_output")
    task.clarification = "继续使用旧路径"
    task.failure_history = [{ at: Date.now(), kind: "产出未落盘", detail: "src/styles.css" }]
    task.output_baseline = { "src/styles.css": "old" }
    task.retry_count = 3
    writeTaskRuntime(execution, runtime)

    const productionRepair = publishTaskGraph(
      execution,
      {
        tasks: [
          {
            ...graph.tasks[0]!,
            outputs: ["src/styles/main.css"],
            prompt: "创建 src/styles/main.css",
          },
        ],
      },
      execution.graph_revision,
      "user",
    )
    const repairedRuntime = readTaskRuntime(execution, productionRepair.graph)
    const waiting = repairedRuntime.tasks["t-001"]!
    expect(waiting.state.kind).toBe("waiting")
    expect(waiting.clarification).toBeUndefined()
    expect(waiting.failure_history).toBeUndefined()
    expect(waiting.output_baseline).toBeUndefined()
    expect(waiting.retry_count).toBe(0)

    issueTaskDispatch(execution.id, "t-001", waiting, "worker")
    observeTaskDispatch(waiting, "artifact-job", Date.now())
    commitTaskArtifact(waiting, "artifact-job")
    setTaskBlocked(waiting, "审查多次失败", "review_failed")
    waiting.clarification = "旧审查说明"
    writeTaskRuntime(execution, repairedRuntime)
    const reviewRepair = publishTaskGraph(
      execution,
      {
        tasks: [
          {
            ...productionRepair.graph.tasks[0]!,
            acceptance_criteria: ["contains theme variables", "passes contrast check"],
          },
        ],
      },
      execution.graph_revision,
      "user",
    )
    const reviewReady = readTaskRuntime(execution, reviewRepair.graph).tasks["t-001"]!
    expect(reviewReady.state.kind).toBe("review_ready")
    expect(reviewReady.clarification).toBeUndefined()
  })

  test("invalid_spec stays blocked until its own specification changes", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "invalid-spec-repair",
      mode: "ensure",
    })
    const task = (criteria: string, dependencies: string[] = []) => ({
      id: "t-001",
      type: "lesson",
      title: "Scoped deliverable",
      outputs: [],
      acceptance_criteria: [criteria],
      ...(dependencies.length > 0 ? { dependencies } : {}),
    })
    const graph: TaskGraph = { tasks: [task("v1")] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const current = runtime.tasks["t-001"]!
    issueTaskDispatch(execution.id, "t-001", current, "worker")
    observeTaskDispatch(current, "artifact-job", Date.now())
    commitTaskArtifact(current, "artifact-job")
    current.review_invalid_count = 2
    current.review_failure_count = 2
    setTaskInvalidSpecBlocked(current, "criteria requires a downstream page", taskSpecHash(graph.tasks[0]!))
    writeTaskRuntime(execution, runtime)

    expect(clarifyCoordinatorTask(execution, "t-001", "The page will be added later")).toMatchObject({
      ok: true,
      state: "blocked",
    })
    expect(retryCoordinatorTask(execution, "t-001")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("invalid_spec"),
    })
    const unrelated = publishTaskGraph(
      execution,
      { tasks: [task("v1"), { id: "t-002", type: "lesson", title: "Unrelated", outputs: [] }] },
      execution.graph_revision,
      "user",
    )
    expect(readTaskRuntime(execution, unrelated.graph).tasks["t-001"]?.state.kind).toBe("blocked")

    const revised = publishTaskGraph(
      execution,
      { tasks: [task("v2"), { id: "t-002", type: "lesson", title: "Unrelated", outputs: [] }] },
      execution.graph_revision,
      "user",
    )
    const reviewReady = readTaskRuntime(execution, revised.graph)
    expect(reviewReady.tasks["t-001"]?.state.kind).toBe("review_ready")
    expect(reviewReady.tasks["t-001"]?.review_invalid_count).toBe(0)
    expect(reviewReady.tasks["t-001"]?.review_failure_count).toBe(0)

    setTaskInvalidSpecBlocked(
      reviewReady.tasks["t-001"]!,
      "dependencies are incomplete",
      taskSpecHash(revised.graph.tasks[0]!),
    )
    writeTaskRuntime(execution, reviewReady)
    const dependencyChanged = publishTaskGraph(
      execution,
      {
        tasks: [
          { id: "t-000", type: "lesson", title: "New prerequisite", outputs: [] },
          task("v2", ["t-000"]),
          { id: "t-002", type: "lesson", title: "Unrelated", outputs: [] },
        ],
      },
      execution.graph_revision,
      "user",
    )
    expect(readTaskRuntime(execution, dependencyChanged.graph).tasks["t-001"]?.state.kind).toBe("waiting")
  })

  test("gives each execution its own default concurrency budget", async () => {
    await using directory = await tmpdir()
    const first = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "first-execution",
      mode: "ensure",
    })
    const second = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "second-execution",
      mode: "ensure",
    })
    const firstJobs = prepareWorkerJobs(first, 4, "first")
    const secondJobs = prepareWorkerJobs(second, 4, "second")

    expect(first.max_concurrency).toBe(3)
    expect(second.max_concurrency).toBe(3)
    const firstOwnership = firstJobs.slice(0, 3).map((job) =>
      registerCoordinatorJob({
        execution: first,
        id: job.id,
        dispatch_key: job.dispatch,
        task_id: job.taskID,
        role: "worker",
      }),
    )
    expect(() =>
      secondJobs.slice(0, 3).forEach((job) =>
        registerCoordinatorJob({
          execution: second,
          id: job.id,
          dispatch_key: job.dispatch,
          task_id: job.taskID,
          role: "worker",
        }),
      ),
    ).not.toThrow()

    expect(() =>
      registerCoordinatorJob({
        execution: first,
        id: firstJobs[3]!.id,
        dispatch_key: firstJobs[3]!.dispatch,
        task_id: firstJobs[3]!.taskID,
        role: "worker",
      }),
    ).toThrow("execution concurrency limit 3")
    expect(() =>
      registerCoordinatorJob({
        execution: second,
        id: secondJobs[3]!.id,
        dispatch_key: secondJobs[3]!.dispatch,
        task_id: secondJobs[3]!.taskID,
        role: "worker",
      }),
    ).toThrow("execution concurrency limit 3")

    finishCoordinatorJob(first, firstJobs[0]!.id, "completed", "done", firstOwnership[0]!.owner_epoch)
    expect(coordinatorConcurrencySlotAvailable({ execution: first, role: "worker" })).toBe(true)
    expect(coordinatorConcurrencySlotAvailable({ execution: second, role: "worker" })).toBe(false)
  })

  test("reuses the CCB concurrency clamp and hard cap of 16", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "sixteen-execution",
      mode: "ensure",
      max_concurrency: 16,
    })
    const jobs = prepareWorkerJobs(execution, 17, "sixteen")

    expect(execution.max_concurrency).toBe(16)
    expect(() =>
      jobs.slice(0, 16).forEach((job) =>
        registerCoordinatorJob({
          execution,
          id: job.id,
          dispatch_key: job.dispatch,
          task_id: job.taskID,
          role: "worker",
        }),
      ),
    ).not.toThrow()
    expect(() =>
      registerCoordinatorJob({
        execution,
        id: jobs[16]!.id,
        dispatch_key: jobs[16]!.dispatch,
        task_id: jobs[16]!.taskID,
        role: "worker",
      }),
    ).toThrow("execution concurrency limit 16")

    expect(
      createCoordinatorExecution({
        project_directory: directory.path,
        session_id: "clamp-low",
        mode: "ensure",
        max_concurrency: 0,
      }).max_concurrency,
    ).toBe(1)
    expect(
      createCoordinatorExecution({
        project_directory: directory.path,
        session_id: "clamp-high",
        mode: "ensure",
        max_concurrency: 17,
      }).max_concurrency,
    ).toBe(16)
    expect(
      createCoordinatorExecution({
        project_directory: directory.path,
        session_id: "clamp-decimal",
        mode: "ensure",
        max_concurrency: 2.9,
      }).max_concurrency,
    ).toBe(2)
  })

  test("shares one execution budget across worker reviewer and architect jobs", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "mixed-roles",
      mode: "ensure",
      max_concurrency: 2,
    })
    const graph: TaskGraph = {
      tasks: [
        { id: "t-worker", type: "lesson", title: "Worker", outputs: [] },
        { id: "t-reviewer", type: "lesson", title: "Reviewer", outputs: [] },
      ],
      phases: [{ id: 1, name: "Milestone", milestone_review: true }],
    }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const workerDispatch = issueTaskDispatch(execution.id, "t-worker", runtime.tasks["t-worker"]!, "worker")
    const reviewer = runtime.tasks["t-reviewer"]!
    issueTaskDispatch(execution.id, "t-reviewer", reviewer, "worker")
    observeTaskDispatch(reviewer, "reviewer-artifact", Date.now())
    commitTaskArtifact(reviewer, "reviewer-artifact")
    const reviewerDispatch = issueTaskDispatch(execution.id, "t-reviewer", reviewer, "reviewer")
    const architectDispatch = issuePhaseDispatch(execution.id, 1, runtime.phases["1"]!)
    writeTaskRuntime(execution, runtime)

    expect(claimCoordinatorDispatch(directory.path, workerDispatch, "worker", "worker-job").ok).toBe(true)
    expect(claimCoordinatorDispatch(directory.path, reviewerDispatch, "reviewer", "reviewer-job").ok).toBe(true)
    expect(claimCoordinatorDispatch(directory.path, architectDispatch, "architect", "architect-job").ok).toBe(true)
    const workerOwnership = registerCoordinatorJob({
      execution,
      id: "worker-job",
      dispatch_key: workerDispatch,
      task_id: "t-worker",
      role: "worker",
    })
    registerCoordinatorJob({
      execution,
      id: "reviewer-job",
      dispatch_key: reviewerDispatch,
      task_id: "t-reviewer",
      role: "reviewer",
    })
    expect(() =>
      registerCoordinatorJob({
        execution,
        id: "architect-job",
        dispatch_key: architectDispatch,
        task_id: "phase-1",
        role: "architect",
      }),
    ).toThrow("execution concurrency limit 2")

    finishCoordinatorJob(execution, "worker-job", "completed", "done", workerOwnership.owner_epoch)
    expect(() =>
      registerCoordinatorJob({
        execution,
        id: "architect-job",
        dispatch_key: architectDispatch,
        task_id: "phase-1",
        role: "architect",
      }),
    ).not.toThrow()
  })

  test("cleans scratch idempotently without touching formal attempt files", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "scratch-cleanup",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Scratch", outputs: [] }] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const attempt = path.join(execution.directory, "artifacts", "t-001")
    const scratch = path.join(attempt, "scratch")
    fs.mkdirSync(path.join(attempt, "deliverables"), { recursive: true })
    fs.mkdirSync(path.join(attempt, "evidence"), { recursive: true })
    fs.mkdirSync(scratch, { recursive: true })
    fs.writeFileSync(path.join(attempt, "deliverables", "deliverable.md"), "formal")
    fs.writeFileSync(path.join(attempt, "evidence", "evidence.md"), "proof")
    fs.writeFileSync(path.join(scratch, "probe.ts"), "temporary")
    writeTaskRuntime(execution, runtime, undefined, {
      outbox: [
        {
          kind: "cleanup_scratch",
          task_id: "t-001",
          artifact_revision: "current",
          path: scratch,
        },
      ],
    })
    const background = { cancel: () => Effect.succeed(undefined) }

    await Effect.runPromise(drainCoordinatorOutbox(execution, background, "test-outbox"))
    await Effect.runPromise(drainCoordinatorOutbox(execution, background, "test-outbox"))

    expect(fs.existsSync(scratch)).toBe(false)
    expect(fs.readFileSync(path.join(attempt, "deliverables", "deliverable.md"), "utf-8")).toBe("formal")
    expect(fs.readFileSync(path.join(attempt, "evidence", "evidence.md"), "utf-8")).toBe("proof")
    expect(listCoordinatorOutbox(execution)).toHaveLength(0)
  })

  test("retries and explicitly resolves durable outbox dead letters", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "dead-letter-operations",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Dead letter", outputs: [] }] }
    const runtime = readTaskRuntime(execution, graph)
    writeTaskRuntime(execution, runtime, undefined, {
      outbox: [{ kind: "cancel_job", job_id: "unavailable-job" }],
    })
    const record = listCoordinatorOutbox(execution)[0]!

    Array.from({ length: 10 }).forEach(() => failCoordinatorOutbox(execution, record.id, "provider unavailable"))
    expect(listCoordinatorOutbox(execution)).toHaveLength(0)
    expect(listCoordinatorDeadLetters(execution)).toEqual([
      expect.objectContaining({ id: record.id, attempts: 10, last_error: "provider unavailable" }),
    ])

    expect(retryCoordinatorDeadLetter(execution, record.id)).toBe(true)
    expect(listCoordinatorDeadLetters(execution)).toHaveLength(0)
    expect(listCoordinatorOutbox(execution)).toEqual([expect.objectContaining({ id: record.id, attempts: 0 })])

    Array.from({ length: 10 }).forEach(() => failCoordinatorOutbox(execution, record.id, "still unavailable"))
    expect(
      resolveCoordinatorDeadLetter(execution, record.id, "Operator confirmed the remote job no longer exists"),
    ).toBe(true)
    expect(listCoordinatorDeadLetters(execution)).toHaveLength(0)
    expect(listCoordinatorDeadLetters(execution, true)).toEqual([
      expect.objectContaining({
        id: record.id,
        resolution: "Operator confirmed the remote job no longer exists",
        resolved_at: expect.any(Number),
      }),
    ])
  })

  test("redelivers a durable Main notification after a transient notifier failure", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "main-notification-redelivery",
      mode: "ensure",
      label: "code-review",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Notify", outputs: [] }] }
    const runtime = readTaskRuntime(execution, graph)
    writeTaskRuntime(execution, runtime, undefined, {
      outbox: [
        {
          kind: "notify_main",
          notification_id: `${execution.id}:completed`,
          message_id: "msg_notification",
          session_id: execution.root_session_id,
          status: "completed",
          text: "completed",
        },
      ],
    })
    const deliveries: Array<{ notificationID: string; text: string }> = []
    const notifier = {
      notify: (notification: { notification_id: string; text: string }) =>
        Effect.sync(() => {
          deliveries.push({ notificationID: notification.notification_id, text: notification.text })
          if (deliveries.length === 1) throw new Error("session temporarily busy")
        }),
    }
    const background = { cancel: () => Effect.succeed(undefined) }

    await Effect.runPromise(drainCoordinatorMainOutbox(execution, background, notifier, "notifier-a"))
    const database = new Database(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))
    database.query("UPDATE coordinator_outbox SET next_attempt_at = 0 WHERE execution_id = ?").run(execution.id)
    database.close()
    await Effect.runPromise(drainCoordinatorMainOutbox(execution, background, notifier, "notifier-b"))
    await Effect.runPromise(drainCoordinatorMainOutbox(execution, background, notifier, "notifier-c"))

    expect(deliveries.map((item) => item.notificationID)).toEqual([
      `${execution.id}:completed`,
      `${execution.id}:completed`,
    ])
    expect(deliveries[1]?.text).toContain("<task-notification>")
    expect(deliveries[1]?.text).toContain(`<task-id>${execution.id}</task-id>`)
    expect(deliveries[1]?.text).toContain("<task-type>local_workflow</task-type>")
    expect(deliveries[1]?.text).toContain("<status>completed</status>")
    expect(deliveries[1]?.text).toContain('Workflow "code-review" execution completed')
    expect(deliveries[1]?.text).not.toContain("completed successfully")
    expect(deliveries[1]?.text).toContain("<result>completed</result>")
    expect(listCoordinatorOutbox(execution)).toHaveLength(0)
  })

  test("wraps Static Workflow updates without misreporting planning as terminal completion", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "main-notification-shapes",
      mode: "ensure",
      label: "code-review",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Notify", outputs: [] }] }
    writeTaskRuntime(execution, readTaskRuntime(execution, graph), undefined, {
      outbox: [
        {
          kind: "notify_main",
          notification_id: `${execution.id}:planning:started`,
          message_id: "msg_planning",
          session_id: execution.root_session_id,
          status: "running",
          text: `<coordinator-event execution="${execution.id}" status="running">planning ready</coordinator-event>`,
        },
        {
          kind: "notify_main",
          notification_id: `${execution.id}:blocked:test`,
          message_id: "msg_blocked",
          session_id: execution.root_session_id,
          status: "blocked",
          text: `<coordinator-event execution="${execution.id}" status="blocked">needs input</coordinator-event>`,
        },
        {
          kind: "notify_main",
          notification_id: `${execution.id}:paused:1`,
          message_id: "msg_paused",
          session_id: execution.root_session_id,
          status: "paused",
          text: `<coordinator-event execution="${execution.id}" status="paused">paused</coordinator-event>`,
        },
        {
          kind: "notify_main",
          notification_id: `${execution.id}:cancelled`,
          message_id: "msg_cancelled",
          session_id: execution.root_session_id,
          status: "cancelled",
          text: `<coordinator-event execution="${execution.id}" status="cancelled">cancelled</coordinator-event>`,
        },
        {
          kind: "notify_main",
          notification_id: `${execution.id}:advisory:test`,
          message_id: "msg_advisory",
          session_id: execution.root_session_id,
          status: "warning",
          text: `<coordinator-event execution="${execution.id}" status="warning">advisory</coordinator-event>`,
        },
        {
          kind: "notify_main",
          notification_id: `${execution.id}:recovery:transient_error:${execution.id}/t-001#2`,
          message_id: "msg_recovery",
          session_id: execution.root_session_id,
          status: "warning",
          summary: 'Workflow "code-review" recovered task t-001 after a transient provider error',
          text: `<coordinator-event execution="${execution.id}" status="warning">recovered</coordinator-event>`,
        },
      ],
    })
    const deliveries: string[] = []

    await Effect.runPromise(
      drainCoordinatorMainOutbox(
        execution,
        { cancel: () => Effect.succeed(undefined) },
        {
          notify: (notification) =>
            Effect.sync(() => {
              deliveries.push(notification.text)
            }),
        },
        "notifier-shapes",
      ),
    )

    expect(deliveries).toHaveLength(6)
    expect(deliveries[0]).toContain('Workflow "code-review" started in the background')
    expect(deliveries[0]).toContain("<status>running</status>")
    expect(deliveries[0]).not.toContain('Workflow "code-review" completed successfully')
    expect(deliveries[0]).toContain("<result><coordinator-event")
    expect(deliveries[1]).toContain('Workflow "code-review" reported blocked')
    expect(deliveries[2]).toContain('Workflow "code-review" was paused')
    expect(deliveries[3]).toContain("<status>killed</status>")
    expect(deliveries[3]).toContain('Workflow "code-review" was stopped')
    expect(deliveries[4]).toContain("<status>warning</status>")
    expect(deliveries[4]).toContain('Workflow "code-review" reported a non-blocking advisory')
    expect(deliveries[5]).toContain('Workflow "code-review" recovered task t-001 after a transient provider error')
    expect(listCoordinatorOutbox(execution)).toHaveLength(0)
  })

  test("drains inline actions without waiting for Main notifications", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "independent-notification-lane",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Lanes", outputs: [] }] }
    const runtime = readTaskRuntime(execution, graph)
    writeTaskRuntime(execution, runtime, undefined, {
      outbox: [
        { kind: "cancel_job", job_id: "job-to-cancel" },
        {
          kind: "notify_main",
          notification_id: `${execution.id}:blocked`,
          message_id: "msg_slow_notification",
          session_id: execution.root_session_id,
          status: "blocked",
          text: "blocked",
        },
      ],
    })
    const cancelled: string[] = []

    await Effect.runPromise(
      drainCoordinatorOutbox(execution, {
        cancel: (id) =>
          Effect.sync(() => {
            cancelled.push(id)
            return undefined
          }),
      }),
    )

    expect(cancelled).toEqual(["job-to-cancel"])
    expect(listCoordinatorOutbox(execution).map((record) => record.kind)).toEqual(["notify_main"])
  })

  test("redelivers a wake revision without allowing a stale owner to acknowledge it", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "wake-fence",
      mode: "ensure",
    })
    const first = claimCoordinatorWakes(directory.path, "reactor-a")
    expect(first).toHaveLength(1)
    expect(claimCoordinatorWakes(directory.path, "reactor-b")).toHaveLength(0)

    enqueueCoordinatorWake(execution, "job_completed")
    const second = claimCoordinatorWakes(directory.path, "reactor-b")
    expect(second).toHaveLength(1)
    expect(second[0]!.revision).toBeGreaterThan(first[0]!.revision)
    expect(completeCoordinatorWake(first[0]!, "reactor-a")).toBe(false)
    expect(completeCoordinatorWake(second[0]!, "reactor-b")).toBe(true)
  })

  test("updates a durable dispatch action without reopening its completed wake", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "durable-action-wake",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Wake once", outputs: [] }] }
    writeTaskGraph(execution, graph)
    const setup = claimCoordinatorWakes(directory.path, "reactor-setup")
    expect(setup).toHaveLength(1)
    expect(completeCoordinatorWake(setup[0]!, "reactor-setup")).toBe(true)

    const runtime = readTaskRuntime(execution, graph)
    const dispatch = issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    const action = {
      action: "dispatch_worker",
      task_id: "t-001",
      dispatch_key: dispatch,
      subagent_type: "worker",
      prompt: "first prompt",
      description: "first description",
      workdir: ".",
    }
    writeTaskRuntime(execution, runtime, undefined, { dispatch_actions: [action] })
    const issued = claimCoordinatorWakes(directory.path, "reactor-issued")
    expect(issued).toHaveLength(1)
    expect(issued[0]!.reason).toBe("runtime_mutation")
    expect(completeCoordinatorWake(issued[0]!, "reactor-issued")).toBe(true)

    writeTaskRuntime(execution, runtime, undefined, {
      dispatch_actions: [{ ...action, prompt: "updated prompt", description: "updated description" }],
    })
    expect(listCoordinatorDispatchActions(execution)).toEqual([
      expect.objectContaining({ prompt: "updated prompt", description: "updated description" }),
    ])
    expect(claimCoordinatorWakes(directory.path, "reactor-replay")).toHaveLength(0)

    expect(claimCoordinatorDispatch(directory.path, dispatch, "worker", "wake-job").ok).toBe(true)
    const ownership = registerCoordinatorJob({
      execution,
      id: "wake-job",
      dispatch_key: dispatch,
      task_id: "t-001",
      role: "worker",
    })
    expect(finishCoordinatorJob(execution, "wake-job", "completed", "done", ownership.owner_epoch)).toBe(true)
    const completed = claimCoordinatorWakes(directory.path, "reactor-completed")
    expect(completed).toHaveLength(1)
    expect(completed[0]!.reason).toBe("job_completed")
  })

  test("does not reopen a wake for an idempotent outbox replay", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "durable-outbox-wake",
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "t-001", type: "lesson", title: "Outbox once", outputs: [] }] }
    writeTaskGraph(execution, graph)
    const setup = claimCoordinatorWakes(directory.path, "outbox-setup")
    expect(setup).toHaveLength(1)
    expect(completeCoordinatorWake(setup[0]!, "outbox-setup")).toBe(true)

    const runtime = readTaskRuntime(execution, graph)
    const item = { kind: "cancel_job" as const, job_id: "missing-job" }
    writeTaskRuntime(execution, runtime, undefined, { outbox: [item] })
    const inserted = claimCoordinatorWakes(directory.path, "outbox-inserted")
    expect(inserted).toHaveLength(1)
    const cancelled: string[] = []
    await Effect.runPromise(
      drainCoordinatorOutbox(execution, {
        cancel: (id) =>
          Effect.sync(() => {
            cancelled.push(id)
            return undefined
          }),
      }),
    )
    expect(cancelled).toEqual(["missing-job"])
    expect(completeCoordinatorWake(inserted[0]!, "outbox-inserted")).toBe(false)
    const completed = claimCoordinatorWakes(directory.path, "outbox-completed")
    expect(completed).toHaveLength(1)
    expect(completed[0]!.reason).toBe("outbox_completed")
    expect(completeCoordinatorWake(completed[0]!, "outbox-completed")).toBe(true)

    writeTaskRuntime(execution, runtime, undefined, { outbox: [item] })
    expect(claimCoordinatorWakes(directory.path, "outbox-replay")).toHaveLength(0)
  })
})

test("outputs is a required publish contract: missing rejected, empty allowed, unsafe paths rejected", () => {
  const task = (outputs?: unknown) =>
    ({ id: "t-001", type: "lesson", title: "T", ...(outputs !== undefined ? { outputs } : {}) }) as never
  // 缺声明 → 拒绝发布（不能靠 architect 自觉，它有多次漏写前科）
  expect(validateTaskGraph({ tasks: [task()] })).toEqual([
    "任务 t-001: 缺少 outputs（必填；不产出项目文件请显式写 []）",
  ])
  // 空数组是合法声明：明确表示"不产出项目文件"
  expect(validateTaskGraph({ tasks: [task([])] })).toEqual([])
  // 正常路径与目录前缀都合法
  expect(validateTaskGraph({ tasks: [task(["pkg/mod.py", "reports/"])] })).toEqual([])
  // 逃逸／绝对路径／指向 .stodex 一律拒绝
  expect(validateTaskGraph({ tasks: [task(["../outside.py"])] })).toEqual([
    "任务 t-001: 非法 outputs 路径「../outside.py」——不能包含 .. （禁止逃出项目根）",
  ])
  expect(validateTaskGraph({ tasks: [task(["/etc/passwd"])] })).toEqual([
    "任务 t-001: 非法 outputs 路径「/etc/passwd」——必须是相对项目根的路径，不能是绝对路径",
  ])
  expect(validateTaskGraph({ tasks: [task([".stodex/executions/x"])] })).toEqual([
    "任务 t-001: 非法 outputs 路径「.stodex/executions/x」——不能指向 .stodex（那是执行实例的内部目录）",
  ])
})

test("prompt paths agree with the execution project root and participate in the task specification hash", () => {
  const base = { id: "t-001", type: "code", title: "Styles", outputs: ["src/assets/styles.css"] }
  expect(
    validateTaskGraphForPublish({ tasks: [{ ...base, prompt: "直接操作 D:\\ts1\\movie-rec。" }] }, "D:\\ts1"),
  ).toEqual([expect.stringContaining("与 execution 项目根")])
  expect(
    validateTaskGraphForPublish(
      { tasks: [{ ...base, prompt: "创建 D:\\ts1\\movie-rec\\src\\assets\\styles.css" }] },
      "D:\\ts1",
    ),
  ).toEqual([expect.stringContaining("与 outputs")])
  expect(
    validateTaskGraphForPublish({ tasks: [{ ...base, prompt: "项目根目录为 /srv/movie-rec" }] }, "/srv/app"),
  ).toEqual([expect.stringContaining("与 execution 项目根")])
  expect(
    validateTaskGraphForPublish(
      { tasks: [{ ...base, prompt: "创建 /srv/movie-rec/src/assets/styles.css" }] },
      "/srv/app",
    ),
  ).toEqual([expect.stringContaining("与 outputs")])
  expect(
    validateTaskGraphForPublish(
      { tasks: [{ ...base, prompt: "直接操作 D:\\ts1，创建 D:\\ts1\\src\\assets\\styles.css" }] },
      "D:\\ts1",
    ),
  ).toEqual([])
  expect(taskSpecHash({ ...base, prompt: "创建 styles.css" })).not.toBe(
    taskSpecHash({ ...base, prompt: "创建 styles/main.css" }),
  )
})

test("strict publication binds outputs and executable verifiers to a structured workdir", () => {
  const legacy = {
    id: "t-001",
    type: "code",
    title: "Engine",
    verification_mode: "executable_check" as const,
    description: "cd D:\\ts2\\pygame-engine && pytest",
    outputs: ["engine/ecs/archetype.py"],
  }
  expect(validateTaskGraph({ tasks: [legacy] }, "D:\\ts2")).toEqual([])
  expect(validateTaskGraphForPublish({ tasks: [legacy] }, "D:\\ts2")).toEqual([
    expect.stringContaining("executable_check 必须声明非空 constraints.verifiers"),
    expect.stringContaining("请用 constraints.workdir"),
  ])

  const corrected = {
    ...legacy,
    description: "实现 ECS archetype",
    constraints: { workdir: "pygame-engine", verifiers: ["pytest"] },
    outputs: ["pygame-engine/engine/ecs/archetype.py"],
  }
  expect(validateTaskGraphForPublish({ tasks: [corrected] }, "D:\\ts2")).toEqual([])
  expect(
    validateTaskGraphForPublish(
      { tasks: [{ ...corrected, outputs: ["pygame-engine-copy/engine/ecs/archetype.py"] }] },
      "D:\\ts2",
    ),
  ).toEqual([expect.stringContaining("不在 workdir")])
  expect(
    validateTaskGraphForPublish(
      { tasks: [{ ...corrected, constraints: { ...corrected.constraints, workdir: "../pygame-engine" } }] },
      "D:\\ts2",
    ),
  ).toEqual([expect.stringContaining("不能包含 ..")])
  const malformed = {
    ...corrected,
    constraints: { ...corrected.constraints, workdir: 1 as unknown as string },
  }
  expect(validateTaskGraph({ tasks: [malformed] }, "D:\\ts2")).toEqual([expect.stringContaining("必须是非空字符串")])
  expect(validateTaskGraphForPublish({ tasks: [malformed] }, "D:\\ts2")).toEqual([
    expect.stringContaining("必须是非空字符串"),
  ])
  expect(taskSpecHash(corrected)).not.toBe(
    taskSpecHash({ ...corrected, constraints: { ...corrected.constraints, workdir: "pygame-engine-v2" } }),
  )
})

test("dispatch and session scope keep the issued workdir/spec snapshot", async () => {
  await using directory = await tmpdir()
  const execution = createCoordinatorExecution({
    project_directory: directory.path,
    session_id: "workdir-snapshot",
    mode: "ensure",
  })
  const task = {
    id: "t-001",
    type: "code",
    title: "Engine",
    outputs: ["pygame-engine/src/mod.ts"],
    constraints: { workdir: "pygame-engine", verifiers: ["bun test"] },
  }
  const graph: TaskGraph = { tasks: [task] }
  writeTaskGraph(execution, graph)
  const runtime = readTaskRuntime(execution, graph)
  const dispatch = issueTaskDispatch(execution.id, task.id, runtime.tasks[task.id]!, "worker")
  writeTaskRuntime(execution, runtime, undefined, {
    dispatch_actions: [
      {
        action: "dispatch_worker",
        task_id: task.id,
        dispatch_key: dispatch,
        subagent_type: "worker",
        prompt: "produce",
        description: "produce engine",
        workdir: "pygame-engine",
        spec_hash: taskSpecHash(task),
      },
    ],
  })
  writeTaskGraph(execution, {
    tasks: [{ ...task, constraints: { ...task.constraints, workdir: "pygame-engine-next" } }],
  })
  const claimed = claimCoordinatorDispatch(directory.path, dispatch, "worker", "snapshot-job")
  expect(claimed).toMatchObject({
    ok: true,
    dispatch_key: dispatch,
    workdir: "pygame-engine",
    spec_hash: taskSpecHash(task),
  })
  setCoordinatorSessionScope({
    execution,
    session_id: "snapshot-job",
    role: "worker",
    task_id: task.id,
    dispatch_key: dispatch,
    workdir: claimed.ok ? claimed.workdir : ".",
    ...(claimed.ok && claimed.spec_hash ? { spec_hash: claimed.spec_hash } : {}),
  })
  expect(coordinatorSessionScope(directory.path, "snapshot-job")).toMatchObject({
    dispatch_key: dispatch,
    workdir: "pygame-engine",
    spec_hash: taskSpecHash(task),
  })
})
