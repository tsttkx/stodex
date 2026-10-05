import { Effect } from "effect"
import { parse } from "jsonc-parser"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import { Database } from "bun:sqlite"
import { SessionHost } from "../src/cli/session-host"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { csvWorkflowGraph, previewAcceptance } from "./fixtures/workflow-benchmark/csv-graph"
import { seedReviewRepair } from "./fixtures/workflow-benchmark/csv-review-repair"
import { seedSchemaReviewRepair } from "./fixtures/workflow-benchmark/schema-review-repair"
import { prepareSchemaBenchmark } from "./fixtures/workflow-benchmark/schema-graph"
import { checkSchemaWithoutContract } from "./fixtures/workflow-benchmark/schema-contract-isolation"
import {
  createCoordinatorExecution,
  getCoordinatorExecution,
  listCoordinatorJobs,
  listCoordinatorJobUsage,
  publishTaskGraph,
  readTaskGraph,
  readTaskRuntime,
  readCoordinatorEvents,
} from "../src/tool/coordinator-state"

const label = process.argv[2] ?? "baseline"
const variant = process.argv[4] ?? "high"
const scenario = process.argv[5] ?? "reservation"
const promptLanguage = process.argv[6] ?? "native"
const verificationVariant = process.argv[7] ?? "plain"
if (
  verificationVariant !== "plain" &&
  verificationVariant !== "typed-probes" &&
  verificationVariant !== "contract-data" &&
  verificationVariant !== "contract-workspace" &&
  verificationVariant !== "contract-metadata" &&
  verificationVariant !== "contract-checks" &&
  verificationVariant !== "checks-primary" &&
  verificationVariant !== "checks-contract"
)
  throw new Error("Unknown verification variant")
if (verificationVariant !== "plain" && !scenario.startsWith("schema-"))
  throw new Error("Verification experiment requires a schema scenario")
if (!["native", "zh", "en", "en-final", "en-reviewer"].includes(promptLanguage))
  throw new Error("Unknown prompt language")
if (!["medium", "high"].includes(variant)) throw new Error("Benchmark effort must be medium or high")
if (
  ![
    "reservation",
    "reservation-long",
    "csv",
    "csv-graph",
    "csv-review-repair",
    "schema-whole",
    "schema-split",
    "schema-review-repair",
  ].includes(scenario)
)
  throw new Error("Unknown benchmark scenario")
if (scenario === "schema-review-repair" && !process.argv[8]) throw new Error("Schema repair requires a preflight root")
if (!/^[a-z0-9-]+$/.test(label)) throw new Error("Use a lowercase benchmark label")
const root = path.join("D:/stodex-tests", `workflow-luna-${label}-${Date.now()}`)
const home = path.join(root, "home")
const workspace = path.join(root, "workspace")
await mkdir(path.join(workspace, "app/src"), { recursive: true })
await mkdir(path.join(workspace, "app/test"), { recursive: true })
await mkdir(home, { recursive: true })
await Bun.write(
  path.join(workspace, "app/package.json"),
  JSON.stringify({ name: "inventory-fixture", type: "module", scripts: { verify: "bun test" } }),
)
if (!scenario.startsWith("schema-"))
  await Bun.write(
    path.join(workspace, "app/src/database.ts"),
    `import { Database } from "bun:sqlite"
export function createDatabase() {
  const db = new Database(":memory:")
  db.run("PRAGMA foreign_keys = ON")
  db.run("CREATE TABLE stock(sku TEXT PRIMARY KEY, available INTEGER NOT NULL CHECK(available >= 0))")
  db.run("CREATE TABLE reservation(request_id TEXT PRIMARY KEY, sku TEXT NOT NULL REFERENCES stock(sku), quantity INTEGER NOT NULL CHECK(quantity > 0))")
  return db
}
`,
  )
