import path from "node:path"
import { strict as assert } from "node:assert"

type Usage = {
  job_id: string
  tokens_input: number
  tokens_output: number
  tokens_reasoning: number
  tokens_cache_read: number
  tokens_cache_write: number
  model_turns: number
}
type Job = {
  id: string
  role: string
  task_id?: string
  status: string
  started_at?: number
  finished_at?: number
  created_at: number
}
type Report = {
  root: string
  label: string
  scenario: string
  model: string
  variant: string
  promptLanguage: string
  scope: string
  hostSHA256: string
  elapsedMs: number
  executionStarted: number
  acceptanceFinishedAt?: number
  passed: boolean
  scaffoldUnchanged: boolean
  hostsRemaining: number
  preparationMs: number
  maxConcurrency: number
  timeoutMs: number
  jobs: Job[]
  usage: Usage[]
  taskGraph: { tasks: Array<{ id: string; dependencies?: string[]; review_mode: string }> }
  harnessSources: Array<{ file: string; sha256: string }>
}
const baseline = await read(path.resolve(process.argv[2]!))
const candidate = await read(path.resolve(process.argv[3]!))
assert.equal(baseline.scenario, "schema-whole")
assert.equal(candidate.scenario, "schema-split")
for (const field of ["model", "variant", "promptLanguage", "hostSHA256", "maxConcurrency", "timeoutMs"] as const)
  assert.equal(baseline[field], candidate[field], `Controlled variable ${field}`)
assert.deepEqual(
  baseline.harnessSources,
  candidate.harnessSources,
  "Both runs must use identical frozen harness sources",
)
assert.deepEqual(baseline.scaffoldHashes, candidate.scaffoldHashes, "Immutable scaffold and lock must match")
const valid =
  baseline.passed &&
  candidate.passed &&
  baseline.hostsRemaining === 0 &&
  candidate.hostsRemaining === 0 &&
  baseline.accounting.complete &&
  candidate.accounting.complete &&
  baseline.dependencyOrderValid &&
  candidate.dependencyOrderValid
assert.ok(
  [...baseline.tasks, ...candidate.tasks].every((task) => task.reviewMode === "full"),
  "No task may silently reduce review strength",
)
const result = {
  comparedAt: new Date().toISOString(),
  baseline,
  candidate,
  validPair: valid,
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
    "Fixed-graph actual workers/full reviewers; excludes Intake/Architect/user waiting. Preparation reported separately.",
  adoption:
    "A single pair is screening evidence, not stable improvement or global optimality. Failed and cancelled runs are preserved separately.",
}
const output = path.resolve(process.argv[4] ?? path.join(candidate.root, "comparison.json"))
await Bun.write(output, JSON.stringify(result, null, 2))
console.log(
  JSON.stringify({
    output,
    validPair: valid,
    ratios: result.ratios,
    baseline: baseline.tasks,
    candidate: candidate.tasks,
  }),
)

async function read(root: string) {
  const file = Bun.file(path.join(root, "report.json"))
  const report = (await file.json()) as Report
  const accounting = (await Bun.file(path.join(root, "usage-audit.json")).json()) as {
    complete: boolean
    consistent: boolean
    recordedTotal: number
  }
  assert.ok(accounting.consistent, "Stored job and provider-message usage must agree")
  const tasks = report.taskGraph.tasks.map((task) => {
    const jobs = report.jobs.filter((job) => job.task_id === task.id)
    const startedAt = Math.min(...jobs.map((job) => job.started_at ?? job.created_at))
    const completedAt = Math.max(...jobs.map((job) => job.finished_at ?? Infinity))
    const usage = report.usage.filter((row) => jobs.some((job) => job.id === row.job_id))
    return {
      id: task.id,
      reviewMode: task.review_mode,
      startedAt,
      completedAt,
      elapsedMs: completedAt - startedAt,
      underNineMinutes: completedAt - startedAt < 540_000,
      workers: jobs.filter((job) => job.role === "worker").length,
      reviewers: jobs.filter((job) => job.role === "reviewer").length,
      modelTurns: usage.reduce((sum, row) => sum + row.model_turns, 0),
      recordedTokens: usage.reduce(
        (sum, row) =>
          sum +
          row.tokens_input +
          row.tokens_output +
          row.tokens_reasoning +
          row.tokens_cache_read +
          row.tokens_cache_write,
        0,
      ),
      jobs: jobs.map((job) => ({
        id: job.id,
        role: job.role,
        status: job.status,
        seconds: job.finished_at ? (job.finished_at - (job.started_at ?? job.created_at)) / 1000 : null,
      })),
    }
  })
  const dependencyOrderValid = report.taskGraph.tasks.every((task) =>
    (task.dependencies ?? []).every((id) => {
      const dependent = tasks.find((row) => row.id === task.id)!
      const upstream = tasks.find((row) => row.id === id)!
      return dependent.startedAt >= upstream.completedAt
    }),
  )
  const immutable = [
    "package.json",
    "tsconfig.json",
    "bun.lock",
    "CONTRACT.md",
    "drizzle.config.ts",
    "support/schema.ts",
    "support/typecheck.ts",
  ]
  const scaffoldHashes = await Promise.all(
    immutable.map(async (file) => ({
      file,
      sha256: new Bun.CryptoHasher("sha256")
        .update(await Bun.file(path.join(root, "workspace/app", file)).arrayBuffer())
        .digest("hex"),
    })),
  )
  return {
    ...report,
    sourceSHA256: new Bun.CryptoHasher("sha256").update(await file.arrayBuffer()).digest("hex"),
    tasks,
    dependencyOrderValid,
    accounting,
    scaffoldHashes,
    deliveryMs: report.acceptanceFinishedAt ? report.acceptanceFinishedAt - report.executionStarted : null,
  }
}
