import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import path from "path"
import { tmpdir } from "../fixture/fixture"
import { makeModelCapacity } from "../../src/tool/model-capacity"
import { openCoordinatorDatabase } from "../../src/tool/coordinator-database.bun"
import {
  createCoordinatorExecution,
  issueTaskDispatch,
  readTaskRuntime,
  writeTaskGraph,
  writeTaskRuntime,
  type CoordinatorExecution,
} from "../../src/tool/coordinator-state"

describe("model capacity", () => {
  test("shares one model concurrency lease across managers", async () => {
    await using directory = await tmpdir()
    const execution = createExecution(directory.path, 3)
    const database = path.join(directory.path, "global", "model-capacity.sqlite")
    const firstManager = makeModelCapacity(database)
    const secondManager = makeModelCapacity(database)
    const requests = dispatches(execution, 3).map((dispatch) => request(execution, dispatch, 1))

    const first = await Effect.runPromise(firstManager.acquire(requests[0]!))
    const second = await Effect.runPromise(secondManager.acquire(requests[1]!))
    const third = await Effect.runPromise(firstManager.acquire(requests[2]!))
    expect(first.acquired).toBe(true)
    expect(second.acquired).toBe(false)
    expect(third.acquired).toBe(false)
    expect(await Effect.runPromise(firstManager.snapshot(requests[0]!))).toMatchObject({ inflight: 1 })

    if (!first.acquired) throw new Error("first capacity lease was not acquired")
    await Effect.runPromise(firstManager.release(first.lease, "success"))
    const next = await Effect.runPromise(secondManager.acquire(requests[1]!))
    expect(next.acquired).toBe(true)
    if (next.acquired) await Effect.runPromise(secondManager.release(next.lease, "success"))
  })

  test("does not reap a live process-local reservation during delayed task startup", async () => {
    await using directory = await tmpdir()
    const execution = createExecution(directory.path, 2)
    const databasePath = path.join(directory.path, "global", "model-capacity.sqlite")
    const manager = makeModelCapacity(databasePath)
    const requests = dispatches(execution, 2).map((dispatch) => request(execution, dispatch, 1))
    const first = await Effect.runPromise(manager.acquire(requests[0]!))
    if (!first.acquired) throw new Error("first capacity lease was not acquired")

    const database = openTestDatabase(databasePath)
    try {
      database
        .statement("UPDATE model_capacity_lease SET expires_at = ? WHERE id = ?")
        .run(Date.now() - 1, first.lease.id)
    } finally {
      database.close()
    }

    expect(await Effect.runPromise(manager.acquire(requests[1]!))).toMatchObject({ acquired: false })
    expect(await Effect.runPromise(manager.heartbeat(first.lease))).toBe(true)
    await Effect.runPromise(manager.release(first.lease, "success"))
  })

  test("drops the legacy durable waiter table", async () => {
    await using directory = await tmpdir()
    const databasePath = path.join(directory.path, "global", "model-capacity.sqlite")
    const manager = makeModelCapacity(databasePath)
    await Effect.runPromise(
      manager.snapshot({ provider_id: "test-provider", model_id: "test-model", capacity_key: "test-account" }),
    )
    const legacy = openTestDatabase(databasePath)
    try {
      legacy.exec("CREATE TABLE model_capacity_waiter (dispatch_key TEXT PRIMARY KEY)")
      legacy.exec("PRAGMA user_version = 0")
      legacy.statement("INSERT INTO model_capacity_waiter (dispatch_key) VALUES (?)").run("stale-dispatch")
    } finally {
      legacy.close()
    }
    await Effect.runPromise(
      manager.snapshot({ provider_id: "test-provider", model_id: "test-model", capacity_key: "test-account" }),
    )
    const migrated = openTestDatabase(databasePath)
    try {
      expect(
        migrated
          .statement("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'model_capacity_waiter'")
          .get(),
      ).toBeNull()
      expect(migrated.statement("PRAGMA user_version").get<{ user_version: number }>()).toEqual({
        user_version: 1,
      })
    } finally {
      migrated.close()
    }
  })

  test("applies configured limit increases without erasing an active pressure reduction", async () => {
    await using directory = await tmpdir()
    const execution = createExecution(directory.path, 3)
    const manager = makeModelCapacity(path.join(directory.path, "global", "model-capacity.sqlite"))
    const requests = dispatches(execution, 3).map((dispatch) => request(execution, dispatch, 1))
    const initial = await Effect.runPromise(manager.acquire(requests[0]!))
    expect(initial.acquired).toBe(true)
    if (!initial.acquired) throw new Error("initial capacity lease was not acquired")
    await Effect.runPromise(manager.release(initial.lease, "success"))

    const raised = await Effect.runPromise(manager.acquire({ ...requests[1]!, configured_limit: 4 }))
    expect(raised.acquired).toBe(true)
    expect(await Effect.runPromise(manager.snapshot(requests[1]!))).toMatchObject({
      configured_limit: 4,
      effective_limit: 4,
    })
    if (!raised.acquired) throw new Error("raised capacity lease was not acquired")
    await Effect.runPromise(manager.pressure(raised.lease, Date.now()))
    await Effect.runPromise(manager.release(raised.lease, "failure"))

    expect(await Effect.runPromise(manager.acquire({ ...requests[2]!, configured_limit: 8 }))).toMatchObject({
      acquired: false,
      effective_limit: 2,
    })
    expect(await Effect.runPromise(manager.snapshot(requests[2]!))).toMatchObject({
      configured_limit: 8,
      effective_limit: 2,
    })
  })

  test("halves on pressure (AIMD) instead of collapsing straight to serial", async () => {
    await using directory = await tmpdir()
    const execution = createExecution(directory.path, 11)
    const manager = makeModelCapacity(path.join(directory.path, "global", "model-capacity.sqlite"))
    const requests = dispatches(execution, 11).map((dispatch) => request(execution, dispatch, 4))
    const pressured = await Effect.runPromise(manager.acquire(requests[0]!))
    if (!pressured.acquired) throw new Error("pressure lease was not acquired")
    await Effect.runPromise(manager.pressure(pressured.lease, Date.now()))
    // 乘性降级：4 → 2。旧行为是一步砸到 1，叠加极慢爬升会让流水线永久串行
    expect(await Effect.runPromise(manager.snapshot(requests[0]!))).toMatchObject({ effective_limit: 2 })
    await Effect.runPromise(manager.release(pressured.lease, "failure"))
    await Effect.runPromise(Effect.sleep(2_100))

    // 连续成功爬升（阈值 3）：2 → 3 → 4，封顶 configured_limit
    for (const item of requests.slice(1)) {
      const acquired = await Effect.runPromise(manager.acquire(item))
      if (!acquired.acquired) throw new Error("serial recovery lease was not acquired")
      await Effect.runPromise(manager.release(acquired.lease, "success"))
    }

    expect(await Effect.runPromise(manager.snapshot(requests[0]!))).toMatchObject({
      configured_limit: 4,
      effective_limit: 4,
      failure_streak: 0,
    })
  })

  test("heals over time when pressure stops, without needing a success streak", async () => {
    await using directory = await tmpdir()
    const execution = createExecution(directory.path, 2)
    const databasePath = path.join(directory.path, "global", "model-capacity.sqlite")
    const manager = makeModelCapacity(databasePath)
    const requests = dispatches(execution, 2).map((dispatch) => request(execution, dispatch, 4))
    const pressured = await Effect.runPromise(manager.acquire(requests[0]!))
    if (!pressured.acquired) throw new Error("pressure lease was not acquired")
    await Effect.runPromise(manager.pressure(pressured.lease, Date.now()))
    await Effect.runPromise(manager.release(pressured.lease, "failure"))
    expect(await Effect.runPromise(manager.snapshot(requests[0]!))).toMatchObject({ effective_limit: 2 })

    // 把 updated_at / cooldown_until 推到过去，模拟"静默超过恢复窗口"（限流早已过去）
    const database = openTestDatabase(databasePath)
    try {
      database
        .statement("UPDATE model_capacity_state SET updated_at = ?, cooldown_until = ?")
        .run(Date.now() - 120_000, Date.now() - 120_000)
    } finally {
      database.close()
    }

    // 一次 acquire 即触发时间自愈爬升一档——不依赖任何连续成功计数
    await Effect.runPromise(manager.acquire(requests[1]!))
    expect(await Effect.runPromise(manager.snapshot(requests[0]!))).toMatchObject({ effective_limit: 3 })
  })
})

function openTestDatabase(databasePath: string) {
  return openCoordinatorDatabase(databasePath)
}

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
  // outputs 自去沙箱化起为必填（发布关会拒绝缺失）；容量测试不产出项目文件，显式写 []
  return { id, type: "lesson", title: id, outputs: [] }
}
