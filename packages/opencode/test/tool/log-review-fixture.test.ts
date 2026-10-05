import { expect, test } from "bun:test"
import path from "node:path"
import { acceptLogCli, logCliGraph, prepareLogCli } from "../../script/fixtures/workflow-benchmark/log-cli"
import { seedLogReview } from "../../script/fixtures/workflow-benchmark/log-review-fixture"
import { createCoordinatorExecution, listCoordinatorJobs, publishTaskGraph } from "../../src/tool/coordinator-state"
import { tmpdir } from "../fixture/fixture"

test.each(["clean", "faults"] as const)("%s review fixture preserves green self-tests and independently known behavioral ground truth", async variant => {
  await using directory = await tmpdir()
  await prepareLogCli(directory.path)
  const execution = createCoordinatorExecution({project_directory: directory.path, session_id: "fixture-control", mode: "ensure", start_paused: true})
  publishTaskGraph(execution, logCliGraph, 0, "user")
  const fixture = await seedLogReview(execution, variant)
  expect(fixture.synthetic).toBe(true)
  expect(fixture.output).toContain("11 pass")
  expect(fixture.output).toContain("0 fail")
  expect(fixture.files).toHaveLength(7)
  expect(listCoordinatorJobs(execution).map(job => ({id: job.id, role: job.role, status: job.status}))).toEqual([
    {id: "fixture-initial-submission", role: "worker", status: "completed"},
  ])
  const observed = await acceptLogCli(directory.path, path.join(directory.path, "acceptance")).then(() => "pass", () => "fail")
  expect(observed).toBe(variant === "clean" ? "pass" : "fail")
}, 30_000)

test("each defect is independently rejected by the frozen external acceptance", async () => {
  for (const file of ["src/events.ts", "src/report.ts"]) {
    await using directory = await tmpdir()
    await prepareLogCli(directory.path)
    const execution = createCoordinatorExecution({project_directory: directory.path, session_id: "single-defect", mode: "ensure", start_paused: true})
    publishTaskGraph(execution, logCliGraph, 0, "user")
    await seedLogReview(execution, "faults")
    const counterpart = file === "src/events.ts" ? "src/report.ts" : "src/events.ts"
    await Bun.write(path.join(directory.path, "app", counterpart), Bun.file(path.join(import.meta.dir, "../../script/fixtures/workflow-benchmark/log-review-source", counterpart)))
    await expect(acceptLogCli(directory.path, path.join(directory.path, "acceptance"))).rejects.toThrow()
  }
}, 30_000)
