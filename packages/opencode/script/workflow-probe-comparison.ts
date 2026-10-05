import assert from "node:assert/strict"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Database } from "bun:sqlite"

type Report = {
  root: string
  executionID: string
  label: string
  scenario: string
  verificationVariant?: string
  model: string
  variant: string
  promptLanguage: string
  hostSHA256: string
  runtimeVersion: { bun: string; platform: string; arch: string }
  maxConcurrency: number
  timeoutMs: number
  passed: boolean
  scaffoldUnchanged: boolean
  hostsRemaining: number
  preparationMs: number
  elapsedMs: number
  executionStarted: number
  acceptanceFinishedAt?: number
  standalone?: { exitCode: number }
  taskGraph: { tasks: Array<{ prompt?: string; review_mode: string; constraints?: { verifiers?: string[] } }> }
  jobs: Array<{
    id: string
    role: string
    status: string
    started_at?: number
    created_at: number
    finished_at?: number
  }>
  usage: Array<{ model_turns: number }>
  harnessSources: Array<{ file: string; sha256: string }>
}
const baseline = await read(process.argv[2]!)
const candidate = await read(process.argv[3]!)
assert.equal(baseline.scenario, "schema-whole")
assert.equal(candidate.scenario, "schema-whole")
assert.equal(
  baseline.verificationVariant ?? "plain",
  candidate.verificationVariant === "checks-primary"
    ? "contract-checks"
    : candidate.verificationVariant === "contract-checks"
      ? "contract-metadata"
      : ["contract-workspace", "contract-metadata"].includes(candidate.verificationVariant ?? "")
        ? "contract-data"
        : "plain",
)
assert.ok(
  [
    "typed-probes",
    "contract-data",
    "contract-workspace",
    "contract-metadata",
    "contract-checks",
    "checks-primary",
  ].includes(candidate.verificationVariant ?? ""),
)
for (const field of [
  "model",
  "variant",
  "promptLanguage",
  "hostSHA256",
  "runtimeVersion",
  "maxConcurrency",
  "timeoutMs",
] as const)
  assert.deepEqual(baseline[field], candidate[field], `Controlled variable ${field}`)
