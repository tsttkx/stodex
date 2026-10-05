import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Database } from "bun:sqlite"
import { readPlanningMainReplies } from "./fixtures/workflow-benchmark/planning-records"

const source = path.resolve(process.argv[2]!)
const actual = await Bun.file(path.join(source, "report.json")).json()
assert.ok(actual.probe?.passed)
const root = path.resolve(`D:/stodex-tests/planning-records-controls-${Date.now()}`)
await mkdir(root)
const origin = new Database(path.join(source, "home/test.db"), { readonly: true })
const db = new Database(path.join(root, "test.db"))
db.exec(
  "CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT); CREATE TABLE session_input(id TEXT,session_id TEXT,promoted_seq INTEGER); CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT); CREATE TABLE part(message_id TEXT,data TEXT)",
)
for (const row of origin
  .query<
    { id: string; session_id: string; type: string; seq: number; time_created: number; data: string },
    []
  >("SELECT id,session_id,type,seq,time_created,data FROM session_message")
  .all())
  db.query("INSERT INTO session_message VALUES (?,?,?,?,?,?)").run(
    row.id,
    row.session_id,
    row.type,
    row.seq,
    row.time_created,
    row.data,
  )
for (const row of origin
  .query<
    { id: string; session_id: string; promoted_seq: number | null },
    []
  >("SELECT id,session_id,promoted_seq FROM session_input")
  .all())
  db.query("INSERT INTO session_input VALUES (?,?,?)").run(row.id, row.session_id, row.promoted_seq)
origin.close()
const replies = readPlanningMainReplies(db, actual.sessionID)
assert.equal(replies.length, 1)
assert.equal(replies[0]!.text, "BENCHMARK_READY")
assert.notEqual(replies[0]!.parentID, actual.inputs[0].id, "Cancelled input must not own the reply")
assert.ok(replies[0]!.parentID)
db.query("INSERT INTO session_input VALUES (?,?,?)").run("future-completion", actual.sessionID, 100)
assert.equal(
  readPlanningMainReplies(db, actual.sessionID)[0]!.parentID,
  replies[0]!.parentID,
  "Later notification cannot claim an earlier response",
)
const later = {
  time: { created: 300, completed: 400 },
  finish: "stop",
  content: [{ type: "text", text: "Completed task with validation results" }],
}
db.query("INSERT INTO session_message VALUES (?,?,?,?,?,?)").run(
  "later",
  actual.sessionID,
  "assistant",
  101,
  300,
  JSON.stringify(later),
)
assert.equal(readPlanningMainReplies(db, actual.sessionID)[0]!.parentID, "future-completion")
db.query("INSERT INTO message VALUES (?,?,?,?)").run(
  "later",
  actual.sessionID,
  300,
  JSON.stringify({ ...later, role: "assistant", parentID: "future-completion" }),
)
db.query("INSERT INTO part VALUES (?,?)").run("later", JSON.stringify({ type: "text", text: later.content[0]!.text }))
assert.equal(readPlanningMainReplies(db, actual.sessionID).length, 2, "Mirrored projection must not duplicate replies")
db.exec(
  "UPDATE session_message SET data=json_set(data,'$.finish','tool-calls') WHERE id='later'; DELETE FROM message; DELETE FROM part",
)
assert.equal(readPlanningMainReplies(db, actual.sessionID).length, 1, "Intermediate tool turn is not final delivery")
db.close()
await Bun.write(
  path.join(root, "report.json"),
  JSON.stringify(
    {
      passed: true,
      source,
      cases: 5,
      scope: "Actual V2 reply plus isolated synthetic sequencing, mirrored projection and incomplete-turn controls",
    },
    null,
    2,
  ),
)
console.log(JSON.stringify({ root, passed: true, cases: 5 }))
