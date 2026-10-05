import assert from "node:assert/strict"
import {
  createCoordinatorExecution,
  getCoordinatorExecution,
  listCoordinatorJobs,
  listCoordinatorJobUsage,
  publishTaskGraph,
  readCoordinatorEvents,
  readTaskGraph,
  readTaskRuntime,
  type TaskGraph,
} from "../../../src/tool/coordinator-state"

// Experimental controller only: calls the real state APIs and never fabricates
// a Worker result, review verdict or execution transition.
await main()

async function main() {
  const input = (await Bun.stdin.json()) as { action: string; executionID?: string; graph?: TaskGraph }
  const directory = "/root"
  if (input.action === "prepare") {
    assert.ok(input.graph)
    assert.ok(input.graph.tasks.every((task) => task.review_mode === "full"))
    const execution = createCoordinatorExecution({
      project_directory: directory,
      session_id: "ses_container_probe",
      mode: "new",
      start_paused: true,
      context_protocol: "capsule_v1",
      review_protocol: "structured",
      max_concurrency: 1,
      label: "os-benchmark",
    })
    publishTaskGraph(execution, input.graph, 0, "user")
    console.log(JSON.stringify({ executionID: execution.id, directory: execution.directory }))
    return
  }
  assert.equal(input.action, "snapshot")
  assert.ok(input.executionID)
  const execution = getCoordinatorExecution(directory, input.executionID)
  assert.ok(execution)
  const graph = readTaskGraph(execution)
  assert.ok(graph)
  console.log(
    JSON.stringify({
      execution,
      graph,
      runtime: readTaskRuntime(execution, graph),
      jobs: listCoordinatorJobs(execution, Infinity),
      usage: listCoordinatorJobUsage(execution),
      events: readCoordinatorEvents(execution),
    }),
  )
}
