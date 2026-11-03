import { Effect } from "effect"
import { FlockAsync } from "./flock-async"
import type { FlockGlobal } from "./flock-async"

export type { FlockGlobal }

export namespace Flock {
  export type WaitEvent = FlockAsync.WaitEvent
  export type Wait = FlockAsync.Wait
  export type Options = FlockAsync.Options
  export type Lease = FlockAsync.Lease

  export const setGlobal = FlockAsync.setGlobal
  export const acquire = FlockAsync.acquire
  export const withLock = FlockAsync.withLock

  export const effect = Effect.fn("Flock.effect")(function* (key: string, input: Options = {}) {
    return yield* Effect.acquireRelease(
      Effect.promise((signal) => Flock.acquire(key, { ...input, signal })).pipe(
        Effect.withSpan("Flock.acquire", {
          attributes: { key },
        }),
      ),
      (lock) => Effect.promise(() => lock.release()).pipe(Effect.withSpan("Flock.release")),
    ).pipe(Effect.asVoid)
  })
}
