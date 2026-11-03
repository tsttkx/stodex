import { describe, expect } from "bun:test"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { InstanceRef } from "../../src/effect/instance-ref"
import { registerDisposer } from "../../src/effect/instance-registry"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { ConfigurationReady } from "../../src/project/bootstrap-service"
import { InstanceStore } from "../../src/project/instance-store"
import { tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

let bootstrapRun: Effect.Effect<void> = Effect.void
const noopBootstrap = Layer.succeed(
  InstanceBootstrap.Service,
  InstanceBootstrap.Service.of({ run: Effect.suspend(() => bootstrapRun) }),
)

const it = testEffect(
  LayerNode.compile(LayerNode.group([InstanceStore.node, CrossSpawnSpawner.node]), [
    [InstanceStore.bootstrapNode, noopBootstrap],
  ]),
)

const setBootstrap = (run: Effect.Effect<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      bootstrapRun = run
    }),
    () =>
      Effect.sync(() => {
        bootstrapRun = Effect.void
      }),
  )

const registerDisposerScoped = (disposer: (directory: string) => Promise<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => registerDisposer(disposer)),
    (off) => Effect.sync(off),
  )

describe("InstanceStore", () => {
  it.live("publishes post-plugin configuration once while full bootstrap remains in flight", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const plugin = yield* Deferred.make<void>()
      const ancillary = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      const stages: string[] = []
      yield* setBootstrap(Effect.gen(function* () {
        stages.push("plugin")
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(plugin)
        const ready = yield* ConfigurationReady
        yield* ready
        stages.push("ancillary")
        yield* Deferred.await(ancillary)
        stages.push("done")
      }))
      yield* Effect.gen(function* () {
        const full = yield* store.load({ directory: dir }).pipe(Effect.forkScoped)
        yield* Deferred.await(started)
        const placement = yield* store.placement({ directory: dir })
        const readers = yield* Effect.all([store.configured({ directory: dir }), store.configured({ directory: dir })],
          { concurrency: "unbounded" }).pipe(Effect.forkScoped)
        yield* Effect.yieldNow
        expect(readers.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(plugin, undefined)
        const contexts = yield* Fiber.join(readers).pipe(Effect.timeout("3 seconds"))
        expect(contexts[0]).toBe(placement)
        expect(contexts[1]).toBe(placement)
        expect(full.pollUnsafe()).toBeUndefined()
        expect(stages).toEqual(["plugin", "ancillary"])
        yield* Deferred.succeed(ancillary, undefined)
        expect(yield* Fiber.join(full)).toBe(placement)
        expect(stages).toEqual(["plugin", "ancillary", "done"])
      }).pipe(Effect.ensuring(Effect.all([Deferred.succeed(plugin, undefined), Deferred.succeed(ancillary, undefined)])))
    }),
  )

  it.live("shares placement once only while its existing bootstrap is in flight", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const other = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let initialized = 0
      yield* setBootstrap(Effect.gen(function* () {
        initialized++
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(release)
      }))
      expect(yield* store.takeStartupPlacement(dir)).toBeUndefined()
      expect(initialized).toBe(0)
      const loading = yield* store.load({ directory: dir }).pipe(Effect.forkScoped)
      yield* Deferred.await(started)
      const ctx = yield* store.placement({ directory: dir })
      expect(yield* store.takeStartupPlacement(other)).toBeUndefined()
      const donations = yield* Effect.all([store.takeStartupPlacement(dir), store.takeStartupPlacement(dir)], {
        concurrency: "unbounded",
      })
      expect(donations.filter(Boolean)).toEqual([ctx.resolved])
      expect(String(ctx.resolved?.directory)).toBe(dir)
      expect(yield* store.takeStartupPlacement(dir)).toBeUndefined()
      const synthetic = yield* store.placement({ directory: other, project: ctx.project, worktree: other })
      expect(synthetic.resolved).toBeUndefined()
      expect(yield* store.takeStartupPlacement(other)).toBeUndefined()
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(loading)).toBe(ctx)
      expect(yield* store.load({ directory: other })).toBe(synthetic)
      expect(yield* store.takeStartupPlacement(dir)).toBeUndefined()
      expect(initialized).toBe(2)
    }),
  )

  it.live("finished bootstraps cannot donate stale placement and reloading creates a new donation", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const first = yield* store.load({ directory: dir })
      expect(yield* store.takeStartupPlacement(dir)).toBeUndefined()
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* setBootstrap(Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(release)
      }))
      const reloading = yield* store.reload({ directory: dir }).pipe(Effect.forkScoped)
      yield* Deferred.await(started)
      const next = yield* store.takeStartupPlacement(dir)
      expect(next).toBeDefined()
      expect(next).not.toBe(first.resolved)
      expect(next?.id).toBe(first.resolved?.id)
      expect(yield* store.takeStartupPlacement(dir)).toBeUndefined()
      yield* Deferred.succeed(release, undefined)
      expect((yield* Fiber.join(reloading)).resolved).toBe(next)
    }),
  )

  it.live("loads instance context", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const ctx = yield* store.load({ directory: dir })

      expect(ctx.directory).toBe(dir)
      expect(ctx.worktree).toBe(dir)
    }),
  )

  it.live("runs bootstrap with InstanceRef provided", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let initializedDirectory: string | undefined

      yield* setBootstrap(
        Effect.gen(function* () {
          initializedDirectory = (yield* InstanceRef)?.directory
        }),
      )
      yield* store.load({ directory: dir })

      expect(initializedDirectory).toBe(dir)
    }),
  )

  it.live("caches loaded instance context by directory", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let initialized = 0

      yield* setBootstrap(
        Effect.sync(() => {
          initialized++
        }),
      )
      const first = yield* store.load({ directory: dir })
      const second = yield* store.load({ directory: dir })

      expect(second).toBe(first)
      expect(initialized).toBe(1)
    }),
  )

  it.live("dedupes concurrent loads while init is in flight", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let initialized = 0

      yield* setBootstrap(
        Effect.gen(function* () {
          initialized++
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
        }),
      )
      const first = yield* store.load({ directory: dir }).pipe(Effect.forkScoped)

      yield* Deferred.await(started)

      yield* setBootstrap(
        Effect.sync(() => {
          initialized++
        }),
      )
      const second = yield* store.load({ directory: dir }).pipe(Effect.forkScoped)

      expect(initialized).toBe(1)
      yield* Deferred.succeed(release, undefined)

      const [firstCtx, secondCtx] = yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      expect(secondCtx).toBe(firstCtx)
      expect(initialized).toBe(1)
    }),
  )

  it.live("removes failed loads from the cache", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let attempts = 0

      yield* setBootstrap(
        Effect.sync(() => {
          attempts++
          throw new Error("init failed")
        }),
      )
      const failed = yield* store.load({ directory: dir }).pipe(
        Effect.as(false),
        Effect.catchCause(() => Effect.succeed(true)),
      )

      expect(failed).toBe(true)

      yield* setBootstrap(
        Effect.sync(() => {
          attempts++
        }),
      )
      const ctx = yield* store.load({ directory: dir })

      expect(ctx.directory).toBe(dir)
      expect(attempts).toBe(2)
    }),
  )

  it.live("shares placement before bootstrap while legacy loads still wait", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const loaded = yield* Deferred.make<void>()
      let initialized = 0
      yield* setBootstrap(
        Effect.gen(function* () {
          initialized++
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
        }),
      )
      const first = yield* store.load({ directory: dir }).pipe(
        Effect.tap(() => Deferred.succeed(loaded, undefined)),
        Effect.forkScoped,
      )
      yield* Deferred.await(started)
      const placement = yield* store.placement({ directory: dir }).pipe(Effect.timeout("2 seconds"))
      expect(placement.directory).toBe(dir)
      expect(yield* store.placement({ directory: dir })).toBe(placement)
      expect(yield* Deferred.isDone(loaded)).toBe(false)
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(first)).toBe(placement)
      expect(initialized).toBe(1)
    }),
  )

  it.live("retries after bootstrap fails following published placement", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const release = yield* Deferred.make<void>()
      yield* setBootstrap(
        Deferred.await(release).pipe(Effect.andThen(Effect.die(new Error("late bootstrap failure")))),
      )
      const placement = yield* store.placement({ directory: dir })
      const failed = yield* store.load({ directory: dir }).pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Deferred.succeed(release, undefined)
      expect(Exit.isFailure(yield* Fiber.await(failed))).toBe(true)
      yield* setBootstrap(Effect.void)
      const next = yield* store.load({ directory: dir }).pipe(Effect.timeout("2 seconds"))
      expect(next).not.toBe(placement)
      expect(yield* store.placement({ directory: dir })).toBe(next)
    }),
  )

  it.live("reload publishes new placement without a stale completion replacing it", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const release = yield* Deferred.make<void>()
      yield* setBootstrap(Deferred.await(release))
      const previous = yield* store.placement({ directory: dir })
      yield* setBootstrap(Effect.void)
      const reload = yield* store.reload({ directory: dir }).pipe(Effect.forkScoped({ startImmediately: true }))
      const next = yield* store.placement({ directory: dir }).pipe(Effect.forkScoped)
      yield* Deferred.succeed(release, undefined)
      const current = yield* Fiber.join(reload)
      expect(current).not.toBe(previous)
      expect(yield* Fiber.join(next)).toBe(current)
      expect(yield* store.load({ directory: dir })).toBe(current)
    }),
  )

  it.live("reload replaces the cached context", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service

      const first = yield* store.load({ directory: dir })
      const second = yield* store.reload({ directory: dir })
      const cached = yield* store.load({ directory: dir })

      expect(second).not.toBe(first)
      expect(cached).toBe(second)
    }),
  )

  it.live("reload recovers when the preceding bootstrap fails", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* setBootstrap(
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
          return yield* Effect.die(new Error("preceding bootstrap failed"))
        }),
      )
      const first = yield* store.load({ directory: dir }).pipe(Effect.forkScoped)
      yield* Deferred.await(started)
      yield* setBootstrap(Effect.void)
      const reload = yield* store.reload({ directory: dir }).pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Deferred.succeed(release, undefined)
      expect(Exit.isFailure(yield* Fiber.await(first))).toBe(true)
      const next = yield* Fiber.join(reload).pipe(Effect.timeout("2 seconds"))
      expect(next.directory).toBe(dir)
      expect(yield* store.load({ directory: dir })).toBe(next)
    }),
  )

  it.live("failed reload cleanup settles and allows a new load", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      yield* store.load({ directory: dir })
      const off = registerDisposer((directory) => {
        if (directory === dir) throw new Error("reload cleanup failed")
        return Promise.resolve()
      })
      yield* Effect.addFinalizer(() => Effect.sync(off))
      const failed = yield* store.reload({ directory: dir }).pipe(Effect.timeout("2 seconds"), Effect.exit)
      off()
      expect(Exit.isFailure(failed)).toBe(true)
      if (Exit.isFailure(failed)) expect(String(Cause.squash(failed.cause))).toContain("reload cleanup failed")
      const next = yield* store.load({ directory: dir }).pipe(Effect.timeout("2 seconds"))
      expect(next.directory).toBe(dir)
    }),
  )

  it.live("stale dispose does not delete an in-flight reload", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const reloading = yield* Deferred.make<void>()
      const releaseReload = yield* Deferred.make<void>()
      const disposed: Array<string> = []
      yield* registerDisposerScoped(async (directory) => {
        disposed.push(directory)
      })

      const first = yield* store.load({ directory: dir })
      yield* setBootstrap(
        Effect.gen(function* () {
          yield* Deferred.succeed(reloading, undefined)
          yield* Deferred.await(releaseReload)
        }),
      )
      const reload = yield* store.reload({ directory: dir }).pipe(Effect.forkScoped)

      yield* Deferred.await(reloading)
      const staleDispose = yield* store.dispose(first).pipe(Effect.forkScoped)
      yield* Deferred.succeed(releaseReload, undefined)

      const second = yield* Fiber.join(reload)
      yield* Fiber.join(staleDispose)

      expect(disposed).toEqual([dir])
      expect(yield* store.load({ directory: dir })).toBe(second)
    }),
  )

  it.live("dedupes concurrent disposeAll calls", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const disposing = yield* Deferred.make<void>()
      const releaseDispose = yield* Deferred.make<() => void>()
      const disposed: Array<string> = []
      yield* registerDisposerScoped((directory) => {
        disposed.push(directory)
        Deferred.doneUnsafe(disposing, Effect.void)
        return new Promise<void>((resolve) => {
          Deferred.doneUnsafe(releaseDispose, Effect.succeed(resolve))
        })
      })

      yield* store.load({ directory: dir })
      const first = yield* store.disposeAll().pipe(Effect.forkScoped)
      yield* Deferred.await(disposing)
      const release = yield* Deferred.await(releaseDispose)
      const second = yield* store.disposeAll().pipe(Effect.forkScoped)

      expect(disposed).toEqual([dir])
      yield* Effect.sync(release)
      yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      expect(disposed).toEqual([dir])
    }),
  )

  it.live("re-arms disposeAll after completion", () =>
    Effect.gen(function* () {
      const dir1 = yield* tmpdirScoped({ git: true })
      const dir2 = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const disposed: Array<string> = []
      yield* registerDisposerScoped(async (directory) => {
        disposed.push(directory)
      })

      yield* store.load({ directory: dir1 })
      yield* store.disposeAll()
      expect(disposed).toEqual([dir1])

      yield* store.load({ directory: dir2 })
      yield* store.disposeAll()
      expect(disposed).toEqual([dir1, dir2])
    }),
  )
})
