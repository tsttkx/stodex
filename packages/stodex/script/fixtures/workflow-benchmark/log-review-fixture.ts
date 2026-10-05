import assert from "node:assert/strict"
import path from "node:path"
import {
  claimCoordinatorDispatch, confirmCoordinatorDispatch, finishCoordinatorJob, getCoordinatorExecution,
  issueTaskDispatch, readTaskGraph, readTaskRuntime, registerCoordinatorJob,
  resumeCoordinatorExecution, startCoordinatorJob, taskSpecHash, writeTaskRuntime, type CoordinatorExecution,
} from "../../../src/tool/coordinator-state"
import { captureOutputBaseline } from "../../../src/tool/coordinator-workspace"
import { persistToolExecutions } from "../../../src/tool/coordinator-evidence"

export const logReviewFiles = ["src/events.ts", "src/report.ts", "src/cli.ts", "test/events.test.ts", "test/report.test.ts", "test/cli.test.ts", "README.md"]

// These are explicit synthetic submissions, not model-produced Worker results.
// Models see only the ordinary task contract and genuinely executed test evidence.
export async function seedLogReview(initial: CoordinatorExecution, variant: "clean" | "faults") {
  assert.equal(resumeCoordinatorExecution(initial, {reason: "Prepare isolated review control"}).ok, true)
  const execution = getCoordinatorExecution(initial.project_directory, initial.id)!
  const graph = readTaskGraph(execution)!
  assert.equal(graph.tasks.length, 1)
  const task = graph.tasks[0]!
  assert.equal(task.id, "log-cli")
  const runtime = readTaskRuntime(execution, graph)
  const item = runtime.tasks[task.id]!
  const dispatch = issueTaskDispatch(execution.id, task.id, item, "worker")
  item.artifact_spec_hash = taskSpecHash(task)
  item.artifact_graph_revision = execution.graph_revision
  item.output_baseline = captureOutputBaseline(execution.project_directory, task.outputs ?? [])
  writeTaskRuntime(execution, runtime)
  const id = "fixture-initial-submission"
  assert.equal(claimCoordinatorDispatch(execution.project_directory, dispatch, "worker", id).ok, true)
  const owner = registerCoordinatorJob({execution, id, dispatch_key: dispatch, task_id: task.id, role: "worker", artifact_revision: item.artifact_revision})
  assert.equal(confirmCoordinatorDispatch(execution.project_directory, dispatch, id), true)
  startCoordinatorJob(execution, id, owner.owner_epoch)
  const files = await Promise.all(logReviewFiles.map(async file => {
    const original = await Bun.file(path.join(import.meta.dir, "log-review-source", file)).text()
    const content = variant === "faults" && file === "src/report.ts"
      ? original.replace("Math.ceil(0.95 * sortedDurations.length)", "Math.round(0.95 * sortedDurations.length)")
      : variant === "faults" && file === "src/events.ts"
        ? original.replace(" || !Number.isFinite(durationMs)", "")
        : original
    if (variant === "faults" && (file === "src/report.ts" || file === "src/events.ts")) assert.notEqual(content, original)
    await Bun.write(path.join(execution.project_directory, "app", file), content)
    return {file: `app/${file}`, sha256: new Bun.CryptoHasher("sha256").update(content).digest("hex")}
  }))
  const started = Date.now()
  const checked = Bun.spawnSync([process.execPath, "test"], {cwd: path.join(execution.project_directory, "app"), stdout: "pipe", stderr: "pipe", timeout: 30_000})
  const ended = Date.now()
  const output = checked.stdout.toString() + checked.stderr.toString()
  assert.equal(checked.exitCode, 0, output)
  assert.equal(checked.signalCode ?? null, null)
  const probes = Bun.spawnSync([process.execPath, "-e", `
    import {parseEvents} from './src/events.ts';
    import {summarize} from './src/report.ts';
    let finiteRejected = false;
    try { parseEvents('{"service":"x","status":200,"durationMs":1e999}'); } catch { finiteRejected = true; }
    const percentile = summarize(Array.from({length:11},(_,index)=>({service:'p',status:200,durationMs:index+1}))).services[0].p95Ms;
    console.log(JSON.stringify({finiteRejected,percentile}));
  `], {cwd: path.join(execution.project_directory, "app"), stdout: "pipe", stderr: "pipe", timeout: 30_000})
  assert.equal(probes.exitCode, 0, probes.stderr.toString())
  const observed = JSON.parse(probes.stdout.toString())
  assert.deepEqual(observed, variant === "clean" ? {finiteRejected: true, percentile: 11} : {finiteRejected: false, percentile: 10})
  persistToolExecutions({
    executionDir: execution.directory, taskID: task.id, role: "worker", executionID: execution.id,
    dispatchKey: dispatch, jobID: id, sessionID: id, specHash: taskSpecHash(task), workdir: "app",
    executions: [{tool: "bash", ok: true, command: "bun test", exitCode: checked.exitCode, startedAt: started, endedAt: ended,
      outputExcerpt: output, invocations: [{command: "bun test", cwd: path.join(execution.project_directory, "app")}]}],
  })
  finishCoordinatorJob(execution, id, "completed", "Implemented the assigned library and CLI, tests and README. bun test passed.", owner.owner_epoch)
  return {id, dispatch, synthetic: true, variant, files, observed, output,
    source: "Frozen general-reviewer-b1-1790674977515 deliverable; synthetic initial submission with actual test execution and zero model calls",
    scope: "Independent review and real model repair control, not a from-scratch delivery timing sample"}
}
