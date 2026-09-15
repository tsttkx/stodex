import { describe, expect, test } from "bun:test"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Deferred, Effect, Exit, Fiber, Scope } from "effect"

const jobsLayer = LayerNode.compile(BackgroundJob.node)
// These exercise the production opt-in boundary, not a copied task scheduler.
// Full Task/SessionExecution integration has its own end-to-end acceptance tests.
describe("BackgroundJob ordinary Task settlement acceptance", () => {
  test("a persistence failure remains observable instead of publishing completed", async () => {
    const observed = await Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const persistenceFinished = yield* Deferred.make<void>()
      const attempts: string[] = []
      const job = yield* jobs.start({
        type: "task",
        run: Effect.succeed("the chosen result"),
        settlement: {
          persist: () => Effect.sync(() => attempts.push("persist")).pipe(
            Effect.andThen(Effect.fail(new Error("injected persistence failure"))),
            Effect.ensuring(Deferred.succeed(persistenceFinished, undefined)),
          ),
        },
      })
      const waited = yield* jobs.wait({ id: job.id }).pipe(Effect.exit)
      yield* Deferred.await(persistenceFinished)
      const current = yield* jobs.get(job.id)
      return {
        persistenceAttempts: attempts.length,
        waitReturnedSuccess: Exit.isSuccess(waited),
        waitStatus: Exit.isSuccess(waited) ? waited.value.info?.status : undefined,
        publishedStatus: current?.status,
        observableError: current?.settlement?.error ?? null,
        settlementError: Exit.isSuccess(waited) ? waited.value.settlementError : undefined,
      }
    }).pipe(Effect.provide(jobsLayer), Effect.scoped, Effect.runPromise)

    expect(observed.persistenceAttempts).toBe(1)
    expect(observed).toMatchObject({ publishedStatus: "running", waitStatus: "running",
      observableError: "injected persistence failure", settlementError: "injected persistence failure" })
  })

  test("cancellation finishes cleanup before releasing a successful waiter", async () => {
    const observed = await Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const scope = yield* Scope.Scope
      const started = yield* Deferred.make<void>()
      const cleanupEntered = yield* Deferred.make<void>()
      const releaseCleanup = yield* Deferred.make<void>()
      const order: string[] = []
      const job = yield* jobs.start({
        type: "task",
        run: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Effect.sync(() => order.push("work-interrupted"))),
        ),
        settlement: {
          cleanup: () => Effect.sync(() => order.push("cleanup-entered")).pipe(
            Effect.andThen(Deferred.succeed(cleanupEntered, undefined)),
            Effect.andThen(Deferred.await(releaseCleanup)),
            Effect.andThen(Effect.sync(() => order.push("cleanup-completed"))),
          ),
          persist: () => Effect.void,
        },
      })
      yield* Deferred.await(started)
      const cancelling = yield* jobs.cancel(job.id).pipe(Effect.forkIn(scope))
      yield* Deferred.await(cleanupEntered)
      const waited = yield* jobs.wait({ id: job.id, timeout: 0 })
      const duringCleanup = {
        waitStatus: waited.info?.status,
        timedOut: waited.timedOut,
        cleanupCompleted: order.includes("cleanup-completed"),
        workInterrupted: order.includes("work-interrupted"),
      }
      yield* Deferred.succeed(releaseCleanup, undefined)
      yield* Fiber.join(cancelling)
      return { ...duringCleanup, finalOrder: order }
    }).pipe(Effect.provide(jobsLayer), Effect.scoped, Effect.runPromise)

    expect(observed.workInterrupted).toBe(true)
    expect(observed.cleanupCompleted).toBe(false)
    expect(observed.finalOrder).toEqual(["work-interrupted", "cleanup-entered", "cleanup-completed"])
    expect(observed).toMatchObject({ waitStatus: "running", timedOut: true })
  })

  test("an exact retry after a settled failure does not execute work again", async () => {
    const observed = await Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const executions: string[] = []
      const input = {
        id: "ordinary-task-failed-exact-retry",
        type: "task",
        run: Effect.sync(() => executions.push("work")).pipe(Effect.andThen(Effect.fail(new Error("preparation failed")))),
        settlement: { persist: () => Effect.void },
      }
      const first = yield* jobs.start(input)
      const firstResult = yield* jobs.wait({ id: first.id })
      const retried = yield* jobs.start(input)
      const retryResult = yield* jobs.wait({ id: retried.id })
      return {
        firstStatus: firstResult.info?.status,
        retryStatus: retryResult.info?.status,
        firstID: first.id,
        retryID: retried.id,
        executions: executions.length,
      }
    }).pipe(Effect.provide(jobsLayer), Effect.scoped, Effect.runPromise)

    expect(observed.firstStatus).toBe("error")
    expect(observed.retryID).toBe(observed.firstID)
    expect(observed.executions).toBe(1)
  })
})
