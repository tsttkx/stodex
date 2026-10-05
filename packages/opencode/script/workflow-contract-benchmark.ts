import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { parse } from "jsonc-parser"
import { Database } from "bun:sqlite"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { prepareSchemaBenchmark } from "./fixtures/workflow-benchmark/schema-graph"
import { startPlanningBenchmarkHost } from "./fixtures/workflow-benchmark/planning-host"
import { startProviderBridge } from "./fixtures/workflow-benchmark/provider-bridge"
import { readPlanningMainReplies } from "./fixtures/workflow-benchmark/planning-records"
import { checkSchemaWithoutContract } from "./fixtures/workflow-benchmark/schema-contract-isolation"
import { seedSchemaReviewRepair } from "./fixtures/workflow-benchmark/schema-review-repair"
import { auditRoleEfforts } from "./fixtures/workflow-benchmark/role-effort-audit"
import { regressionVerificationSteps } from "./fixtures/workflow-benchmark/verification-plan"
import { counterexampleStep } from "./fixtures/workflow-benchmark/counterexample-plan"
import { schemaStageSteps } from "./fixtures/workflow-benchmark/contract-stages"
import { schemaUnitSteps, schemaAssemblySteps } from "./fixtures/workflow-benchmark/contract-units"
import { runSchemaCoverage, schemaCoverageStep } from "./fixtures/workflow-benchmark/schema-coverage"
import { schemaGroups, schemaTables } from "./fixtures/workflow-benchmark/schema-contract"
import { loadCompletionPlan } from "../src/tool/coordinator-completion"
import {
  createCoordinatorExecution,
  getCoordinatorExecution,
  listCoordinatorJobs,
  listCoordinatorJobUsage,
  publishTaskGraph,
  pauseCoordinatorExecution,
  readTaskGraph,
  readTaskRuntime,
  readCoordinatorEvents,
  taskSpecHash,
} from "../src/tool/coordinator-state"

const label = process.argv[2]!
const executable = process.argv[3]!
const variant = process.argv[4]!
assert.match(label, /^[a-z0-9-]+$/)
assert.ok(
  variant === "checks-primary" ||
    variant === "checks-contract" ||
    variant === "checks-regression" ||
    variant === "checks-counterexamples",
)
const execute = process.argv.includes("--execute")
const completionCheck = process.argv.includes("--completion-check")
assert.ok(!completionCheck || variant === "checks-regression" || variant === "checks-counterexamples")
const counterexampleGate =
  variant === "checks-counterexamples" && !process.argv.includes("--without-counterexample-gate")