assert.deepEqual(baseline.scaffold, candidate.scaffold, "Unchanged business contract and common scaffold")
if (candidate.verificationVariant === "checks-primary") {
  assert.equal(baseline.taskGraph.tasks.length, 1)
  assert.deepEqual(baseline.taskGraph.tasks[0]!.constraints?.verifiers, [
    "bun run db:generate",
    "bun run schema:check all",
    "bun test",
    "bun run typecheck",
    "bun support/check-metadata.ts",
  ])
  assert.deepEqual(candidate.taskGraph.tasks[0]!.constraints?.verifiers, ["bun support/verify.ts"])
}
assert.deepEqual(
  { ...baseline.taskGraph, tasks: baseline.taskGraph.tasks.map(({ prompt, ...task }) => task) },
  {
    ...candidate.taskGraph,
    tasks: candidate.taskGraph.tasks.map(({ prompt, ...task }) =>
      candidate.verificationVariant === "contract-metadata"
        ? {
            ...task,
            constraints: {
              ...task.constraints,
              verifiers: task.constraints?.verifiers?.filter((command) => command !== "bun support/check-metadata.ts"),
            },
          }
        : candidate.verificationVariant === "checks-primary"
          ? {
              ...task,
              constraints: { ...task.constraints, verifiers: baseline.taskGraph.tasks[0]!.constraints!.verifiers },
            }
          : task,
    ),
  },
  "Only the declared verification entrypoint and its instructions may change the task contract",
)
if (
  ["contract-workspace", "contract-metadata", "contract-checks", "checks-primary"].includes(
    candidate.verificationVariant ?? "",
  )
) {
  assert.ok(
    candidate.taskGraph.tasks.every(
      (task, index) =>
        task.prompt?.startsWith(baseline.taskGraph.tasks[index]?.prompt ?? "") &&
        task.prompt.includes(
          ["contract-checks", "checks-primary"].includes(candidate.verificationVariant ?? "")
            ? "support/verify.ts"
            : candidate.verificationVariant === "contract-metadata"
              ? "support/check-metadata.ts"
              : "support/verify-workspace.ts",
        ),
    ),
  )
  const mirrors = await Promise.all(
    [baseline, candidate].map(async (run) =>
      new Bun.CryptoHasher("sha256")
        .update(await Bun.file(path.join(run.root, "workspace/app/support/contract.ts")).arrayBuffer())
        .digest("hex"),
    ),
  )
  assert.equal(mirrors[0], mirrors[1], "Both variants receive the identical contract data")
}
if (candidate.verificationVariant === "contract-workspace") {
  assert.equal(
    new Bun.CryptoHasher("sha256")
      .update(await Bun.file(path.join(candidate.root, "workspace/app/support/verify-workspace.ts")).arrayBuffer())
      .digest("hex"),
    candidate.harnessSources.find((source) => source.file.endsWith("/verification-workspace.ts"))?.sha256,
    "Working-copy helper matches the frozen source",
  )
}
if (["contract-metadata", "contract-checks", "checks-primary"].includes(candidate.verificationVariant ?? "")) {
  assert.ok(
    candidate.taskGraph.tasks.every(
      (task) =>
        task.constraints?.verifiers?.filter(
          (command) =>
            command ===
            (candidate.verificationVariant === "checks-primary"
              ? "bun support/verify.ts"
              : "bun support/check-metadata.ts"),
        ).length === 1,
    ),
  )
  assert.equal(
    new Bun.CryptoHasher("sha256")
      .update(await Bun.file(path.join(candidate.root, "workspace/app/support/metadata.ts")).arrayBuffer())
      .digest("hex"),
    candidate.harnessSources.find((source) => source.file.endsWith("/contract-metadata.ts"))?.sha256,
    "Metadata verifier matches the frozen source",
  )
  const { metadataCLI } = await import(
    pathToFileURL(path.join(candidate.root, "harness/fixtures/workflow-benchmark/contract-metadata.ts")).href
  )
  assert.equal(await Bun.file(path.join(candidate.root, "workspace/app/support/check-metadata.ts")).text(), metadataCLI)
}
if (["contract-checks", "checks-primary"].includes(candidate.verificationVariant ?? "")) {
  for (const file of ["verification-plan.ts", "verification-workspace.ts"])
    assert.equal(
      new Bun.CryptoHasher("sha256")
        .update(await Bun.file(path.join(candidate.root, "workspace/app/support", file)).arrayBuffer())
        .digest("hex"),
      candidate.harnessSources.find((source) => source.file.endsWith("/" + file))?.sha256,
      `Verification runner matches frozen ${file}`,
    )
  const { verificationPlanCLI } = await import(
    pathToFileURL(path.join(candidate.root, "harness/fixtures/workflow-benchmark/verification-plan.ts")).href
  )
  assert.equal(await Bun.file(path.join(candidate.root, "workspace/app/support/verify.ts")).text(), verificationPlanCLI)
  assert.deepEqual(
    await Bun.file(path.join(candidate.root, "workspace/app/support/verification-binding.json")).json(),
    {
      scratch: path.join(
        candidate.root,
        "workspace/.stodex/executions",
        candidate.executionID,
        "artifacts/database/scratch",
      ),
    },
  )
}
assert.ok(
  candidate.taskGraph.tasks.every(
    (task) =>
      task.review_mode === "full" &&
      task.prompt?.includes(
        candidate.verificationVariant === "typed-probes" ? "support/probe.ts" : "support/contract.ts",
      ),
  ),
)
for (const name of [
  "schema-contract.ts",
  "schema-support.ts",
  "schema-typecheck.ts",
  "schema-acceptance.ts",
  "schema-api.ts",
  "schema-bun.lock",
  ...(["contract-checks", "checks-primary"].includes(candidate.verificationVariant ?? "")
    ? ["contract-metadata.ts"]
    : []),
  ...(candidate.verificationVariant === "checks-primary" ? ["verification-plan.ts", "verification-workspace.ts"] : []),
  ...(baseline.standalone?.exitCode === 0 && candidate.standalone?.exitCode === 0
    ? ["schema-contract-isolation.ts"]
    : []),
])
  assert.equal(
    baseline.harnessSources.find((source) => source.file.endsWith("/" + name))?.sha256,
    candidate.harnessSources.find((source) => source.file.endsWith("/" + name))?.sha256,
    `Frozen common source ${name}`,
  )
const helperPath = candidate.verificationVariant === "typed-probes" ? "support/probe.ts" : "support/contract.ts"
const helper = await Bun.file(path.join(candidate.root, "workspace/app", helperPath)).arrayBuffer()
const expected =
  candidate.verificationVariant === "typed-probes"
    ? candidate.harnessSources.find((source) => source.file.endsWith("/verification-probe.ts"))?.sha256
    : new Bun.CryptoHasher("sha256")
        .update(
          (
            await import(
              pathToFileURL(path.join(candidate.root, "harness/fixtures/workflow-benchmark/schema-contract-data.ts"))
                .href
            )
          ).schemaContractData,
        )
        .digest("hex")
