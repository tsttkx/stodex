import { expect, test } from "bun:test"
import path from "node:path"
import { auditArtifactDelivery } from "../../script/fixtures/workflow-benchmark/artifact-delivery-audit"
import { tmpdir } from "../fixture/fixture"

test("artifact audit checks actual requests, dispatch identity and effort, not the policy label alone", async () => {
  await using directory = await tmpdir()
  const jobs = ["worker", "reviewer"].map(role => ({ id: role, role, dispatch_key: `dispatch-${role}` }))
  await Bun.write(path.join(directory.path, "report.json"), JSON.stringify({ policy: "reference-artifacts", jobs }))
  const request = (role: string, delivery: string | undefined = "on-demand", effort = "high", dispatch = `dispatch-${role}`) => ({
    model: "gpt-5.6-luna", reasoning: { effort },
    input: [{ role: "user", content: `<!--dispatch:${dispatch}-->\ncoordinator_context_fetch\n### TaskContextCapsule\n${JSON.stringify({ role, artifact_delivery: delivery, files: [], allowed_paths: ["result.ts"] })}` }],
  })
  await Bun.write(path.join(directory.path, "provider/1/request.json"), JSON.stringify(request("worker")))
  await Bun.write(path.join(directory.path, "provider/2/request.json"), JSON.stringify(request("reviewer")))
  expect((await auditArtifactDelivery(directory.path)).passed).toBe(true)
  for (const invalid of [request("reviewer", "inline"), request("reviewer", "on-demand", "medium"), request("reviewer", "on-demand", "high", "unknown")]) {
    await Bun.write(path.join(directory.path, "provider/2/request.json"), JSON.stringify(invalid))
    await expect(auditArtifactDelivery(directory.path)).rejects.toThrow()
  }
  await Bun.write(path.join(directory.path, "provider/2/request.json"), JSON.stringify({ model: "gpt-5.6-luna", input: [] }))
  await expect(auditArtifactDelivery(directory.path)).rejects.toThrow("No request evidence for reviewer")
})
