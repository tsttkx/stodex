import assert from "node:assert/strict"
import path from "node:path"
import { cp } from "node:fs/promises"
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

// A preflighted, explicitly synthetic initial submission. Only subsequent
// Reviewer/repair Worker/re-review jobs count as real model-produced work.
export async function seedSchemaReviewRepair(initial: CoordinatorExecution, source: string) {
  const report = await Bun.file(path.join(source, "report.json")).json()
  assert.equal(report.passed, true, "Require a preflighted semantic fault")
  assert.equal(report.defect, "Missing SQL uniqueness for non-null payments.external_ref")
  assert.notEqual(report.externalExitCode, 0)
  assert.ok(report.runs.every((run: { exitCode: number }) => run.exitCode === 0))
  const control = resumeCoordinatorExecution(initial, { reason: "Isolated schema fault-injection fixture setup" })
  if (!control.ok) throw new Error("Could not prepare fixture execution")
  const execution = getCoordinatorExecution(initial.project_directory, initial.id)!
  const graph = readTaskGraph(execution)!
  const task = graph.tasks.find((item) => item.id === "database")!
  const runtime = readTaskRuntime(execution, graph)
  const item = runtime.tasks[task.id]!
  const dispatch = issueTaskDispatch(execution.id, task.id, item, "worker")
  item.artifact_spec_hash = taskSpecHash(task)
  item.artifact_graph_revision = execution.graph_revision
  item.output_baseline = captureOutputBaseline(execution.project_directory, task.outputs ?? [])
  writeTaskRuntime(execution, runtime)
  const id = "fixture-schema-submission"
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
  assert.ok(confirmCoordinatorDispatch(execution.project_directory, dispatch, id), "Fixture claim failed")
  startCoordinatorJob(execution, id, owner.owner_epoch)
  const app = path.join(execution.project_directory, "app")
  for (const file of ["src", "test", "migrations", "README.md"])
    await cp(path.join(report.workspace, "app", file), path.join(app, file), { recursive: true })
  assert.equal(
    new Bun.CryptoHasher("sha256")
      .update(await Bun.file(path.join(app, "src/schema/commerce.ts")).arrayBuffer())
      .digest("hex"),
    report.changedSHA256,
    "Fault must remain identical to preflight",
  )
  const started = Date.now()
  const checked = Bun.spawn([process.execPath, "test"], { cwd: app, stdout: "pipe", stderr: "pipe", timeout: 180_000 })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(checked.stdout).text(),
    new Response(checked.stderr).text(),
    checked.exited,
  ])
  const ended = Date.now()
  const output = stdout + stderr
  assert.equal(exitCode, 0, "Synthetic submission must genuinely pass its original tests")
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
        command: "bun test",
        exitCode,
        startedAt: started,
        endedAt: ended,
        outputExcerpt: output,
        invocations: [{ command: "bun test", cwd: app }],
      },
    ],
  })
  finishCoordinatorJob(
    execution,
    id,
    "completed",
    "Implemented the database schema, generated migrations, synchronous store and transactional seed. Delivered tests executed successfully; ready for independent review.",
    owner.owner_epoch,
  )
  return {
    id,
    dispatch,
    source: "Synthetic semantic fault; real original self-tests, zero initial Worker model calls",
    preflight: path.join(source, "report.json"),
    preflightSHA256: new Bun.CryptoHasher("sha256")
      .update(await Bun.file(path.join(source, "report.json")).arrayBuffer())
      .digest("hex"),
    injectedDefect: report.defect,
    started,
    ended,
    exitCode,
    output,
  }
}