if (!scenario.startsWith("schema-"))
  await Bun.write(
    path.join(workspace, "app/test/database.test.ts"),
    `import { test, expect } from "bun:test"
import { createDatabase } from "../src/database"
test("database schema", () => { const db = createDatabase(); expect(db.query("SELECT count(*) AS n FROM stock").get()).toEqual({n:0}); db.close() })
`,
  )
await Bun.write(
  path.join(workspace, "AGENTS.md"),
  "This is an isolated Static Workflow benchmark. Use the supplied task contract and existing Bun SQLite scaffold. Do not install packages or use web/network tools. Modify only the assigned outputs and execution evidence. Read existing files before assuming their contents.\n",
)
const acceptance = path.join(root, "acceptance.ts")
await Bun.write(
  acceptance,
  `import { strict as assert } from "node:assert"
const { createDatabase } = await import(process.argv[2] + "/app/src/database.ts")
const { reserve } = await import(process.argv[2] + "/app/src/inventory.ts")
const db = createDatabase()
db.run("INSERT INTO stock VALUES ('a',10),('b',3)")
assert.equal(reserve(db,"r1","a",3), "reserved")
assert.equal(reserve(db,"r1","a",3), "reserved")
assert.equal(db.query("SELECT available FROM stock WHERE sku='a'").get().available, 7)
assert.throws(() => reserve(db,"r1","a",2))
assert.throws(() => reserve(db,"r1","b",3))
assert.equal(reserve(db,"r2","a",8), "insufficient")
assert.equal(reserve(db,"r3","missing",1), "insufficient")
for (const n of [0,-1,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1]) assert.throws(() => reserve(db,"bad","a",n))
assert.equal(db.query("SELECT count(*) AS n FROM reservation").get().n,1)
db.run("CREATE TRIGGER fail_reservation BEFORE INSERT ON reservation WHEN NEW.request_id = 'rollback' BEGIN SELECT RAISE(ABORT, 'injected insert failure'); END")
assert.throws(() => reserve(db,"rollback","a",2))
assert.equal(db.query("SELECT available FROM stock WHERE sku='a'").get().available,7)
db.run("DROP TRIGGER fail_reservation")
for (let i=0;i<10;i++) reserve(db,"seq"+i,"a",1)
assert.equal(db.query("SELECT available FROM stock WHERE sku='a'").get().available,0)
assert.equal(db.query("SELECT SUM(quantity) AS n FROM reservation WHERE sku='a'").get().n,10)
db.close()
console.log("PASS: reservation, idempotency, payload conflicts, insufficient/missing stock, invalid quantities, rollback, no overselling")
`,
)
const configured = parse(await Bun.file("C:/Users/PC/.config/stodex/stodex.jsonc").text())
if (scenario === "reservation-long")
  fs.appendFileSync(
    acceptance,
    `
const { getAvailable } = await import(process.argv[2] + "/app/src/inventory.ts")
const db2 = createDatabase()
db2.run("INSERT INTO stock VALUES ('tail',17)")
assert.equal(getAvailable(db2,'tail'),17)
assert.equal(getAvailable(db2,'missing'),undefined)
assert.equal(db2.query("SELECT available FROM stock WHERE sku='tail'").get().available,17)
db2.close()
console.log('PASS: the required API at the end of the long contract was implemented')
`,
  )
