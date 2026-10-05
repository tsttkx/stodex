import { strict as assert } from "node:assert"
import { Database } from "bun:sqlite"
import path from "node:path"

type Tokens = { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }
const sum = (tokens: Tokens) =>
  (tokens.input ?? 0) +
  (tokens.output ?? 0) +
  (tokens.reasoning ?? 0) +
  (tokens.cache?.read ?? 0) +
  (tokens.cache?.write ?? 0)

for (const root of process.argv.slice(2)) {
  const report = await Bun.file(path.join(root, "report.json")).json()
  const database = new Database(path.join(root, "home/test.db"), { readonly: true })
  const turns = database
    .query<{ session_id: string; data: string }, []>(
      "SELECT session_id,data FROM message WHERE json_extract(data,'$.role')='assistant'",
    )
    .all()
    .map((row) => ({
      sessionID: row.session_id,
      info: JSON.parse(row.data) as { id: string; tokens?: Tokens; error?: unknown; time: { completed?: number } },
    }))
  database.close()
  const unknown = turns.filter(
    (turn) => !turn.info.time.completed || turn.info.error || !turn.info.tokens || sum(turn.info.tokens) === 0,
  )
  const jobs = (
    report.usage as Array<{
      job_id: string
      tokens_input: number
      tokens_output: number
      tokens_reasoning: number
      tokens_cache_read: number
      tokens_cache_write: number
    }>
  ).map((usage) => ({
    jobID: usage.job_id,
    stored:
      usage.tokens_input +
      usage.tokens_output +
      usage.tokens_reasoning +
      usage.tokens_cache_read +
      usage.tokens_cache_write,
    messages: turns
      .filter((turn) => turn.sessionID === usage.job_id)
      .reduce((total, turn) => total + sum(turn.info.tokens ?? {}), 0),
  }))
  for (const job of jobs) assert.equal(job.stored, job.messages, `Usage mismatch for ${job.jobID}`)
  const result = {
    scope: "Audit of recorded provider usage, not an invoice or a claim about unreported failed requests",
    consistent: true,
    complete: unknown.length === 0 && report.usageCompleteness?.complete === true,
    unknownTurns: unknown.map((turn) => ({
      sessionID: turn.sessionID,
      messageID: turn.info.id,
      error: !!turn.info.error,
      completed: turn.info.time.completed ?? null,
    })),
    jobs,
    recordedTotal: jobs.reduce((total, job) => total + job.stored, 0),
  }
  await Bun.write(path.join(root, "usage-audit.json"), JSON.stringify(result, null, 2))
  console.log(
    JSON.stringify({
      root,
      consistent: result.consistent,
      complete: result.complete,
      unknownTurns: unknown.length,
      recordedTotal: result.recordedTotal,
    }),
  )
}
