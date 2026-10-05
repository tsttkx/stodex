import { test, expect } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"
import { auditRoleEfforts } from "../../script/fixtures/workflow-benchmark/role-effort-audit"

const worker = "# Worker: produce one assigned deliverable"
const reviewer = "# Reviewer: independent acceptance of one task"
const expected = { worker: "medium", reviewer: "high" } as const

test("audits actual request effort and ignores role text quoted in user content", async () => {
  await using dir = await tmpdir()
  await request(dir.path, 1, {
    model: "gpt-5.6-luna",
    reasoning: { effort: "medium" },
    input: [
      { role: "system", content: [{ type: "input_text", text: worker }] },
      { role: "user", content: reviewer },
    ],
  })
  await request(dir.path, 2, { model: "gpt-5.6-luna", instructions: reviewer, reasoning: { effort: "high" } })
  expect((await auditRoleEfforts(dir.path, expected)).counts).toEqual({ worker: 1, reviewer: 1, other: 0 })
})

test("rejects actual high Worker requests when medium was configured", async () => {
  await using dir = await tmpdir()
  await request(dir.path, 1, { model: "gpt-5.6-luna", instructions: worker, reasoning: { effort: "high" } })
  await expect(auditRoleEfforts(dir.path, expected)).rejects.toThrow("Wrong effort for worker request 1")
})

test("does not treat an unobserved Reviewer as verified", async () => {
  await using dir = await tmpdir()
  await request(dir.path, 1, { model: "gpt-5.6-luna", instructions: worker, reasoning: { effort: "medium" } })
  await expect(auditRoleEfforts(dir.path, expected)).rejects.toThrow("No actual reviewer requests observed")
})

test("rejects ambiguous system roles and unexpected models", async () => {
  await using dir = await tmpdir()
  await request(dir.path, 1, { model: "gpt-5.6-luna", instructions: worker + "\n" + reviewer })
  await expect(auditRoleEfforts(dir.path, expected)).rejects.toThrow("Ambiguous role")
  await request(dir.path, 1, { model: "other-model", instructions: worker, reasoning: { effort: "medium" } })
  await expect(auditRoleEfforts(dir.path, expected)).rejects.toThrow()
})

test("quoted tool or user role headers cannot supply missing role evidence", async () => {
  await using dir = await tmpdir()
  await request(dir.path, 1, {
    model: "gpt-5.6-luna",
    reasoning: { effort: "medium" },
    input: [
      { role: "tool", content: worker },
      { role: "user", content: worker },
    ],
  })
  await request(dir.path, 2, {
    model: "gpt-5.6-luna",
    reasoning: { effort: "high" },
    input: [{ role: "developer", content: reviewer }],
  })
  await expect(auditRoleEfforts(dir.path, expected)).rejects.toThrow("No actual worker requests observed")
})

test("partial observation skips requests without a completed transport record", async () => {
  await using dir = await tmpdir()
  await Bun.write(path.join(dir.path, "provider/1/request.json"), '{"unfinished":')
  const partial = await auditRoleEfforts(dir.path, expected, false)
  expect(partial.completeRolesRequired).toBe(false)
  expect(partial.requests).toHaveLength(0)
  await expect(auditRoleEfforts(dir.path, expected)).rejects.toThrow()
})

async function request(root: string, index: number, value: unknown) {
  await Bun.write(path.join(root, "provider", String(index), "request.json"), JSON.stringify(value))
  await Bun.write(path.join(root, "provider", String(index), "transport.json"), JSON.stringify({ complete: true }))
}
