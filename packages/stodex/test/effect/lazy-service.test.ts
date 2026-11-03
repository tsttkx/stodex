import { expect } from "bun:test"
import { Context, Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { LazyService } from "@/effect/lazy-service"
import { it } from "../lib/effect"

it.effect("lazy service shares initialization after its first caller is cancelled", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const ready = yield* Deferred.make<void>()
    const state = { starts: 0, releases: 0 }
    const owner = yield* Scope.make()
    const service = yield* LazyService.make(Effect.gen(function* () {
      state.starts++
      yield* Effect.addFinalizer(() => Effect.sync(() => { state.releases++ }))
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(ready)
      return { value: "ready" }
    })).pipe(Effect.provideService(Scope.Scope, owner))
    expect(state.starts).toBe(0)
    const first = yield* service.pipe(Effect.forkChild)
    yield* Deferred.await(started)
    const second = yield* service.pipe(Effect.forkChild)
    yield* Fiber.interrupt(first)
    expect(state.releases).toBe(0)
    yield* Deferred.succeed(ready, undefined)
    const value = yield* Fiber.join(second)
    expect(value).toEqual({ value: "ready" })
    expect(yield* service).toBe(value)
    expect(state.starts).toBe(1)
    yield* Scope.close(owner, Exit.void)
    expect(state.releases).toBe(1)
  }),
)

it.effect("closing the owner interrupts unfinished lazy initialization and releases its resources", () =>
  Effect.gen(function* () {
    const owner = yield* Scope.make()
    const started = yield* Deferred.make<void>()
    const released = yield* Deferred.make<void>()
    const service = yield* LazyService.make(Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined))
      yield* Deferred.succeed(started, undefined)
      return yield* Effect.never
    })).pipe(Effect.provideService(Scope.Scope, owner))
    const caller = yield* service.pipe(Effect.exit, Effect.forkChild)
    yield* Deferred.await(started)
    yield* Scope.close(owner, Exit.void)
    yield* Deferred.await(released)
    expect(Exit.isFailure(yield* Fiber.join(caller))).toBe(true)
  }),
)

class Dependency extends Context.Service<Dependency, { owner: string }>()("test/LazyServiceDependency") {}

it.effect("lazy services use their original dependencies and remain isolated between owners", () =>
  Effect.gen(function* () {
    const first = yield* LazyService.make(Dependency).pipe(Effect.provideService(Dependency, { owner: "first" }))
    const second = yield* LazyService.make(Dependency).pipe(Effect.provideService(Dependency, { owner: "second" }))
    expect(yield* first.pipe(Effect.provideService(Dependency, { owner: "request" }))).toEqual({ owner: "first" })
    expect(yield* second).toEqual({ owner: "second" })
  }),
)
