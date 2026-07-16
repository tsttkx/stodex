import { describe, expect, test } from "bun:test"
import {
  cancelCoordinatorExecution,
  claimCoordinatorDispatch,
  commitTaskArtifact,
  createCoordinatorExecution,
  finishCoordinatorJob,
  getCoordinatorExecution,
  issueTaskDispatch,
  listCoordinatorOutbox,
  observeTaskDispatch,
  pauseCoordinatorExecution,
  readTaskRuntime,
  registerCoordinatorJob,
  resumeCoordinatorExecution,
  writeTaskGraph,
  writeTaskRuntime,
  type TaskGraph,
} from "../../src/tool/coordinator-state"
import { tmpdir } from "../fixture/fixture"

function graphOf(ids: string[]): TaskGraph {
  return { tasks: ids.map((id) => ({ id, type: "lesson", title: `Task ${id}` })) }
}

describe("coordinator execution control", () => {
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

  test("pause keeps claimed workers running and quiesces to paused after they finish", async () => {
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
    const pending = issueTaskDispatch(execution.id, "t-002", runtime.tasks["t-002"]!, "worker")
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
    const midway = readTaskRuntime(execution, graph)
    expect(midway.tasks["t-001"]?.state.kind).toBe("worker_claimed")
    expect(midway.tasks["t-002"]?.state.kind).toBe("waiting")
    expect(claimCoordinatorDispatch(directory.path, pending, "worker", "late-job").ok).toBe(false)

    const settled = readTaskRuntime(execution, graph)
    const worker = settled.tasks["t-001"]!
    observeTaskDispatch(worker, "live-job", Date.now())
    commitTaskArtifact(worker, "live-job")
    writeTaskRuntime(execution, settled)
    expect(finishCoordinatorJob(execution, "live-job", "completed", "done", ownership.owner_epoch)).toBe(true)

    const paused = pauseCoordinatorExecution(execution)
    expect(paused.ok).toBe(true)
    expect(paused.status).toBe("paused")
    expect(paused.inflight_jobs).toBe(0)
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
