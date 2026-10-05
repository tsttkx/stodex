import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import type { TaskGraph } from "../../../src/tool/coordinator-state"

export const logCliGraph: TaskGraph = {
  phases: [{ id: 1, name: "Delivery" }],
  tasks: [{
    id: "log-cli", title: "Log analysis CLI", type: "code", phase: 1,
    description: "Build a complete offline NDJSON log-analysis library and CLI with durable tests and a README. This is a standalone application, not a patch to existing code. Implement all requirements below and independently verify the whole deliverable. Dependencies are not needed; Bun is installed. Work only in app, preserve package.json and AGENTS.md, do not install packages or use network tools.",
    prompt: [
      "Create src/events.ts exporting type LogEvent = {service:string,status:number,durationMs:number} and synchronous parseEvents(text:string): LogEvent[]. One JSON object per nonblank line. Accept LF/CRLF, whitespace-only lines, final newline, and empty input. Accept only non-null objects, not arrays. service must be a nonempty string after trimming; normalize it by trim. status must be an integer 100..599. durationMs must be finite and >=0. Ignore unknown object properties. Reject malformed JSON and invalid types/values with an Error whose message contains the 1-based physical source line number (blank lines still count). Return new objects containing exactly the three normalized fields. Do not mutate inputs.",
      "Create src/report.ts exporting summarize(events: LogEvent[]): {total:number,services:Array<{service:string,count:number,errorCount:number,p95Ms:number}>}. Group exact normalized service strings, including prototype-looking names such as __proto__ and constructor. errorCount counts statuses >=500 only. p95Ms is the nearest-rank 95th percentile: sorted durations at index ceil(0.95*n)-1, no interpolation. Sort services using JS string code-unit ascending comparison (< / >), not locale-dependent comparison. Empty input gives total 0 and services []. Do not mutate event objects or their array. Calls must not share mutable state.",
      "Create src/cli.ts: bun src/cli.ts <file> reads UTF-8 NDJSON, or use '-' to read stdin. Exactly one argument is required. On success print one JSON report followed by a newline, exit 0, no stderr. On invalid argument count, unreadable input or parsing failure, exit 2, stdout must be empty and stderr must contain a human-readable error. Never modify the input file and never emit a partial report before validation finishes. Read all input before parsing/reporting. Use the actual exported parseEvents and summarize functions; do not duplicate the business logic inside the CLI.",
      "Create test/events.test.ts, test/report.test.ts and test/cli.test.ts. Execute bun test through the permitted shell tool. Tests must exercise normal and invalid input, physical line numbering, normalization, percentile boundaries, prototype-like service names, ordering, no mutation, repeated-call isolation, CLI file and stdin modes, error exits and no partial stdout. Exercise the actual exported functions and real CLI subprocess; do not mock their results. Include README.md with API and actual launch/test commands. Independent full Reviewer must run bun test and verify contract coverage; Worker success alone is not a review verdict. The required outputs are the three src files, three test files and README.md, not a prose-only proposal.",
    ].join("\n\n"),
    outputs: ["app/src/events.ts", "app/src/report.ts", "app/src/cli.ts", "app/test/events.test.ts", "app/test/report.test.ts", "app/test/cli.test.ts", "app/README.md"],
    acceptance_criteria: ["Complete typed library and real CLI satisfy all stated behavior", "Durable tests cover positive, negative and integration boundaries", "All tests actually run and pass; independent full review", "Documentation commands work and supplied scaffold is unchanged"],
    verification_mode: "executable_check", review_mode: "full",
    constraints: { workdir: "app", verifiers: ["bun test"], retry_budget: 2 },
  }],
}

export async function prepareLogCli(workspace: string) {
  await mkdir(path.join(workspace, "app/src"), { recursive: true })
  await mkdir(path.join(workspace, "app/test"), { recursive: true })
  await Bun.write(path.join(workspace, "AGENTS.md"), "Isolated complete-application evaluation. Follow the full assigned task contract. Modify only assigned outputs and execution evidence. Preserve package.json and AGENTS.md. No network or package installation.\n")
  await Bun.write(path.join(workspace, "app/package.json"), JSON.stringify({ name: "log-analysis", private: true, type: "module", scripts: { test: "bun test" } }, null, 2))
  return ["AGENTS.md", "app/package.json"]
}

export async function acceptLogCli(workspace: string, scratch: string) {
  const { parseEvents } = await import(path.join(workspace, "app/src/events.ts"))
  const { summarize } = await import(path.join(workspace, "app/src/report.ts"))
  const event = (service: string, status = 200, durationMs = 1) => ({ service, status, durationMs })
  const line = (value: unknown) => JSON.stringify(value)
  assert.deepEqual(parseEvents(" \r\n"), [])
  assert.deepEqual(parseEvents(line({ ...event(" alpha ", 503, 0), ignored: 5 }) + "\r\n"), [event("alpha", 503, 0)])
  for (const bad of [null, [], true, {}, event(" "), event("x", 99), event("x", 600), event("x", 200.5), event("x", 200, -1), { ...event("x"), durationMs: "3" }, { ...event("x"), status: "200" }]) {
    assert.throws(() => parseEvents("\n" + line(event("ok")) + "\n \n" + line(bad)), /4/)
  }
  assert.throws(() => parseEvents(line(event("ok")) + "\n{broken"), /2/)
  assert.throws(() => parseEvents('{"service":"x","status":200,"durationMs":1e999}'))
  const events = [event("__proto__", 503, 7), event("constructor", 404, 5), event("z", 500, 8), event("A", 200, 2), event("ä", 499, 0), event("A", 503, 9)]
  const before = JSON.stringify(events)
  assert.deepEqual(summarize(events), { total: 6, services: [
    { service: "A", count: 2, errorCount: 1, p95Ms: 9 },
    { service: "__proto__", count: 1, errorCount: 1, p95Ms: 7 },
    { service: "constructor", count: 1, errorCount: 0, p95Ms: 5 },
    { service: "z", count: 1, errorCount: 1, p95Ms: 8 },
    { service: "ä", count: 1, errorCount: 0, p95Ms: 0 },
  ] })
  assert.equal(JSON.stringify(events), before)
  assert.deepEqual(summarize([]), { total: 0, services: [] })
  for (const count of [1, 19, 20, 21, 100]) {
    assert.equal(summarize(Array.from({ length: count }, (_, i) => event("p", 200, count - i))).services[0].p95Ms, Math.ceil(0.95 * count))
  }
  await mkdir(scratch, { recursive: true })
  const file = path.join(scratch, "input.ndjson")
  const content = events.map(line).join("\n")
  await Bun.write(file, content)
  const run = async (args: string[], stdin?: string) => {
    const child = Bun.spawn([process.execPath, "src/cli.ts", ...args], { cwd: path.join(workspace, "app"), stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe", timeout: 30_000 })
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    assert.equal(child.signalCode, null)
    return { stdout, stderr, exitCode }
  }
  for (const result of [await run([file]), await run(["-"], content)]) {
    assert.equal(result.exitCode, 0)
    assert.equal(result.stderr, "")
    assert.equal(result.stdout, JSON.stringify(summarize(events)) + "\n")
  }
  for (const result of [await run([]), await run([file, file]), await run([path.join(scratch, "absent")]), await run(["-"], content + "\nBAD")]) {
    assert.equal(result.exitCode, 2)
    assert.equal(result.stdout, "")
    assert.ok(result.stderr.trim())
  }
  assert.equal(await Bun.file(file).text(), content)
  return { passed: true, scope: "Independent API and real CLI behavioral acceptance; not a proof of all possible defects" }
}
