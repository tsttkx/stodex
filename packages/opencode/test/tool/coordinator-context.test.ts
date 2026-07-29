import { describe, expect, test } from "bun:test"
import { Token } from "../../src/util/token"
import { buildTaskContextCapsule, readTaskContextCapsule } from "../../src/tool/coordinator-context"
import {
  claimCoordinatorDispatch,
  commitTaskArtifact,
  createCoordinatorExecution,
  issueTaskDispatch,
  observeTaskDispatch,
  readTaskRuntime,
  registerCoordinatorJob,
  writeTaskGraph,
  writeTaskRuntime,
  type TaskGraph,
} from "../../src/tool/coordinator-state"
import { persistToolExecutions, type ToolExecution } from "../../src/tool/coordinator-evidence"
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

  test("write-path audit data never changes reviewer capsule tokens or truncation", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "capsule-write-projection",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    const graph: TaskGraph = {
      tasks: [{ id: "t-001", type: "code", title: "Module", outputs: ["src/mod.ts"] }],
    }
    writeTaskGraph(execution, graph)
    fs.mkdirSync(path.join(directory.path, "src"), { recursive: true })
    fs.writeFileSync(path.join(directory.path, "src", "mod.ts"), "export const value = 1\n", "utf-8")
    const issued = readTaskRuntime(execution, graph)
    const dispatch = issueTaskDispatch(execution.id, "t-001", issued.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, issued)
    expect(claimCoordinatorDispatch(directory.path, dispatch, "worker", "capsule-job").ok).toBe(true)
    registerCoordinatorJob({
      execution,
      id: "capsule-job",
      dispatch_key: dispatch,
      task_id: "t-001",
      role: "worker",
    })
    const runtime = readTaskRuntime(execution, graph)
    observeTaskDispatch(runtime.tasks["t-001"]!, "capsule-job", Date.now())
    runtime.tasks["t-001"]!.artifact_spec_hash = "spec-hash"
    commitTaskArtifact(runtime.tasks["t-001"]!, "capsule-job")
    writeTaskRuntime(execution, runtime)
    const base: ToolExecution = {
      tool: "bash",
      ok: true,
      command: "bun test",
      exitCode: 0,
      startedAt: 1,
      endedAt: 2,
      outputExcerpt: "1 pass",
    }
    const persist = (record: ToolExecution) =>
      persistToolExecutions({
        executionDir: execution.directory,
        taskID: "t-001",
        role: "worker",
        executionID: execution.id,
        dispatchKey: dispatch,
        jobID: "capsule-job",
        sessionID: "capsule-job",
        specHash: "spec-hash",
        workdir: ".",
        executions: [record],
      })
    const build = () =>
      buildTaskContextCapsule({
        execution,
        task: graph.tasks[0]!,
        runtime: runtime.tasks["t-001"]!,
        taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
        role: "reviewer",
        spec_hash: "spec-hash",
      })
    persist(base)
    const before = build()
    persist({
      ...base,
      writes: Array.from({ length: 50 }, (_, index) => `generated/file-${index}.ts`),
      invocations: Array.from({ length: 50 }, (_, index) => ({ command: `tool-${index}`, cwd: directory.path })),
    })
    const after = build()
    expect(after.verification).toEqual(before.verification)
    expect(after.files).toEqual(before.files)
    expect(after.estimated_tokens).toBe(before.estimated_tokens)
    expect(after.truncated).toBe(before.truncated)

    persist({
      ...base,
      command: `bun test "${path.join(directory.path, "src", "mod.ts")}" ${"x".repeat(5_000)}`,
      outputExcerpt: `${execution.directory} ${"y".repeat(5_000)}`,
    })
    const bounded = build()
    expect(bounded.verification).toHaveLength(1)
    expect(bounded.verification[0]?.command?.length).toBeLessThanOrEqual(500)
    expect(bounded.verification[0]?.command).toContain("<project_root>")
    expect(bounded.verification[0]?.command).not.toContain(directory.path)
    expect(bounded.verification[0]?.outputExcerpt.length).toBeLessThanOrEqual(400)
    expect(bounded.verification[0]?.outputExcerpt).toContain("<execution_root>")
    expect(bounded.verification[0]?.outputExcerpt).not.toContain(execution.directory)
    expect(bounded.path_placeholders).toEqual({
      "<project_root>": "执行命令前替换为本 capsule 的 project_root",
      "<execution_root>": "执行命令前替换为 dispatch 声明的当前执行实例产物根目录",
    })
    expect(bounded.files).toHaveLength(1)
    expect(bounded.truncated).toBe(true)
    expect(Token.estimate(JSON.stringify(bounded))).toBeLessThanOrEqual(3_000)
  })
})