const apiTypeContract = process.argv.includes("--api-type-contract")
const deliveryStages = process.argv.includes("--delivery-stages")
const schemaCoverage = process.argv.includes("--schema-coverage")
const schemaGenerationReuse = process.argv.includes("--schema-generation-reuse")
assert.ok(!schemaGenerationReuse || schemaCoverage)
const schemaCoverageGate = schemaCoverage && !process.argv.includes("--without-schema-coverage-gate")
const schemaUnits = process.argv.includes("--schema-units")
const isolatedVerification = process.argv.includes("--isolated-verification")
assert.ok(!isolatedVerification || schemaUnits, "Isolated verification requires the complete schema-unit experiment")
const schemaGenerationTransfer = process.argv.includes("--schema-generation-transfer")
assert.ok(!schemaGenerationTransfer || (schemaUnits && schemaGenerationReuse), "Generation transfer requires the complete schema-unit experiment and explicit generation reuse")
assert.ok(
  !schemaUnits || (deliveryStages && schemaCoverageGate && apiTypeContract && schemaGenerationReuse),
  "Schema units require the complete typed coverage experiment with generation reuse",
)
assert.ok(!schemaCoverage || deliveryStages)
assert.ok(!process.argv.includes("--without-schema-coverage-gate") || schemaCoverage)
assert.ok(!deliveryStages || (completionCheck && counterexampleGate))
assert.ok(!apiTypeContract || variant === "checks-counterexamples")
assert.ok(!process.argv.includes("--without-counterexample-gate") || variant === "checks-counterexamples")
const repair = process.argv.find((arg) => arg.startsWith("--repair="))?.slice("--repair=".length)
assert.ok(
  !deliveryStages || !repair,
  "The existing repair fixture binds a single database task; stage repair needs its own fixture",
)
const workerEffort = process.argv.find((arg) => arg.startsWith("--worker-effort="))?.slice("--worker-effort=".length)
assert.ok(workerEffort === undefined || workerEffort === "high" || workerEffort === "medium")
const roleEfforts = workerEffort ? ({ worker: workerEffort, reviewer: "high" } as const) : undefined
const root = path.resolve(`D:/stodex-tests/contract-review-${label}-${Date.now()}`)
await mkdir(root, { recursive: true })
const workspace = path.join(root, "workspace")
const fixture = schemaUnits
  ? await (async () => {
      const { prepareSchemaUnits } = await import("./fixtures/workflow-benchmark/schema-unit-fixture")
      return prepareSchemaUnits(workspace, root, isolatedVerification)
    })()
  : await prepareSchemaBenchmark(
      workspace,
      root,
      false,
      variant,
      counterexampleGate,
      apiTypeContract,
      deliveryStages,
      schemaCoverage,
      schemaCoverageGate,
      schemaGenerationReuse,
    )
if (schemaGenerationTransfer)
  await Bun.write(path.join(workspace, "app/support/schema-generation-options.json"), JSON.stringify({ reuse: true, acrossProcesses: true, acrossCopies: true }))
if (completionCheck)
  for (const task of fixture.graph.tasks)
    task.prompt += ` The declared full verifier has a 300000 ms shell budget. Both Worker and Reviewer must call ${task.constraints!.verifiers![0]} with timeout: 300000 (or greater within the existing tool limit). An undersized call is rejected before execution instead of killing a valid plan after 120 seconds. The task deadline and independent review still apply.`
