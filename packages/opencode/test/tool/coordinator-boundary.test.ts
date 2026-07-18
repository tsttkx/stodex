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

  test("limits worker writes to its live attempt and keeps reviewer read-only", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "root-session",
      mode: "ensure",
    })
    const graph: TaskGraph = {
      tasks: [
        { id: "t-000", type: "lesson", title: "Upstream" },
        { id: "t-001", type: "lesson", title: "Lesson", dependencies: ["t-000"] },
        { id: "t-002", type: "lesson", title: "Unrelated" },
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
      artifact_revision: "attempt-001",
    })
    bindCoordinatorSession(execution, "worker-session")
    setCoordinatorSessionScope({
      execution,
      session_id: "worker-session",
      role: "worker",
      task_id: "t-001",
      artifact_revision: "attempt-001",
    })
    const attempt = path.join(execution.directory, "artifacts", "t-001", "attempts", "attempt-001")

    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "worker-session",
        target: path.join(attempt, "deliverable.md"),
        access: "write",
      }),
    ).not.toThrow()
    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "worker-session",
        target: path.join(execution.directory, "plan", "task-graph.json"),
        access: "read",
      }),
    ).toThrow("assigned attempt")
    // 上游产物通路：直接依赖的正式产物可读，scratch 与非依赖任务不可读，写仍被拒
    const upstream = path.join(execution.directory, "artifacts", "t-000", "attempts", "attempt-001")
    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "worker-session",
        target: path.join(upstream, "deliverables", "out.md"),
        access: "read",
      }),
    ).not.toThrow()
    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "worker-session",
        target: path.join(upstream, "scratch", "tmp.py"),
        access: "read",
      }),
    ).toThrow("assigned attempt")
    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "worker-session",
        target: path.join(execution.directory, "artifacts", "t-002", "attempts", "attempt-001", "deliverables", "x.md"),
        access: "read",
      }),
    ).toThrow("assigned attempt")
    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "worker-session",
        target: path.join(upstream, "deliverables", "out.md"),
        access: "write",
      }),
    ).toThrow("assigned attempt")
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
        `Set-Location "${path.join(attempt, "deliverables")}"; python -m pytest`,
        directory.path,
      ),
    ).not.toThrow()
    expect(() =>
      assertCoordinatorShellAccess(
        directory.path,
        "worker-session",
        `Get-Content "${path.join(execution.directory, "plan", "task-graph.json")}"`,
        directory.path,
      ),
    ).toThrow("Shell access")
    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "worker-session",
        target: path.join(execution.directory, "plan", "task-graph.json"),
        access: "write",
      }),
    ).toThrow("assigned attempt")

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
      artifact_revision: "attempt-001",
    })
    bindCoordinatorSession(execution, "reviewer-session")
    setCoordinatorSessionScope({
      execution,
      session_id: "reviewer-session",
      role: "reviewer",
      task_id: "t-001",
      artifact_revision: "attempt-001",
    })

    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "reviewer-session",
        target: path.join(attempt, "deliverable.md"),
        access: "read",
      }),
    ).not.toThrow()
    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "reviewer-session",
        target: path.join(attempt, "scratch", "probe.ts"),
        access: "read",
      }),
    ).toThrow("formal files")
    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "reviewer-session",
        target: path.join(execution.directory, "artifacts", "another-task", "deliverable.md"),
        access: "read",
      }),
    ).toThrow("assigned attempt")

    expect(() =>
      assertCoordinatorPathAccess({
        project_directory: directory.path,
        session_id: "reviewer-session",
        target: path.join(attempt, "review.md"),
        access: "write",
      }),
    ).toThrow("read-only")
    expect(() =>
      assertCoordinatorShellAccess(directory.path, "reviewer-session", "python -m pytest", attempt),
    ).toThrow("outside the coordinator worker's assigned attempt")
  })
})
