import assert from "node:assert/strict"
import path from "node:path"
import { Database } from "bun:sqlite"

type Tokens = { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }
type Message = {
  agent?: string
  tokens?: Tokens
  usageKnown?: boolean
  error?: unknown
  time: { created?: number; completed?: number }
}
type Report = {
  sessionID: string
  usageCompleteness?: { complete?: boolean }
  usage: Array<{
    job_id: string
    tokens_input: number
    tokens_output: number
    tokens_reasoning: number
    tokens_cache_read: number
    tokens_cache_write: number
  }>
}

// Read every recorded provider turn in this isolated benchmark database, then
// reconcile the job subset. Main/planning turns must not vanish from the total.
export async function auditWorkflowSessionUsage(root: string) {
  const report = (await Bun.file(path.join(root, "report.json")).json()) as Report
  const db = new Database(path.join(root, "home/test.db"), { readonly: true })
  const sessions = db
    .query<
      { id: string; parent_id: string | null; agent: string | null; workflow_role: string | null },
      []
    >("SELECT id,parent_id,agent,json_extract(metadata,'$.staticWorkflow.role') workflow_role FROM session")
    .all()
  const tree = new Set(
    db
      .query<{ id: string }, [string]>(
        "WITH RECURSIVE tree(id) AS (SELECT id FROM session WHERE id=? UNION SELECT session.id FROM session JOIN tree ON session.parent_id=tree.id) SELECT id FROM tree",
      )
      .all(report.sessionID)
      .map((row) => row.id),
  )
  const rows = db
    .query<
      { id: string; session_id: string; data: string },
      []
    >("SELECT id,session_id,data FROM message WHERE json_extract(data,'$.role')='assistant' ORDER BY id")
    .all()
  const modern = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='session_message'").get()
    ? db
        .query<
          { id: string; session_id: string; data: string },
          []
        >("SELECT id,session_id,data FROM session_message WHERE type='assistant' ORDER BY id")
        .all()
    : []
  db.close()
  const conflicts = modern.flatMap((row) => {
    const legacy = rows.find((item) => item.id === row.id)
    if (!legacy) return []
    const before = JSON.parse(legacy.data) as Message
    const after = JSON.parse(row.data) as Message
    const tokens = (message: Message) => [
      message.tokens?.input ?? 0,
      message.tokens?.output ?? 0,
      message.tokens?.reasoning ?? 0,
      message.tokens?.cache?.read ?? 0,
      message.tokens?.cache?.write ?? 0,
    ]
    return legacy.session_id !== row.session_id || JSON.stringify(tokens(before)) !== JSON.stringify(tokens(after))
      ? [row.id]
      : []
  })
  const combined = [...rows.filter((row) => !modern.some((item) => item.id === row.id)), ...modern].sort(
    (left, right) => left.id.localeCompare(right.id),
  )
  assert.ok(
    sessions.some((session) => session.id === report.sessionID),
    "Missing benchmark root session",
  )
  const turns = combined.map((row) => {
    const info = JSON.parse(row.data) as Message
    const session = sessions.find((session) => session.id === row.session_id)
    const tokens = {
      input: info.tokens?.input ?? 0,
      output: info.tokens?.output ?? 0,
      reasoning: info.tokens?.reasoning ?? 0,
      cacheRead: info.tokens?.cache?.read ?? 0,
      cacheWrite: info.tokens?.cache?.write ?? 0,
    }
    assert.ok(
      Object.values(tokens).every((value) => Number.isFinite(value) && value >= 0),
      "Invalid recorded token amount",
    )
    const total = Object.values(tokens).reduce((sum, value) => sum + value, 0)
    return {
      messageID: row.id,
      sessionID: row.session_id,
      role:
        row.session_id === report.sessionID
          ? "main"
          : (session?.workflow_role ?? info.agent ?? session?.agent ?? "unknown"),
      inRootTree: tree.has(row.session_id),
      started: info.time.created ?? null,
      ended: info.time.completed ?? null,
      tokens,
      total,
      unknown: !info.time.completed || !!info.error || !info.tokens || info.usageKnown === false || total === 0,
      error: !!info.error,
    }
  })
  const jobs = report.usage.map((usage) => {
    const recorded =
      usage.tokens_input +
      usage.tokens_output +
      usage.tokens_reasoning +
      usage.tokens_cache_read +
      usage.tokens_cache_write
    const messages = turns.filter((turn) => turn.sessionID === usage.job_id).reduce((sum, turn) => sum + turn.total, 0)
    const sessionFound = tree.has(usage.job_id)
    return { jobID: usage.job_id, recorded, messages, sessionFound, consistent: sessionFound && recorded === messages }
  })
  const outsideRoot = turns.filter((turn) => !turn.inRootTree)
  const unknown = turns.filter((turn) => turn.unknown)
  return {
    scope:
      "All assistant/provider turns in the isolated benchmark DB, including Main and planning. Orphans remain counted and invalidate completeness. Recorded usage is not an invoice; missing/failed-turn usage remains unknown.",
    sessionID: report.sessionID,
    complete: unknown.length === 0 && outsideRoot.length === 0 && report.usageCompleteness?.complete === true,
    consistent:
      conflicts.length === 0 &&
      new Set(jobs.map((job) => job.jobID)).size === jobs.length &&
      jobs.every((job) => job.consistent),
    projectionConflicts: conflicts,
    projectionRows: { legacy: rows.length, v2: modern.length, distinct: combined.length },
    recordedTotal: turns.reduce((sum, turn) => sum + turn.total, 0),
    jobTotal: jobs.reduce((sum, job) => sum + job.recorded, 0),
    outsideJobTotal: turns
      .filter((turn) => !jobs.some((job) => job.jobID === turn.sessionID))
      .reduce((sum, turn) => sum + turn.total, 0),
    modelTurns: turns.length,
    roles: [...new Set(turns.map((turn) => turn.role))].map((role) => ({
      role,
      turns: turns.filter((turn) => turn.role === role).length,
      recordedTokens: turns.filter((turn) => turn.role === role).reduce((sum, turn) => sum + turn.total, 0),
      unknownTurns: turns.filter((turn) => turn.role === role && turn.unknown).length,
    })),
    unknownTurns: unknown.map((turn) => ({
      messageID: turn.messageID,
      sessionID: turn.sessionID,
      error: turn.error,
      ended: turn.ended,
    })),
    outsideRootTurns: outsideRoot.map((turn) => turn.messageID),
    jobs,
    sessions,
    turns,
  }
}

if (import.meta.main)
  for (const directory of process.argv.slice(2)) {
    const root = path.resolve(directory)
    const result = await auditWorkflowSessionUsage(root)
    await Bun.write(path.join(root, "session-usage-audit.json"), JSON.stringify(result, null, 2))
    console.log(
      JSON.stringify({
        root,
        complete: result.complete,
        consistent: result.consistent,
        recordedTotal: result.recordedTotal,
        outsideJobTotal: result.outsideJobTotal,
        roles: result.roles,
      }),
    )
    if (!result.consistent) process.exitCode = 1
  }
