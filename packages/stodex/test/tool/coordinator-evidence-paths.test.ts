import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import {
  harvestToolExecutions,
  persistToolExecutions,
  readToolExecutions,
  unexpectedProjectWrites,
} from "../../src/tool/coordinator-evidence"
import {
  claimCoordinatorDispatch,
  createCoordinatorExecution,
  issueTaskDispatch,
  publishTaskGraph,
  readTaskRuntime,
  taskSpecHash,
  writeTaskRuntime,
} from "../../src/tool/coordinator-state"
import { tmpdir } from "../fixture/fixture"

function writePart(filePath: string) {
  return {
    type: "tool",
    tool: "write",
    state: { status: "completed", input: { filePath }, output: "saved", metadata: {}, time: { start: 1, end: 2 } },
  }
}

for (const tool of ["write", "edit", "apply_patch", "bash"] as const) {
  test(`${tool} evidence retains literal two-dot file and directory names inside the project`, async () => {
    await using directory = await tmpdir()
    const files = ["..report.txt", "..cache/result.txt", "...literal.txt"]
    for (const file of files) await Bun.write(path.join(directory.path, file), "fixture\n")
    const executions = harvestToolExecutions(
      files.map((file) => ({
        ...writePart(path.join(directory.path, file)),
        tool,
        state: {
          ...writePart(file).state,
          input: { filePath: path.join(directory.path, file), command: `touch '${file}'` },
          metadata: { files: [{ type: "add", filePath: path.join(directory.path, file) }], exit: 0 },
        },
      })),
      { projectDirectory: directory.path, defaultWorkdir: directory.path },
    )
    expect(executions.flatMap((entry) => entry.writes ?? [])).toEqual(files)
    expect(unexpectedProjectWrites(executions, { projectDirectory: directory.path, workdir: "." })).toEqual({
      ok: true,
      unexpected: [],
    })
  })
}

test("published task paths survive claimed-dispatch evidence persistence and workdir checking", async () => {
  await using directory = await tmpdir()
  const files = ["app/..cache/result.txt", "app/..report.txt", "app/good.txt"]
  const graph = {
    tasks: [{ id: "delivery", type: "document", title: "Delivery", outputs: files, constraints: { workdir: "app" } }],
  }
  const execution = createCoordinatorExecution({
    project_directory: directory.path,
    session_id: "path-contract",
    mode: "ensure",
  })
  expect(publishTaskGraph(execution, graph, 0, "user").graph).toEqual(graph)
  const runtime = readTaskRuntime(execution, graph)
  const dispatchKey = issueTaskDispatch(execution.id, "delivery", runtime.tasks.delivery, "worker")
  writeTaskRuntime(execution, runtime)
  const claim = claimCoordinatorDispatch(directory.path, dispatchKey, "worker", "path-worker")
  expect(claim.ok).toBe(true)
  if (!claim.ok) throw new Error(claim.reason)
  for (const file of files) await Bun.write(path.join(directory.path, file), "delivered\n")
  const records = harvestToolExecutions(
    files.map((file) => writePart(path.join(directory.path, file))),
    {
      projectDirectory: directory.path,
      defaultWorkdir: path.join(directory.path, claim.workdir),
    },
  )
  const identity = {
    executionID: execution.id,
    dispatchKey,
    jobID: "path-worker",
    specHash: taskSpecHash(graph.tasks[0]),
  }
  persistToolExecutions({
    ...identity,
    executionDir: execution.directory,
    taskID: claim.task_id,
    role: claim.role,
    sessionID: identity.jobID,
    workdir: claim.workdir,
    executions: records,
  })
  const restored = readToolExecutions(execution.directory, claim.task_id, claim.role, identity)
  expect(restored.flatMap((entry) => entry.writes ?? [])).toEqual(files)
  expect(unexpectedProjectWrites(restored, { projectDirectory: directory.path, workdir: claim.workdir })).toEqual({
    ok: true,
    unexpected: [],
  })
  expect(
    readToolExecutions(execution.directory, claim.task_id, claim.role, { ...identity, dispatchKey: "wrong" }),
  ).toEqual([])
})

test("harvesting still excludes real parent traversal, external paths and internal evidence", async () => {
  await using directory = await tmpdir()
  await using outside = await tmpdir()
  const targets = [
    directory.path,
    path.dirname(directory.path),
    "../escape.txt",
    path.join(outside.path, "external.txt"),
    path.join(`${directory.path}-sibling`, "external.txt"),
    path.join(directory.path, ".stodex", "internal.json"),
    ...(process.platform === "win32"
      ? [path.join(path.parse(directory.path).root.startsWith("C:") ? "D:\\" : "C:\\", "external.txt")]
      : []),
  ]
  expect(
    harvestToolExecutions(targets.map(writePart), { projectDirectory: directory.path }).flatMap(
      (entry) => entry.writes ?? [],
    ),
  ).toEqual([])
})

test("workdir checking accepts ancestors of a two-dot directory and rejects sibling directories", async () => {
  await using directory = await tmpdir()
  await fs.mkdir(path.join(directory.path, "app", "..cache"), { recursive: true })
  await fs.mkdir(path.join(directory.path, "app", "..cache-other"), { recursive: true })
  const records = harvestToolExecutions(
    ["app", "app/..cache", "app/..cache-other"].map((file) => writePart(path.join(directory.path, file))),
    { projectDirectory: directory.path },
  )
  expect(unexpectedProjectWrites(records, { projectDirectory: directory.path, workdir: "app/..cache" })).toEqual({
    ok: false,
    unexpected: ["app/..cache-other"],
  })
})

test("outside-workdir prior writes remain blocked until the file is removed", async () => {
  await using directory = await tmpdir()
  const inside = "app/..cache/result.txt"
  const outside = "app-other/result.txt"
  await Bun.write(path.join(directory.path, inside), "inside\n")
  await Bun.write(path.join(directory.path, outside), "outside\n")
  const options = { projectDirectory: directory.path, workdir: "app", priorWrites: [inside, outside] }
  expect(unexpectedProjectWrites([], options)).toEqual({ ok: false, unexpected: [outside] })
  await fs.unlink(path.join(directory.path, outside))
  expect(unexpectedProjectWrites([], options)).toEqual({ ok: true, unexpected: [] })
})
