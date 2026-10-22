import { describe, expect, test } from "bun:test"
import {
  assertCoordinatorPathAccess,
  assertCoordinatorShellAccess,
  canReadCoordinatorPath,
} from "../../src/tool/coordinator-boundary"
import {
  bindCoordinatorSession,
  claimCoordinatorDispatch,
  commitTaskArtifact,
  createCoordinatorExecution,
  issueTaskDispatch,
  observeTaskDispatch,
  readTaskRuntime,
  registerCoordinatorJob,
  setCoordinatorSessionScope,
  writeTaskGraph,
  writeTaskRuntime,
  type TaskGraph,
} from "../../src/tool/coordinator-state"
import { tmpdir } from "../fixture/fixture"
import fs from "fs"
import path from "path"

describe("coordinator execution boundary", () => {
  test("does not create coordinator state for ordinary shell access", async () => {
    await using directory = await tmpdir()
    expect(() => assertCoordinatorShellAccess(directory.path, "session", "python --version", directory.path)).not.toThrow()
    expect(fs.existsSync(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"))).toBe(false)
  })

  test("denies cross-execution reads and direct shell access", async () => {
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

    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "session-a",
        target: path.join(first.directory, "plan", "task-graph.json"),
        access: "read",
      }),
    ).not.toThrow()
    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "session-a",
        target: path.join(second.directory, "plan", "task-graph.json"),
        access: "read",
      }),
    ).toThrow("boundary denied")
    expect(canReadCoordinatorPath(directory.path, "session-a", path.join(second.directory, "manifest.json"))).toBe(
      false,
    )
    expect(() =>
      assertCoordinatorShellAccess(directory.path, "session-a", "Get-ChildItem .stodex/executions", directory.path),
    ).toThrow("Shell access")
  })

  test("keeps the planning manifest writable by Intake and read-only to Architect", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "root-session",
      mode: "ensure",
    })
    bindCoordinatorSession(execution, "intake-session")
    setCoordinatorSessionScope({ execution, session_id: "intake-session", role: "intake" })
    bindCoordinatorSession(execution, "architect-session")
    setCoordinatorSessionScope({ execution, session_id: "architect-session", role: "architect" })
    const manifest = path.join(execution.directory, "plan", "manifest.json")
    const draft = path.join(execution.directory, "plan", "task-graph.draft.json")

    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "intake-session",
        target: manifest,
        access: "write",
      }),
    ).not.toThrow()
    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "architect-session",
        target: manifest,
        access: "read",
      }),
    ).not.toThrow()
    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "architect-session",
        target: manifest,
        access: "write",
      }),
    ).toThrow("may not modify")
    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "architect-session",
        target: draft,
        access: "write",
      }),
    ).not.toThrow()
  })

  test("opens worker and reviewer within their execution but isolates across executions", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "root-session",
      mode: "ensure",
    })
    const graph: TaskGraph = {
      tasks: [
        { id: "t-000", type: "lesson", title: "Upstream", outputs: [] },
        { id: "t-001", type: "lesson", title: "Lesson", outputs: [], dependencies: ["t-000"] },
        { id: "t-002", type: "lesson", title: "Unrelated", outputs: [] },
      ],
    }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    const workerDispatch = issueTaskDispatch(execution.id, "t-001", runtime.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, runtime)
    expect(claimCoordinatorDispatch(directory.path, workerDispatch, "worker", "worker-session").ok).toBe(true)
    registerCoordinatorJob({
      execution,
      id: "worker-session",
      dispatch_key: workerDispatch,
      task_id: "t-001",
      role: "worker",
      artifact_revision: "current",
    })
    bindCoordinatorSession(execution, "worker-session")
    setCoordinatorSessionScope({
      execution,
      session_id: "worker-session",
      role: "worker",
      task_id: "t-001",
      artifact_revision: "current",
    })
    const attempt = path.join(execution.directory, "artifacts", "t-001")
    for (const reference of [`${execution.directory}-other/private.txt`, `${execution.directory}/../exe_other/private.txt`]) {
      expect(() => assertCoordinatorShellAccess(directory.path, "worker-session",
        `python "${reference}"`, directory.path)).toThrow("Shell access")
    }

    // worker 在自己执行实例内读/写全放开：自己 attempt、上游产物、scratch、别的任务、plan 都可读写
    const upstream = path.join(execution.directory, "artifacts", "t-000")
    for (const target of [
      path.join(attempt, "deliverable.md"),
      path.join(execution.directory, "plan", "task-graph.json"),
      path.join(upstream, "deliverables", "out.md"),
      path.join(upstream, "scratch", "tmp.py"),
      path.join(execution.directory, "artifacts", "t-002", "deliverables", "x.md"),
    ]) {
      for (const access of ["read", "write"] as const) {
        expect(() =>
          assertCoordinatorPathAccess({ project_directory: directory.path, session_id: "worker-session", target, access }),
        ).not.toThrow()
      }
    }
    // 但另一个执行实例仍隔离
    const otherExecution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "other-session",
      mode: "ensure",
    })
    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "worker-session",
        target: path.join(otherExecution.directory, "plan", "task-graph.json"),
        access: "read",
      }),
    ).toThrow("boundary denied")
    // shell：worker 可在自己执行实例内任意目录跑、命令引用本执行实例路径均放行
    expect(() =>
      assertCoordinatorShellAccess(
        directory.path,
        "worker-session",
        "python -m pytest test_judge_v3.py -v",
        path.join(attempt, "deliverables"),
      ),
    ).not.toThrow()
    expect(() =>
      assertCoordinatorShellAccess(
        directory.path,
        "worker-session",
        `python "${path.join(upstream, "deliverables", "run.py")}"`,
        path.join(execution.directory, "artifacts", "t-001", "scratch"),
      ),
    ).not.toThrow()
    expect(() =>
      assertCoordinatorShellAccess(
        directory.path,
        "worker-session",
        `Get-Content "${path.join(execution.directory, "plan", "task-graph.json")}"`,
        directory.path,
      ),
    ).not.toThrow()
    // 但引用另一个执行实例的产物仍被拦
    expect(() =>
      assertCoordinatorShellAccess(
        directory.path,
        "worker-session",
        `Get-Content "${path.join(otherExecution.directory, "plan", "task-graph.json")}"`,
        directory.path,
      ),
    ).toThrow("Shell access")

    const claimed = readTaskRuntime(execution, graph)
    observeTaskDispatch(claimed.tasks["t-001"]!, "worker-session", Date.now())
    commitTaskArtifact(claimed.tasks["t-001"]!, "worker-session")
    const reviewerDispatch = issueTaskDispatch(execution.id, "t-001", claimed.tasks["t-001"]!, "reviewer")
    writeTaskRuntime(execution, claimed)
    expect(claimCoordinatorDispatch(directory.path, reviewerDispatch, "reviewer", "reviewer-session").ok).toBe(true)
    registerCoordinatorJob({
      execution,
      id: "reviewer-session",
      dispatch_key: reviewerDispatch,
      task_id: "t-001",
      role: "reviewer",
      artifact_revision: "current",
    })
    bindCoordinatorSession(execution, "reviewer-session")
    setCoordinatorSessionScope({
      execution,
      session_id: "reviewer-session",
      role: "reviewer",
      task_id: "t-001",
      artifact_revision: "current",
    })

    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "reviewer-session",
        target: path.join(attempt, "deliverable.md"),
        access: "read",
      }),
    ).not.toThrow()
    // reviewer 与 worker 对称：执行实例内读/写/跑测试全放开（可 import/pytest 真跑验证）
    for (const target of [
      path.join(attempt, "scratch", "probe.ts"),
      path.join(execution.directory, "artifacts", "another-task", "deliverable.md"),
      path.join(attempt, "review.md"),
    ]) {
      for (const access of ["read", "write"] as const) {
        expect(() =>
          assertCoordinatorPathAccess({ project_directory: directory.path, session_id: "reviewer-session", target, access }),
        ).not.toThrow()
      }
    }
    expect(() =>
      assertCoordinatorShellAccess(directory.path, "reviewer-session", "python -m pytest", attempt),
    ).not.toThrow()
    expect(() =>
      assertCoordinatorShellAccess(
        directory.path,
        "reviewer-session",
        `python "${path.join(attempt, "deliverables", "judge.py")}"`,
        directory.path,
      ),
    ).not.toThrow()
    // 但跨执行实例仍隔离
    const otherReviewExec = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "other-review-session",
      mode: "ensure",
    })
    expect(() =>
      assertCoordinatorShellAccess(
        directory.path,
        "reviewer-session",
        `Get-Content "${path.join(otherReviewExec.directory, "plan", "task-graph.json")}"`,
        directory.path,
      ),
    ).toThrow("Shell access")
  })
})
