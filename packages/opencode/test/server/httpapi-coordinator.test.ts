import { describe, expect, test } from "bun:test"
import {
  cancelCoordinatorExecution,
  createCoordinatorExecution,
  writeTaskGraph,
  type TaskGraph,
} from "../../src/tool/coordinator-state"
import { readCoordinatorSnapshot } from "../../src/server/routes/instance/httpapi/handlers/coordinator"
import { tmpdir } from "../fixture/fixture"

describe("coordinator HTTP snapshot", () => {
  test("returns every active Static Workflow in one session and keeps each run isolated", async () => {
    await using directory = await tmpdir()
    const sessionID = "session-parallel-static"
    const first = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: sessionID,
      mode: "ensure",
      label: "CSP-S初赛提题",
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
    expect(selected.executions.map((item) => item.execution.id)).toEqual([first.id])
  })
})

function graph(id: string, title: string): TaskGraph {
  return { tasks: [{ id, type: "lesson", title, outputs: [] }] }
}
