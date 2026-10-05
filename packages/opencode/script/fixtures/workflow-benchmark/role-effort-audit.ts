import assert from "node:assert/strict"
import path from "node:path"
import { readdir } from "node:fs/promises"

// Attribute only the actual system/developer instructions. A quoted Worker
// transcript in a user/tool message must not reclassify a Reviewer request.
export async function auditRoleEfforts(
  root: string,
  expected: { worker: "medium" | "high"; reviewer: "high" },
  requireBoth = true,
) {
  const entries = await Promise.all(
    (await readdir(path.join(root, "provider")))
      .filter((entry) => /^\d+$/.test(entry))
      .map(async (entry) => {
        if (!requireBoth && !(await Bun.file(path.join(root, "provider", entry, "transport.json")).exists()))
          return undefined
        const request = (await Bun.file(path.join(root, "provider", entry, "request.json")).json()) as Record<
          string,
          unknown
        >
        const instructions = [
          typeof request.instructions === "string" ? request.instructions : "",
          ...(Array.isArray(request.input) ? request.input : []).flatMap((item: Record<string, unknown>) => {
            if (item.role !== "system" && item.role !== "developer") return []
            if (typeof item.content === "string") return [item.content]
            return (Array.isArray(item.content) ? item.content : []).flatMap((part: Record<string, unknown>) =>
              typeof part.text === "string" ? [part.text] : [],
            )
          }),
        ].join("\n")
        const worker = instructions.includes("# Worker: produce one assigned deliverable")
        const reviewer = instructions.includes("# Reviewer: independent acceptance of one task")
        assert.ok(!(worker && reviewer), `Ambiguous role in provider request ${entry}`)
        const role = worker ? "worker" : reviewer ? "reviewer" : undefined
        const reasoning = request.reasoning as { effort?: string } | undefined
        assert.equal(request.model, "gpt-5.6-luna")
        if (role) assert.equal(reasoning?.effort, expected[role], `Wrong effort for ${role} request ${entry}`)
        return { index: Number(entry), role: role ?? "other", effort: reasoning?.effort ?? null }
      }),
  )
  const results = entries.filter((entry) => entry !== undefined)
  results.sort((left, right) => left.index - right.index)
  if (requireBoth)
    for (const role of ["worker", "reviewer"])
      assert.ok(
        results.some((result) => result.role === role),
        `No actual ${role} requests observed`,
      )
  return {
    passed: true,
    expected,
    completeRolesRequired: requireBoth,
    requests: results,
    counts: {
      worker: results.filter((result) => result.role === "worker").length,
      reviewer: results.filter((result) => result.role === "reviewer").length,
      other: results.filter((result) => result.role === "other").length,
    },
  }
}

if (import.meta.main) {
  const root = process.argv[2]!
  const worker = process.argv[3] ?? "high"
  assert.ok(worker === "medium" || worker === "high")
  const result = await auditRoleEfforts(root, { worker, reviewer: "high" }, !process.argv.includes("--partial"))
  if (!process.argv.includes("--partial"))
    await Bun.write(path.join(root, "role-effort-audit.json"), JSON.stringify(result, null, 2))
  console.log(JSON.stringify({ passed: result.passed, expected: result.expected, counts: result.counts }))
}
