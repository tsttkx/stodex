import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Database } from "bun:sqlite"
import { prepareSchemaBenchmark } from "./fixtures/workflow-benchmark/schema-graph"
import { checkSchemaWithoutContract } from "./fixtures/workflow-benchmark/schema-contract-isolation"
import { startPlanningBenchmarkHost } from "./fixtures/workflow-benchmark/planning-host"
import { readPlanningMainReplies } from "./fixtures/workflow-benchmark/planning-records"
import { listPlanningQuestions, replyPlanningQuestion } from "./fixtures/workflow-benchmark/planning-questions"
import { hasBlueprintApproval, validatePlanningConfirmation } from "./fixtures/workflow-benchmark/planning-confirmation"
import { auditWorkflowSessionUsage } from "./workflow-session-usage-audit"
import {
  listCoordinatorExecutions,
  listCoordinatorJobs,
  listCoordinatorJobUsage,
  readTaskGraph,
  readTaskRuntime,
  readCoordinatorEvents,
} from "../src/tool/coordinator-state"

const label = process.argv[2]
const executable = process.argv[3]
const variant = process.argv[4] ?? "high"
assert.ok(label && /^[a-z0-9-]+$/.test(label), "Supply an isolated benchmark label")
assert.ok(executable, "Supply a pinned session-host executable")
assert.ok(variant === "high" || variant === "medium")
const root = path.resolve(`D:/stodex-tests/workflow-plan-${label}-${Date.now()}`)
await mkdir(root)
const workspace = path.join(root, "workspace")
const fixture = await prepareSchemaBenchmark(workspace, root, false, "contract-metadata")
// The fixture's fixed graph is deliberately never published. Real agents own
// intake, blueprint, confirmation, task decomposition and graph publication.
await Bun.write(
  path.join(workspace, "AGENTS.md"),
  "Isolated Static Workflow evaluation. Implement the public app/CONTRACT.md. Dependencies are preinstalled; do not install packages or use network tools. Preserve supplied scaffold/support files and use the existing role/permission boundaries.\n",
)
const scaffold = await Promise.all(
  fixture.scaffold.map(async (file) => ({
    file,
    sha256: new Bun.CryptoHasher("sha256")
      .update(await Bun.file(path.join(workspace, file)).arrayBuffer())
      .digest("hex"),
  })),
)
const sources = await Promise.all(
  [
    "workflow-planning-benchmark.ts",
    "workflow-session-usage-audit.ts",
    ...[
      "schema-contract.ts",
      "schema-acceptance.ts",
      "schema-api.ts",
      "schema-support.ts",
      "schema-typecheck.ts",
      "schema-contract-data.ts",
      "schema-contract-isolation.ts",
      "schema-graph.ts",
      "contract-metadata.ts",
      "planning-host.ts",
      "planning-confirmation.ts",
      "planning-records.ts",
      "planning-questions.ts",
    ].map((file) => `fixtures/workflow-benchmark/${file}`),
  ].map(async (file) => {
    const bytes = await Bun.file(path.join(import.meta.dir, file)).arrayBuffer()
    await Bun.write(path.join(root, "harness", file), bytes)
    return { file, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") }
  }),
)
const prompt =
  "使用 Static Workflow 完整交付 app/CONTRACT.md 规定的 17 表 Drizzle/SQLite 数据模块、正式迁移、openDatabase、事务性幂等 seed、真实测试和 README。由真实 Coordinator 串联 Intake、Architect、蓝图确认和执行，不要由 Main 直接实现业务文件。按现有独立审查及权限规则执行，合理划分可独立验收任务，保留真实依赖和单一写入边界。阶段和任务标题使用简短英文。预装依赖与只读 support 不得修改。support/check-metadata.ts 只适用于完整交付验收，不能在下游模块尚未完成时对局部任务运行。蓝图需要确认时使用标准 question；本任务没有预先确认任何具体蓝图。完成后在主会话给出实际交付、验证结果和仍存在的限制。"
await Bun.write(path.join(root, "prompt.txt"), prompt)
const report: Record<string, unknown> = {
  root,
  label,
  scenario: "schema-planned",
  model: "tiaohe/gpt-5.6-luna",
  variant,
  scope:
    "Real Main -> Coordinator -> Intake -> Architect -> reviewed question -> model-published graph -> execution -> Main delivery. No fixed graph publication by the harness.",
  preparationMs: fixture.preparationMs,
  sources,
  scaffold,
  passed: false,
}
const decisions: Array<Awaited<ReturnType<typeof validatePlanningConfirmation>>> = []
const pending = new Set<string>()
const timeline: unknown[] = []
await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
const host = await startPlanningBenchmarkHost(root, executable, variant).catch(async (error) => {
  report.error = String(error)
  await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
  throw error
})
Object.assign(report, { sessionID: host.id, hostExecutable: host.executable, hostSHA256: host.executableSHA256 })
const started = Date.now()
report.promptAdmittedAt = started
console.log(JSON.stringify({ phase: "starting", root, sessionID: host.id }))
try {
  report.admission = await host.request(`/api/session/${host.id}/prompt`, {
    prompt: { text: prompt, execution: { interactive: true } },
  })
  while (Date.now() - started < 45 * 60_000) {
    await Bun.sleep(5000)
    const db = new Database(path.join(root, "home/test.db"), { readonly: true })
    const sessions = new Map(
      db
        .query<{ id: string; role: string | null }, [string]>(
          "WITH RECURSIVE tree(id) AS (SELECT id FROM session WHERE id=? UNION SELECT session.id FROM session JOIN tree ON session.parent_id=tree.id) SELECT session.id,COALESCE(json_extract(session.metadata,'$.staticWorkflow.role'),session.agent) role FROM session JOIN tree ON session.id=tree.id",
        )
        .all(host.id)
        .map((row) => [row.id, row.role]),
    )
    const texts = readPlanningMainReplies(db, host.id)
    const inputs = db
      .query<
        { id: string; text: string; promoted_seq: number | null },
        [string]
      >("SELECT id,json_extract(prompt,'$.text') text,promoted_seq FROM session_input WHERE session_id=? ORDER BY admitted_seq DESC")
      .all(host.id)
    db.close()
    const questions = await listPlanningQuestions(host.request)
    for (const entry of questions.filter((entry) => sessions.has(entry.question.sessionID))) {
      const question = entry.question
      const key = new Bun.CryptoHasher("sha256").update(JSON.stringify(question)).digest("hex")
      if (!pending.has(key)) {
        await Bun.write(
          path.join(root, "questions", `${key}.json`),
          JSON.stringify({ receivedAt: Date.now(), protocol: entry.protocol, questionSHA256: key, question }, null, 2),
        )
        pending.add(key)
        console.log(
          JSON.stringify({
            phase: "question",
            file: path.join(root, "questions", `${key}.json`),
            answerFile: path.join(root, "answers", `${key}.json`),
          }),
        )
      }
      const answer = Bun.file(path.join(root, "answers", `${key}.json`))
      if (!(await answer.exists()) || decisions.some((decision) => decision.questionSHA256 === key)) continue
      const decision = await validatePlanningConfirmation(workspace, question, await answer.json())
      if (decision.kind === "blueprint") {
        assert.equal(
          sessions.get(question.sessionID),
          "coordinator",
          "Blueprint confirmation must come from the real Coordinator",
        )
        const before = listCoordinatorExecutions(workspace, host.id)
        assert.equal(before.length, 1, "Review a concrete execution before answering")
        assert.equal(before[0]!.graph_revision, 0, "Graph was already published before blueprint approval")
        assert.ok(
          !listCoordinatorJobs(before[0]!, Infinity).some((job) => job.role === "worker" || job.role === "reviewer"),
          "Execution began before blueprint approval",
        )
      }
      await replyPlanningQuestion(host.request, entry, decision.reply)
      decisions.push(decision)
      await Bun.write(path.join(root, "decisions.json"), JSON.stringify(decisions, null, 2))
    }
    const executions = listCoordinatorExecutions(workspace, host.id)
    assert.ok(executions.length <= 1, "Unexpected extra workflow; preserve this run as a protocol failure")
    const execution = executions[0]
    if (execution && execution.graph_revision > 0)
      assert.ok(hasBlueprintApproval(decisions), "Task graph published without reviewed blueprint confirmation")
    const graph = execution ? readTaskGraph(execution) : undefined
    const runtime = execution && graph ? readTaskRuntime(execution, graph) : undefined
    const jobs = execution ? listCoordinatorJobs(execution, Infinity) : []
    const event = {
      at: Date.now(),
      executionID: execution?.id,
      status: execution?.status,
      revision: execution?.graph_revision,
      tasks: runtime
        ? Object.fromEntries(Object.entries(runtime.tasks).map(([key, value]) => [key, value.state.kind]))
        : {},
      jobs: jobs.map((job) => ({ id: job.id, role: job.role, status: job.status })),
      pendingQuestions: questions.length,
    }
    timeline.push(event)
    await Bun.write(path.join(root, "timeline.json"), JSON.stringify(timeline, null, 2))
    console.log(
      JSON.stringify({ phase: "running", elapsedSeconds: Math.round((Date.now() - started) / 1000), ...event }),
    )
    if (!execution) continue
    if (
      execution.status === "cancelled" ||
      Object.values(runtime?.tasks ?? {}).some((task) => task.state.kind === "blocked")
    )
      throw new Error("Workflow cancelled or blocked; retain actual failure evidence")
    if (execution.status !== "completed") continue
    report.workflowCompletedObservedAt ??= Date.now()
    const completion = inputs.find(
      (input) =>
        input.promoted_seq !== null &&
        input.text.includes(`<coordinator-event execution="${execution.id}" status="completed">`),
    )
    const summary =
      completion &&
      texts.find((message) => message.parentID === completion.id && message.completed && message.text.trim())
    if (!summary) continue
    report.delivery = summary
    report.deliveryFinishedAt = summary.completed
    const acceptance = path.join(root, "acceptance.ts")
    await Bun.write(
      acceptance,
      "import {acceptSchema} from './harness/fixtures/workflow-benchmark/schema-acceptance.ts'\nconsole.log(JSON.stringify(await acceptSchema(process.argv[2]!)))\n",
    )
    const accepted = Bun.spawnSync([process.execPath, acceptance, workspace], {
      cwd: workspace,
      stdout: "pipe",
      stderr: "pipe",
    })
    report.acceptance = {
      exitCode: accepted.exitCode,
      stdout: accepted.stdout.toString(),
      stderr: accepted.stderr.toString(),
    }
    const standalone =
      accepted.exitCode === 0
        ? await checkSchemaWithoutContract(
            workspace,
            path.join(root, "harness/fixtures/workflow-benchmark/schema-acceptance.ts"),
            root,
          )
        : undefined
    report.standalone = standalone
    report.acceptanceFinishedAt = Date.now()
    const unchanged = (
      await Promise.all(
        scaffold.map(
          async (item) =>
            new Bun.CryptoHasher("sha256")
              .update(await Bun.file(path.join(workspace, item.file)).arrayBuffer())
              .digest("hex") === item.sha256,
        ),
      )
    ).every(Boolean)
    report.scaffoldUnchanged = unchanged
    report.passed =
      accepted.exitCode === 0 && standalone?.exitCode === 0 && unchanged && hasBlueprintApproval(decisions)
    break
  }
  if (!report.delivery)
    throw new Error("Benchmark exceeded 45-minute prompt-to-delivery bound; partial evidence retained")
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error)
  report.passed = false
} finally {
  report.elapsedMs = Date.now() - started
  report.decisions = decisions
  const executions = listCoordinatorExecutions(workspace, host.id)
  report.executions = executions.map((execution) => ({
    ...execution,
    graph: readTaskGraph(execution),
    events: readCoordinatorEvents(execution),
  }))
  if (!report.passed) {
    for (const execution of executions.filter((execution) =>
      ["active", "paused", "pausing"].includes(execution.status),
    ))
      await host
        .request("/experimental/coordinator/control", {
          sessionID: host.id,
          executionID: execution.id,
          action: "cancel_execution",
          reason: "Isolated full-chain benchmark ended; preserve all evidence",
        })
        .catch((error) => {
          report.cancelError = String(error)
        })
    await host.request(`/api/session/${host.id}/interrupt`, {}).catch((error) => {
      report.interruptError = String(error)
    })
  }
  await host
    .stop()
    .then((remaining) => {
      report.hostsRemaining = remaining
    })
    .catch((error) => {
      report.cleanupError = String(error)
      report.passed = false
    })
  const jobs = executions.flatMap((execution) => listCoordinatorJobs(execution, Infinity))
  const usage = executions.flatMap((execution) => listCoordinatorJobUsage(execution))
  report.jobs = jobs
  report.usage = usage
  report.usageCompleteness = {
    complete: jobs.every((job) => job.status === "completed" && usage.some((item) => item.job_id === job.id)),
    note: "All provider turns are separately reconciled by the session usage audit; unknown usage is not zero cost.",
  }
  await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
  const database = new Database(path.join(root, "home/test.db"), { readonly: true })
  const models = database
    .query<
      { provider: string; model: string; variant: string },
      []
    >("SELECT DISTINCT json_extract(data,'$.providerID') provider,json_extract(data,'$.modelID') model,json_extract(data,'$.variant') variant FROM message WHERE json_extract(data,'$.role')='assistant' UNION SELECT DISTINCT json_extract(data,'$.model.providerID') provider,json_extract(data,'$.model.id') model,json_extract(data,'$.model.variant') variant FROM session_message WHERE type='assistant'")
    .all()
  database.close()
  report.observedModels = models
  const usageAudit = await auditWorkflowSessionUsage(root)
  await Bun.write(path.join(root, "session-usage-audit.json"), JSON.stringify(usageAudit, null, 2))
  report.accountingComplete = usageAudit.complete && usageAudit.consistent
  report.allRolesObserved = ["main", "coordinator", "intake", "architect", "worker", "reviewer"].every((role) =>
    usageAudit.roles.some((item) => item.role === role && item.turns > 0),
  )
  if (
    report.passed &&
    (!report.allRolesObserved ||
      !models.length ||
      models.some(
        (model) => model.provider !== "tiaohe" || model.model !== "gpt-5.6-luna" || model.variant !== variant,
      ))
  ) {
    report.passed = false
    report.error = "Missing real planning role or unexpected provider/model/effort"
  }
  await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
  console.log(
    JSON.stringify({
      phase: "finished",
      root,
      passed: report.passed,
      error: report.error,
      accountingComplete: report.accountingComplete,
    }),
  )
  if (!report.passed) process.exitCode = 1
}
