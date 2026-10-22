import { describe, expect, test } from "bun:test"
import {
  cancelCoordinatorExecution,
  cancelCoordinatorTask,
  enqueueCoordinatorMainNotification,
  claimCoordinatorDispatch,
  commitTaskArtifact,
  confirmCoordinatorDispatch,
  createCoordinatorExecution,
  finalizeCoordinatorControl,
  finishCoordinatorJob,
  getCoordinatorExecution,
  issueTaskDispatch,
  listCoordinatorDispatchActions,
  listCoordinatorOutbox,
  observeTaskDispatch,
  pauseCoordinatorExecution,
  publishTaskGraph,
  readTaskGraphSnapshot,
  readTaskRuntime,
  registerCoordinatorJob,
  resumeCoordinatorExecution,
  retryCoordinatorTask,
  setTaskCompleted,
  writeTaskGraph,
  writeTaskRuntime,
  type TaskGraph,
} from "../../src/tool/coordinator-state"
import { getModeGate } from "../../src/tool/domain-profile"
import { tmpdir } from "../fixture/fixture"
import { Effect } from "effect"
import { Database } from "bun:sqlite"
import path from "path"

function rawDatabase(projectDir: string) {
  return new Database(path.join(projectDir, ".stodex", "local", "coordinator.sqlite"))
}

test("published descriptions replace old requirements and omission does not retain a stale launch goal", async () => {
  await using directory = await tmpdir()
  const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: "description-revisions", mode: "ensure", description: "5 题全黄" })
  const graph: TaskGraph = { description: "2 黄 + 3 绿", tasks: [{ id: "task", title: "Create problems", type: "text", outputs: [] }] }
  publishTaskGraph(execution, graph, 0)
  expect(getCoordinatorExecution(directory.path, execution.id)?.description).toBe("2 黄 + 3 绿")
  publishTaskGraph(execution, { tasks: graph.tasks }, 1)
  expect(getCoordinatorExecution(directory.path, execution.id)?.description).toBeUndefined()
  expect(execution.description).toBeUndefined()
})

function graphOf(ids: string[]): TaskGraph {
  return { tasks: ids.map((id) => ({ id, type: "lesson", title: `Task ${id}`, outputs: [] })) }
}

