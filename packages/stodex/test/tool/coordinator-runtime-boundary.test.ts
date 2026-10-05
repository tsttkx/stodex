import { describe, expect, test } from "bun:test"
import {
  cancelCoordinatorTask,
  clarifyCoordinatorTask,
  createCoordinatorExecution,
  publishTaskGraph,
  readTaskGraphSnapshot,
  readTaskRuntime,
  retryCoordinatorTask,
  taskDispatch,
  taskPublicStatus,
  validateTaskGraphForPublish,
  writeTaskGraph,
  type TaskGraph,
} from "../../src/tool/coordinator-state"
import { tmpdir } from "../fixture/fixture"

describe("coordinator runtime boundaries", () => {
  test("validates a long acyclic dependency chain without recursive overflow", () => {
    const graph: TaskGraph = {
      tasks: Array.from({ length: 5_000 }, (_, index) => ({
        id: `task-${index}`,
        type: "lesson",
        title: "Task",
        outputs: [],
        dependencies: index === 0 ? [] : [`task-${index - 1}`],
      })),
    }
    expect(validateTaskGraphForPublish(graph)).toEqual([])
  })

  for (const name of ["constructor", "toString", "hasOwnProperty"]) {
    test(`adds and controls a real task named ${name} after runtime initialization`, async () => {
      await using directory = await tmpdir()
      const execution = createCoordinatorExecution({
        project_directory: directory.path,
        session_id: "literal-task",
        mode: "ensure",
      })
      const graph: TaskGraph = { tasks: [{ id: "task", type: "lesson", title: "Task", outputs: [] }] }
      writeTaskGraph(execution, graph)
      readTaskRuntime(execution, graph)
      graph.tasks.push({ id: name, type: "lesson", title: "Literal", outputs: [] })
      publishTaskGraph(execution, graph, 1, "user")
      const runtime = readTaskRuntime(execution, graph)
      expect(Object.hasOwn(runtime.tasks, name)).toBe(true)
      expect(runtime.tasks[name]!.state.kind).toBe("waiting")
      expect(clarifyCoordinatorTask(execution, name, "Clarification").ok).toBe(true)
      expect(readTaskRuntime(execution, graph).tasks[name]!.clarification).toBe("Clarification")
      expect(cancelCoordinatorTask(execution, name).ok).toBe(true)
      expect(readTaskRuntime(execution, graph).tasks[name]!.state.kind).toBe("cancelled")
      expect(readTaskRuntime(execution, graph).tasks.task!.state.kind).toBe("waiting")
    })

    for (const action of ["cancel", "retry", "clarify"] as const) {
      test(`${action} rejects an absent task named ${name}`, async () => {
        await using directory = await tmpdir()
        const execution = createCoordinatorExecution({
          project_directory: directory.path,
          session_id: "runtime-boundary",
          mode: "ensure",
        })
        const graph: TaskGraph = { tasks: [{ id: "task", type: "lesson", title: "Task", outputs: [] }] }
        writeTaskGraph(execution, graph)
        const before = readTaskRuntime(execution, graph)
        const result =
          action === "cancel"
            ? cancelCoordinatorTask(execution, name)
            : action === "retry"
              ? retryCoordinatorTask(execution, name)
              : clarifyCoordinatorTask(execution, name, "Clarification")
        expect(result.ok).toBe(false)
        expect(readTaskRuntime(execution, graph)).toEqual(before)
      })
    }
  }

  for (const role of [undefined, "worker", "reviewer"] as const) {
    test(`preserves a cancelled legacy task with ${role ?? "no"} dispatch`, async () => {
      await using directory = await tmpdir()
      const execution = createCoordinatorExecution({
        project_directory: directory.path,
        session_id: "cancelled-migration",
        mode: "ensure",
      })
      const graph: TaskGraph = {
        tasks: [
          {
            id: "task",
            type: "lesson",
            title: "Task",
            outputs: [],
            status: "cancelled",
            ...(role ? { active_dispatch: { key: `${execution.id}/task#1`, role, issued_at: 1 } } : {}),
          },
        ],
      }
      writeTaskGraph(execution, graph)
      const runtime = readTaskRuntime(execution, graph)
      expect(taskPublicStatus(runtime.tasks.task!)).toBe("cancelled")
      expect(taskDispatch(runtime.tasks.task!)).toBeUndefined()
      expect(retryCoordinatorTask(execution, "task").ok).toBe(false)
      expect(taskPublicStatus(readTaskRuntime(execution, graph).tasks.task!)).toBe("cancelled")
    })
  }

  for (const dependencies of [["task"], [{ task_id: "task" }], ["next"]]) {
    test(`rejects a cyclic blueprint ${JSON.stringify(dependencies)} before publication`, async () => {
      await using directory = await tmpdir()
      const execution = createCoordinatorExecution({
        project_directory: directory.path,
        session_id: "cyclic-graph",
        mode: "ensure",
      })
      const graph: TaskGraph = {
        tasks: [
          { id: "task", type: "lesson", title: "Task", outputs: [], dependencies },
          { id: "next", type: "lesson", title: "Next", outputs: [], dependencies: ["task"] },
        ],
      }
      expect(() => publishTaskGraph(execution, graph, 0, "user")).toThrow(/循环|cycle/i)
      expect(readTaskGraphSnapshot(execution)).toBeNull()
    })
  }

  test("rejects a task ID that collides with a milestone dispatch identity", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "dispatch-identity",
      mode: "ensure",
    })
    const graph: TaskGraph = {
      tasks: [{ id: "phase-1", type: "lesson", title: "Task", outputs: [], phase: 1 }],
      phases: [{ id: 1, name: "Build", milestone_review: true }],
    }
    expect(() => publishTaskGraph(execution, graph, 0, "user")).toThrow(/冲突|collision/i)
    expect(readTaskGraphSnapshot(execution)).toBeNull()
  })

  test("publishes a diamond DAG and a phase-prefixed task without a conflicting phase", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "valid-graph",
      mode: "ensure",
    })
    const graph: TaskGraph = {
      tasks: [
        { id: "base", type: "lesson", title: "Base", outputs: [] },
        { id: "left", type: "lesson", title: "Left", outputs: [], dependencies: ["base"] },
        { id: "right", type: "lesson", title: "Right", outputs: [], dependencies: [{ task_id: "base" }] },
        { id: "phase-1", type: "lesson", title: "Join", outputs: [], dependencies: ["left", "right"] },
      ],
    }
    expect(publishTaskGraph(execution, graph, 0, "user").revision).toBe(1)
    expect(readTaskGraphSnapshot(execution)?.graph).toEqual(graph)
  })
})
