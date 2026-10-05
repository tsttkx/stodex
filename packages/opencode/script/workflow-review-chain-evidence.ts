import { strict as assert } from "node:assert"
import path from "node:path"
import { Database } from "bun:sqlite"

// Check persisted real-run evidence. This script cannot turn a failed run into a pass.
const root = process.argv[2]
if (!root) throw new Error("Benchmark root required")
const report = await Bun.file(path.join(root, "report.json")).json()
assert.equal(report.scenario, "csv-review-repair")
assert.equal(report.passed, true)
assert.equal(report.repairChain.valid, true)
assert.equal(report.usageCompleteness.complete, true)
assert.equal(report.scaffoldUnchanged, true)
assert.equal(report.hostsRemaining, 0)
assert.equal(JSON.parse(report.fixture.negativeProbe).defectConfirmed, true)
const feedback = report.runtime.tasks.import.failure_history.find(
  (failure: { report?: { path: string } }) => failure.report,
).report as { path: string; sha256: string; job_id: string; dispatch_key: string; spec_hash: string }
const bytes = await Bun.file(feedback.path).arrayBuffer()
assert.equal(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), feedback.sha256)
const body = await Bun.file(feedback.path).json()
assert.equal(body.job_id, feedback.job_id)
assert.equal(body.dispatch_key, feedback.dispatch_key)
assert.equal(body.spec_hash, feedback.spec_hash)
assert.ok(body.report_fragments.join("").length > 0)
const database = new Database(path.join(root, "home/test.db"), { readonly: true })
const reads = database
  .query<{ session_id: string; file: string; status: string }, []>(
    "SELECT session_id, json_extract(data,'$.state.input.filePath') AS file, " +
      "json_extract(data,'$.state.status') AS status FROM part WHERE json_extract(data,'$.tool')='read'",
  )
  .all()
  .filter((row) => row.file === feedback.path && row.status === "completed")
const repaired = report.repairChain.repaired
const rereview = report.jobs.find(
  (job: { role: string; task_id: string; started_at: number }) =>
    job.role === "reviewer" && job.task_id === "import" && job.started_at >= repaired.finished_at,
)
assert.ok(rereview, "A separate Reviewer must run after the repair Worker finishes")
assert.ok(
  reads.some((row) => row.session_id === repaired.id),
  "Repair Worker must actually read the full report",
)
assert.ok(
  reads.some((row) => row.session_id === rereview.id),
  "New Reviewer must actually read the full report",
)
const decisions = database
  .query<{ session_id: string; input: string }, []>(
    "SELECT session_id, json_extract(data,'$.state.input') AS input FROM part " +
      "WHERE json_extract(data,'$.tool')='coordinator_review_verdict' AND json_extract(data,'$.state.status')='completed'",
  )
  .all()
  .map((row) => ({ session_id: row.session_id, decision: JSON.parse(row.input) }))
assert.ok(decisions.some((row) => row.session_id === feedback.job_id && row.decision.verdict === "fail"))
assert.ok(decisions.some((row) => row.session_id === rereview.id && row.decision.verdict === "pass"))
database.close()
const result = {
  passed: true,
  scope: "One seeded-defect real Luna repair chain; not a from-scratch performance comparison",
  feedback,
  reads,
  repairJob: repaired.id,
  rereviewJob: rereview.id,
  decisions,
}
await Bun.write(path.join(root, "repair-chain-evidence.json"), JSON.stringify(result, null, 2))
console.log(
  JSON.stringify({
    passed: true,
    repairJob: repaired.id,
    rereviewJob: rereview.id,
    reportBytes: bytes.byteLength,
    reportReads: reads.length,
  }),
)
