import assert from "node:assert/strict"
import path from "node:path"
import { readdir } from "node:fs/promises"

type Job = { id: string; task_id: string; dispatch_key: string; role: string }
type Input = { role?: string; content?: string | Array<{text?: string}> }

// Derive expected effort from durable dispatch order, independently of the
// runtime's effort-selected events. Validate actual provider payloads, not config.
export async function auditAdaptiveEffort(root: string) {
  const report = await Bun.file(path.join(root, "report.json")).json() as {policy: string; jobs: Job[]; graph?: {tasks: Array<{id: string; review_mode?: string}>}; fixture?: {id: string; synthetic: boolean}}
  assert.ok(report.policy === "baseline" || report.policy === "adaptive-worker" || report.policy === "adaptive-reviewer")
  if (report.fixture) {
    assert.equal(report.fixture.synthetic, true)
    assert.equal(report.fixture.id, "fixture-initial-submission")
    assert.ok(report.jobs.some(job => job.id === report.fixture!.id && job.role === "worker"))
  }
  const jobs = report.jobs.filter(job => (job.role === "worker" || job.role === "reviewer") && job.id !== report.fixture?.id)
  const requests = await Promise.all((await readdir(path.join(root, "provider"))).filter(name => /^\d+$/.test(name)).map(async name => {
    const request = await Bun.file(path.join(root, "provider", name, "request.json")).json() as {
      model?: string; instructions?: string; input?: Input[]; reasoning?: {effort?: string}
    }
    assert.equal(request.model, "gpt-5.6-luna")
    const content = (item: Input) => typeof item.content === "string" ? item.content : (item.content ?? []).map(part => part.text ?? "").join("\n")
    const instructions = [request.instructions ?? "", ...(request.input ?? []).filter(item => item.role === "system" || item.role === "developer").map(content)].join("\n")
    const worker = instructions.includes("# Worker: produce one assigned deliverable")
    const reviewer = instructions.includes("# Reviewer: independent acceptance of one task")
    assert.ok(!(worker && reviewer), `Ambiguous role in request ${name}`)
    if (!worker && !reviewer) return {index: Number(name), role: "other", effort: request.reasoning?.effort}
    const role = worker ? "worker" : "reviewer"
    const dispatch = (request.input ?? []).filter(item => item.role === "user").map(content)
      .map(text => /<!--dispatch:([^>\s]+)-->/.exec(text)?.[1]).find(Boolean)
    assert.ok(dispatch, `Missing dispatch provenance in ${role} request ${name}`)
    const job = jobs.find(item => item.dispatch_key === dispatch)
    assert.ok(job && job.role === role, `Unknown/mismatched dispatch in request ${name}`)
    const first = jobs.find(item => item.task_id === job.task_id && item.role === "worker")
    const prompt = (request.input ?? []).filter(item => item.role === "user").map(content).find(text => text.includes(`<!--dispatch:${dispatch}-->`))!
    const capsule = report.policy === "adaptive-reviewer" && reviewer
      ? JSON.parse(prompt.split("### TaskContextCapsule\n")[1]!.split("\n")[0]!) as {previous_failures: Array<{kind: string}>}
      : undefined
    if (report.policy === "adaptive-reviewer" && reviewer) {
      // This harness freezes full-review graphs. The dispatch capsule carries
      // actual pre-review failure history; later mutable runtime is not a proxy.
      assert.equal(report.graph?.tasks.find(task => task.id === job.task_id)?.review_mode, "full")
      assert.ok(Array.isArray(capsule?.previous_failures))
    }
    const firstReview = jobs.find(item => item.task_id === job.task_id && item.role === "reviewer")
    const medium = report.policy === "adaptive-worker" && worker && first?.id === job.id
      || report.policy === "adaptive-reviewer" && reviewer && firstReview?.id === job.id
        && capsule!.previous_failures.every(failure => failure.kind === "致命错误")
    const expected = medium ? "medium" : "high"
    assert.equal(request.reasoning?.effort, expected, `Wrong effort for ${job.id} request ${name}`)
    return {index: Number(name), role, effort: request.reasoning?.effort, jobID: job.id, expected}
  }))
  for (const job of jobs) assert.ok(requests.some(request => request.jobID === job.id), `No provider evidence for ${job.id}`)
  for (const role of report.fixture ? ["reviewer"] : ["worker", "reviewer"]) assert.ok(jobs.some(job => job.role === role), `No actual ${role} job`)
  return {passed: true, policy: report.policy, requests: requests.sort((a, b) => a.index - b.index), jobs: jobs.map(job => ({id: job.id, taskID: job.task_id, role: job.role, dispatchKey: job.dispatch_key, requests: requests.filter(request => request.jobID === job.id).map(request => request.index)}))}
}

if (import.meta.main) {
  const root = process.argv[2]!
  const result = await auditAdaptiveEffort(root)
  await Bun.write(path.join(root, "adaptive-effort-audit.json"), JSON.stringify(result, null, 2))
  console.log(JSON.stringify({passed: result.passed, policy: result.policy, jobs: result.jobs}))
}
