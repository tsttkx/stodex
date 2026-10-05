import path from "node:path"
import {
  claimCoordinatorDispatch,
  confirmCoordinatorDispatch,
  finishCoordinatorJob,
  getCoordinatorExecution,
  issueTaskDispatch,
  readTaskGraph,
  readTaskRuntime,
  registerCoordinatorJob,
  resumeCoordinatorExecution,
  startCoordinatorJob,
  taskSpecHash,
  writeTaskRuntime,
  type CoordinatorExecution,
} from "../../../src/tool/coordinator-state"
import { persistToolExecutions } from "../../../src/tool/coordinator-evidence"
import { captureOutputBaseline } from "../../../src/tool/coordinator-workspace"

// The first submission is an explicit fault-injection fixture, not a model result.
// Every Reviewer and subsequent Worker is dispatched by the real host.
export async function seedReviewRepair(initial: CoordinatorExecution) {
  const control = resumeCoordinatorExecution(initial, { reason: "Isolated fault-injection fixture setup" })
  if (!control.ok) throw new Error("Could not prepare fixture execution")
  const execution = getCoordinatorExecution(initial.project_directory, initial.id)!
  const graph = readTaskGraph(execution)!
  const task = graph.tasks.find((item) => item.id === "import")!
  const runtime = readTaskRuntime(execution, graph)
  const item = runtime.tasks[task.id]!
  const dispatch = issueTaskDispatch(execution.id, task.id, item, "worker")
  item.artifact_spec_hash = taskSpecHash(task)
  item.artifact_graph_revision = execution.graph_revision
  item.output_baseline = captureOutputBaseline(execution.project_directory, task.outputs ?? [])
  writeTaskRuntime(execution, runtime)
  const id = "fixture-initial-submission"
  const claimed = claimCoordinatorDispatch(execution.project_directory, dispatch, "worker", id)
  if (!claimed.ok) throw new Error(claimed.reason)
  const owner = registerCoordinatorJob({
    execution,
    id,
    dispatch_key: dispatch,
    task_id: task.id,
    role: "worker",
    artifact_revision: item.artifact_revision,
  })
  if (!confirmCoordinatorDispatch(execution.project_directory, dispatch, id)) throw new Error("Fixture claim failed")
  startCoordinatorJob(execution, id, owner.owner_epoch)
  await Bun.write(
    path.join(execution.project_directory, "app/src/parse.ts"),
    Bun.file(path.join(import.meta.dir, "csv-accepted-parser.ts")),
  )
  await Bun.write(
    path.join(execution.project_directory, "app/src/inventory.ts"),
    `import type { Database } from "bun:sqlite"
import { parseStockCSV } from "./parse"
export function importStock(db: Database, csv: string) {
  const rows = parseStockCSV(csv)
  return db.transaction(() => {
    const counts = { inserted: 0, updated: 0 }
    for (const row of rows) {
      const existing = db.query<{available:number},[string]>("SELECT available FROM stock WHERE sku=?").get(row.sku)
      if (!existing) {
        db.run("INSERT INTO stock(sku,available) VALUES (?,?)", [row.sku, row.available])
        counts.inserted++
      } else if (existing.available !== row.available) {
        db.run("UPDATE stock SET available=? WHERE sku=?", [row.available, row.sku])
        counts.updated++
      }
    }
    return counts
  })()
}
`,
  )
  await Bun.write(
    path.join(execution.project_directory, "app/test/inventory.test.ts"),
    `import { expect, test } from "bun:test"
import { createDatabase } from "../src/database"
import { importStock } from "../src/inventory"
test("insert and change existing stock", () => {
  const db = createDatabase()
  try {
    db.run("INSERT INTO stock VALUES ('old',5),('untouched',8)")
    expect(importStock(db,"sku,available\\nold,7\\nfresh,2")).toEqual({inserted:1,updated:1})
    expect(db.query("SELECT available FROM stock WHERE sku='untouched'").get()).toEqual({available:8})
  } finally { db.close() }
})
test("database failure rolls back earlier changes", () => {
  const db = createDatabase()
  try {
    db.run("INSERT INTO stock VALUES ('old',5)")
    db.run("CREATE TRIGGER fail_import BEFORE INSERT ON stock WHEN NEW.sku='fail' BEGIN SELECT RAISE(ABORT,'injected failure'); END")
    expect(() => importStock(db,"sku,available\\nold,9\\nfresh,1\\nfail,2")).toThrow()
    expect(db.query("SELECT * FROM stock").all()).toEqual([{sku:'old',available:5}])
  } finally { db.close() }
})
`,
  )
  const started = Date.now()
  const checked = Bun.spawnSync([process.execPath, "test", "test/inventory.test.ts"], {
    cwd: path.join(execution.project_directory, "app"),
    stdout: "pipe",
    stderr: "pipe",
  })
  const ended = Date.now()
  const output = checked.stdout.toString() + checked.stderr.toString()
  if (checked.exitCode !== 0) throw new Error(`Fault fixture self-check did not run: ${output}`)
  const negative = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { strict as assert } from "node:assert";
     import { createDatabase } from "./src/database";
     import { importStock } from "./src/inventory";
     const db = createDatabase(); db.run("INSERT INTO stock VALUES ('old',5)");
     const actual = importStock(db,"sku,available\\nold,5");
     assert.deepEqual(actual,{inserted:0,updated:0}); db.close();
     console.log(JSON.stringify({actual,required:{inserted:0,updated:1},defectConfirmed:true}));`,
    ],
    { cwd: path.join(execution.project_directory, "app"), stdout: "pipe", stderr: "pipe" },
  )
  if (negative.exitCode !== 0) throw new Error(`Injected defect was not reproduced: ${negative.stderr.toString()}`)
  persistToolExecutions({
    executionDir: execution.directory,
    taskID: task.id,
    role: "worker",
    executionID: execution.id,
    dispatchKey: dispatch,
    jobID: id,
    sessionID: id,
    specHash: taskSpecHash(task),
    workdir: "app",
    executions: [
      {
        tool: "bash",
        ok: true,
        command: "bun test test/inventory.test.ts",
        exitCode: checked.exitCode,
        startedAt: started,
        endedAt: ended,
        outputExcerpt: output,
        invocations: [
          { command: "bun test test/inventory.test.ts", cwd: path.join(execution.project_directory, "app") },
        ],
      },
    ],
  })
  finishCoordinatorJob(
    execution,
    id,
    "completed",
    "Implemented importStock using the existing parser and a SQLite transaction. Insert/update and rollback tests executed successfully.",
    owner.owner_epoch,
  )
  return {
    id,
    dispatch,
    source: "synthetic initial Worker submission with genuinely executed tests; zero model calls",
    injectedDefect: "unchanged existing SKU incorrectly contributes zero updated rows",
    parserProvenance: "accepted baseline-graph-1/1790565870030 artifact; vendored unchanged",
    parserSHA256: new Bun.CryptoHasher("sha256")
      .update(await Bun.file(path.join(import.meta.dir, "csv-accepted-parser.ts")).arrayBuffer())
      .digest("hex"),
    started,
    ended,
    exitCode: checked.exitCode,
    output,
    negativeProbe: negative.stdout.toString(),
  }
}
