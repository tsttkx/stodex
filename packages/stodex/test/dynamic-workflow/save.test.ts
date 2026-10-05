import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir, symlink } from "node:fs/promises"
import { saveWorkflow } from "../../src/dynamic-workflow/save"
import { createCoordinatorExecution, publishTaskGraph, readTaskGraph } from "../../src/tool/coordinator-state"
import { tmpdir } from "../fixture/fixture"

test.each(["ts", "mjs"])("refuses a saved name already occupied by a .%s script", async (extension) => {
  await using tmp = await tmpdir()
  const existing = path.join(tmp.path, `.stodex/workflows/audit.${extension}`)
  await Bun.write(existing, 'return "original"')
  await Bun.write(path.join(tmp.path, ".stodex/workflow-runs/wfr_save/script.js"), 'return "replacement"')
  await expect(
    saveWorkflow(tmp.path, { runId: "wfr_save", name: "audit", kind: "dynamic", scope: "project" }),
  ).rejects.toThrow("already used")
  expect(await Bun.file(path.join(tmp.path, ".stodex/workflows/audit.js")).exists()).toBe(false)
  expect(await Bun.file(existing).text()).toBe('return "original"')
})

test.each(["dynamic", "static"] as const)(
  "refuses a User %s save hidden by an existing Project workflow",
  async (kind) => {
    await using tmp = await tmpdir()
    const name = `shadow-${crypto.randomUUID()}`
    await Bun.write(
      path.join(
        tmp.path,
        `.stodex/${kind === "dynamic" ? "static-workflows" : "workflows"}/${name}.${kind === "dynamic" ? "json" : "js"}`,
      ),
      "{}",
    )
    await Bun.write(path.join(tmp.path, ".stodex/workflow-runs/wfr_save/script.js"), 'return "saved"')
    const execution = createCoordinatorExecution({
      project_directory: tmp.path,
      session_id: "scope-host",
      mode: "ensure",
    })
    publishTaskGraph(
      execution,
      { version: 1, tasks: [{ id: "inspect", type: "lesson", title: "Inspect", outputs: [] }] },
      0,
    )
    await expect(
      saveWorkflow(tmp.path, { runId: kind === "dynamic" ? "wfr_save" : execution.id, name, kind, scope: "personal" }),
    ).rejects.toThrow("already used")
  },
)

test("concurrent Static and Dynamic saves cannot claim the same command name", async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, ".stodex/workflow-runs/wfr_save/script.js"), 'return "saved"')
  const execution = createCoordinatorExecution({
    project_directory: tmp.path,
    session_id: "concurrent-save",
    mode: "ensure",
  })
  publishTaskGraph(
    execution,
    { version: 1, tasks: [{ id: "inspect", type: "lesson", title: "Inspect", outputs: [] }] },
    0,
  )
  const result = await Promise.allSettled([
    saveWorkflow(tmp.path, { runId: "wfr_save", name: "shared-name", kind: "dynamic", scope: "project" }),
    saveWorkflow(tmp.path, { runId: execution.id, name: "shared-name", kind: "static", scope: "project" }),
  ])
  expect(result.filter((item) => item.status === "fulfilled")).toHaveLength(1)
  expect(result.filter((item) => item.status === "rejected")).toHaveLength(1)
  const files = await Promise.all(
    ["workflows/shared-name.js", "static-workflows/shared-name.json"].map((file) =>
      Bun.file(path.join(tmp.path, ".stodex", file)).exists(),
    ),
  )
  expect(files.filter(Boolean)).toHaveLength(1)
})

test("saves the executed Dynamic script without overwriting an existing command", async () => {
  await using tmp = await tmpdir()
  const source = 'export const meta = { name: "audit", description: "Audit" }; return agent("audit")'
  await Bun.write(path.join(tmp.path, ".stodex/workflow-runs/wfr_save/script.js"), source)
  const input = { runId: "wfr_save", name: "audit", scope: "project", kind: "dynamic" } as const
  const saved = await saveWorkflow(tmp.path, input)
  expect(await Bun.file(saved.path).text()).toBe(source)
  await expect(saveWorkflow(tmp.path, input)).rejects.toThrow()
  await expect(saveWorkflow(tmp.path, { ...input, name: "../escape" })).rejects.toThrow("Workflow name")
  await expect(saveWorkflow(tmp.path, { ...input, runId: "../escape", name: "safe" })).rejects.toThrow()
  expect(await Bun.file(saved.path).text()).toBe(source)
})

test("saved Static task graphs remain publishable and exclude the previous run's state", async () => {
  await using tmp = await tmpdir()
  const execution = createCoordinatorExecution({ project_directory: tmp.path, session_id: "save-host", mode: "ensure" })
  publishTaskGraph(
    execution,
    {
      version: 1,
      tasks: [
        {
          id: "inspect",
          type: "lesson",
          title: "Inspect",
          prompt: "Inspect the source",
          outputs: [],
          status: "completed",
          retry_count: 2,
        },
      ],
    },
    0,
  )
  const before = readTaskGraph(execution)
  const saved = await saveWorkflow(tmp.path, { runId: execution.id, name: "inspect", kind: "static", scope: "project" })
  const graph = await Bun.file(saved.path).json()
  expect(graph.tasks[0]).toMatchObject({ id: "inspect", prompt: "Inspect the source", outputs: [] })
  expect(graph.tasks[0]).not.toHaveProperty("status")
  expect(graph.tasks[0]).not.toHaveProperty("retry_count")
  expect(readTaskGraph(execution)).toEqual(before)
  const next = createCoordinatorExecution({ project_directory: tmp.path, session_id: "reuse-host", mode: "ensure" })
  publishTaskGraph(next, graph, 0)
  expect(readTaskGraph(next)?.tasks[0]?.prompt).toBe("Inspect the source")
})

test("refuses saving through a linked project workflow directory", async () => {
  await using tmp = await tmpdir()
  const destination = path.join(tmp.path, "linked-target")
  await mkdir(destination)
  await Bun.write(path.join(tmp.path, ".stodex/workflow-runs/wfr_save/script.js"), 'return "safe"')
  await symlink(
    destination,
    path.join(tmp.path, ".stodex/workflows"),
    process.platform === "win32" ? "junction" : "dir",
  )
  await expect(
    saveWorkflow(tmp.path, { runId: "wfr_save", name: "audit", kind: "dynamic", scope: "project" }),
  ).rejects.toThrow("symbolic link")
  expect(await Bun.file(path.join(destination, "audit.js")).exists()).toBe(false)
})
