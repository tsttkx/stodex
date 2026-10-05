import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Database } from "bun:sqlite"
import { auditWorkflowSessionUsage } from "./workflow-session-usage-audit"

// Accounting controls use a real SQLite projection with synthetic records;
// these are deliberately not provider calls or model benchmark scores.
const root = path.resolve(`D:/stodex-tests/session-usage-controls-${Date.now()}`)
await mkdir(path.join(root, "home"), { recursive: true })
const db = new Database(path.join(root, "home/test.db"))
db.exec(
  "CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,agent TEXT,metadata TEXT); CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,data TEXT)",
)
const roles = ["main", "coordinator", "intake", "architect", "worker", "reviewer"]
for (const [index, role] of roles.entries()) {
  db.query("INSERT INTO session VALUES (?,?,?,?)").run(
    role,
    role === "main" ? null : ["intake", "architect"].includes(role) ? "coordinator" : "main",
    role === "main" ? "general" : role,
    JSON.stringify({ staticWorkflow: { role } }),
  )
  db.query("INSERT INTO message VALUES (?,?,?)").run(
    `msg-${index}`,
    role,
    JSON.stringify({
      role: "assistant",
      agent: role,
      time: { created: 1, completed: 2 },
      tokens: { input: index + 1, output: 2, reasoning: 3, cache: { read: 5, write: 7 } },
    }),
  )
}
const report = {
  sessionID: "main",
  usageCompleteness: { complete: true },
  usage: ["worker", "reviewer"].map((role) => ({
    job_id: role,
    tokens_input: roles.indexOf(role) + 1,
    tokens_output: 2,
    tokens_reasoning: 3,
    tokens_cache_read: 5,
    tokens_cache_write: 7,
  })),
}
await Bun.write(path.join(root, "report.json"), JSON.stringify(report))
const complete = await auditWorkflowSessionUsage(root)
assert.equal(complete.recordedTotal, 123)
assert.equal(complete.jobTotal, 45)
assert.equal(complete.outsideJobTotal, 78)
assert.equal(complete.complete, true)
assert.equal(complete.consistent, true)
assert.deepEqual(
  complete.roles.map((role) => role.role),
  roles,
)

db.query("INSERT INTO message VALUES (?,?,?)").run(
  "msg-error",
  "main",
  JSON.stringify({
    role: "assistant",
    time: { created: 3 },
    error: { message: "synthetic interrupted provider turn" },
    tokens: { input: 9 },
  }),
)
const partial = await auditWorkflowSessionUsage(root)
assert.equal(partial.recordedTotal, 132)
assert.equal(partial.complete, false)
assert.equal(partial.unknownTurns[0]!.messageID, "msg-error")
db.exec("DELETE FROM message WHERE id='msg-error'")

db.exec("INSERT INTO session VALUES ('outside',NULL,'general',NULL)")
db.query("INSERT INTO message VALUES (?,?,?)").run(
  "msg-outside",
  "outside",
  JSON.stringify({ role: "assistant", time: { created: 1, completed: 2 }, tokens: { input: 7 } }),
)
const orphan = await auditWorkflowSessionUsage(root)
assert.equal(orphan.recordedTotal, 130)
assert.equal(orphan.complete, false)
assert.deepEqual(orphan.outsideRootTurns, ["msg-outside"])
db.exec("DELETE FROM message WHERE id='msg-outside'")

report.usage[0]!.tokens_input += 1
await Bun.write(path.join(root, "report.json"), JSON.stringify(report))
const inconsistent = await auditWorkflowSessionUsage(root)
assert.equal(inconsistent.consistent, false)
assert.equal(inconsistent.recordedTotal, 123)
report.usage[0]!.tokens_input -= 1
report.usage.push({ ...report.usage[0]! })
await Bun.write(path.join(root, "report.json"), JSON.stringify(report))
const duplicate = await auditWorkflowSessionUsage(root)
assert.equal(duplicate.consistent, false)
assert.equal(duplicate.recordedTotal, 123)
report.usage.pop()
report.usage.push({
  job_id: "missing",
  tokens_input: 0,
  tokens_output: 0,
  tokens_reasoning: 0,
  tokens_cache_read: 0,
  tokens_cache_write: 0,
})
await Bun.write(path.join(root, "report.json"), JSON.stringify(report))
const missing = await auditWorkflowSessionUsage(root)
assert.equal(missing.consistent, false)
assert.equal(missing.jobs.at(-1)!.sessionFound, false)

report.usage.pop()
await Bun.write(path.join(root, "report.json"), JSON.stringify(report))
db.exec("CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,data TEXT)")
db.exec("INSERT INTO session_message SELECT id,session_id,'assistant',data FROM message WHERE session_id='main'")
const mirrored = await auditWorkflowSessionUsage(root)
assert.equal(mirrored.recordedTotal, 123)
assert.equal(mirrored.modelTurns, 6)
assert.equal(mirrored.consistent, true)
db.exec("DELETE FROM message WHERE session_id='main'")
const v2Only = await auditWorkflowSessionUsage(root)
assert.equal(v2Only.recordedTotal, 123)
assert.equal(v2Only.outsideJobTotal, 78)
assert.equal(v2Only.complete, true)
db.exec("INSERT INTO message SELECT id,session_id,json_set(data,'$.tokens.input',99) FROM session_message")
const conflicted = await auditWorkflowSessionUsage(root)
assert.equal(conflicted.consistent, false)
assert.deepEqual(conflicted.projectionConflicts, ["msg-0"])
assert.equal(conflicted.recordedTotal, 123)
db.exec(
  "DELETE FROM message WHERE session_id='main'; UPDATE session_message SET data=json_set(data,'$.usageKnown',json('false'))",
)
const v2Unknown = await auditWorkflowSessionUsage(root)
assert.equal(v2Unknown.complete, false)
assert.equal(v2Unknown.unknownTurns[0]!.messageID, "msg-0")
db.close()
await Bun.write(
  path.join(root, "controls.json"),
  JSON.stringify(
    {
      passed: true,
      scope: "Synthetic SQLite accounting controls, not model execution",
      complete,
      partial,
      orphan,
      inconsistent,
      duplicate,
      missing,
      mirrored,
      v2Only,
      conflicted,
      v2Unknown,
    },
    null,
    2,
  ),
)
console.log(JSON.stringify({ root, passed: true, cases: 10 }))
