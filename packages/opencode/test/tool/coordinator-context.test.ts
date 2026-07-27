import { describe, expect, test } from "bun:test"
import { Token } from "../../src/util/token"
import { buildTaskContextCapsule, readTaskContextCapsule } from "../../src/tool/coordinator-context"
import {
  createCoordinatorExecution,
  readTaskRuntime,
  writeTaskGraph,
  type TaskGraph,
} from "../../src/tool/coordinator-state"
import { tmpdir } from "../fixture/fixture"
import fs from "fs"
import path from "path"

describe("coordinator context capsule", () => {
  test("bounds large files and preserves exact capsule identity", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "capsule",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    const graph: TaskGraph = {
      tasks: [
        {
          id: "t-001",
          type: "data",
          title: "Large dataset",
          outputs: ["src/data.json"],
          acceptance_criteria: ["JSON remains parseable"],
        },
        {
          id: "t-002",
          type: "page",
          title: "Render dataset",
          outputs: ["src/Page.vue"],
          dependencies: ["t-001"],
        },
      ],
    }
    writeTaskGraph(execution, graph)
    fs.mkdirSync(path.join(directory.path, "src"), { recursive: true })
    fs.writeFileSync(
      path.join(directory.path, "src", "data.json"),
      JSON.stringify(Array.from({ length: 2_000 }, (_, id) => ({ id, title: `Movie ${id}`, genres: ["Drama"] }))),
      "utf-8",
    )
    const runtime = readTaskRuntime(execution, graph)
    const capsule = buildTaskContextCapsule({
      execution,
      task: graph.tasks[0]!,
      runtime: runtime.tasks["t-001"]!,
      taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
      role: "worker",
      spec_hash: "spec-hash",
    })

    expect(capsule.files[0]).toMatchObject({ path: "src/data.json", mode: "outline" })
    expect(capsule.files[0]?.content).toContain('"length": 2000')
    expect(Token.estimate(JSON.stringify(capsule))).toBeLessThanOrEqual(3_000)
    expect(readTaskContextCapsule(execution, "t-001", "worker")).toEqual(capsule)
    const reviewer = buildTaskContextCapsule({
      execution,
      task: graph.tasks[0]!,
      runtime: runtime.tasks["t-001"]!,
      taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
      role: "reviewer",
      spec_hash: "spec-hash",
    })
    expect(reviewer.task.acceptance_criteria).toEqual(["JSON remains parseable"])
    expect(reviewer.downstream_contracts).toEqual([
      { task_id: "t-002", title: "Render dataset", outputs: ["src/Page.vue"] },
    ])
    expect(Token.estimate(JSON.stringify(reviewer))).toBeLessThanOrEqual(3_000)
  })
})