describe("coordinator execution control", () => {
  test("executable_check evidence signals accept real verification narratives", () => {
    const gate = getModeGate("executable_check")
    const hit = (text: string) => gate.evidenceSignals.some((re) => re.test(text))
    // 真实事故样本：真验证却因措辞踩不中旧信号词被无限打回
    expect(hit("编译 solution.cpp（g++ -O2），逐文件重跑每个 .in 并与 .ans 逐字节比对，15/15 全部通过")).toBe(true)
    expect(hit("独立 Python 解交叉校验一致，12/12 OK")).toBe(true)
    expect(hit("用参考程序给出运行输出并对拍")).toBe(true)
    // 只写结论不算证据
    expect(hit("已完成，答案正确。")).toBe(false)
  })

  test("pause with no in-flight work lands directly in paused and bumps the control epoch", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-pause-empty",
      mode: "ensure",
    })
    expect(execution.control_epoch).toBe(1)

    const paused = pauseCoordinatorExecution(execution)
    expect(paused.ok).toBe(true)
    expect(paused.status).toBe("paused")
    expect(paused.control_epoch).toBe(2)
    expect(getCoordinatorExecution(directory.path, execution.id)?.status).toBe("paused")

    const again = pauseCoordinatorExecution(execution)
    expect(again.ok).toBe(true)
    expect(again.status).toBe("paused")
    expect(again.control_epoch).toBe(2)
  })

  test("pause revokes issued dispatches so stale claims fail, and resume re-arms scheduling", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-pause-revoke",
      mode: "ensure",
    })
    const graph = graphOf(["t-001"])
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const dispatch = issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, runtime)

    const paused = pauseCoordinatorExecution(execution)
    expect(paused.ok).toBe(true)
    expect(paused.status).toBe("paused")
    expect(paused.revoked_dispatches).toBeGreaterThanOrEqual(1)
    expect(readTaskRuntime(execution, graph).tasks["t-001"]?.state.kind).toBe("waiting")

    const stale = claimCoordinatorDispatch(directory.path, dispatch, "worker", "stale-job")
    expect(stale.ok).toBe(false)

    const resumed = resumeCoordinatorExecution(execution)
    expect(resumed.ok).toBe(true)
    expect(resumed.status).toBe("active")
    expect(resumed.control_epoch).toBe(3)
    expect(getCoordinatorExecution(directory.path, execution.id)?.status).toBe("active")
  })

  test("engine-level notifications reach the durable main outbox with idempotency", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-engine-notify",
      mode: "ensure",
    })
    enqueueCoordinatorMainNotification(execution, {
      notification_id: `${execution.id}:tick_error:abc`,
      status: "failed",
      text: "调度引擎连续 3 次 tick 失败",
    })
    enqueueCoordinatorMainNotification(execution, {
      notification_id: `${execution.id}:tick_error:abc`,
      status: "failed",
      text: "调度引擎连续 3 次 tick 失败",
    })
    const notifications = listCoordinatorOutbox(execution).filter((item) => item.kind === "notify_main")
    expect(notifications).toHaveLength(1)
    expect(JSON.stringify(notifications[0]!.payload)).toContain("tick 失败")
  })

  test("start_paused executions are a hard confirm gate: publish never runs, resume starts", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-confirm-gate",
      mode: "ensure",
      start_paused: true,
    })
    expect(execution.status).toBe("paused")
    expect(getCoordinatorExecution(directory.path, execution.id)?.status).toBe("paused")

    // paused 下规划与发布全部合法，但不会触发执行（Reactor 对 paused 只做维护）
    const published = publishTaskGraph(execution, graphOf(["t-001"]), 0, "user")
    expect(published.revision).toBe(1)
    expect(listCoordinatorDispatchActions(execution)).toHaveLength(0)
    expect(getCoordinatorExecution(directory.path, execution.id)?.status).toBe("paused")
    const notifications = listCoordinatorOutbox(execution).filter((item) => item.kind === "notify_main")
    expect(notifications).toHaveLength(1)
    expect(notifications[0]?.payload).toMatchObject({
      status: "running",
      interaction: { kind: "blueprint", event: "published" },
    })
    expect(JSON.stringify(notifications[0]?.payload)).toContain("执行状态：paused")

    // 用户确认 → resume 才启动
    const resumed = resumeCoordinatorExecution(execution)
    expect(resumed.ok).toBe(true)
    expect(resumed.status).toBe("active")
  })

  test("blueprint publications notify the owning main session once per changed explicit revision", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "blueprint-host",
      mode: "ensure",
      label: "blueprint-test",
      start_paused: true,
    })
    const graph: TaskGraph = {
      phases: [{ id: 1, name: "Planning" }, { id: 2, name: "Implementation" }],
      tasks: graphOf(["plan", "build"]).tasks.map((task, index) => ({ ...task, phase: index + 1 })),
    }
    expect(publishTaskGraph(execution, graph, 0, "user").revision).toBe(1)
    const first = listCoordinatorOutbox(execution).filter((item) => item.kind === "notify_main")
    expect(first).toHaveLength(1)
    expect(first[0]?.payload).toMatchObject({
      notification_id: `${execution.id}:blueprint:published:1`,
      session_id: "blueprint-host",
      status: "running",
      interaction: {
        kind: "blueprint", event: "published", requestID: `${execution.id}:graph:1`,
        sourceSessionID: "blueprint-host", executionID: execution.id,
      },
    })
    expect(JSON.stringify(first[0]?.payload)).toContain("Planning")
    expect(JSON.stringify(first[0]?.payload)).toContain("Implementation")
    expect(JSON.stringify(first[0]?.payload)).toContain("Task build")
    expect(publishTaskGraph(execution, graph, 1, "user").revision).toBe(1)
    expect(listCoordinatorOutbox(execution).filter((item) => item.kind === "notify_main")).toEqual(first)
    const normalized = { ...graph, architect_dispatch_total: 1 }
    expect(publishTaskGraph(execution, normalized, 1, "system").revision).toBe(2)
    expect(listCoordinatorOutbox(execution).filter((item) => item.kind === "notify_main")).toEqual(first)
    const revised = { ...normalized, tasks: normalized.tasks.map((task) => ({ ...task, title: `${task.title} revised` })) }
    expect(publishTaskGraph(execution, revised, 2, "user").revision).toBe(3)
    const notifications = listCoordinatorOutbox(execution).filter((item) => item.kind === "notify_main")
    expect(notifications).toHaveLength(2)
    expect(notifications[1]?.payload).toMatchObject({ notification_id: `${execution.id}:blueprint:published:3` })
    expect(listCoordinatorDispatchActions(execution)).toHaveLength(0)
    expect(getCoordinatorExecution(directory.path, execution.id)?.status).toBe("paused")
  })

  test("blueprint graph and notification publication commit atomically", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "blueprint-atomic",
      mode: "ensure",
      start_paused: true,
    })
    using database = rawDatabase(directory.path)
    database.exec("CREATE TRIGGER reject_blueprint_notification BEFORE INSERT ON coordinator_outbox WHEN NEW.kind = 'notify_main' BEGIN SELECT RAISE(ABORT, 'notification storage failed'); END")
    expect(() => publishTaskGraph(execution, graphOf(["t-001"]), 0, "user")).toThrow("notification storage failed")
    expect(readTaskGraphSnapshot(execution)).toBeNull()
    expect(getCoordinatorExecution(directory.path, execution.id)?.graph_revision).toBe(0)
    expect(listCoordinatorOutbox(execution)).toHaveLength(0)
    database.exec("DROP TRIGGER reject_blueprint_notification")
    expect(publishTaskGraph(execution, graphOf(["t-001"]), 0, "user").revision).toBe(1)
    expect(listCoordinatorOutbox(execution).filter((item) => item.kind === "notify_main")).toHaveLength(1)
  })

  test("resume requires a newer graph revision unless unchanged execution is explicitly justified", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-resume-revision",
      mode: "ensure",
      start_paused: true,
    })
    expect(publishTaskGraph(execution, graphOf(["t-001"]), 0, "user").revision).toBe(1)
    expect(resumeCoordinatorExecution(execution).ok).toBe(true)
    expect(getCoordinatorExecution(directory.path, execution.id)?.last_resumed_revision).toBe(1)

    expect(pauseCoordinatorExecution(execution).status).toBe("paused")
    const unchanged = resumeCoordinatorExecution(execution)
    expect(unchanged.ok).toBe(false)
    expect(unchanged.reason).toContain("未发布新的任务图")
    expect(resumeCoordinatorExecution(execution, { allow_unchanged: true }).reason).toContain("必须填写非空 reason")

    const justified = resumeCoordinatorExecution(execution, {
      allow_unchanged: true,
      reason: "用户确认只暂停检查，不修改任务图",
    })
    expect(justified.ok).toBe(true)
    expect(justified.resumed_revision).toBe(1)

    expect(pauseCoordinatorExecution(execution).status).toBe("paused")
    expect(publishTaskGraph(execution, graphOf(["t-001", "t-002"]), 1, "user").revision).toBe(2)
    const revised = resumeCoordinatorExecution(execution)
    expect(revised.ok).toBe(true)
    expect(revised.resumed_revision).toBe(2)
    expect(getCoordinatorExecution(directory.path, execution.id)?.last_resumed_revision).toBe(2)
  })

  test("pause takes effect immediately: kills in-flight work, keeps committed artifacts", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-pause-inflight",
      mode: "ensure",
    })
    const graph = graphOf(["t-001", "t-002"])
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const running = issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    // t-002 产物已提交、只欠审查：暂停必须保留它的交付物
    const committed = runtime.tasks["t-002"]!
    issueTaskDispatch(execution.id, "t-002", committed, "worker")
    observeTaskDispatch(committed, "done-job", Date.now())
    commitTaskArtifact(committed, "done-job")
    writeTaskRuntime(execution, runtime)
    expect(claimCoordinatorDispatch(directory.path, running, "worker", "live-job").ok).toBe(true)
    const ownership = registerCoordinatorJob({
      execution,
      id: "live-job",
      dispatch_key: running,
      task_id: "t-001",
      role: "worker",
    })

    const pausing = pauseCoordinatorExecution(execution)
    expect(pausing.ok).toBe(true)
    expect(pausing.status).toBe("pausing")
    expect(pausing.inflight_jobs).toBe(1)
    const earlyResume = resumeCoordinatorExecution(execution)
    expect(earlyResume.ok).toBe(false)
    expect(earlyResume.status).toBe("pausing")
    // 立即生效：在途 job 收到终止请求、任务落稳定态（未提交→waiting 不计返工；已提交→review_ready 产物保留）
    expect(listCoordinatorOutbox(execution).some((item) => item.kind === "cancel_job")).toBe(true)
    const parked = readTaskRuntime(execution, graph)
    expect(parked.tasks["t-001"]?.state.kind).toBe("waiting")
    expect(parked.tasks["t-001"]?.retry_count).toBe(0)
    expect(parked.tasks["t-002"]?.state.kind).toBe("review_ready")
    expect(claimCoordinatorDispatch(directory.path, running, "worker", "late-job").ok).toBe(false)

    // job 终止确认后收敛 paused
    expect(finishCoordinatorJob(execution, "live-job", "cancelled", "terminated", ownership.owner_epoch)).toBe(true)
    const paused = pauseCoordinatorExecution(execution)
    expect(paused.ok).toBe(true)
    expect(paused.status).toBe("paused")
    expect(paused.inflight_jobs).toBe(0)
  })

  test("fences dispatch claims by execution status and by control epoch", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-claim-fence",
      mode: "ensure",
    })
    const graph = graphOf(["t-001"])
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const dispatch = issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, runtime)

    // 状态栅栏：绕过 pause 的撤销逻辑直接把状态改成 pausing，claim 也必须在事务内被拒
    const database = rawDatabase(directory.path)
    database.query("UPDATE coordinator_execution SET status = 'pausing' WHERE id = ?").run(execution.id)
    database.close()
    const fenced = claimCoordinatorDispatch(directory.path, dispatch, "worker", "fenced-job")
    expect(fenced.ok).toBe(false)
    if (!fenced.ok) expect(fenced.reason).toContain("fenced")

    // epoch 栅栏：状态恢复 active 但 epoch 已推进（模拟 pause→resume 之后残留的旧凭据）
    const database2 = rawDatabase(directory.path)
    database2
      .query("UPDATE coordinator_execution SET status = 'active', control_epoch = control_epoch + 1 WHERE id = ?")
      .run(execution.id)
    database2.close()
    const stale = claimCoordinatorDispatch(directory.path, dispatch, "worker", "stale-epoch-job")
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.reason).toContain("epoch")
  })

  test("register and confirm are fenced once the execution is tearing down", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-register-fence",
      mode: "ensure",
    })
    const graph = graphOf(["t-001"])
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const dispatch = issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, runtime)
    expect(claimCoordinatorDispatch(directory.path, dispatch, "worker", "teardown-job").ok).toBe(true)

    const database = rawDatabase(directory.path)
    database.query("UPDATE coordinator_execution SET status = 'cancelling' WHERE id = ?").run(execution.id)
    database.close()

    expect(() =>
      registerCoordinatorJob({
        execution,
        id: "teardown-job",
        dispatch_key: dispatch,
        task_id: "t-001",
        role: "worker",
      }),
    ).toThrow("cancelling")
    expect(confirmCoordinatorDispatch(directory.path, dispatch, "teardown-job")).toBe(false)
  })

  test("pause hides durable dispatch actions from the dispatcher list", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-action-fence",
      mode: "ensure",
    })
    const graph = graphOf(["t-001"])
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const dispatch = issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, runtime, undefined, {
      dispatch_actions: [
        {
          action: "dispatch_worker",
          task_id: "t-001",
          dispatch_key: dispatch,
          subagent_type: "worker",
          prompt: "produce",
          description: "produce t-001",
          workdir: ".",
        },
      ],
    })
    expect(listCoordinatorDispatchActions(execution)).toHaveLength(1)

    pauseCoordinatorExecution(execution)
    expect(listCoordinatorDispatchActions(execution)).toHaveLength(0)
  })

  test("finalize converges pausing→paused and cancelling→cancelled with durable main notifications", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-finalize",
      mode: "ensure",
    })
    const graph = graphOf(["t-001"])
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const dispatch = issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, runtime)
    expect(claimCoordinatorDispatch(directory.path, dispatch, "worker", "finalize-job").ok).toBe(true)
    const ownership = registerCoordinatorJob({
      execution,
      id: "finalize-job",
      dispatch_key: dispatch,
      task_id: "t-001",
      role: "worker",
    })

    expect(pauseCoordinatorExecution(execution).status).toBe("pausing")
    expect(finalizeCoordinatorControl(execution).transitioned).toBe(false)

    // 暂停已即时停放任务并请求终止 job；job 终止确认后 finalize 收敛
    finishCoordinatorJob(execution, "finalize-job", "cancelled", "terminated", ownership.owner_epoch)

    const finalized = finalizeCoordinatorControl(execution)
    expect(finalized.transitioned).toBe(true)
    expect(finalized.status).toBe("paused")
    const notifications = listCoordinatorOutbox(execution).filter((item) => item.kind === "notify_main")
    expect(notifications.length).toBe(1)
    expect(JSON.stringify(notifications[0]!.payload)).toContain('"paused"')

    // paused → cancel_execution（无 job）→ 直接 cancelled，无需 finalize
    const cancelled = cancelCoordinatorExecution(execution)
    expect(cancelled.status).toBe("cancelled")
  })

  test("cancel_task is terminal, spares completed tasks, and unblocks blueprint deletion", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-cancel-task",
      mode: "ensure",
    })
    const graph: TaskGraph = {
      tasks: [
        { id: "t-001", type: "lesson", title: "Node", outputs: [] },
        { id: "t-002", type: "lesson", title: "Dependent", outputs: [], dependencies: ["t-001"] },
      ],
    }
    writeTaskGraph(execution, graph)
    readTaskRuntime(execution, graph)

    const cancelled = cancelCoordinatorTask(execution, "t-001", "需求变了")
    expect(cancelled.ok).toBe(true)
    expect(cancelled.state).toBe("cancelled")
    const runtime = readTaskRuntime(execution, graph)
    expect(runtime.tasks["t-001"]?.state.kind).toBe("cancelled")

    // 终态：不能重试，重复取消幂等
    expect(retryCoordinatorTask(execution, "t-001").ok).toBe(false)
    expect(cancelCoordinatorTask(execution, "t-001").ok).toBe(true)

    // 蓝图可以删除 cancelled 节点（非 waiting 任务原本会被 runtimeGraphConflicts 拒绝）
    const snapshot = publishTaskGraph(
      execution,
      { tasks: [{ id: "t-002", type: "lesson", title: "Dependent", outputs: [] }] },
      execution.graph_revision,
    )
    expect(snapshot.revision).toBeGreaterThan(0)

    // completed 任务不可取消
    const completedGraph: TaskGraph = { tasks: [{ id: "t-002", type: "lesson", title: "Dependent", outputs: [] }] }
    const after = readTaskRuntime(execution, completedGraph)
    const task = after.tasks["t-002"]!
    issueTaskDispatch(execution.id, "t-002", task, "worker")
    observeTaskDispatch(task, "done-job", Date.now())
    commitTaskArtifact(task, "done-job")
    issueTaskDispatch(execution.id, "t-002", task, "reviewer")
    observeTaskDispatch(task, "review-job", Date.now())
    setTaskCompleted(task)
    writeTaskRuntime(execution, after)
    const refused = cancelCoordinatorTask(execution, "t-002")
    expect(refused.ok).toBe(false)
    expect(refused.reason).toContain("不能直接取消")
  })

  test.each(["cancel", "retry"] as const)("a delayed %s of a replaced Agent leaves the new dispatch untouched", async (action) => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: `stale-${action}`, mode: "ensure" })
    const graph = graphOf(["task"])
    writeTaskGraph(execution, graph)
    const register = (id: string) => {
      const runtime = readTaskRuntime(execution, graph)
      const dispatch = issueTaskDispatch(execution.id, "task", runtime.tasks.task!, "worker")
      writeTaskRuntime(execution, runtime)
      expect(claimCoordinatorDispatch(directory.path, dispatch, "worker", id).ok).toBe(true)
      return registerCoordinatorJob({ execution, id, dispatch_key: dispatch, task_id: "task", role: "worker" })
    }
    const old = register("old-agent")
    finishCoordinatorJob(execution, "old-agent", "cancelled", "replaced", old.owner_epoch)
    expect(cancelCoordinatorTask(execution, "task", undefined, "old-agent").ok).toBe(false)
    expect(retryCoordinatorTask(execution, "task", undefined, "old-agent").ok).toBe(false)
    expect(retryCoordinatorTask(execution, "task").ok).toBe(true)
    register("new-agent")
    const before = readTaskRuntime(execution, graph)
    const outbox = listCoordinatorOutbox(execution)
    const control = action === "cancel" ? cancelCoordinatorTask : retryCoordinatorTask
    expect(control(execution, "task", undefined, "old-agent")).toMatchObject({ ok: false, killed: 0 })
    expect(readTaskRuntime(execution, graph)).toEqual(before)
    expect(listCoordinatorOutbox(execution)).toEqual(outbox)
    expect(control(execution, "task", undefined, "new-agent")).toMatchObject({ ok: true, killed: 1 })
  })

  test("retry_task requeues with rework accounting and protects review-pending artifacts", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-retry-task",
      mode: "ensure",
    })
    const graph = graphOf(["t-001"])
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const dispatch = issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, runtime)
    expect(claimCoordinatorDispatch(directory.path, dispatch, "worker", "retry-job").ok).toBe(true)
    const ownership = registerCoordinatorJob({
      execution,
      id: "retry-job",
      dispatch_key: dispatch,
      task_id: "t-001",
      role: "worker",
    })

    const retried = retryCoordinatorTask(execution, "t-001")
    expect(retried.ok).toBe(true)
    expect(retried.state).toBe("waiting")
    expect(retried.killed).toBe(1)
    expect(listCoordinatorOutbox(execution).some((item) => item.kind === "cancel_job")).toBe(true)
    const after = readTaskRuntime(execution, graph)
    expect(after.tasks["t-001"]?.state.kind).toBe("waiting")
    expect(after.tasks["t-001"]?.retry_count).toBe(1)
    finishCoordinatorJob(execution, "retry-job", "cancelled", "terminated", ownership.owner_epoch)

    // 产物已提交、只欠审查且无在途 job → 拒绝重试（保护交付物）
    const settled = readTaskRuntime(execution, graph)
    const worker = settled.tasks["t-001"]!
    issueTaskDispatch(execution.id, "t-001", worker, "worker")
    observeTaskDispatch(worker, "second-job", Date.now())
    commitTaskArtifact(worker, "second-job")
    writeTaskRuntime(execution, settled)
    const refused = retryCoordinatorTask(execution, "t-001")
    expect(refused.ok).toBe(false)
    expect(refused.reason).toContain("pending_review")
  })

  test("user graph publishes are fenced by execution status and in-flight/completed specs", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-graph-guard",
      mode: "ensure",
    })
    const baseTasks = () => [
      { id: "t-001", type: "lesson", title: "Producer", outputs: [] },
      { id: "t-002", type: "lesson", title: "Editable", outputs: [] },
    ]
    writeTaskGraph(execution, { tasks: baseTasks() })
    const runtime = readTaskRuntime(execution, { tasks: baseTasks() })
    issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, runtime)

    // 在途任务（worker_issued）的规格变更 → 拒绝
    const inflightEdit = {
      tasks: [{ id: "t-001", type: "lesson", title: "Producer CHANGED", outputs: [] }, baseTasks()[1]!],
    }
    expect(() => publishTaskGraph(execution, inflightEdit, execution.graph_revision, "user")).toThrow("在途")

    // waiting 任务的规格变更 → 允许
    const waitingEdit = {
      tasks: [baseTasks()[0]!, { id: "t-002", type: "lesson", title: "Editable v2", outputs: [] }],
    }
    const second = publishTaskGraph(execution, waitingEdit, execution.graph_revision, "user")
    expect(second.revision).toBe(2)

    // system 通道（tick 的规范化回写）不受在途守卫限制
    expect(() => publishTaskGraph(execution, inflightEdit, execution.graph_revision)).not.toThrow()

    // pausing 中禁止发布，必须等 paused
    const database = rawDatabase(directory.path)
    database.query("UPDATE coordinator_execution SET status = 'pausing' WHERE id = ?").run(execution.id)
    database.close()
    expect(() =>
      publishTaskGraph(execution, { tasks: baseTasks() }, execution.graph_revision, "user"),
    ).toThrow("paused")
    const database2 = rawDatabase(directory.path)
    database2.query("UPDATE coordinator_execution SET status = 'active' WHERE id = ?").run(execution.id)
    database2.close()

    // paused 状态允许发布（去焊后的重规划窗口）
    expect(pauseCoordinatorExecution(execution).status).toBe("paused")
    const pausedEdit = {
      tasks: [{ id: "t-001", type: "lesson", title: "Producer replanned", outputs: [] }, waitingEdit.tasks[1]!],
    }
    const third = publishTaskGraph(execution, pausedEdit, execution.graph_revision, "user")
    expect(third.revision).toBeGreaterThan(second.revision)

    // completed 任务禁止改写规格
    const settled = readTaskRuntime(execution, third.graph)
    const done = settled.tasks["t-002"]!
    issueTaskDispatch(execution.id, "t-002", done, "worker")
    observeTaskDispatch(done, "d-job", Date.now())
    commitTaskArtifact(done, "d-job")
    issueTaskDispatch(execution.id, "t-002", done, "reviewer")
    observeTaskDispatch(done, "r-job", Date.now())
    setTaskCompleted(done)
    writeTaskRuntime(execution, settled)
    const completedEdit = {
      tasks: [pausedEdit.tasks[0]!, { id: "t-002", type: "lesson", title: "Editable rewritten", outputs: [] }],
    }
    expect(() => publishTaskGraph(execution, completedEdit, execution.graph_revision, "user")).toThrow("已完成")
  })

  test("rejects publishing a graph with dangling dependencies", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-dangling-dep",
      mode: "ensure",
    })
    const graph: TaskGraph = {
      tasks: [{ id: "t-config", type: "item", title: "Config", outputs: [], dependencies: ["t-utils"] }],
    }
    expect(() => publishTaskGraph(execution, graph, 0, "user")).toThrow("依赖不存在的任务: t-utils")
  })

  test("rejects publishing a graph with an unknown verification_mode", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-mode-gate",
      mode: "ensure",
    })
    const poisoned = {
      tasks: [{ id: "t-001", type: "item", title: "Bad mode", outputs: [], verification_mode: "manual_review" }],
    } as unknown as TaskGraph
    expect(() => publishTaskGraph(execution, poisoned, 0, "user")).toThrow("不在五枚举内")
    expect(() => publishTaskGraph(execution, poisoned, 0)).toThrow("不在五枚举内")
  })

  test("dependency changes demote review_ready tasks to waiting; criteria changes keep the artifact", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-dep-demote",
      mode: "ensure",
    })
    const spec = (criteria: string, deps: string[] = []) => ({
      id: "t-001",
      type: "lesson",
      title: "Deliverable",
      outputs: [],
      acceptance_criteria: [criteria],
      ...(deps.length ? { dependencies: deps } : {}),
    })
    writeTaskGraph(execution, { tasks: [spec("v1")] })
    const runtime = readTaskRuntime(execution, { tasks: [spec("v1")] })
    const task = runtime.tasks["t-001"]!
    issueTaskDispatch(execution.id, "t-001", task, "worker")
    observeTaskDispatch(task, "prod-job", Date.now())
    commitTaskArtifact(task, "prod-job")
    writeTaskRuntime(execution, runtime)
    expect(readTaskRuntime(execution, { tasks: [spec("v1")] }).tasks["t-001"]?.state.kind).toBe("review_ready")

    // 只改验收标准：保留 review_ready（旧产物按新规格复审）
    const revised = publishTaskGraph(execution, { tasks: [spec("v2")] }, execution.graph_revision, "user")
    expect(readTaskRuntime(execution, revised.graph).tasks["t-001"]?.state.kind).toBe("review_ready")

    // 改依赖：退回 waiting 重产（旧产物没读过新上游）
    const withDep = publishTaskGraph(
      execution,
      { tasks: [{ id: "t-000", type: "lesson", title: "New upstream", outputs: [] }, spec("v2", ["t-000"])] },
      execution.graph_revision,
      "user",
    )
    expect(readTaskRuntime(execution, withDep.graph).tasks["t-001"]?.state.kind).toBe("waiting")
  })

  test("workdir changes demote review_ready tasks to waiting", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-workdir-demote",
      mode: "ensure",
    })
    const task = {
      id: "t-001",
      type: "lesson",
      title: "Deliverable",
      outputs: ["first/result.md"],
      constraints: { workdir: "first" },
    }
    const graph = { tasks: [task] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    issueTaskDispatch(execution.id, task.id, runtime.tasks[task.id]!, "worker")
    observeTaskDispatch(runtime.tasks[task.id]!, "prod-job", Date.now())
    commitTaskArtifact(runtime.tasks[task.id]!, "prod-job")
    writeTaskRuntime(execution, runtime)

    const revised = publishTaskGraph(
      execution,
      {
        tasks: [
          {
            ...task,
            outputs: ["second/result.md"],
            constraints: { workdir: "second" },
          },
        ],
      },
      execution.graph_revision,
      "user",
    )
    expect(readTaskRuntime(execution, revised.graph).tasks[task.id]?.state.kind).toBe("waiting")
  })

  test("cancel_execution supersedes dispatches, requests job cancellation, and is terminal", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "control-cancel",
      mode: "ensure",
    })
    const graph = graphOf(["t-001", "t-002"])
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const running = issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    const pending = issueTaskDispatch(execution.id, "t-002", runtime.tasks["t-002"]!, "worker")
    writeTaskRuntime(execution, runtime)
    expect(claimCoordinatorDispatch(directory.path, running, "worker", "kill-job").ok).toBe(true)
    const ownership = registerCoordinatorJob({
      execution,
      id: "kill-job",
      dispatch_key: running,
      task_id: "t-001",
      role: "worker",
    })

    const cancelling = cancelCoordinatorExecution(execution, "用户要求终止")
    expect(cancelling.ok).toBe(true)
    expect(cancelling.status).toBe("cancelling")
    expect(cancelling.inflight_jobs).toBe(1)
    const outbox = listCoordinatorOutbox(execution)
    expect(outbox.some((item) => item.kind === "cancel_job")).toBe(true)
    expect(claimCoordinatorDispatch(directory.path, pending, "worker", "late-job").ok).toBe(false)

    expect(finishCoordinatorJob(execution, "kill-job", "cancelled", "terminated", ownership.owner_epoch)).toBe(true)
    const cancelled = cancelCoordinatorExecution(execution)
    expect(cancelled.ok).toBe(true)
    expect(cancelled.status).toBe("cancelled")

    expect(resumeCoordinatorExecution(execution).ok).toBe(false)
    expect(pauseCoordinatorExecution(execution).ok).toBe(false)
    const final = getCoordinatorExecution(directory.path, execution.id)
    expect(final?.status).toBe("cancelled")
  })
})
