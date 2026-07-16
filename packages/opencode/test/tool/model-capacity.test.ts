import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import path from "path"
import { tmpdir } from "../fixture/fixture"
import { makeModelCapacity } from "../../src/tool/model-capacity"
import {
  createCoordinatorExecution,
  issueTaskDispatch,
  readTaskRuntime,
  writeTaskGraph,
  writeTaskRuntime,
  type CoordinatorExecution,
} from "../../src/tool/coordinator-state"

describe("model capacity", () => {
  test("serializes the same model across managers and preserves FIFO order", async () => {
    await using directory = await tmpdir()
    const execution = createExecution(directory.path, 3)
    const database = path.join(directory.path, "global", "model-capacity.sqlite")
    const wakes: string[] = []
    const firstManager = makeModelCapacity(database, (waiter) => wakes.push(waiter.execution_id))
    const secondManager = makeModelCapacity(database)
    const requests = dispatches(execution, 3).map((dispatch) => request(execution, dispatch, 1))

    const first = await Effect.runPromise(firstManager.acquire(requests[0]!))
    const second = await Effect.runPromise(secondManager.acquire(requests[1]!))
    const third = await Effect.runPromise(firstManager.acquire(requests[2]!))
    expect(first.acquired).toBe(true)
    expect(second.acquired).toBe(false)
    expect(third.acquired).toBe(false)
    expect(await Effect.runPromise(firstManager.snapshot(requests[0]!))).toMatchObject({ inflight: 1, waiting: 2 })

    if (!first.acquired) throw new Error("first capacity lease was not acquired")
    await Effect.runPromise(firstManager.release(first.lease, "success"))
    expect(wakes).toContain(execution.id)
    expect((await Effect.runPromise(secondManager.acquire(requests[2]!))).acquired).toBe(false)
    const promoted = await Effect.runPromise(secondManager.acquire(requests[1]!))
    expect(promoted.acquired).toBe(true)
    if (!promoted.acquired) throw new Error("FIFO waiter was not promoted")
    await Effect.runPromise(secondManager.release(promoted.lease, "success"))
    expect((await Effect.runPromise(firstManager.acquire({ ...requests[2]!, configured_limit: 4 }))).acquired).toBe(
      true,
    )
    expect(await Effect.runPromise(firstManager.snapshot(requests[2]!))).toMatchObject({
      configured_limit: 1,
      effective_limit: 1,
    })
  })

  test("drops stale waiters instead of blocking the queue head", async () => {
    await using directory = await tmpdir()
    const execution = createExecution(directory.path, 3)
    const manager = makeModelCapacity(path.join(directory.path, "global", "model-capacity.sqlite"))
    const keys = dispatches(execution, 3)
    const first = await Effect.runPromise(manager.acquire(request(execution, keys[0]!, 1)))
    await Effect.runPromise(manager.acquire(request(execution, keys[1]!, 1)))
    await Effect.runPromise(manager.acquire(request(execution, keys[2]!, 1)))

    const graph = { tasks: Array.from({ length: 3 }, (_, index) => task(index)) }
    const runtime = readTaskRuntime(execution, graph)
    runtime.tasks["t-002"]!.state = { kind: "blocked", reason: "cancelled while queued" }
    runtime.tasks["t-002"]!.revision++
    writeTaskRuntime(execution, runtime)
    if (!first.acquired) throw new Error("first capacity lease was not acquired")
    await Effect.runPromise(manager.release(first.lease, "success"))

    expect((await Effect.runPromise(manager.acquire(request(execution, keys[2]!, 1)))).acquired).toBe(true)
  })

  test("drops to serial on pressure and cautiously increases after stable successes", async () => {
    await using directory = await tmpdir()
    const execution = createExecution(directory.path, 11)
    const manager = makeModelCapacity(path.join(directory.path, "global", "model-capacity.sqlite"))
    const requests = dispatches(execution, 11).map((dispatch) => request(execution, dispatch, 4))
    const pressured = await Effect.runPromise(manager.acquire(requests[0]!))
    if (!pressured.acquired) throw new Error("pressure lease was not acquired")
    await Effect.runPromise(manager.pressure(pressured.lease, Date.now()))
    expect(await Effect.runPromise(manager.snapshot(requests[0]!))).toMatchObject({ effective_limit: 1 })
    await Effect.runPromise(manager.release(pressured.lease, "failure"))
    await Effect.runPromise(Effect.sleep(2_100))

    for (const item of requests.slice(1)) {
      const acquired = await Effect.runPromise(manager.acquire(item))
      if (!acquired.acquired) throw new Error("serial recovery lease was not acquired")
      await Effect.runPromise(manager.release(acquired.lease, "success"))
    }

    expect(await Effect.runPromise(manager.snapshot(requests[0]!))).toMatchObject({
      configured_limit: 4,
      effective_limit: 2,
      failure_streak: 0,
    })
  })
})

function createExecution(directory: string, count: number) {
  const execution = createCoordinatorExecution({
    project_directory: directory,
    session_id: `capacity-${count}`,
    mode: "ensure",
  })
  const graph = { tasks: Array.from({ length: count }, (_, index) => task(index)) }
  writeTaskGraph(execution, graph)
  const runtime = readTaskRuntime(execution, graph)
  graph.tasks.forEach((item) => issueTaskDispatch(execution.id, item.id, runtime.tasks[item.id]!, "worker"))
  writeTaskRuntime(execution, runtime)
  return execution
}

function dispatches(execution: CoordinatorExecution, count: number) {
  return Array.from({ length: count }, (_, index) => `${execution.id}/t-${String(index + 1).padStart(3, "0")}#1`)
}

function request(execution: CoordinatorExecution, dispatch: string, limit: number) {
  return {
    provider_id: "test-provider",
    model_id: "test-model",
    capacity_key: "test-account",
    configured_limit: limit,
    project_directory: execution.project_directory,
    execution_id: execution.id,
    dispatch_key: dispatch,
  }
}

function task(index: number) {
  const id = `t-${String(index + 1).padStart(3, "0")}`
  return { id, type: "lesson", title: id }
}
