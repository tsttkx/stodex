import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"
import { auditAdaptiveEffort } from "../../script/fixtures/workflow-benchmark/adaptive-effort-audit"

const jobs = [
  {id: "w1", task_id: "task", dispatch_key: "execution/task#1", role: "worker"},
  {id: "r1", task_id: "task", dispatch_key: "execution/task#2", role: "reviewer"},
  {id: "w2", task_id: "task", dispatch_key: "execution/task#3", role: "worker"},
  {id: "r2", task_id: "task", dispatch_key: "execution/task#4", role: "reviewer"},
]

test("audits first medium, high repair and independent high reviewers from raw dispatch requests", async () => {
  await using directory = await tmpdir()
  await prepare(directory.path)
  const result = await auditAdaptiveEffort(directory.path)
  expect(result.requests.map(request => request.effort)).toEqual(["medium", "high", "high", "high"])
  expect(result.jobs.map(job => job.requests)).toEqual([[1], [2], [3], [4]])
})

test("rejects medium on repair, a lowered Reviewer and unbound dispatch evidence", async () => {
  await using directory = await tmpdir()
  for (const [index, change] of [
    [2, {reasoning: {effort: "medium"}}],
    [1, {reasoning: {effort: "medium"}}],
    [0, {input: [{role: "user", content: "<!--dispatch:other/task#1-->"}], instructions: "# Worker: produce one assigned deliverable"}],
  ] as const) {
    await prepare(directory.path)
    const file = path.join(directory.path, "provider", String(index + 1), "request.json")
    await Bun.write(file, JSON.stringify({...await Bun.file(file).json(), ...change}))
    await expect(auditAdaptiveEffort(directory.path)).rejects.toThrow()
  }
})

async function prepare(root: string) {
  await Bun.write(path.join(root, "report.json"), JSON.stringify({policy: "adaptive-worker", jobs}))
  await Promise.all(jobs.map((job, index) => Bun.write(path.join(root, "provider", String(index + 1), "request.json"), JSON.stringify({
    model: "gpt-5.6-luna", reasoning: {effort: index === 0 ? "medium" : "high"},
    input: [
      {role: "system", content: job.role === "worker" ? "# Worker: produce one assigned deliverable" : "# Reviewer: independent acceptance of one task"},
      {role: "user", content: `<!--dispatch:${job.dispatch_key}-->\nQuoted role heading: # Reviewer: independent acceptance of one task`},
    ],
  }))))
}

test("audits first medium full Reviewer and high repair from actual request capsules", async () => {
  await using directory = await tmpdir()
  await prepareReviewer(directory.path)
  expect((await auditAdaptiveEffort(directory.path)).requests.map(request => request.effort)).toEqual(["high", "medium", "high", "high"])
  for (const [index, change] of [
    [1, {reasoning: {effort: "high"}}],
    [2, {reasoning: {effort: "medium"}}],
    [3, {reasoning: {effort: "medium"}}],
    [1, {input: [{role: "user", content: `<!--dispatch:${jobs[1]!.dispatch_key}-->` }]}],
  ] as const) {
    await prepareReviewer(directory.path)
    const file = path.join(directory.path, "provider", String(index + 1), "request.json")
    await Bun.write(file, JSON.stringify({...await Bun.file(file).json(), ...change}))
    await expect(auditAdaptiveEffort(directory.path)).rejects.toThrow()
  }
  await prepareReviewer(directory.path)
  const file = path.join(directory.path, "provider/2/request.json")
  const request = await Bun.file(file).json()
  request.input[1].content = `<!--dispatch:${jobs[1]!.dispatch_key}-->\n### TaskContextCapsule\n{"previous_failures":[{"kind":"质量失败"}]}`
  await Bun.write(file, JSON.stringify(request))
  await expect(auditAdaptiveEffort(directory.path)).rejects.toThrow()
  request.reasoning.effort = "high"
  await Bun.write(file, JSON.stringify(request))
  expect((await auditAdaptiveEffort(directory.path)).requests[1]!.effort).toBe("high")
})

async function prepareReviewer(root: string) {
  await prepare(root)
  await Bun.write(path.join(root, "report.json"), JSON.stringify({policy: "adaptive-reviewer", jobs, graph: {tasks: [{id: "task", review_mode: "full"}]}}))
  await Promise.all(jobs.map(async (job, index) => {
    const file = path.join(root, "provider", String(index + 1), "request.json")
    const request = await Bun.file(file).json()
    request.reasoning.effort = index === 1 ? "medium" : "high"
    request.input[1].content += '\n### TaskContextCapsule\n{"previous_failures":[]}'
    await Bun.write(file, JSON.stringify(request))
  }))
}

test("allows an explicitly synthetic initial submission without hiding a real repair Worker", async () => {
  await using directory = await tmpdir()
  await prepareReviewer(directory.path)
  const report = await Bun.file(path.join(directory.path, "report.json")).json()
  report.fixture = {id: "fixture-initial-submission", synthetic: true}
  report.jobs[0].id = report.fixture.id
  await Bun.write(path.join(directory.path, "report.json"), JSON.stringify(report))
  await expect(auditAdaptiveEffort(directory.path)).rejects.toThrow()
  await Bun.write(path.join(directory.path, "provider/1/request.json"), JSON.stringify({model: "gpt-5.6-luna", input: [], reasoning: {effort: "high"}}))
  const result = await auditAdaptiveEffort(directory.path)
  expect(result.jobs.map(job => job.id)).toEqual(["r1", "w2", "r2"])
  const repaired = await Bun.file(path.join(directory.path, "provider/3/request.json")).json()
  repaired.reasoning.effort = "medium"
  await Bun.write(path.join(directory.path, "provider/3/request.json"), JSON.stringify(repaired))
  await expect(auditAdaptiveEffort(directory.path)).rejects.toThrow()
})
