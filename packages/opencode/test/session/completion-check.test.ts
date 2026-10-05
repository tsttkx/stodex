import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { CompletionCheck } from "../../src/session/completion-check"

test("completion binding is session-specific and removed on interruption", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const id = crypto.randomUUID()
      const fiber = yield* CompletionCheck.withCheck(
        id,
        () => Effect.succeed({ ok: false, reason: "missing", feedback: "verify" }),
        Effect.gen(function* () {
          yield* Deferred.succeed(ready, undefined)
          return yield* Effect.never
        }),
      ).pipe(Effect.forkChild)
      yield* Deferred.await(ready)
      expect((yield* CompletionCheck.evaluate(id, [])).ok).toBe(false)
      expect((yield* CompletionCheck.evaluate(crypto.randomUUID(), [])).ok).toBe(true)
      yield* Fiber.interrupt(fiber)
      expect(CompletionCheck.active(id)).toBe(false)
    }),
  )
})
