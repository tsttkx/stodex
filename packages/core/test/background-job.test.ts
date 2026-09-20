import { describe, expect } from "bun:test"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { it } from "./lib/effect"

const jobsLayer = LayerNode.compile(BackgroundJob.node)

describe("BackgroundJob", () => {
  it.live("stops pending cancellation cleanup when the registry owner closes", () =>
    Effect.gen(function* () {
      const owner = yield* Scope.make()
      const caller = yield* Scope.Scope
      const jobs = yield* BackgroundJob.make.pipe(Scope.provide(owner))
      const entered = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      const job = yield* jobs.start({
        type: "test",
        run: Effect.never,
        onCancel: Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(interrupted, undefined)),
        ),
      })
      const cancelling = yield* jobs.cancel(job.id).pipe(Effect.forkIn(caller))
      yield* Deferred.await(entered)
      yield* Scope.close(owner, Exit.void).pipe(Effect.timeout("1 second"))
      yield* Deferred.await(interrupted).pipe(Effect.timeout("1 second"))
      expect(Exit.isFailure(yield* Fiber.await(cancelling))).toBe(true)
    }),
  )

  it.live("keeps cancellation cleanup alive when the caller stops waiting", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const scope = yield* Scope.Scope
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const notified = yield* Deferred.make<void>()
      const order: string[] = []
      const job = yield* jobs.start({
        type: "test",
        run: Effect.never.pipe(Effect.ensuring(Effect.sync(() => order.push("interrupted")))),
        onCancel: Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(Effect.sync(() => order.push("cleaned"))),
        ),
        onComplete: () => Effect.sync(() => order.push("notified")).pipe(
          Effect.andThen(Deferred.succeed(notified, undefined)),
          Effect.asVoid,
        ),
      })
      const cancelling = yield* jobs.cancel(job.id).pipe(Effect.forkIn(scope))
      yield* Deferred.await(entered)
      yield* Fiber.interrupt(cancelling)
      yield* Deferred.succeed(release, undefined)
      yield* Deferred.await(notified).pipe(Effect.timeoutOption("1 second"))
      expect(order).toEqual(["interrupted", "cleaned", "notified"])
      yield* jobs.cancel(job.id)
      expect(order).toHaveLength(3)
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("notifies cancellation once and forgets only settled foreground jobs", () => Effect.gen(function* () {
    const jobs = yield* BackgroundJob.Service
    const notified = yield* Deferred.make<BackgroundJob.Info>()
    const notifications: BackgroundJob.Info[] = []
    const job = yield* jobs.start({
      type: "bash", run: Effect.never,
      onComplete: (info) => Effect.sync(() => notifications.push(info)).pipe(Effect.andThen(Deferred.succeed(notified, info)), Effect.asVoid),
    })
    yield* jobs.forget(job.id)
    expect((yield* jobs.get(job.id))?.status).toBe("running")
    yield* jobs.cancel(job.id)
    expect((yield* Deferred.await(notified)).status).toBe("cancelled")
    yield* jobs.cancel(job.id)
    expect(notifications).toHaveLength(1)
    yield* jobs.forget(job.id)
    expect(yield* jobs.get(job.id)).toBeUndefined()
  }).pipe(Effect.provide(jobsLayer)))

  it.live("retains failed process exit codes and emits completion once", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const notified = yield* Deferred.make<BackgroundJob.Info>()
      const notifications: BackgroundJob.Info[] = []
      const job = yield* jobs.start({
        type: "bash",
        onComplete: (info) => Effect.sync(() => notifications.push(info)).pipe(Effect.andThen(Deferred.succeed(notified, info)), Effect.asVoid),
        run: Effect.succeed({ output: "before failure", exitCode: 7, failed: true }),
      })
      expect(yield* jobs.wait({ id: job.id })).toMatchObject({ info: { status: "error", exitCode: 7, output: "before failure" } })
      expect(yield* Deferred.await(notified)).toMatchObject({ status: "error", exitCode: 7 })
      yield* jobs.cancel(job.id)
      expect(notifications).toHaveLength(1)
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("preserves successful semantic nonzero exits", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const job = yield* jobs.start({ type: "bash", run: Effect.succeed({ output: "No matches found", exitCode: 1, failed: false }) })
      expect(yield* jobs.wait({ id: job.id })).toMatchObject({ info: { status: "completed", exitCode: 1 } })
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("tracks process-local work through explicit observation", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const latch = yield* Deferred.make<void>()
      const job = yield* jobs.start({
        type: "test",
        metadata: { durable: false },
        run: Deferred.await(latch).pipe(Effect.as("done")),
      })

      expect(job).toMatchObject({ type: "test", status: "running", metadata: { durable: false } })
      expect(yield* jobs.wait({ id: job.id, timeout: 0 })).toMatchObject({
        timedOut: true,
        info: { status: "running" },
      })

      yield* Deferred.succeed(latch, undefined)
      expect(yield* jobs.wait({ id: job.id })).toMatchObject({
        timedOut: false,
        info: { status: "completed", output: "done" },
      })
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("publishes jobs before starting immediately settling work", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service

      yield* Effect.forEach(Array.from({ length: 100 }), (_, index) => {
        const id = `job_immediate_start_${index}`
        return Effect.gen(function* () {
          const job = yield* jobs.start({
            id,
            type: "test",
            run: jobs
              .get(id)
              .pipe(
                Effect.flatMap((info) =>
                  info?.status === "running"
                    ? Effect.succeed(`done-${index}`)
                    : Effect.fail("job started before publish"),
                ),
              ),
          })

          expect(yield* jobs.wait({ id: job.id })).toMatchObject({
            timedOut: false,
            info: { status: "completed", output: `done-${index}` },
          })
        })
      })
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("increments pending work before starting immediately settling extensions", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service

      yield* Effect.forEach(Array.from({ length: 100 }), (_, index) =>
        Effect.gen(function* () {
          const first = yield* Deferred.make<void>()
          const job = yield* jobs.start({
            type: "test",
            run: Deferred.await(first).pipe(Effect.as(`first-${index}`)),
          })

          expect(yield* jobs.extend({ id: job.id, run: Effect.succeed(`second-${index}`) })).toBe(true)
          expect((yield* jobs.get(job.id))?.status).toBe("running")

          yield* Deferred.succeed(first, undefined)
          expect(yield* jobs.wait({ id: job.id })).toMatchObject({
            timedOut: false,
            info: { status: "completed", output: `second-${index}` },
          })
        }),
      )
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("interrupts live work without promising settlement after the owning process-local scope closes", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const interrupted = yield* Deferred.make<void>()
      const jobs = yield* BackgroundJob.make.pipe(Scope.provide(scope))
      const job = yield* jobs.start({
        type: "test",
        run: Effect.never.pipe(Effect.ensuring(Deferred.succeed(interrupted, undefined))),
      })

      yield* Scope.close(scope, Exit.void)

      yield* Deferred.await(interrupted).pipe(Effect.timeout("1 second"))
      // The abandoned in-memory registry is not a durable observation channel.
      expect((yield* jobs.get(job.id))?.status).toBe("running")
    }),
  )

  it.live("waits for cancellation cleanup after interrupting live work", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const order: string[] = []
      const job = yield* jobs.start({
        type: "test",
        run: Effect.never.pipe(Effect.ensuring(Effect.sync(() => order.push("interrupted")))),
        onCancel: Effect.sync(() => order.push("cleanup")),
      })

      yield* jobs.cancel(job.id)

      expect(order).toEqual(["interrupted", "cleanup"])
    }).pipe(Effect.provide(jobsLayer)),
  )
})

