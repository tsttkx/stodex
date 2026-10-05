import assert from "node:assert/strict"
import path from "node:path"
import { readdir } from "node:fs/promises"

type Input = { role?: string; content?: string | Array<{ text?: string }> }

export async function auditArtifactDelivery(root: string) {
  const report = await Bun.file(path.join(root, "report.json")).json() as {
    policy: string
    jobs: Array<{ id: string; dispatch_key: string; role: string }>
  }
  assert.ok(report.policy === "baseline" || report.policy === "reference-artifacts")
  const jobs = report.jobs.filter(job => job.role === "worker" || job.role === "reviewer")
  const rows = await Promise.all((await readdir(path.join(root, "provider"))).filter(name => /^\d+$/.test(name)).map(async name => {
    const request = await Bun.file(path.join(root, "provider", name, "request.json")).json() as { model: string; input?: Input[]; reasoning?: { effort?: string } }
    assert.equal(request.model, "gpt-5.6-luna")
    const prompts = (request.input ?? []).filter(item => item.role === "user").map(item => typeof item.content === "string" ? item.content : (item.content ?? []).map(part => part.text ?? "").join("\n"))
    const prompt = prompts.find(text => text.includes("### TaskContextCapsule\n"))
    if (!prompt) return { index: Number(name), role: "other" }
    const dispatch = /<!--dispatch:([^>\s]+)-->/.exec(prompt)?.[1]
    const job = jobs.find(job => job.dispatch_key === dispatch)
    assert.ok(job, `Unknown dispatch in request ${name}`)
    const capsule = JSON.parse(prompt.split("### TaskContextCapsule\n")[1]!.split("\n")[0]!) as {
      role: string; artifact_delivery?: string; allowed_paths: string[]; files: Array<{ content: string }>
    }
    assert.equal(capsule.role, job.role)
    assert.equal(request.reasoning?.effort, "high")
    if (report.policy === "reference-artifacts") {
      assert.equal(capsule.artifact_delivery, "on-demand")
      assert.deepEqual(capsule.files, [])
      assert.ok(prompt.includes("coordinator_context_fetch"))
    } else assert.equal(capsule.artifact_delivery, undefined)
    return { index: Number(name), role: job.role, jobID: job.id, inlineSourceCharacters: capsule.files.reduce((sum, file) => sum + file.content.length, 0), allowedPaths: capsule.allowed_paths.length }
  }))
  for (const job of jobs) assert.ok(rows.some(row => row.jobID === job.id), `No request evidence for ${job.id}`)
  for (const role of ["worker", "reviewer"]) assert.ok(jobs.some(job => job.role === role), `No ${role} job`)
  return { passed: true, policy: report.policy, rows: rows.sort((a, b) => a.index - b.index) }
}

if (import.meta.main) {
  const root = process.argv[2]!
  const result = await auditArtifactDelivery(root)
  await Bun.write(path.join(root, "artifact-delivery-audit.json"), JSON.stringify(result, null, 2))
  console.log(JSON.stringify({ passed: result.passed, policy: result.policy, requests: result.rows.length }))
}
