import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Database } from "bun:sqlite"
import { Schema } from "effect"
import { Question } from "@opencode-ai/schema/question"
import { startPlanningBenchmarkHost } from "./fixtures/workflow-benchmark/planning-host"

assert.ok(process.argv[2], "Supply the pinned host")
const root = path.resolve(`D:/stodex-tests/planning-host-controls-${Date.now()}`)
await mkdir(path.join(root, "workspace"), { recursive: true })
const host = await startPlanningBenchmarkHost(root, process.argv[2], "high")
const report: Record<string, unknown> = {
  root,
  sessionID: host.id,
  hostSHA256: host.executableSHA256,
  passed: false,
  scope: process.argv.includes("--probe")
    ? "Actual isolated host, admit-only and one real Luna configuration probe; not workflow performance"
    : "Actual isolated host, API and admit-only controls; no model task execution",
  usage: [],
  usageCompleteness: { complete: true },
}
try {
  const pending = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Array(Question.Request) }))(
    await host.request("/api/question/request"),
  )
  assert.deepEqual(pending.data, [])
  await assert.rejects(
    host.request(`/api/session/${host.id}/question/que_missing_control/reply`, { answers: [["Proceed"]] }),
    /HTTP 404/,
  )
  const admitted = await host.request(`/api/session/${host.id}/prompt`, {
    prompt: { text: "Admit-only integration control. This input must not execute.", execution: { interactive: true } },
    resume: false,
  })
  await Bun.sleep(300)
  const db = new Database(path.join(root, "home/test.db"), { readonly: true })
  const inputs = db
    .query<
      { id: string; promoted_seq: number | null },
      [string]
    >("SELECT id,promoted_seq FROM session_input WHERE session_id=?")
    .all(host.id)
  const modelTurns = db
    .query<
      { count: number },
      []
    >("SELECT (SELECT count(*) FROM message WHERE json_extract(data,'$.role')='assistant')+(SELECT count(*) FROM session_message WHERE type='assistant') count")
    .get()!.count
  db.close()
  assert.equal(inputs.length, 1)
  assert.equal(inputs[0]!.promoted_seq, null)
  assert.equal(modelTurns, 0, "Admit-only must not schedule a provider turn")
  Object.assign(report, { passed: true, admitted, inputs, modelTurns })
  if (process.argv.includes("--probe")) {
    // Cancel the admit-only control so it cannot become the paid smoke prompt.
    const cancelled = Schema.decodeUnknownSync(Schema.Struct({ cancelled: Schema.Array(Schema.String) }))(
      await host.request(`/api/session/${host.id}/interrupt?inputIDs=${encodeURIComponent(inputs[0]!.id)}`, {}),
    )
    assert.deepEqual(cancelled.cancelled, [inputs[0]!.id])
    await host.request(`/api/session/${host.id}/prompt`, {
      prompt: {
        text: "Configuration probe only. Reply exactly BENCHMARK_READY, without tools or additional work.",
        execution: { interactive: true },
      },
    })
    const started = Date.now()
    while (Date.now() - started < 120_000) {
      await Bun.sleep(1000)
      const projection = new Database(path.join(root, "home/test.db"), { readonly: true })
      const messages = projection
        .query<{ data: string }, []>("SELECT data FROM session_message WHERE type='assistant'")
        .all()
        .map((row) => JSON.parse(row.data))
      const texts = projection
        .query<
          { text: string },
          []
        >("SELECT json_extract(item.value,'$.text') text FROM session_message,json_each(session_message.data,'$.content') item WHERE session_message.type='assistant' AND json_extract(item.value,'$.type')='text'")
        .all()
      projection.close()
      if (!messages.some((message) => message.finish === "stop")) continue
      assert.ok(texts.some((part) => part.text.trim() === "BENCHMARK_READY"))
      assert.ok(
        messages.every(
          (message) =>
            message.model.providerID === "tiaohe" &&
            message.model.id === "gpt-5.6-luna" &&
            message.model.variant === "high",
        ),
      )
      report.probe = { passed: true, elapsedMs: Date.now() - started, messages, texts }
      break
    }
    assert.ok(report.probe, "Actual configured model probe did not complete")
  }
} catch (error) {
  report.error = String(error)
  report.passed = false
  throw error
} finally {
  report.hostsRemaining = await host.stop()
  assert.equal(
    await Bun.file(path.join(root, "home/config/stodex.json")).exists(),
    false,
    "Private model config must be removed",
  )
  await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
  assert.equal(report.hostsRemaining, 0)
  console.log(JSON.stringify({ root, passed: report.passed, hostsRemaining: report.hostsRemaining }))
}
