import { Effect, Fiber, Scope } from "effect"

/** Share initialization in the owning application's scope, independent of request cancellation. */
export function make<A, E, R>(load: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const scope = yield* Scope.Scope
    const context = yield* Effect.context<R>()
    const start = yield* Effect.cached(load.pipe(Effect.provide(context), Effect.forkIn(scope)))
    return start.pipe(Effect.flatMap(Fiber.join))
  })
}

export * as LazyService from "./lazy-service"
