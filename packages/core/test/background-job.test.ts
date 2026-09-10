import { describe, expect } from "bun:test"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Deferred, Effect, Exit, Scope } from "effect"
import { it } from "./lib/effect"

const jobsLayer = LayerNode.compile(BackgroundJob.node)

describe("BackgroundJob", () => {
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