if (repair) fixture.graph.tasks[0]!.outputs!.push("app/test/helpers.ts")
await Bun.write(
  path.join(workspace, "AGENTS.md"),
  "Isolated Static Workflow trial. Follow app/CONTRACT.md. Dependencies are preinstalled. Modify only assigned outputs and execution evidence. Preserve immutable support/configuration; no package installation or network tools.\n",
)
const sources = await Promise.all(
  [
    "workflow-contract-benchmark.ts",
    "../src/tool/coordinator-input-scope.ts",
    "../src/tool/coordinator-completion.ts",
    ...[
      "schema-contract.ts",
      "schema-acceptance.ts",
      "schema-api.ts",
      "schema-graph.ts",
      "schema-support.ts",
      "schema-generation-reuse.ts",
      "input-scope.ts",
      "schema-scope.ts",
      "coverage-witness.ts",
      "schema-typecheck.ts",
      "schema-contract-data.ts",
      "contract-metadata.ts",
      "contract-api.ts",
      "contract-types.ts",
      "contract-stages.ts",
      "contract-units.ts",
      "schema-unit-fixture.ts",
      "verification-plan.ts",
      "verification-workspace.ts",
      "regression-preflight.ts",
      "counterexample-plan.ts",
      "contract-counterexamples.ts",
      "sql-counterexample.ts",
      "schema-coverage.ts",
      "relation-counterexamples.ts",
      "relation-probe.ts",
      "role-effort-audit.ts",
      "schema-contract-isolation.ts",
      "schema-review-repair.ts",
      "planning-host.ts",
      "planning-records.ts",
      "provider-bridge.ts",
      "agentbench-provider-relay.py",
    ].map((file) => "fixtures/workflow-benchmark/" + file),
  ].map(async (file) => {
    const bytes = await Bun.file(path.join(import.meta.dir, file)).arrayBuffer()
    await Bun.write(path.join(root, "harness", file), bytes)
    return { file, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") }
  }),
)
const configured = parse(await Bun.file("C:/Users/PC/.config/stodex/stodex.jsonc").text()) as {
  models: Array<{ providerName: string; model: string; baseUrl: string; apiKey: string; apiFormat: string }>
}
const selected = configured.models.find((model) => model.providerName === "tiaohe" && model.model === "gpt-5.6-luna")
assert.ok(selected && selected.apiFormat === "openai_responses")
const bridge = await startProviderBridge({
  baseURL: selected.baseUrl,
  model: selected.model,
  headers: { Authorization: `Bearer ${selected.apiKey}` },
  evidence: path.join(root, "provider"),
  maxRequests: 90,
  allowProviderRequests: execute,
})
const report: Record<string, unknown> = {
  root,
  label,
  variant,
  execute,
  repair,
  passed: false,
  sources,
  scope:
    "Fixed complete database task with independent full review and Main delivery. Planning excluded. All provider calls captured, including auxiliary calls. Not an official AgentBench score.",
  model: "tiaohe/gpt-5.6-luna",
  effort: "high",
  roleEfforts,
  completionCheck,
  counterexampleGate,
  apiTypeContract,
  deliveryStages,
  schemaCoverage,
  schemaCoverageGate,
  schemaGenerationReuse,
  schemaUnits,
  isolatedVerification,
  schemaGenerationTransfer,
  maxConcurrency: fixture.maxConcurrency,
  limits: { wallMs: 1_500_000, providerRequests: 90 },
}
const handles: Array<Awaited<ReturnType<typeof startPlanningBenchmarkHost>>> = []
const executions: Array<ReturnType<typeof createCoordinatorExecution>> = []
console.log(JSON.stringify({ root, phase: "preparing", execute, variant }))
try {
  const sessionID = SessionSchema.ID.create()
  report.sessionID = sessionID
  const execution = createCoordinatorExecution({
    project_directory: workspace,
    session_id: sessionID,
    mode: "ensure",
    start_paused: true,
    context_protocol: "capsule_v1",
    review_protocol: "structured",
    max_concurrency: fixture.maxConcurrency,
    label: "contract-review",
    description: "Deliver and independently verify the complete database contract",
  })
  executions.push(execution)
  report.executionID = execution.id
  publishTaskGraph(execution, fixture.graph, 0, "user")
  const scratch = path.join(execution.directory, `artifacts/${deliveryStages ? "assembly" : "database"}/scratch`)
  const schemaScratch = deliveryStages ? path.join(execution.directory, "artifacts/schema/scratch") : undefined
  const unitScratch = Object.fromEntries(
    schemaGroups.map((group) => [group, path.join(execution.directory, `artifacts/${group}/scratch`)]),
  )
  await mkdir(scratch, { recursive: true })
  if (schemaScratch) await mkdir(schemaScratch, { recursive: true })
  if (schemaUnits)
    await Promise.all(Object.values(unitScratch).map((directory) => mkdir(directory, { recursive: true })))
  await Bun.write(
    path.join(workspace, "app/support/verification-binding.json"),
    JSON.stringify({ scratch, schemaScratch, ...(schemaUnits ? { schemaUnits: unitScratch } : {}) }),
  )
  report.scaffold = await Promise.all(
    fixture.scaffold.map(async (file) => ({
      file,
      sha256: new Bun.CryptoHasher("sha256")
        .update(await Bun.file(path.join(workspace, file)).arrayBuffer())
        .digest("hex"),
    })),
  )
  report.graph = readTaskGraph(execution)
  if (repair) {
    report.fixture = await seedSchemaReviewRepair(execution, repair)
    // Pausing an unconsumed completed dispatch revokes its runtime state. Keep
    // the synthetic submission active until the real host reconciles it.
    if (!execute) assert.ok(pauseCoordinatorExecution(execution).ok)
  }
  const begun = execute ? Date.now() : undefined
  if (begun) report.startedAt = begun
  const completionPlan = completionCheck ? path.join(root, "completion-plan.json") : undefined
  if (completionPlan) {
    const graph = readTaskGraph(execution)!
    const immutable = await Promise.all(
      fixture.scaffold
        .filter((file) => file.startsWith("app/"))
        .map(async (file) => ({
          file: file.slice("app/".length),
          sha256: new Bun.CryptoHasher("sha256")
            .update(await Bun.file(path.join(workspace, file)).arrayBuffer())
            .digest("hex"),
        })),
    )
    const scopes = isolatedVerification
      ? await Bun.file(path.join(workspace, "app/support/verification-scopes.json")).json()
      : undefined
    const plans = graph.tasks.map((task) => {
      const group = schemaUnits ? schemaGroups.find((group) => group === task.id) : undefined
      return {
        executionID: execution.id,
        taskID: task.id,
        specHash: taskSpecHash(task),
        project: workspace,
        workdir: path.join(workspace, "app"),
        evidence: path.join(
          group ? unitScratch[group]! : task.id === "schema" ? schemaScratch! : scratch,
          "../evidence",
        ),
        command: group
          ? `bun support/verify-${group}.ts`
          : task.id === "schema"
            ? "bun support/verify-schema.ts"
            : "bun support/verify.ts",
        timeoutMs: 300_000,
        immutable,
        ...(group && scopes ? { inputScope: scopes[group] } : {}),
        ...(schemaUnits
          ? { upstream: task.dependencies ?? [] }
          : deliveryStages && task.id === "assembly"
            ? { upstream: ["schema"] }
            : {}),
        steps: (group
          ? schemaUnitSteps(group)
          : schemaUnits
            ? schemaAssemblySteps
            : task.id === "schema"
              ? [...schemaStageSteps, ...(schemaCoverageGate ? [schemaCoverageStep] : [])]
              : [...regressionVerificationSteps, ...(counterexampleGate ? [counterexampleStep] : [])]
        ).map((step) => ({ name: step.name, args: step.args })),
      }
    })
    await Bun.write(completionPlan, JSON.stringify(deliveryStages ? plans : plans[0], null, 2))
    await Promise.all(plans.map((plan) => mkdir(plan.evidence, { recursive: true })))
    report.completionPlanSHA256 = new Bun.CryptoHasher("sha256")
      .update(await Bun.file(completionPlan).arrayBuffer())
      .digest("hex")
  }
  const host = await startPlanningBenchmarkHost(
    root,
    executable,
    "high",
    { baseURL: `http://127.0.0.1:${bridge.port}/v1`, sessionID },
    roleEfforts,
    completionPlan,
  )
  handles.push(host)
  if (begun) report.hostStartupMs = Date.now() - begun
  report.hostSHA256 = host.executableSHA256
  if (roleEfforts) {
    const agents = (await host.request("/agent")) as Array<{
      name: string
      model?: { providerID: string; modelID: string }
      variant?: string
      permission: unknown[]
    }>
    report.effectiveRoles = Object.entries(roleEfforts).map(([name, variant]) => {
      const agent = agents.find((agent) => agent.name === name)
      assert.ok(agent, `Missing configured role ${name}`)
      assert.equal(agent.variant, variant)
      assert.deepEqual(agent.model, { providerID: "tiaohe", modelID: "gpt-5.6-luna" })
      return { name, variant: agent.variant, model: agent.model, permission: agent.permission }
    })
  }
  if (execute) {
    assert.ok(begun)
    const resumed = await host.request("/experimental/coordinator/control", {
      sessionID: host.id,
      executionID: execution.id,
      action: "resume",
      ...(repair ? { allowUnchanged: true } : {}),
      reason: "User-authorized isolated review mechanism comparison",
    })
    report.resume = resumed
    assert.ok(
      resumed && typeof resumed === "object" && "ok" in resumed && resumed.ok === true,
      `Coordinator did not accept resume: ${JSON.stringify(resumed)}`,
    )
    while (Date.now() - begun < 1_500_000) {
      await Bun.sleep(5000)
      const current = getCoordinatorExecution(workspace, execution.id)!
      const jobs = listCoordinatorJobs(current, Infinity)
      if (repair) {
        const initial = jobs.find((job) => job.id !== "fixture-schema-submission")
        assert.ok(!initial || initial.role === "reviewer", "Repair fixture must first dispatch an independent Reviewer")
      }
      const runtime = readTaskRuntime(current, readTaskGraph(current)!)
      await Bun.write(path.join(root, "snapshot.json"), JSON.stringify({ execution: current, jobs, runtime }, null, 2))
      console.log(
        JSON.stringify({
          root,
          elapsedMs: Date.now() - begun,
          status: current.status,
          jobs: jobs.map((job) => ({ id: job.id, role: job.role, status: job.status })),
        }),
      )
      if (current.status === "cancelled" || Object.values(runtime.tasks).some((task) => task.state.kind === "blocked"))
        throw new Error("Execution cancelled or blocked")
      if (current.status !== "completed") continue
      report.workflowCompletedAt ??= Date.now()
      const db = new Database(path.join(root, "home/test.db"), { readonly: true })
      const inputs = db
        .query<
          { id: string; text: string; promoted_seq: number | null; cancelled_seq: number | null },
          [string]
        >("SELECT id,json_extract(prompt,'$.text') text,promoted_seq,cancelled_seq FROM session_input WHERE session_id=?")
        .all(host.id)
      const completions = inputs.filter(
        (input) =>
          input.text?.includes(`<task-id>${execution.id}</task-id>`) &&
          input.text.includes("<status>completed</status>"),
      )
      assert.ok(completions.length <= 1, "Duplicate completion admission")
      const delivery = readPlanningMainReplies(db, host.id).find(
        (row) => row.parentID === completions[0]?.id && row.completed && row.text.trim(),
      )
      db.close()
      if (!delivery || inputs.some((input) => input.promoted_seq === null && input.cancelled_seq === null)) continue
      await host.request(`/api/session/${host.id}/wait`, {})
      report.delivery = delivery
      report.elapsedThroughDeliveryMs = Date.now() - begun
      if (deliveryStages) {
        const assembly = readTaskGraph(current)!.tasks.find((task) => task.id === "assembly")!
        assert.ok(
          await loadCompletionPlan(completionPlan!, {
            executionID: execution.id,
            taskID: assembly.id,
            specHash: taskSpecHash(assembly),
            project: workspace,
          }),
          "Final upstream acceptance binding is missing",
        )
        report.upstreamIntegrity = true
      }
      const acceptance = path.join(root, "acceptance.ts")
      await Bun.write(
        acceptance,
        "import { acceptSchema } from './harness/fixtures/workflow-benchmark/schema-acceptance.ts'\nconsole.log(JSON.stringify(await acceptSchema(process.argv[2]!)))\n",
      )
      const child = Bun.spawn([process.execPath, acceptance, workspace], {
        cwd: workspace,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 300_000,
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      report.acceptance = { stdout, stderr, exitCode }
      const standalone =
        exitCode === 0
          ? await checkSchemaWithoutContract(
              workspace,
              path.join(root, "harness/fixtures/workflow-benchmark/schema-acceptance.ts"),
              root,
            )
          : undefined
      report.standalone = standalone
      const schemaCoverageResult =
        schemaCoverage && exitCode === 0 && standalone?.exitCode === 0
          ? await runSchemaCoverage(path.join(workspace, "app"), schemaScratch!, schemaTables)
          : undefined
      if (schemaCoverage) report.schemaCoverageAcceptance = schemaCoverageResult
      report.elapsedThroughAcceptanceMs = Date.now() - begun
      const scaffold = report.scaffold as Array<{ file: string; sha256: string }>
      report.scaffoldUnchanged = (
        await Promise.all(
          scaffold.map(
            async (item) =>
              new Bun.CryptoHasher("sha256")
                .update(await Bun.file(path.join(workspace, item.file)).arrayBuffer())
                .digest("hex") === item.sha256,
          ),
        )
      ).every(Boolean)
      report.passed =
        exitCode === 0 &&
        standalone?.exitCode === 0 &&
        report.scaffoldUnchanged &&
        (!schemaCoverage || schemaCoverageResult?.passed === true)
      break
    }
    if (!report.delivery) throw new Error("Delivery deadline reached; partial evidence retained")
  }
  if (!execute) report.passed = true
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error)
  report.passed = false
} finally {
  report.transportDrain = await bridge.drain(120_000).catch((error) => ({ drained: false, error: String(error) }))
  if (!(report.transportDrain as { drained: boolean }).drained) {
    report.passed = false
    report.error ??= "Provider responses did not finish within cleanup drain; usage remains unresolved"
  }
  for (const host of handles) {
    if (!report.passed && execute)
      for (const execution of executions)
        await host
          .request("/experimental/coordinator/control", {
            sessionID: host.id,
            executionID: execution.id,
            action: "pause",
            reason: "Isolated experiment ended; preserve evidence",
          })
          .catch((error) => {
            report.pauseError = String(error)
          })
    await host
      .stop()
      .then((count) => {
        report.hostsRemaining = count
      })
      .catch((error) => {
        report.cleanupError = String(error)
        report.passed = false
      })
  }
  report.transport = await bridge.close()
  report.finishedAt = Date.now()
  if (execute && roleEfforts && report.passed) {
    report.roleEffortAudit = await auditRoleEfforts(root, roleEfforts).catch((error) => {
      report.passed = false
      return { passed: false, error: String(error) }
    })
  }
  if (!execute && (report.transport as { providerRequests: number }).providerRequests !== 0) {
    report.passed = false
    report.error ??= "Preflight unexpectedly forwarded a provider request; retain all evidence and unknown usage"
  }
  report.executions = executions.map((execution) => ({
    execution: getCoordinatorExecution(workspace, execution.id),
    jobs: listCoordinatorJobs(execution, Infinity),
    usage: listCoordinatorJobUsage(execution),
    events: readCoordinatorEvents(execution),
  }))
  report.jobs = executions.flatMap((execution) => listCoordinatorJobs(execution, Infinity))
  report.usage = executions.flatMap((execution) => listCoordinatorJobUsage(execution))
  if (repair && execute) {
    const execution = executions[0]!
    const events = readCoordinatorEvents(execution)
    const jobs = listCoordinatorJobs(execution, Infinity)
    const failure = events.find((event) => event.type === "review_audit" && event.payload.verdict === "FAIL")
    const worker = jobs.find((job) => job.role === "worker" && job.id !== "fixture-schema-submission")
    const accepted = events.find(
      (event) =>
        event.type === "review_audit" &&
        event.payload.verdict === "PASS" &&
        failure &&
        event.created_at >= failure.created_at,
    )
    const valid =
      !!failure &&
      !!worker &&
      !!accepted &&
      (worker.started_at ?? 0) >= failure.created_at &&
      accepted.created_at >= (worker.finished_at ?? Infinity)
    report.repairChain = { failure, worker, accepted, valid }
    if (!valid) {
      report.passed = false
      report.error ??= "Real FAIL -> repair Worker -> independent PASS was not observed"
    }
  }
  await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ root, passed: report.passed, error: report.error, phase: "finished" }))
  if (!report.passed) process.exitCode = 1
}
