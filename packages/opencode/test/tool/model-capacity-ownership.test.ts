import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { makeModelCapacity } from "../../src/tool/model-capacity"
import { openCoordinatorDatabase } from "../../src/tool/coordinator-database.bun"
import { tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(CrossSpawnSpawner.node))

it.live("another capacity manager preserves a live same-process lease after its durable TTL", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const file = path.join(directory, "capacity.sqlite")
    const first = makeModelCapacity(file)
    const second = makeModelCapacity(path.join(directory, ".", "capacity.sqlite"))
    const request = {
      provider_id: "test-provider",
      model_id: "test-model",
      configured_limit: 1,
      project_directory: directory,
      execution_id: "test-execution",
      dispatch_key: "first-dispatch",
    }
    const acquired = yield* first.acquire(request)
    expect(acquired.acquired).toBe(true)
    if (!acquired.acquired) throw new Error("fixture lease missing")
    yield* Effect.addFinalizer(() => first.release(acquired.lease, "failure"))
    const database = yield* Effect.acquireRelease(
      Effect.sync(() => openCoordinatorDatabase(file)),
      (database) => Effect.sync(() => database.close()),
    )
    // Reproduce the durable state after a stalled scheduler, without a 30-second sleep.
    database
      .statement("UPDATE model_capacity_lease SET expires_at = ? WHERE id = ?")
      .run(Date.now() - 1, acquired.lease.id)
    const waiting = yield* second.acquire({ ...request, dispatch_key: "second-dispatch" })
    if (waiting.acquired) yield* Effect.addFinalizer(() => second.release(waiting.lease, "failure"))
    expect(waiting.acquired).toBe(false)
    expect(yield* first.heartbeat(acquired.lease)).toBe(true)
    expect(yield* second.snapshot(request)).toMatchObject({ inflight: 1, effective_limit: 1 })
    yield* second.release(acquired.lease, "success")
    const next = yield* first.acquire({ ...request, dispatch_key: "second-dispatch" })
    if (next.acquired) yield* Effect.addFinalizer(() => first.release(next.lease, "success"))
    expect(next.acquired).toBe(true)
  }),
)

it.live("expired foreign-process leases are still reaped", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const file = path.join(directory, "capacity.sqlite")
    const manager = makeModelCapacity(file)
    const request = {
      provider_id: "test-provider",
      model_id: "test-model",
      configured_limit: 1,
      project_directory: directory,
      execution_id: "test-execution",
      dispatch_key: "first-dispatch",
    }
    const acquired = yield* manager.acquire(request)
    if (!acquired.acquired) throw new Error("fixture lease missing")
    yield* Effect.addFinalizer(() => manager.release(acquired.lease, "failure"))
    const database = yield* Effect.acquireRelease(
      Effect.sync(() => openCoordinatorDatabase(file)),
      (database) => Effect.sync(() => database.close()),
    )
    database
      .statement("UPDATE model_capacity_lease SET owner_id = ?, expires_at = ? WHERE id = ?")
      .run("different-process", Date.now() - 1, acquired.lease.id)
    const next = yield* makeModelCapacity(file).acquire({ ...request, dispatch_key: "second-dispatch" })
    if (next.acquired) yield* Effect.addFinalizer(() => manager.release(next.lease, "success"))
    expect(next.acquired).toBe(true)
    expect(yield* manager.heartbeat(acquired.lease)).toBe(false)
    expect(yield* manager.snapshot(request)).toMatchObject({ inflight: 1 })
  }),
)

it.live("independent capacity databases retain separate limits", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const managers = ["first.sqlite", "second.sqlite"].map((name) => makeModelCapacity(path.join(directory, name)))
    const request = {
      provider_id: "test-provider",
      model_id: "test-model",
      configured_limit: 1,
      project_directory: directory,
      execution_id: "test-execution",
      dispatch_key: "same-dispatch-in-separate-databases",
    }
    for (const manager of managers) {
      const acquired = yield* manager.acquire(request)
      if (acquired.acquired) yield* Effect.addFinalizer(() => manager.release(acquired.lease, "success"))
      expect(acquired.acquired).toBe(true)
      expect(yield* manager.snapshot(request)).toMatchObject({ inflight: 1, effective_limit: 1 })
    }
  }),
)

it.live("pressure keeps odd configured limits integral", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const manager = makeModelCapacity(path.join(directory, "capacity.sqlite"))
    const request = {
      provider_id: "test-provider",
      model_id: "test-model",
      configured_limit: 3,
      project_directory: directory,
      execution_id: "test-execution",
      dispatch_key: "test-dispatch",
    }
    const acquired = yield* manager.acquire(request)
    if (!acquired.acquired) throw new Error("fixture lease missing")
    yield* Effect.addFinalizer(() => manager.release(acquired.lease, "failure"))
    yield* manager.pressure(acquired.lease)
    expect(yield* manager.snapshot(request)).toMatchObject({ configured_limit: 3, effective_limit: 1 })
  }),
)
