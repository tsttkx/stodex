import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import {
  cancelCoordinatorExecution,
  createCoordinatorExecution,
  readTaskGraph,
  validateTaskGraph,
  writeTaskGraph,
  type TaskGraph,
} from "../../src/tool/coordinator-state"
import { readCoordinatorSnapshot } from "../../src/server/routes/instance/httpapi/handlers/coordinator"
import { CoordinatorState } from "../../src/server/routes/instance/httpapi/groups/coordinator"
import { tmpdir } from "../fixture/fixture"

describe("coordinator HTTP snapshot", () => {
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
    writeTaskGraph(first, graph("first-task", "初赛任务"))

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
