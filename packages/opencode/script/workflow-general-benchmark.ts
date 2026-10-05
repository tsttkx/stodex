import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Database } from "bun:sqlite"
import { parse } from "jsonc-parser"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { createCoordinatorExecution, getCoordinatorExecution, publishTaskGraph, readTaskGraph, readTaskRuntime, listCoordinatorJobs, listCoordinatorJobUsage, readCoordinatorEvents } from "../src/tool/coordinator-state"
import { startPlanningBenchmarkHost } from "./fixtures/workflow-benchmark/planning-host"
import { startProviderBridge } from "./fixtures/workflow-benchmark/provider-bridge"
import { readPlanningMainReplies } from "./fixtures/workflow-benchmark/planning-records"
import { prepareLogCli, logCliGraph } from "./fixtures/workflow-benchmark/log-cli"
import { prepareNotesApi, notesApiGraph } from "./fixtures/workflow-benchmark/notes-api"
import { logReviewFiles, seedLogReview } from "./fixtures/workflow-benchmark/log-review-fixture"
import { readBenchmarkPermissions, rejectBenchmarkOutsidePermissions, type BenchmarkBoundaryReply } from "./fixtures/workflow-benchmark/headless-environment"

const label = process.argv[2]!
const executable = process.argv[3]!
const policy = process.argv[4]!
const execute = process.argv.includes("--execute")
const rejectOutside = process.argv.includes("--reject-outside")
const task = process.argv.find(arg => arg.startsWith("--task="))?.slice(7) ?? "log-cli"
const reviewFixture = process.argv.find(arg => arg.startsWith("--review-fixture="))?.slice(17)
const seedWorkspace = process.argv.find(arg => arg.startsWith("--seed-workspace="))?.slice(17)
assert.ok(!seedWorkspace || !reviewFixture, "Seeded app and synthetic review controls are separate experiments")
assert.ok(reviewFixture === undefined || reviewFixture === "clean" || reviewFixture === "faults")
assert.ok(!reviewFixture || task === "log-cli")
assert.ok(!reviewFixture || policy === "baseline")
assert.ok(task === "log-cli" || task === "notes-api")
const graph = task === "notes-api" ? notesApiGraph : logCliGraph
assert.match(label, /^[a-z0-9-]+$/)
assert.ok(policy === "baseline" || policy === "inline-contract" || policy === "reference-artifacts", "Effort-based optimization is prohibited")
const root = path.resolve(`D:/stodex-tests/general-${label}-${Date.now()}`)
const workspace = path.join(root, "workspace")
await mkdir(root, { recursive: true })
const scaffold = await (task === "notes-api" ? prepareNotesApi : prepareLogCli)(workspace)
const hash = async (file: string) => new Bun.CryptoHasher("sha256").update(await Bun.file(file).arrayBuffer()).digest("hex")
const seeded = seedWorkspace ? await Promise.all(graph.tasks.flatMap(task => task.outputs ?? []).map(async file => {
  const source = path.resolve(seedWorkspace, file)
  assert.ok(await Bun.file(source).exists(), `Missing seed artifact: ${file}`)
  await Bun.write(path.join(root, "seed", file), Bun.file(source))
  await Bun.write(path.join(workspace, file), Bun.file(path.join(root, "seed", file)))
  return {file, sha256: await hash(path.join(root, "seed", file))}
})) : undefined
const sources = await Promise.all(["workflow-general-benchmark.ts", "fixtures/workflow-benchmark/log-cli.ts", "fixtures/workflow-benchmark/notes-api.ts", "fixtures/workflow-benchmark/adaptive-effort-audit.ts", "fixtures/workflow-benchmark/artifact-delivery-audit.ts", "fixtures/workflow-benchmark/planning-host.ts", "fixtures/workflow-benchmark/headless-environment.ts", "fixtures/workflow-benchmark/planning-records.ts", "fixtures/workflow-benchmark/provider-bridge.ts", "fixtures/workflow-benchmark/agentbench-provider-relay.py", "fixtures/workflow-benchmark/log-review-fixture.ts", ...logReviewFiles.map(file => `fixtures/workflow-benchmark/log-review-source/${file}`)].map(async file => {
  await Bun.write(path.join(root, "harness", file), Bun.file(path.join(import.meta.dir, file)))
  return { file, sha256: await hash(path.join(import.meta.dir, file)) }
}))
const immutable = await Promise.all(scaffold.map(async file => ({ file, sha256: await hash(path.join(workspace, file)) })))
const config = parse(await Bun.file("C:/Users/PC/.config/stodex/stodex.jsonc").text()) as { models: Array<{ providerName: string; model: string; baseUrl: string; apiKey: string; apiFormat: string }> }
const model = config.models.find(item => item.providerName.toLowerCase() === "tiaohe" && item.model === "gpt-5.6-luna")
assert.ok(model && model.apiFormat === "openai_responses")
const sessionID = SessionSchema.ID.create()
const execution = createCoordinatorExecution({ project_directory: workspace, session_id: sessionID, mode: "ensure", start_paused: true, context_protocol: "capsule_v1", review_protocol: "structured", max_concurrency: 1, label: task, description: graph.tasks[0]!.description })
publishTaskGraph(execution, graph, 0, "user")
const report: Record<string, unknown> = { root, label, policy, task, execute, sessionID, executionID: execution.id, graph, model: "tiaohe/gpt-5.6-luna", effort: "high", sources, immutable, passed: false, limits: { wallMs: 900_000, providerRequests: 60 }, scope: "Complete application implementation, independent full review, Main completion and external acceptance. Fixed graph; planning excluded. Same model and review requirements for both policies; actual per-role effort follows effortPolicy." }
report.effortPolicy = { worker: "high", reviewer: "high", main: "high" }
const boundaryReplies: BenchmarkBoundaryReply[] = []
report.boundaryReplies = boundaryReplies
report.headlessEnvironment = {temporaryDirectory: "app/.benchmark-tmp", permissionPolicy: rejectOutside ? "At most two legacy external_directory rejection responses with scope feedback; all other interactions stop the trial; no approvals" : "Read both legacy and V2 pending requests; fail without approval or denial if interaction is required"}
if (seeded) {
  report.seeded = {workspace: path.resolve(seedWorkspace!), files: seeded}
  report.scope = "Diagnostic continuation from frozen incomplete real application artifacts. Real Worker, independent review, any repairs, Main delivery and unchanged external acceptance. Not a from-scratch performance baseline."
}
if (reviewFixture) {
  report.reviewFixture = reviewFixture
  report.scope = "Frozen synthetic initial submission with genuine test execution, followed by real independent review, any repair Workers and fresh re-review, Main delivery and external acceptance. Not a from-scratch performance comparison."
  if (execute) report.fixture = await seedLogReview(execution, reviewFixture)
}
await Bun.write(path.join(root, "registration.json"), JSON.stringify(report, null, 2))
const accept = task === "notes-api" ? "acceptNotesApi" : "acceptLogCli"
await Bun.write(path.join(root, "acceptance.ts"), `import {${accept}} from './harness/fixtures/workflow-benchmark/${task}.ts'\nconsole.log(JSON.stringify(await ${accept}(process.argv[2]!,process.argv[3]!)))\n`)
const bridge = await startProviderBridge({ baseURL: model.baseUrl, model: model.model, headers: { Authorization: `Bearer ${model.apiKey}` }, evidence: path.join(root, "provider"), maxRequests: 60, allowProviderRequests: execute })
const handles: Array<Awaited<ReturnType<typeof startPlanningBenchmarkHost>>> = []
console.log(JSON.stringify({ root, phase: "starting", policy, execute }))
try {
  const started = Date.now()
  report.startedAt = started
  const host = await startPlanningBenchmarkHost(root, executable, "high", { baseURL: `http://127.0.0.1:${bridge.port}/v1`, sessionID }, { worker: "high", reviewer: "high" }, undefined, policy === "inline-contract", policy === "reference-artifacts", true)
  handles.push(host)
  report.hostSHA256 = host.executableSHA256
  report.hostStartupMs = Date.now() - started
  assert.deepEqual(await readBenchmarkPermissions(host.request, [sessionID]), [], "Unexpected preflight permission request")
  if (execute) {
    const resumed = await host.request("/experimental/coordinator/control", { sessionID, executionID: execution.id, action: "resume", reason: "User-authorized generic mechanism trial using Luna" })
    assert.ok(resumed && typeof resumed === "object" && "ok" in resumed && resumed.ok === true)
    while (Date.now() - started < 900_000) {
      await Bun.sleep(5000)
      const current = getCoordinatorExecution(workspace, execution.id)!
      const jobs = listCoordinatorJobs(current, Infinity)
      const runtime = readTaskRuntime(current, readTaskGraph(current)!)
      await Bun.write(path.join(root, "snapshot.json"), JSON.stringify({ execution: current, jobs, runtime }, null, 2))
      console.log(JSON.stringify({ root, elapsedMs: Date.now() - started, status: current.status, jobs: jobs.map(job => ({ role: job.role, status: job.status, id: job.id })) }))
      const pending = await readBenchmarkPermissions(host.request, [sessionID, ...jobs.filter(job => job.id !== "fixture-initial-submission").map(job => job.id)])
      if (pending.length) {
        report.pendingPermissions = {observedAt: Date.now(), observations: pending}
        if (!rejectOutside) assert.fail("Headless benchmark requires permission interaction; no approval or denial was sent")
        await rejectBenchmarkOutsidePermissions(host.request, pending, boundaryReplies)
        console.log(JSON.stringify({root, phase: "boundary-feedback", replies: boundaryReplies.length}))
      }
      assert.ok(current.status !== "cancelled" && !Object.values(runtime.tasks).some(task => task.state.kind === "blocked"), "Execution cancelled or blocked")
      if (current.status !== "completed") continue
      report.workflowCompletedAt ??= Date.now()
      using db = new Database(path.join(root, "home/test.db"), { readonly: true })
      const inputs = db.query<{ id: string; text: string; promoted_seq: number | null; cancelled_seq: number | null }, [string]>("SELECT id,json_extract(prompt,'$.text') text,promoted_seq,cancelled_seq FROM session_input WHERE session_id=?").all(sessionID)
      const completions = inputs.filter(input => input.text?.includes(`<task-id>${execution.id}</task-id>`) && input.text.includes("<status>completed</status>"))
      assert.ok(completions.length <= 1, "Duplicate completion notification")
      const delivery = readPlanningMainReplies(db, sessionID).find(row => row.parentID === completions[0]?.id && row.completed && row.text.trim())
      if (!delivery || inputs.some(input => input.promoted_seq === null && input.cancelled_seq === null)) continue
      await host.request(`/api/session/${sessionID}/wait`, {})
      report.delivery = delivery
      report.elapsedThroughDeliveryMs = Date.now() - started
      const child = Bun.spawn([process.execPath, path.join(root, "acceptance.ts"), workspace, path.join(root, "acceptance-data")], { cwd: workspace, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 90_000 })
      const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      report.acceptance = { stdout, stderr, exitCode, signal: child.signalCode }
      report.elapsedThroughAcceptanceMs = Date.now() - started
      report.passed = exitCode === 0 && child.signalCode === null
      break
    }
    assert.ok(report.delivery, "Delivery deadline reached; partial evidence retained")
  } else report.passed = true
  report.scaffoldUnchanged = (await Promise.all(immutable.map(async item => await hash(path.join(workspace, item.file)) === item.sha256))).every(Boolean)
  report.sourcesUnchanged = (await Promise.all(sources.map(async item => await hash(path.join(import.meta.dir, item.file)) === item.sha256))).every(Boolean)
  assert.ok(report.scaffoldUnchanged && report.sourcesUnchanged, "Frozen inputs changed")
} catch (error) {
  report.error = String(error)
  report.passed = false
} finally {
  // Stop new work before draining cancelled/failed runs; retain all incurred usage.
  for (const host of handles) {
    if (!report.passed && execute) await host.request("/experimental/coordinator/control", { sessionID, executionID: execution.id, action: "pause", reason: "Timed isolated experiment ended" }).catch(error => { report.pauseError = String(error) })
  }
  report.transportDrain = await bridge.drain(120_000)
  for (const host of handles) report.hostsRemaining = await host.stop().catch(error => { report.cleanupError = String(error); return -1 })
  report.transport = await bridge.close()
  report.jobs = listCoordinatorJobs(execution, Infinity)
  report.usage = listCoordinatorJobUsage(execution)
  report.events = readCoordinatorEvents(execution)
  if (!(report.transportDrain as { drained: boolean }).drained || report.hostsRemaining !== 0) report.passed = false
  await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ root, phase: "finished", passed: report.passed, error: report.error }))
  if (!report.passed) process.exitCode = 1
}