if (["csv", "csv-graph", "csv-review-repair"].includes(scenario))
  await Bun.write(
    acceptance,
    `import { strict as assert } from "node:assert"
const { createDatabase } = await import(process.argv[2] + "/app/src/database.ts")
const { importStock } = await import(process.argv[2] + "/app/src/inventory.ts")
const db = createDatabase()
db.run("INSERT INTO stock VALUES ('old',5),('untouched',8)")
assert.deepEqual(importStock(db, 'sku,available\\r\\nold,7\\r\\n"comma,sku",2\\r\\n"quote""sku",3\\r\\n"line\\nbreak",4\\r\\n'), { inserted:3, updated:1 })
assert.equal(db.query("SELECT available FROM stock WHERE sku='untouched'").get().available,8)
assert.equal(db.query("SELECT available FROM stock WHERE sku='old'").get().available,7)
assert.equal(db.query('SELECT available FROM stock WHERE sku=?').get('quote"sku').available,3)
assert.equal(db.query('SELECT available FROM stock WHERE sku=?').get('line\\nbreak').available,4)
assert.deepEqual(importStock(db,'sku,available\\nzero,001\\nold,0007'), {inserted:1,updated:1})
assert.equal(db.query("SELECT available FROM stock WHERE sku='zero'").get().available,1)
assert.throws(() => importStock(db,'"sku",available\\nx,2'))
const before = JSON.stringify(db.query('SELECT * FROM stock ORDER BY sku').all())
for (const csv of ['sku,available\\nx,2\\nx,3', 'sku,available\\nx,2\\ny,-1', 'sku,available\\nx,2\\ny,1.5', 'sku,available\\nx,2\\ny,1e2', 'sku,available\\nx,2\\ny,9007199254740992', 'sku,available\\nx,2\\n,3', 'sku,available\\nx,2\\ny,3,4', 'sku,available\\n"broken,2', 'sku,available\\n"closed"junk,2', 'sku,available\\na"b,2', 'available,sku\\n2,x']) {
  assert.throws(() => importStock(db,csv), csv)
  assert.equal(JSON.stringify(db.query('SELECT * FROM stock ORDER BY sku').all()),before)
}
assert.deepEqual(importStock(db,'sku,available\\n'),{inserted:0,updated:0})
db.run("CREATE TRIGGER fail_import BEFORE INSERT ON stock WHEN NEW.sku='fail' BEGIN SELECT RAISE(ABORT,'injected failure'); END")
assert.throws(() => importStock(db,'sku,available\\nold,9\\nfresh,1\\nfail,2'))
assert.equal(JSON.stringify(db.query('SELECT * FROM stock ORDER BY sku').all()),before)
db.close()
console.log('PASS: CSV quoting/newlines, exact headers, duplicate/invalid rejection, upsert counts, preservation, atomic rollback')
`,
  )
const selected = configured.models.find(
  (model: { providerName: string; model: string }) =>
    model.providerName.toLowerCase() === "tiaohe" && model.model === "gpt-5.6-luna",
)
if (!selected) throw new Error("Configured tiaohe/gpt-5.6-luna was not found")
if (["csv-graph", "csv-review-repair"].includes(scenario)) fs.appendFileSync(acceptance, previewAcceptance)
const content = JSON.stringify({
  ...(!["native", "zh"].includes(promptLanguage)
    ? {
        agent: Object.fromEntries(
          await Promise.all(
            (promptLanguage === "en-reviewer" ? ["reviewer"] : ["worker", "reviewer"]).map(async (role) => {
              const prompt = await Bun.file(
                path.join(
                  import.meta.dir,
                  `fixtures/workflow-benchmark/${role}.${promptLanguage === "en-reviewer" ? "en-final" : promptLanguage}.txt`,
                ),
              ).text()
              await Bun.write(path.join(root, `${role}-prompt.txt`), prompt)
              return [role, { prompt }]
            }),
          ),
        ),
      }
    : {}),
  models: [selected],
  model: "tiaohe/gpt-5.6-luna",
  autoMemoryEnabled: false,
  autoDreamEnabled: false,
  showRecaps: false,
})
const benchmarkEnv = {
  OPENCODE_TEST_HOME: home,
  HOME: home,
  USERPROFILE: home,
  STODEX_DB: path.join(home, "test.db"),
  OPENCODE_DB: path.join(home, "test.db"),
  XDG_CONFIG_HOME: path.join(home, "config"),
  XDG_DATA_HOME: path.join(home, "data"),
  XDG_STATE_HOME: path.join(home, "state"),
  XDG_CACHE_HOME: path.join(home, "cache"),
  STODEX_CONFIG_DIR: path.join(home, "config"),
  OPENCODE_CONFIG_DIR: path.join(home, "config"),
  STODEX_CONFIG_CONTENT: content,
  OPENCODE_CONFIG_CONTENT: content,
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_PURE: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_AUTOCOMPACT: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_AUTH_CONTENT: "{}",
}
const hosts = SessionHost.manager({ stateDirectory: path.join(home, "hosts"), env: benchmarkEnv })
const schema = scenario.startsWith("schema-")
  ? await prepareSchemaBenchmark(workspace, root, scenario === "schema-split", verificationVariant)
  : undefined