assert.equal(
  new Bun.CryptoHasher("sha256").update(helper).digest("hex"),
  expected,
  "The actual helper matches the frozen source",
)
const valid = [baseline, candidate].every(
  (run) =>
    run.passed &&
    run.scaffoldUnchanged &&
    run.hostsRemaining === 0 &&
    run.accounting.complete &&
    run.accounting.consistent,
)
const result = {
  comparedAt: new Date().toISOString(),
  baseline,
  candidate,
  validPair: valid,
  sameValidationScope: Boolean(baseline.standalone?.exitCode === 0 && candidate.standalone?.exitCode === 0),
  isolatedTiming:
    valid &&
    baseline.standalone?.exitCode === 0 &&
    candidate.standalone?.exitCode === 0 &&
    baseline.measurement.performanceEligible &&
    candidate.measurement.performanceEligible,
  ratios: valid
    ? {
        execution: candidate.elapsedMs / baseline.elapsedMs,
        delivery: candidate.deliveryMs! / baseline.deliveryMs!,
        tokens: candidate.accounting.recordedTotal / baseline.accounting.recordedTotal,
        includingPreparation:
          (candidate.deliveryMs! + candidate.preparationMs) / (baseline.deliveryMs! + baseline.preparationMs),
      }
    : null,
  scope:
    "Whole 17-table task, actual Worker and independent full Reviewer, fixed graph excluding planning. Only the named verification support and its instructions are added. One pair screens the hypothesis; it does not prove stable improvement or global optimality. Regression mutation results are reported separately.",
}
const output = path.join(candidate.root, "probe-comparison.json")
await Bun.write(output, JSON.stringify(result, null, 2))
console.log(
  JSON.stringify({
    output,
    validPair: valid,
    isolatedTiming: result.isolatedTiming,
    ratios: result.ratios,
    probes: candidate.probes,
  }),
)

async function read(directory: string) {
  const root = path.resolve(directory)
  const bytes = await Bun.file(path.join(root, "report.json")).arrayBuffer()
  const report = (await Bun.file(path.join(root, "report.json")).json()) as Report
  const notes = Bun.file(path.join(root, "measurement-notes.json"))
  const measurement = (await notes.exists())
    ? ((await notes.json()) as { performanceEligible: boolean; reason: string })
    : { performanceEligible: true, reason: "No overlapping validation was recorded for this run" }
  const accounting = (await Bun.file(path.join(root, "usage-audit.json")).json()) as {
    complete: boolean
    consistent: boolean
    recordedTotal: number
  }
  const scaffold = await Promise.all(
    [
      "package.json",
      "tsconfig.json",
      "bun.lock",
      "drizzle.config.ts",
      "CONTRACT.md",
      "support/schema.ts",
      "support/typecheck.ts",
    ].map(async (file) => ({
      file,
      sha256: new Bun.CryptoHasher("sha256")
        .update(await Bun.file(path.join(root, "workspace/app", file)).arrayBuffer())
        .digest("hex"),
    })),
  )
  const db = new Database(path.join(root, "home/test.db"), { readonly: true })
  const probes = db
    .query<{ session_id: string; command: string; status: string }, []>(
      "SELECT session_id, json_extract(data,'$.state.input.command') command, json_extract(data,'$.state.status') status FROM part WHERE json_extract(data,'$.tool')='bash' AND (json_extract(data,'$.state.input.command') LIKE '%support/probe.ts%' OR json_extract(data,'$.state.input.command') LIKE '%support/verify-workspace.ts%' OR json_extract(data,'$.state.input.command') LIKE '%support/check-metadata.ts%' OR json_extract(data,'$.state.input.command') LIKE '%support/verify.ts%')",
    )
    .all()
    .map((call) => ({ ...call, role: report.jobs.find((job) => job.id === call.session_id)?.role }))
  db.close()
  return {
    ...report,
    root,
    scaffold,
    accounting,
    probes,
    measurement,
    sourceSHA256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    deliveryMs: report.acceptanceFinishedAt ? report.acceptanceFinishedAt - report.executionStarted : null,
    modelTurns: report.usage.reduce((total, usage) => total + usage.model_turns, 0),
    durations: report.jobs.map((job) => ({
      role: job.role,
      id: job.id,
      status: job.status,
      seconds: job.finished_at ? (job.finished_at - (job.started_at ?? job.created_at)) / 1000 : null,
    })),
  }
}