describe("BackgroundJob committed settlement", () => {
  it.live("publishes the durable winner after cleanup while notification delivery is still pending", () => Effect.gen(function* () {
    const jobs = yield* BackgroundJob.Service
    const cleanupEntered = yield* Deferred.make<void>()
    const releaseCleanup = yield* Deferred.make<void>()
    const persistEntered = yield* Deferred.make<void>()
    const releasePersist = yield* Deferred.make<void>()
    const notified = yield* Deferred.make<BackgroundJob.Info>()
    const order: string[] = []
    const job = yield* jobs.start({
      id: "committed-success",
      type: "task",
      run: Effect.succeed("answer"),
      onCancel: Effect.sync(() => order.push("unexpected-cancel")),
      onComplete: info => Deferred.succeed(notified, info).pipe(Effect.asVoid),
      settlement: {
        cleanup: () => Deferred.succeed(cleanupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseCleanup)),
          Effect.andThen(Effect.sync(() => order.push("cleanup"))),
        ),
        persist: chosen => Deferred.succeed(persistEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releasePersist)),
          Effect.andThen(Effect.sync(() => order.push(`persist:${chosen.status}:${chosen.output}`))),
        ),
      },
    })
    yield* Deferred.await(cleanupEntered)
    expect(yield* jobs.wait({ id: job.id, timeout: 0 })).toMatchObject({ timedOut: true,
      info: { status: "running", settlement: { state: "pending", chosenStatus: "completed" } } })
    expect(yield* jobs.cancel(job.id)).toMatchObject({ status: "running", settlement: { chosenStatus: "completed" } })
    expect(yield* jobs.extend({ id: job.id, run: Effect.die("must not execute") })).toBe(false)
    expect(yield* jobs.promote(job.id)).toBeUndefined()
    yield* jobs.forget(job.id)
    expect(yield* jobs.get(job.id)).toBeDefined()
    yield* Deferred.succeed(releaseCleanup, undefined)
    yield* Deferred.await(persistEntered)
    expect(yield* jobs.wait({ id: job.id, timeout: 0 })).toMatchObject({ timedOut: false,
      info: { status: "completed", output: "answer", settlement: { state: "pending" } } })
    expect(yield* jobs.cancel(job.id)).toMatchObject({ status: "completed", output: "answer" })
    yield* jobs.updateMetadata(job.id, { retrieved: true })
    yield* Deferred.succeed(releasePersist, undefined)
    expect(yield* jobs.wait({ id: job.id })).toMatchObject({ timedOut: false, info: { status: "completed", output: "answer" } })
    expect(yield* Deferred.await(notified)).toMatchObject({ status: "completed", output: "answer" })
    expect((yield* jobs.get(job.id))?.settlement).toBeUndefined()
    expect((yield* jobs.get(job.id))?.metadata?.retrieved).toBe(true)
    expect(order).toEqual(["cleanup", "persist:completed:answer"])
    yield* jobs.forget(job.id)
    expect(yield* jobs.start({ id: job.id, type: "task", run: Effect.die("must not restart") }))
      .toMatchObject({ status: "completed", output: "answer" })
  }).pipe(Effect.provide(jobsLayer)))

  it.live("coalesces persistence retries without repeating resolution, cleanup or work", () => Effect.gen(function* () {
    const jobs = yield* BackgroundJob.Service
    const scope = yield* Scope.Scope
    const retryEntered = yield* Deferred.make<void>()
    const releaseRetry = yield* Deferred.make<void>()
    const notified = yield* Deferred.make<void>()
    const calls: string[] = []
    const persisted: Readonly<BackgroundJob.Info>[] = []
    const job = yield* jobs.start({
      type: "task",
      run: Effect.sync(() => calls.push("run")).pipe(Effect.as("original answer")),
      onComplete: () => Effect.sync(() => calls.push("notify")).pipe(Effect.andThen(Deferred.succeed(notified, undefined)), Effect.asVoid),
      settlement: {
        resolve: candidate => Effect.sync(() => { calls.push("resolve"); return candidate }),
        cleanup: () => Effect.sync(() => { calls.push("cleanup") }),
        persist: chosen => Effect.suspend(() => {
          persisted.push(chosen)
          if (persisted.length === 1) return Effect.fail(new Error("disk unavailable"))
          return Deferred.succeed(retryEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseRetry)))
        }),
      },
    })
    expect(yield* jobs.wait({ id: job.id }).pipe(Effect.tap(() => Effect.yieldNow),
      Effect.repeat({ until: result => result.settlementError !== undefined }))).toMatchObject({ timedOut: false, settlementError: "disk unavailable",
      info: { status: "completed", settlement: { state: "failed", chosenStatus: "completed", error: "disk unavailable" } } })
    expect(yield* jobs.wait({ id: job.id, timeout: 0 })).toMatchObject({ timedOut: false, settlementError: "disk unavailable" })
    expect(yield* jobs.cancel(job.id)).toMatchObject({ settlement: { state: "failed", chosenStatus: "completed" } })
    yield* jobs.forget(job.id)
    expect((yield* jobs.start({ id: job.id, type: "task", run: Effect.die("must not restart") })).status).toBe("completed")
    expect(calls).toEqual(["run", "resolve", "cleanup"])
    const first = yield* jobs.retrySettlement(job.id).pipe(Effect.forkIn(scope))
    yield* Deferred.await(retryEntered)
    const second = yield* jobs.retrySettlement(job.id).pipe(Effect.forkIn(scope))
    yield* Effect.yieldNow
    expect(persisted).toHaveLength(2)
    expect(yield* jobs.wait({ id: job.id, timeout: 0 })).toMatchObject({ timedOut: false, info: { status: "completed", settlement: { state: "pending" } } })
    yield* Deferred.succeed(releaseRetry, undefined)
    expect(yield* Fiber.join(first)).toMatchObject({ status: "completed", output: "original answer" })
    expect(yield* Fiber.join(second)).toMatchObject({ status: "completed", output: "original answer" })
    yield* Deferred.await(notified)
    expect(calls).toEqual(["run", "resolve", "cleanup", "notify"])
    expect(persisted[1]).toEqual(persisted[0])
    expect(yield* jobs.retrySettlement(job.id)).toMatchObject({ status: "completed" })
    expect(persisted).toHaveLength(2)
  }).pipe(Effect.provide(jobsLayer)))

  it.live("keeps cancellation as the winner when work returns during reconciliation", () => Effect.gen(function* () {
    const jobs = yield* BackgroundJob.Service
    const scope = yield* Scope.Scope
    const started = yield* Deferred.make<void>()
    const releaseWork = yield* Deferred.make<void>()
    const returned = yield* Deferred.make<void>()
    const resolveEntered = yield* Deferred.make<void>()
    const releaseResolve = yield* Deferred.make<void>()
    const persisted: BackgroundJob.Status[] = []
    const job = yield* jobs.start({
      type: "task",
      run: Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(releaseWork)),
        Effect.andThen(Deferred.succeed(returned, undefined)),
        Effect.as("late answer"),
        Effect.uninterruptible,
      ),
      settlement: {
        resolve: candidate => Deferred.succeed(resolveEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseResolve)), Effect.as(candidate)),
        persist: chosen => Effect.sync(() => { persisted.push(chosen.status) }),
      },
    })
    yield* Deferred.await(started)
    const cancelling = yield* jobs.cancel(job.id).pipe(Effect.forkIn(scope))
    yield* Deferred.await(resolveEntered)
    yield* Deferred.succeed(releaseWork, undefined)
    yield* Deferred.await(returned)
    yield* Deferred.succeed(releaseResolve, undefined)
    expect(yield* Fiber.join(cancelling)).toMatchObject({ status: "cancelled" })
    expect(yield* jobs.wait({ id: job.id })).toMatchObject({ info: { status: "cancelled" } })
    yield* jobs.retrySettlement(job.id)
    expect(persisted).toEqual(["cancelled"])
    expect((yield* jobs.get(job.id))?.output).toBeUndefined()
  }).pipe(Effect.provide(jobsLayer)))

  it.live("uses the durable winner when it differs from a local cancellation candidate", () => Effect.gen(function* () {
    const jobs = yield* BackgroundJob.Service
    const started = yield* Deferred.make<void>()
    const calls: string[] = []
    const job = yield* jobs.start({
      type: "task",
      run: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      onCancel: Effect.sync(() => { calls.push("unexpected-cancel") }),
      settlement: {
        resolve: candidate => Effect.sync(() => {
          calls.push(`candidate:${candidate.status}`)
          return { ...candidate, status: "completed" as const, output: "durable answer" }
        }),
        cleanup: chosen => Effect.sync(() => { calls.push(`cleanup:${chosen.status}`) }),
        persist: chosen => Effect.sync(() => { calls.push(`persist:${chosen.status}:${chosen.output}`) }),
      },
    })
    yield* Deferred.await(started)
    expect(yield* jobs.cancel(job.id)).toMatchObject({ status: "completed", output: "durable answer" })
    expect(yield* jobs.wait({ id: job.id })).toMatchObject({ info: { status: "completed", output: "durable answer" } })
    yield* jobs.retrySettlement(job.id)
    expect(calls).toEqual(["candidate:cancelled", "cleanup:completed", "persist:completed:durable answer"])
  }).pipe(Effect.provide(jobsLayer)))

  it.live("interrupts cancelled work even if resolution fails and retries only unfinished stages", () => Effect.gen(function* () {
    const jobs = yield* BackgroundJob.Service
    const started = yield* Deferred.make<void>()
    const calls: string[] = []
    const candidates: BackgroundJob.Status[] = []
    const job = yield* jobs.start({
      type: "task",
      run: Effect.sync(() => calls.push("run")).pipe(
        Effect.andThen(Deferred.succeed(started, undefined)),
        Effect.andThen(Effect.never),
        Effect.ensuring(Effect.sync(() => calls.push("interrupted"))),
      ),
      onCancel: Effect.sync(() => { calls.push("onCancel") }),
      settlement: {
        resolve: candidate => Effect.suspend(() => {
          candidates.push(candidate.status)
          return candidates.length === 1 ? Effect.fail(new Error("ledger unavailable")) : Effect.succeed(candidate)
        }),
        cleanup: () => Effect.sync(() => { calls.push("cleanup") }),
        persist: () => Effect.sync(() => { calls.push("persist") }),
      },
    })
    yield* Deferred.await(started)
    expect(yield* jobs.cancel(job.id)).toMatchObject({ status: "running",
      settlement: { state: "failed", chosenStatus: "cancelled", error: "ledger unavailable" } })
    expect(yield* jobs.wait({ id: job.id })).toMatchObject({ settlementError: "ledger unavailable" })
    expect(calls).toEqual(["run", "interrupted", "onCancel", "cleanup"])
    expect(yield* jobs.retrySettlement(job.id)).toMatchObject({ status: "cancelled" })
    expect(candidates).toEqual(["cancelled", "cancelled"])
    expect(calls).toEqual(["run", "interrupted", "onCancel", "cleanup", "persist"])
  }).pipe(Effect.provide(jobsLayer)))

  it.live("retries failed cleanup before persistence without resolving or running work again", () => Effect.gen(function* () {
    const jobs = yield* BackgroundJob.Service
    const calls: string[] = []
    const job = yield* jobs.start({
      type: "task",
      run: Effect.sync(() => calls.push("run")).pipe(Effect.as("answer")),
      settlement: {
        resolve: candidate => Effect.sync(() => { calls.push("resolve"); return candidate }),
        cleanup: () => Effect.suspend(() => {
          calls.push("cleanup")
          return calls.filter(call => call === "cleanup").length === 1 ? Effect.fail(new Error("cleanup failed")) : Effect.void
        }),
        persist: () => Effect.sync(() => { calls.push("persist") }),
      },
    })
    expect(yield* jobs.wait({ id: job.id })).toMatchObject({ settlementError: "cleanup failed" })
    expect(calls).toEqual(["run", "resolve", "cleanup"])
    expect(yield* jobs.retrySettlement(job.id)).toMatchObject({ status: "completed" })
    expect(calls).toEqual(["run", "resolve", "cleanup", "cleanup", "persist"])
  }).pipe(Effect.provide(jobsLayer)))

  it.live("rejects an invalid resolved identity without publishing or persisting it", () => Effect.gen(function* () {
    const jobs = yield* BackgroundJob.Service
    const calls: string[] = []
    const job = yield* jobs.start({
      type: "task",
      run: Effect.succeed("answer"),
      settlement: {
        resolve: candidate => Effect.succeed({ ...candidate, id: "another-task" }),
        cleanup: () => Effect.sync(() => { calls.push("cleanup") }),
        persist: () => Effect.sync(() => { calls.push("persist") }),
      },
    })
    expect(yield* jobs.wait({ id: job.id })).toMatchObject({ settlementError: "Settlement must preserve the task ID and resolve a terminal result",
      info: { id: job.id, status: "running", settlement: { state: "failed" } } })
    expect(calls).toEqual(["cleanup"])
  }).pipe(Effect.provide(jobsLayer)))

  it.live("leaves explicit unsettled evidence when the owner scope closes during work", () => Effect.gen(function* () {
    const scope = yield* Scope.make()
    const jobs = yield* BackgroundJob.make.pipe(Scope.provide(scope))
    const started = yield* Deferred.make<void>()
    const interrupted = yield* Deferred.make<void>()
    const calls: string[] = []
    const job = yield* jobs.start({
      type: "task",
      run: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never), Effect.ensuring(Deferred.succeed(interrupted, undefined))),
      settlement: { persist: () => Effect.sync(() => { calls.push("persist") }) },
    })
    yield* Deferred.await(started)
    yield* Scope.close(scope, Exit.void).pipe(Effect.timeout("1 second"))
    yield* Deferred.await(interrupted)
    expect(yield* jobs.wait({ id: job.id })).toMatchObject({ settlementError: "BackgroundJob owner scope closed before settlement completed",
      info: { status: "running", settlement: { state: "failed", chosenStatus: "cancelled" } } })
    expect(yield* jobs.retrySettlement(job.id)).toMatchObject({ status: "running", settlement: { state: "failed" } })
    expect(calls).toEqual([])
  }))

  it.live("retains the completed result and delivery failure when the owner closes during persistence", () => Effect.gen(function* () {
    const scope = yield* Scope.make()
    const jobs = yield* BackgroundJob.make.pipe(Scope.provide(scope))
    const persistEntered = yield* Deferred.make<void>()
    const job = yield* jobs.start({
      type: "task",
      run: Effect.succeed("answer"),
      settlement: { persist: () => Deferred.succeed(persistEntered, undefined).pipe(Effect.andThen(Effect.never)) },
    })
    yield* Deferred.await(persistEntered)
    yield* Scope.close(scope, Exit.void).pipe(Effect.timeout("1 second"))
    expect(yield* jobs.wait({ id: job.id })).toMatchObject({ settlementError: "BackgroundJob owner scope closed before settlement completed",
      info: { status: "completed", output: "answer", settlement: { state: "failed", chosenStatus: "completed" } } })
  }))

  it.live("keeps settlement alive when a cancelling caller stops waiting", () => Effect.gen(function* () {
    const jobs = yield* BackgroundJob.Service
    const scope = yield* Scope.Scope
    const started = yield* Deferred.make<void>()
    const persistEntered = yield* Deferred.make<void>()
    const releasePersist = yield* Deferred.make<void>()
    const job = yield* jobs.start({
      type: "task",
      run: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      settlement: { persist: () => Deferred.succeed(persistEntered, undefined).pipe(Effect.andThen(Deferred.await(releasePersist))) },
    })
    yield* Deferred.await(started)
    const cancelling = yield* jobs.cancel(job.id).pipe(Effect.forkIn(scope))
    yield* Deferred.await(persistEntered)
    yield* Fiber.interrupt(cancelling)
    expect(yield* jobs.get(job.id)).toMatchObject({ status: "cancelled", settlement: { state: "pending" } })
    yield* Deferred.succeed(releasePersist, undefined)
    expect(yield* jobs.wait({ id: job.id })).toMatchObject({ info: { status: "cancelled" } })
  }).pipe(Effect.provide(jobsLayer)))

  it.live("exposes synchronous persistence defects instead of leaving waiters blocked", () => Effect.gen(function* () {
    const jobs = yield* BackgroundJob.Service
    const attempts: string[] = []
    const job = yield* jobs.start({
      type: "task",
      run: Effect.succeed("answer"),
      settlement: { persist: () => {
        attempts.push("persist")
        if (attempts.length === 1) throw new Error("persistence callback threw")
        return Effect.void
      } },
    })
    expect(yield* jobs.wait({ id: job.id }).pipe(Effect.tap(() => Effect.yieldNow),
      Effect.repeat({ until: result => result.settlementError !== undefined }))).toMatchObject({ settlementError: "persistence callback threw", info: { status: "completed" } })
    expect(yield* jobs.retrySettlement(job.id)).toMatchObject({ status: "completed", output: "answer" })
    expect(attempts).toHaveLength(2)
  }).pipe(Effect.provide(jobsLayer)))
})