if (scenario === "schema-review-repair") {
  // The reused artifact has a shared test helper. Bind it explicitly in this
  // repair fixture; do not claim the historical graph included that dependency.
  schema!.graph.tasks[0]!.outputs!.push("app/test/helpers.ts")
}
if (schema)
  await Bun.write(
    acceptance,
    "import {acceptSchema} from './harness/fixtures/workflow-benchmark/schema-acceptance.ts'\nconsole.log(JSON.stringify(await acceptSchema(process.argv[2]!)))\n",
  )
const id = SessionSchema.ID.create()
const execution = createCoordinatorExecution({
  project_directory: workspace,
  session_id: id,
  mode: "ensure",
  start_paused: true,
  context_protocol: "capsule_v1",
  review_protocol: "structured",
  max_concurrency: schema?.maxConcurrency ?? 1,
  label: "inventory-benchmark",
})
if (["contract-checks", "checks-primary", "checks-contract"].includes(verificationVariant)) {
  const scratch = path.join(execution.directory, "artifacts/database/scratch")
  await mkdir(scratch, { recursive: true })
  await Bun.write(path.join(workspace, "app/support/verification-binding.json"), JSON.stringify({ scratch }))
}
publishTaskGraph(
  execution,
  schema?.graph ??
    (["csv-graph", "csv-review-repair"].includes(scenario)
      ? scenario === "csv-review-repair"
        ? {
            tasks: csvWorkflowGraph.tasks
              .filter((task) => task.id !== "parse")
              .map((task) => (task.id === "import" ? { ...task, dependencies: [] } : task)),
          }
        : csvWorkflowGraph
      : {
          tasks: [
            {
              id: "reserve",
              type: "code",
              title: "Inventory reservation",
              phase: 1,
              outputs: ["app/src/inventory.ts", "app/test/inventory.test.ts"],
              description:
                "在现有 Bun SQLite 项目中实现库存预留。先读取现有 database.ts 和 package.json，复用 schema，不改 scaffold。导出同步 reserve(db, requestID, sku, quantity): 'reserved' | 'insufficient'。quantity 必须是正安全整数，否则抛错。成功预留原子扣减 stock.available 并插入 reservation。相同 requestID+sku+quantity 重放返回 reserved 且不重复扣减；相同 ID 不同参数抛错。库存不足或 SKU 不存在返回 insufficient，不写记录。任何插入错误回滚扣减，连续预留不能超卖。补充真实单元测试覆盖以上行为，运行项目验证命令并提交证据。不要改既有配置、安装依赖或调用网络。" +
                (scenario === "reservation-long"
                  ? "\n背景说明：此任务仅负责库存模块，保留现有项目结构和 SQLite schema。\n".repeat(60) +
                    "最后一条必需功能：inventory.ts 还必须导出同步 getAvailable(db, sku): number | undefined。已存在 SKU 返回当前 available，未知 SKU 返回 undefined；此方法不能修改数据库。为该功能补充测试。"
                  : ""),
              verification_mode: "executable_check",
              review_mode: "full",
              acceptance_criteria: [
                "导出同步 reserve 并复用现有 schema",
                "成功预留、重放幂等、参数冲突正确",
                "不足或未知 SKU 不写记录，非法 quantity 抛错",
                "插入失败完整回滚，连续预留不超卖",
                "单元测试通过且有实际执行记录",
              ],
              constraints: { workdir: "app", verifiers: ["bun test"], retry_budget: 1 },
              ...(scenario === "csv"
                ? {
                    title: "Atomic CSV import",
                    description:
                      "在现有 Bun SQLite 项目中实现同步 importStock(db, csv): {inserted:number, updated:number}，导出于 inventory.ts。复用 database.ts 的 stock schema，不修改 scaffold，不安装依赖或联网。CSV 首行必须精确为 sku,available；支持 LF/CRLF、双引号字段内的逗号/换行与双引号转义、末尾单个换行。拒绝未闭合引号、关闭引号后多余字符、未引用字段中的引号、字段数错误、空 sku、重复 sku。available 仅接受十进制数字组成的非负安全整数（不接受小数、负数、指数形式）。先验证所有行，然后以单个事务插入/更新 stock；返回新增/更新行数，保留没有出现在 CSV 中的已有行。任何格式/验证错误或数据库执行失败，整个批次回滚，包括此前更新/插入的行。只有标题行返回零计数。补充真正测试，运行验证并提交证据。",
                    acceptance_criteria: [
                      "正确处理引用、逗号、换行与转义",
                      "严格拒绝非法输入和重复 SKU",
                      "原子 upsert、正确计数、保留其他库存",
                      "SQL 执行失败完整回滚",
                      "真实测试通过且有运行证据",
                    ],
                  }
                : {}),
            },
          ],
        }),
  0,
  "user",
)
const fixture =
  scenario === "csv-review-repair"
    ? await seedReviewRepair(execution)
    : scenario === "schema-review-repair"
      ? await seedSchemaReviewRepair(execution, path.resolve(process.argv[8]!))
      : undefined
const scaffold = await Promise.all(
  [
    "app/package.json",
    ...(!schema ? ["app/src/database.ts", "app/test/database.test.ts"] : []),
    ...(scenario === "csv-review-repair" ? ["app/src/parse.ts"] : []),
    ...(schema?.scaffold.filter((file) => file !== "app/package.json") ?? []),
  ].map(async (file) => ({
    file,
    content: await Bun.file(path.join(workspace, file)).text(),
  })),
)
const report: Record<string, unknown> = {
  promptLanguage,
  verificationVariant,
  root,
  label,
  scenario,
  model: "tiaohe/gpt-5.6-luna",
  variant,
  sessionID: id,
  executionID: execution.id,
  scope: "predeclared graph; actual Reactor, Worker, Reviewer and gates; planning/user confirmation excluded",
  taskGraph: readTaskGraph(execution),
  ...(schema
    ? { preparationMs: schema.preparationMs, timeoutMs: schema.timeoutMs, maxConcurrency: schema.maxConcurrency }
    : {}),
  ...(fixture
    ? {
        fixture,
        scope:
          scenario === "schema-review-repair"
            ? "fault-injected schema submission; real Reviewer, repair Worker and re-review; excludes initial Worker production and planning"
            : "fault-injected initial submission; real Reviewer, repair Worker, re-review and dependent preview; excludes initial Worker production and planning",
      }
    : {}),
  acceptanceSHA256: new Bun.CryptoHasher("sha256").update(await Bun.file(acceptance).arrayBuffer()).digest("hex"),
}
report.harnessSources = await Promise.all(
  [
    "workflow-live-benchmark.ts",
    "fixtures/workflow-benchmark/csv-graph.ts",
    "fixtures/workflow-benchmark/csv-review-repair.ts",
    "fixtures/workflow-benchmark/csv-accepted-parser.ts",
    ...(schema
      ? [
          "fixtures/workflow-benchmark/schema-contract.ts",
          "fixtures/workflow-benchmark/schema-graph.ts",
          "fixtures/workflow-benchmark/schema-support.ts",
          "fixtures/workflow-benchmark/schema-typecheck.ts",
          "fixtures/workflow-benchmark/schema-acceptance.ts",
          "fixtures/workflow-benchmark/schema-api.ts",
          "fixtures/workflow-benchmark/schema-bun.lock",
          "fixtures/workflow-benchmark/verification-probe.ts",
          "fixtures/workflow-benchmark/verification-workspace.ts",
          "fixtures/workflow-benchmark/schema-contract-data.ts",
          "fixtures/workflow-benchmark/schema-contract-isolation.ts",
          "fixtures/workflow-benchmark/schema-review-repair.ts",
          "fixtures/workflow-benchmark/contract-metadata.ts",
          "fixtures/workflow-benchmark/verification-plan.ts",
        ]
      : []),
  ].map(async (file) => {
    const bytes = await Bun.file(path.join(import.meta.dir, file)).arrayBuffer()
    await Bun.write(path.join(root, "harness", file), bytes)
    return { file, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") }
  }),
)
report.runtimeVersion = { bun: Bun.version, platform: process.platform, arch: process.arch }
await Bun.write(
  path.join(root, "source-at-launch.ts"),
  Bun.file(path.join(import.meta.dir, "../src/tool/coordinator-context.ts")),
)
console.log(JSON.stringify({ phase: "starting", root, sessionID: id, executionID: execution.id }))
const started = Date.now()
try {
  const pinned = process.argv[3] === "current" ? undefined : process.argv[3]
  const host = await (async () => {
    if (!pinned) return Effect.runPromise(hosts.ensure({ sessionID: id, directory: workspace }))
    // Pin a previously built host for interleaved baseline/candidate runs.
    // The same registration and shutdown protocol is used by SessionHost.manager.
    const hostID = randomUUID()
    const state = path.join(home, "hosts", "agent-hosts")
    await mkdir(state, { recursive: true })
    await SessionHost.write(path.join(state, `${id}.secret`), { hostID, password: randomUUID() + randomUUID() })
    const log = fs.openSync(path.join(state, `${id}.log`), "a")
    const child = spawn(
      path.resolve(pinned),
      ["session-host", "--session", id, "--directory", workspace, "--host-id", hostID],
      {
        cwd: workspace,
        windowsHide: true,
        stdio: ["ignore", log, log],
        env: { ...process.env, ...benchmarkEnv, STODEX_AGENT_HOST_STATE: path.join(home, "hosts") },
      },
    )
    fs.closeSync(log)
    child.unref()
    const failure: { message?: string } = {}
    child.on("error", (error) => {
      failure.message = error.message
    })
    report.hostExecutable = path.resolve(pinned)
    report.hostSHA256 = new Bun.CryptoHasher("sha256").update(await Bun.file(pinned).arrayBuffer()).digest("hex")
    for (let attempt = 0; attempt < 600; attempt++) {
      const live = (await Effect.runPromise(hosts.list())).find((host) => host.sessionID === id)
      if (live) return live
      if (failure.message) throw new Error(failure.message)
      if (child.exitCode !== null) throw new Error(`Pinned host exited: ${child.exitCode}`)
      await Bun.sleep(100)
    }
    child.kill()
    throw new Error("Pinned host did not become ready")
  })()
  const request = async (route: string, body?: unknown) => {
    const response = await fetch(host.url + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...host.headers, "Content-Type": "application/json", "x-opencode-directory": workspace },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status} ${route}: ${(await response.text()).slice(0, 500)}`)
    return response.status === 204 ? undefined : response.json()
  }
  await request("/api/session", {
    id,
    agent: "general",
    model: { providerID: "tiaohe", id: "gpt-5.6-luna", variant },
    location: { directory: workspace },
  })
  const resumed = await request("/experimental/coordinator/control", {
    sessionID: id,
    executionID: execution.id,
    action: "resume",
    reason: "User authorized isolated real-provider performance benchmark with this fixed task",
  })
  if (!resumed.ok) throw new Error(`Resume failed: ${resumed.reason}`)
  report.executionStarted = Date.now()
  while (Date.now() - started < (schema?.timeoutMs ?? 900_000)) {
    await Bun.sleep(5000)
    const current = getCoordinatorExecution(workspace, execution.id)!
    const jobs = listCoordinatorJobs(current, Infinity)
    const runtime = readTaskRuntime(current, readTaskGraph(current)!)
    console.log(
      JSON.stringify({
        phase: "running",
        elapsedSeconds: Math.round((Date.now() - started) / 1000),
        status: current.status,
        tasks: Object.fromEntries(Object.entries(runtime.tasks).map(([key, value]) => [key, value.state.kind])),
        jobs: jobs.map((job) => ({
          role: job.role,
          status: job.status,
          seconds: ((job.finished_at ?? Date.now()) - (job.started_at ?? job.created_at)) / 1000,
        })),
      }),
    )
    if (
      current.status === "completed" ||
      Object.values(runtime.tasks).some((task) => task.state.kind === "blocked") ||
      current.status === "cancelled"
    ) {
      Object.assign(report, {
        elapsedMs: Date.now() - Number(report.executionStarted),
        status: current.status,
        runtime,
      })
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
      if (schema && current.status === "completed" && accepted.exitCode === 0)
        report.standalone = await checkSchemaWithoutContract(
          workspace,
          path.join(root, "harness/fixtures/workflow-benchmark/schema-acceptance.ts"),
          root,
        )
      report.acceptanceFinishedAt = Date.now()
      report.scaffoldUnchanged = (
        await Promise.all(
          scaffold.map(async (item) => (await Bun.file(path.join(workspace, item.file)).text()) === item.content),
        )
      ).every(Boolean)
      report.passed =
        current.status === "completed" &&
        accepted.exitCode === 0 &&
        report.scaffoldUnchanged &&
        (!schema || (report.standalone as { exitCode?: number } | undefined)?.exitCode === 0)
      break
    }
  }
  if (!report.status) {
    report.passed = false
    report.error = `Benchmark exceeded ${(schema?.timeoutMs ?? 900_000) / 60_000}-minute bound; partial evidence retained`
    await request("/experimental/coordinator/control", {
      executionID: execution.id,
      action: "cancel_execution",
      reason: "Isolated benchmark time bound",
    })
  }
} catch (error) {
  report.passed = false
  report.error = error instanceof Error ? error.message : String(error)
} finally {
  report.observedBeforeCleanup = {
    status: getCoordinatorExecution(workspace, execution.id)?.status,
    jobs: listCoordinatorJobs(execution, Infinity),
  }
  report.elapsedMs ??= report.executionStarted ? Date.now() - Number(report.executionStarted) : undefined
  report.events = readCoordinatorEvents(execution)
  await Effect.runPromise(hosts.stop(id)).catch((error) => {
    report.cleanupError = String(error)
  })
  report.hostsRemaining = (await Effect.runPromise(hosts.list())).length
  const jobs = listCoordinatorJobs(execution, Infinity)
  const usage = listCoordinatorJobUsage(execution)
  report.jobs = jobs
  report.usage = usage
  if (fixture) {
    const taskID = scenario === "schema-review-repair" ? "database" : "import"
    const audits = readCoordinatorEvents(execution).filter(
      (event) => event.type === "review_audit" && event.payload.task_id === taskID,
    )
    const failure = audits.find((event) => event.payload.verdict === "FAIL")
    const repaired = jobs.find((job) => job.task_id === taskID && job.role === "worker" && job.id !== fixture.id)
    const accepted = audits.find(
      (event) => event.payload.verdict === "PASS" && failure && event.created_at >= failure.created_at,
    )
    const dependent = jobs.find((job) => job.task_id === "preview" && job.role === "worker")
    report.repairChain = {
      failure,
      repaired,
      accepted,
      dependent,
      valid:
        !!failure &&
        !!repaired &&
        !!accepted &&
        (scenario === "schema-review-repair" || !!dependent) &&
        (repaired.started_at ?? 0) >= failure.created_at &&
        accepted.created_at >= (repaired.finished_at ?? Infinity) &&
        (scenario === "schema-review-repair" || (dependent?.started_at ?? 0) >= accepted.created_at),
    }
    if (!(report.repairChain as { valid: boolean }).valid) {
      report.passed = false
      report.error ??=
        scenario === "schema-review-repair"
          ? "Required real FAIL -> repair -> PASS chain was not observed"
          : "Required real FAIL -> repair -> PASS -> dependent chain was not observed"
    }
  }
  if (fs.existsSync(path.join(home, "test.db"))) {
    const database = new Database(path.join(home, "test.db"), { readonly: true })
    const observed = database
      .query<
        { provider: string; model: string; variant: string },
        []
      >("SELECT DISTINCT json_extract(data, '$.providerID') AS provider, json_extract(data, '$.modelID') AS model, json_extract(data, '$.variant') AS variant FROM message WHERE json_extract(data, '$.role') = 'assistant'")
      .all()
    report.observedModels = observed
    report.turnTiming = database
      .query(
        "SELECT json_extract(data, '$.agent') AS role, json_extract(data, '$.time.created') AS started, json_extract(data, '$.time.completed') AS ended FROM message WHERE json_extract(data, '$.role') = 'assistant' ORDER BY time_created",
      )
      .all()
    report.toolTiming = database
      .query(
        "SELECT json_extract(data, '$.tool') AS tool, json_extract(data, '$.state.time.start') AS started, json_extract(data, '$.state.time.end') AS ended FROM part WHERE json_extract(data, '$.type') = 'tool' ORDER BY time_created",
      )
      .all()
    report.responseSignals = database
      .query(
        "SELECT session_id, json_extract(data, '$.type') AS type, count(*) AS parts, " +
          "sum(COALESCE(length(json_extract(data, '$.text')),0)) AS visible_text_chars, " +
          "min(time_created) AS first_part, max(time_updated) AS last_update " +
          "FROM part GROUP BY session_id, json_extract(data, '$.type')",
      )
      .all()
    const unfinishedTurns =
      database
        .query<
          { count: number },
          []
        >("SELECT count(*) AS count FROM message WHERE json_extract(data, '$.role') = 'assistant' AND json_extract(data, '$.time.completed') IS NULL")
        .get()?.count ?? 0
    const jobsWithoutUsage = jobs
      .filter((job) => job.id !== fixture?.id && !usage.some((item) => item.job_id === job.id))
      .map((job) => job.id)
    report.usageCompleteness = {
      complete:
        unfinishedTurns === 0 && jobsWithoutUsage.length === 0 && jobs.every((job) => job.status === "completed"),
      unfinishedTurns,
      jobsWithoutUsage,
      fixtureJobsExcluded: fixture ? [fixture.id] : [],
      note: "Interrupted/failed provider turns may lack final usage; missing usage is unknown, never zero-cost work.",
    }
    if (
      report.passed &&
      (!observed.length ||
        observed.some(
          (item) => item.provider !== "tiaohe" || item.model !== "gpt-5.6-luna" || item.variant !== variant,
        ))
    ) {
      report.passed = false
      report.error = "Observed model/effort does not match the benchmark configuration"
    }
    database.close()
  }
  await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
  console.log(
    JSON.stringify({
      phase: "finished",
      passed: report.passed,
      error: report.error,
      report: path.join(root, "report.json"),
      hostsRemaining: report.hostsRemaining,
    }),
  )
  if (!report.passed) process.exitCode = 1
}
