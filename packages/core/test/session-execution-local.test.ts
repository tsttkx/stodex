import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { EventV2 } from "@stodex-ai/core/event"
import { Location } from "@stodex-ai/core/location"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import type { LocationError, LocationServices } from "@stodex-ai/core/location-services"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionExecution } from "@stodex-ai/core/session/execution"
import { SessionExecutionLocal } from "@stodex-ai/core/session/execution/local"
import { SessionEvent } from "@stodex-ai/core/session/event"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { Prompt } from "@stodex-ai/core/session/prompt"
import { SessionRunner } from "@stodex-ai/core/session/runner"
import { SessionShell } from "@stodex-ai/core/session/shell"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionStore } from "@stodex-ai/core/session/store"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Layer, LayerMap, Scope } from "effect"
import { testEffect } from "./lib/effect"

const sessionID = SessionV2.ID.make("ses_async_rewake")
let listener: EventV2.Subscriber | undefined

const events = Layer.succeed(
  EventV2.Service,
  EventV2.Service.of({
    listen: (next: EventV2.Subscriber) =>
      Effect.sync(() => {
        listener = next
        return Effect.sync(() => {
          listener = undefined
        })
      }),
  } as unknown as EventV2.Interface),
)

const it = testEffect(Layer.empty).live

describe("SessionExecutionLocal async admission wake", () => {
  it("wakes the owning Session after durable async hook and task-notification admissions", () =>
    Effect.gen(function* () {
      const assertWake = (text: string, metadata?: Record<string, unknown>, delivery: "steer" | "queue" = "steer") =>
        Effect.gen(function* () {
          const ran = yield* Deferred.make<{ readonly sessionID: SessionV2.ID; readonly force: boolean }>()
          const calls: SessionV2.ID[] = []
          const runner = Layer.succeed(
            SessionRunner.Service,
            SessionRunner.Service.of({
              summarize: () => Effect.die("unused"),
              cacheSafeParams: () => Effect.die("unused"),
              contextRequest: () => Effect.succeed(undefined),
              drainMemoryExtraction: () => Effect.void,
              compact: () => Effect.die("unused"),
              releaseCacheSafeParams: () => Effect.void,
              query: () => Effect.die("unused"),
              run: (input) => Effect.sync(() => { calls.push(input.sessionID) }).pipe(Effect.andThen(Deferred.succeed(ran, input))),
            }),
          )
          const location = { directory: AbsolutePath.make("/project") }
          const map = Layer.effect(
            LocationServiceMap.Service,
            LocationServiceMap.make(() => runner) as unknown as Effect.Effect<
              LayerMap.LayerMap<Location.Ref, LocationServices, LocationError>,
              never,
              Scope.Scope
            >,
          )
          const store = Layer.succeed(
            SessionStore.Service,
            SessionStore.Service.of({
              get: () =>
                Effect.succeed({
                  id: sessionID,
                  projectID: "global",
                  cost: 0,
                  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
                  title: "async rewake",
                  location,
                } as SessionV2.Info),
            } as unknown as SessionStore.Interface),
          )
          const layer = AppNodeBuilder.build(SessionExecutionLocal.node, [
            [EventV2.node, events],
            [SessionProjector.node, Layer.empty],
            [SessionStore.node, store],
            [LocationServiceMap.node, map],
          ])

          yield* Effect.gen(function* () {
            const execution = yield* SessionExecution.Service
            expect(listener).toBeDefined()
            yield* listener!({
              id: EventV2.ID.create(),
              type: SessionEvent.PromptAdmitted.type,
              ...(metadata ? { metadata } : {}),
              data: {
                sessionID,
                messageID: SessionMessage.ID.create(),
                timestamp: yield* DateTime.now,
                prompt: Prompt.make({ text }),
                delivery,
              },
            } as EventV2.Payload<typeof SessionEvent.PromptAdmitted>)
            expect(yield* Deferred.await(ran)).toEqual({ sessionID, force: false })
            yield* execution.wait(sessionID)
            expect(calls).toEqual([sessionID])
            expect((yield* execution.active).size).toBe(0)
          }).pipe(Effect.provide(layer), Effect.scoped)
        })

      yield* assertWake("continue", { hookAsyncRewake: true })
      yield* assertWake("<task-notification>completed</task-notification>")
      yield* assertWake("<agent-message>child progress</agent-message>", { ordinaryTaskProgress: true })
      yield* assertWake("Workflow milestone is ready", { taskNotification: true, workflowNotification: true }, "queue")
    }))

  it("serializes manual compaction after active provider work and then drains pending input", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const compacted = yield* Deferred.make<void>()
      const calls: string[] = []
      const requestIDs: (string | undefined)[] = []
      let runs = 0
      const runner = Layer.succeed(
        SessionRunner.Service,
        SessionRunner.Service.of({
          summarize: () => Effect.die("unused"),
          cacheSafeParams: () => Effect.die("unused"),
          contextRequest: () => Effect.succeed(undefined),
          drainMemoryExtraction: () => Effect.void,
          compact: (input) =>
            Effect.sync(() => {
              calls.push(`compact:${input.reason}:${input.customInstructions}`)
              requestIDs.push(input.requestID)
            }).pipe(
              Effect.andThen(Deferred.succeed(compacted, undefined)),
              Effect.asVoid,
            ),
          releaseCacheSafeParams: () => Effect.void,
          query: () => Effect.die("unused"),
          run: (input) =>
            Effect.sync(() => {
              runs++
              calls.push(`run:${input.force}`)
              return runs
            }).pipe(
              Effect.flatMap((run) =>
                run === 1
                  ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate)))
                  : Effect.void,
              ),
            ),
        }),
      )
      const location = { directory: AbsolutePath.make("/project") }
      const map = Layer.effect(
        LocationServiceMap.Service,
        LocationServiceMap.make(() => runner) as unknown as Effect.Effect<
          LayerMap.LayerMap<Location.Ref, LocationServices, LocationError>,
          never,
          Scope.Scope
        >,
      )
      const store = Layer.succeed(
        SessionStore.Service,
        SessionStore.Service.of({
          get: () =>
            Effect.succeed({
              id: sessionID,
              projectID: "global",
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
              title: "manual compact",
              location,
            } as SessionV2.Info),
        } as unknown as SessionStore.Interface),
      )
      const layer = AppNodeBuilder.build(SessionExecutionLocal.node, [
        [EventV2.node, events],
        [SessionProjector.node, Layer.empty],
        [SessionStore.node, store],
        [LocationServiceMap.node, map],
      ])

      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        const running = yield* execution.resume(sessionID).pipe(Effect.forkChild)
        yield* Deferred.await(started)
        const compacting = yield* Effect.forEach([undefined, "compact-request-1", "compact-request-2"], (requestID) =>
          execution.compact({ sessionID, requestID, customInstructions: "preserve paths", reason: "manual" })
            .pipe(Effect.forkChild),
        )
        yield* Effect.yieldNow
        expect(yield* Deferred.isDone(compacted)).toBeFalse()

        yield* Deferred.succeed(gate, undefined)
        yield* Effect.all([Fiber.join(running), ...compacting.map(Fiber.join)])
        expect(calls).toEqual([
          "run:true",
          "compact:manual:preserve paths", "run:false",
          "compact:manual:preserve paths", "run:false",
          "compact:manual:preserve paths", "run:false",
        ])
        expect(requestIDs).toEqual([undefined, "compact-request-1", "compact-request-2"])
      }).pipe(Effect.provide(layer), Effect.scoped)
    }))

  it("serializes manual summary after active provider work", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const summarized = yield* Deferred.make<void>()
      const calls: string[] = []
      let runs = 0
      const runner = Layer.succeed(
        SessionRunner.Service,
        SessionRunner.Service.of({
          cacheSafeParams: () => Effect.die("unused"),
          contextRequest: () => Effect.succeed(undefined),
          drainMemoryExtraction: () => Effect.void,
          compact: () => Effect.die("unused"),
          summarize: () =>
            Effect.sync(() => calls.push("summary")).pipe(
              Effect.andThen(Deferred.succeed(summarized, undefined)),
              Effect.asVoid,
            ),
          releaseCacheSafeParams: () => Effect.void,
          query: () => Effect.die("unused"),
          run: (input) =>
            Effect.sync(() => {
              runs++
              calls.push(`run:${input.force}`)
              return runs
            }).pipe(
              Effect.flatMap((run) =>
                run === 1 ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))) : Effect.void,
              ),
            ),
        }),
      )
      const location = { directory: AbsolutePath.make("/project") }
      const map = Layer.effect(
        LocationServiceMap.Service,
        LocationServiceMap.make(() => runner) as unknown as Effect.Effect<
          LayerMap.LayerMap<Location.Ref, LocationServices, LocationError>,
          never,
          Scope.Scope
        >,
      )
      const store = Layer.succeed(
        SessionStore.Service,
        SessionStore.Service.of({
          get: () =>
            Effect.succeed({
              id: sessionID,
              projectID: "global",
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
              title: "manual summary",
              location,
            } as SessionV2.Info),
        } as unknown as SessionStore.Interface),
      )
      const layer = AppNodeBuilder.build(SessionExecutionLocal.node, [
        [EventV2.node, events],
        [SessionProjector.node, Layer.empty],
        [SessionStore.node, store],
        [LocationServiceMap.node, map],
      ])

      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        const running = yield* execution.resume(sessionID).pipe(Effect.forkChild)
        yield* Deferred.await(started)
        const summarizing = yield* execution.summarize(sessionID).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        expect(yield* Deferred.isDone(summarized)).toBeFalse()

        yield* Deferred.succeed(gate, undefined)
        yield* Effect.all([Fiber.join(running), Fiber.join(summarizing)])
        expect(calls).toEqual(["run:true", "summary"])
      }).pipe(Effect.provide(layer), Effect.scoped)
    }))

  it("drains Claude memory extraction only when the caller waits after the main response", () =>
    Effect.gen(function* () {
      const drainStarted = yield* Deferred.make<void>()
      const drainGate = yield* Deferred.make<void>()
      const waitDone = yield* Deferred.make<void>()
      const runner = Layer.succeed(
        SessionRunner.Service,
        SessionRunner.Service.of({
          summarize: () => Effect.die("unused"),
          cacheSafeParams: () => Effect.die("unused"),
          contextRequest: () => Effect.succeed(undefined),
          drainMemoryExtraction: () =>
            Deferred.succeed(drainStarted, undefined).pipe(Effect.andThen(Deferred.await(drainGate))),
          compact: () => Effect.die("unused"),
          releaseCacheSafeParams: () => Effect.void,
          query: () => Effect.die("unused"),
          run: () => Effect.void,
        }),
      )
      const shell = Layer.succeed(
        SessionShell.Service,
        SessionShell.Service.of({ run: () => Effect.die("unused") }),
      )

      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        yield* execution.resume(sessionID)
        expect(yield* Deferred.isDone(drainStarted)).toBeFalse()

        yield* execution
          .wait(sessionID)
          .pipe(Effect.ensuring(Deferred.succeed(waitDone, undefined)), Effect.forkChild)
        yield* Deferred.await(drainStarted)
        expect(yield* Deferred.isDone(waitDone)).toBeFalse()

        yield* Deferred.succeed(drainGate, undefined)
        yield* Deferred.await(waitDone)
      }).pipe(Effect.provide(localLayer(runner, shell)), Effect.scoped)
    }),
  )

  it("runs a queued Shell after active provider work without resuming by default", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const calls: string[] = []
      const runner = Layer.succeed(
        SessionRunner.Service,
        SessionRunner.Service.of({
          summarize: () => Effect.die("unused"),
          cacheSafeParams: () => Effect.die("unused"),
          contextRequest: () => Effect.succeed(undefined),
          drainMemoryExtraction: () => Effect.void,
          compact: () => Effect.die("unused"),
          releaseCacheSafeParams: () => Effect.void,
          query: () => Effect.die("unused"),
          run: (input) =>
            Effect.sync(() => calls.push(`run:${input.force}`)).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Deferred.await(gate)),
            ),
        }),
      )
      const shell = Layer.succeed(
        SessionShell.Service,
        SessionShell.Service.of({ run: (input) => Effect.sync(() => calls.push(`shell:${input.command}`)) }),
      )

      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        const provider = yield* execution.resume(sessionID).pipe(Effect.forkChild)
        yield* Deferred.await(started)
        const command = yield* execution
          .shell({
            sessionID,
            messageID: SessionMessage.ID.create(),
            callID: "call-after-provider",
            command: "after-provider",
            resume: false,
          })
          .pipe(Effect.forkChild)
        yield* Effect.yieldNow
        expect(calls).toEqual(["run:true"])

        yield* Deferred.succeed(gate, undefined)
        yield* Effect.all([Fiber.join(provider), Fiber.join(command)])
        expect(calls).toEqual(["run:true", "shell:after-provider"])
      }).pipe(Effect.provide(localLayer(runner, shell)), Effect.scoped)
    }),
  )

  it("keeps multiple Shell operations FIFO and honors explicit resume", () =>
    Effect.gen(function* () {
      const firstStarted = yield* Deferred.make<void>()
      const firstGate = yield* Deferred.make<void>()
      const calls: string[] = []
      const runner = Layer.succeed(
        SessionRunner.Service,
        SessionRunner.Service.of({
          summarize: () => Effect.die("unused"),
          cacheSafeParams: () => Effect.die("unused"),
          contextRequest: () => Effect.succeed(undefined),
          drainMemoryExtraction: () => Effect.void,
          compact: () => Effect.die("unused"),
          releaseCacheSafeParams: () => Effect.void,
          query: () => Effect.die("unused"),
          run: (input) => Effect.sync(() => calls.push(`run:${input.force}`)),
        }),
      )
      const shell = Layer.succeed(
        SessionShell.Service,
        SessionShell.Service.of({
          run: (input) =>
            Effect.sync(() => calls.push(`shell:${input.command}`)).pipe(
              Effect.andThen(
                input.command === "first"
                  ? Deferred.succeed(firstStarted, undefined).pipe(Effect.andThen(Deferred.await(firstGate)))
                  : Effect.void,
              ),
            ),
        }),
      )

      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        const first = yield* execution
          .shell({
            sessionID,
            messageID: SessionMessage.ID.create(),
            callID: "call-first",
            command: "first",
            resume: true,
          })
          .pipe(Effect.forkChild)
        yield* Deferred.await(firstStarted)
        const second = yield* execution
          .shell({
            sessionID,
            messageID: SessionMessage.ID.create(),
            callID: "call-second",
            command: "second",
            resume: false,
          })
          .pipe(Effect.forkChild)
        yield* Effect.yieldNow
        expect(calls).toEqual(["shell:first"])

        yield* Deferred.succeed(firstGate, undefined)
        yield* Effect.all([Fiber.join(first), Fiber.join(second)])
        expect(calls).toEqual(["shell:first", "run:false", "shell:second"])
      }).pipe(Effect.provide(localLayer(runner, shell)), Effect.scoped)
    }),
  )

  it("executes queued Shell work after interrupting the active provider", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      const shellDone = yield* Deferred.make<void>()
      const calls: string[] = []
      const runner = Layer.succeed(
        SessionRunner.Service,
        SessionRunner.Service.of({
          summarize: () => Effect.die("unused"),
          cacheSafeParams: () => Effect.die("unused"),
          contextRequest: () => Effect.succeed(undefined),
          drainMemoryExtraction: () => Effect.void,
          compact: () => Effect.die("unused"),
          releaseCacheSafeParams: () => Effect.void,
          query: () => Effect.die("unused"),
          run: (input) =>
            Effect.sync(() => calls.push(`run:${input.force}`)).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            ),
        }),
      )
      const shell = Layer.succeed(
        SessionShell.Service,
        SessionShell.Service.of({
          run: (input) =>
            Effect.sync(() => calls.push(`shell:${input.command}`)).pipe(
              Effect.andThen(Deferred.succeed(shellDone, undefined)),
              Effect.asVoid,
            ),
        }),
      )

      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        const provider = yield* execution.resume(sessionID).pipe(Effect.forkChild)
        yield* Deferred.await(started)
        const command = yield* execution
          .shell({
            sessionID,
            messageID: SessionMessage.ID.create(),
            callID: "call-after-interrupt",
            command: "after-interrupt",
            resume: false,
          })
          .pipe(Effect.forkChild)
        yield* Effect.yieldNow

        yield* execution.interrupt(sessionID)
        yield* Deferred.await(interrupted)
        yield* Deferred.await(shellDone)
        yield* Fiber.join(command)
        yield* Fiber.await(provider)
        expect(calls).toEqual(["run:true", "shell:after-interrupt"])
      }).pipe(Effect.provide(localLayer(runner, shell)), Effect.scoped)
    }),
  )

  it("runs Shell operations for different Sessions concurrently", () =>
    Effect.gen(function* () {
      const firstSession = SessionV2.ID.make("ses_shell_concurrent_first")
      const secondSession = SessionV2.ID.make("ses_shell_concurrent_second")
      const firstStarted = yield* Deferred.make<void>()
      const secondStarted = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const runner = Layer.succeed(
        SessionRunner.Service,
        SessionRunner.Service.of({
          summarize: () => Effect.die("unused"),
          cacheSafeParams: () => Effect.die("unused"),
          contextRequest: () => Effect.succeed(undefined),
          drainMemoryExtraction: () => Effect.void,
          compact: () => Effect.die("unused"),
          releaseCacheSafeParams: () => Effect.void,
          query: () => Effect.die("unused"),
          run: () => Effect.die("unexpected provider run"),
        }),
      )
      const shell = Layer.succeed(
        SessionShell.Service,
        SessionShell.Service.of({
          run: (input) =>
            (input.sessionID === firstSession
              ? Deferred.succeed(firstStarted, undefined)
              : Deferred.succeed(secondStarted, undefined)
            ).pipe(Effect.andThen(Deferred.await(gate))),
        }),
      )

      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        const first = yield* execution
          .shell({
            sessionID: firstSession,
            messageID: SessionMessage.ID.create(),
            callID: "call-concurrent-first",
            command: "first",
            resume: false,
          })
          .pipe(Effect.forkChild)
        const second = yield* execution
          .shell({
            sessionID: secondSession,
            messageID: SessionMessage.ID.create(),
            callID: "call-concurrent-second",
            command: "second",
            resume: false,
          })
          .pipe(Effect.forkChild)

        yield* Effect.all([Deferred.await(firstStarted), Deferred.await(secondStarted)], { concurrency: "unbounded" })
        yield* Deferred.succeed(gate, undefined)
        yield* Effect.all([Fiber.join(first), Fiber.join(second)], { concurrency: "unbounded" })
      }).pipe(Effect.provide(localLayer(runner, shell)), Effect.scoped)
    }),
    5_000,
  )
})

function localLayer(
  runner: Layer.Layer<SessionRunner.Service>,
  shell: Layer.Layer<SessionShell.Service>,
  eventLayer = events,
) {
  const location = { directory: AbsolutePath.make("/project") }
  const services = Layer.merge(runner, shell)
  const map = Layer.effect(
    LocationServiceMap.Service,
    LocationServiceMap.make(() => services) as unknown as Effect.Effect<
      LayerMap.LayerMap<Location.Ref, LocationServices, LocationError>,
      never,
      Scope.Scope
    >,
  )
  const store = Layer.succeed(
    SessionStore.Service,
    SessionStore.Service.of({
      get: (id: SessionV2.ID) =>
        Effect.succeed({
          id,
          projectID: "global",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
          title: "shell execution",
          location,
        } as SessionV2.Info),
    } as unknown as SessionStore.Interface),
  )
  return AppNodeBuilder.build(SessionExecutionLocal.node, [
    [EventV2.node, eventLayer],
    // These scheduler unit cases record events against controlled runners, without projecting Sessions.
    [SessionProjector.node, Layer.empty],
    [SessionStore.node, store],
    [LocationServiceMap.node, map],
  ])
}

it("keeps manual compaction alive when its HTTP waiter disconnects", () => Effect.gen(function* () {
  const started = yield* Deferred.make<void>()
  const gate = yield* Deferred.make<void>()
  const resumed = yield* Deferred.make<void>()
  const interrupted: string[] = []
  const runner = Layer.succeed(SessionRunner.Service, SessionRunner.Service.of({
    summarize: () => Effect.die("unused"), cacheSafeParams: () => Effect.die("unused"),
    contextRequest: () => Effect.succeed(undefined), drainMemoryExtraction: () => Effect.void,
    compact: () => Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(gate)),
      Effect.onInterrupt(() => Effect.sync(() => { interrupted.push("compact") })),
    ),
    releaseCacheSafeParams: () => Effect.void, query: () => Effect.die("unused"),
    run: () => Deferred.succeed(resumed, undefined).pipe(Effect.asVoid),
  }))
  const shell = Layer.succeed(SessionShell.Service, SessionShell.Service.of({ run: () => Effect.die("unused") }))
  yield* Effect.gen(function* () {
    const execution = yield* SessionExecution.Service
    const request = yield* execution.compact({ sessionID, requestID: "compact-disconnected-request", reason: "manual" })
      .pipe(Effect.forkChild)
    yield* Deferred.await(started)
    yield* Fiber.interrupt(request)
    expect(interrupted).toEqual([])
    expect((yield* execution.active).has(sessionID)).toBeTrue()
    yield* Deferred.succeed(gate, undefined)
    yield* Deferred.await(resumed)
    yield* execution.wait(sessionID)
    expect(interrupted).toEqual([])
    expect((yield* execution.active).has(sessionID)).toBeFalse()
  }).pipe(Effect.provide(localLayer(runner, shell)), Effect.scoped)
}), 5_000)

describe("SessionExecutionLocal failure visibility", () => {
  for (const mode of ["error", "defect", "interrupt"] as const) {
    it(`reports ${mode} drains without losing the next prompt`, () => Effect.gen(function* () {
      const published: { type: string; data: unknown }[] = []
      const eventLayer = Layer.succeed(EventV2.Service, EventV2.Service.of({
        listen: () => Effect.succeed(Effect.void),
        publish: (event: { type: string }, data: unknown) => Effect.sync(() => { published.push({ type: event.type, data }) }),
      } as unknown as EventV2.Interface))
      let first = true
      const runner = Layer.succeed(SessionRunner.Service, SessionRunner.Service.of({
        summarize: () => Effect.die("unused"), cacheSafeParams: () => Effect.die("unused"),
        contextRequest: () => Effect.succeed(undefined), drainMemoryExtraction: () => Effect.void,
        compact: () => Effect.die("unused"), releaseCacheSafeParams: () => Effect.void,
        query: () => Effect.die("unused"),
        run: () => Effect.suspend(() => {
          if (!first) return Effect.void
          first = false
          return mode === "interrupt" ? Effect.interrupt
            : mode === "defect" ? Effect.die(new Error("compaction setup failed"))
              : Effect.fail(new SessionRunner.SummaryFailedError({ message: "compaction setup failed" }))
        }),
      }))
      const shell = Layer.succeed(SessionShell.Service, SessionShell.Service.of({ run: () => Effect.die("unused") }))
      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        expect(Exit.isFailure(yield* execution.resume(sessionID).pipe(Effect.exit))).toBeTrue()
        expect(published.filter((event) => event.type === "session.error")).toEqual(mode === "interrupt" ? [] : [{
          type: "session.error",
          data: { sessionID, error: { name: "UnknownError", data: { message: "compaction setup failed" } } },
        }])
        expect(published.at(-1)).toMatchObject({ type: "session.status", data: { sessionID, status: { type: "idle" } } })
        yield* execution.resume(sessionID)
        expect(published.filter((event) => event.type === "session.status")).toHaveLength(4)
      }).pipe(Effect.provide(localLayer(runner, shell, eventLayer)), Effect.scoped)
    }))
  }
})

describe("SessionExecutionLocal ordinary Task ownership", () => {
  it("registers a task without resolving its Location and dispatches task instead of run after wake", () =>
    Effect.gen(function* () {
      let initialized = 0
      const calls: { sessionID: SessionV2.ID; taskID: string }[] = []
      const result: SessionRunner.QueryResult = { reason: "completed", inputIDs: [], messages: [], text: "Task result" }
      const runner = Layer.effect(SessionRunner.Service, Effect.sync(() => {
        initialized++
        return SessionRunner.Service.of({
          summarize: () => Effect.die("unused"), cacheSafeParams: () => Effect.die("unused"),
          contextRequest: () => Effect.succeed(undefined), drainMemoryExtraction: () => Effect.void,
          compact: () => Effect.die("unused"), releaseCacheSafeParams: () => Effect.void,
          query: () => Effect.die("query must remain runner-owned"),
          run: () => Effect.die("ordinary Task must dispatch runner.task"),
          task: (input) => Effect.sync(() => { calls.push(input); return result }),
        })
      }))
      const shell = Layer.succeed(SessionShell.Service, SessionShell.Service.of({ run: () => Effect.die("unused") }))
      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        if (!execution.prepareTask) return yield* Effect.die("Task registration is unavailable")
        const handle = yield* execution.prepareTask({ sessionID, taskID: "task_first" })
        const retry = yield* execution.prepareTask({ sessionID, taskID: "task_first" })
        expect(initialized).toBe(0)
        expect(calls).toEqual([])
        expect((yield* execution.active).has(sessionID)).toBe(false)
        yield* execution.resume(sessionID)
        yield* execution.wake(sessionID)
        yield* execution.wait(sessionID)
        expect(calls).toEqual([])
        yield* handle.activate
        yield* execution.wake(sessionID)
        expect(yield* handle.wait).toEqual(result)
        expect(yield* retry.wait).toEqual(result)
        expect(calls).toEqual([{ sessionID, taskID: "task_first" }])
        expect((yield* execution.active).has(sessionID)).toBe(false)
        yield* handle.release
      }).pipe(Effect.provide(localLayer(runner, shell)), Effect.scoped)
    }),
  )

  it("does not allow a released task lease to interrupt successor work in the same child", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const interrupted: string[] = []
      const runner = Layer.succeed(SessionRunner.Service, SessionRunner.Service.of({
        summarize: () => Effect.die("unused"), cacheSafeParams: () => Effect.die("unused"),
        contextRequest: () => Effect.succeed(undefined), drainMemoryExtraction: () => Effect.void,
        compact: () => Effect.die("unused"), releaseCacheSafeParams: () => Effect.void,
        query: () => Effect.die("unused"), run: () => Effect.die("unexpected ordinary run"),
        task: (input) => Effect.gen(function* () {
          if (input.taskID === "task_successor") {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(gate)
          }
          return { reason: "completed" as const, inputIDs: [], messages: [], text: input.taskID }
        }).pipe(Effect.onInterrupt(() => Effect.sync(() => { interrupted.push(input.taskID) }))),
      }))
      const shell = Layer.succeed(SessionShell.Service, SessionShell.Service.of({ run: () => Effect.die("unused") }))
      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        if (!execution.prepareTask) return yield* Effect.die("Task registration is unavailable")
        const first = yield* execution.prepareTask({ sessionID, taskID: "task_original" })
        yield* first.activate
        yield* execution.wake(sessionID)
        yield* first.wait
        yield* first.release
        const second = yield* execution.prepareTask({ sessionID, taskID: "task_successor" })
        yield* second.activate
        yield* execution.wake(sessionID)
        yield* Deferred.await(started)
        yield* first.interrupt
        yield* first.release.pipe(Effect.timeout("1 second"))
        expect(interrupted).toEqual([])
        expect((yield* execution.active).has(sessionID)).toBe(true)
        yield* Deferred.succeed(gate, undefined)
        expect((yield* second.wait).text).toBe("task_successor")
        yield* second.release
      }).pipe(Effect.provide(localLayer(runner, shell)), Effect.scoped)
    }),
  )

  for (const source of ["session", "task"] as const) {
    it(`interrupts only the target child through the ${source} API while its parent and sibling stay active`, () =>
      Effect.gen(function* () {
        const parentID = SessionV2.ID.make("ses_interrupt_parent")
        const childID = SessionV2.ID.make("ses_interrupt_child")
        const siblingID = SessionV2.ID.make("ses_interrupt_sibling")
        const parentStarted = yield* Deferred.make<void>()
        const childStarted = yield* Deferred.make<void>()
        const siblingStarted = yield* Deferred.make<void>()
        const remaining = yield* Deferred.make<void>()
        const cleaned: string[] = []
        const interrupted: string[] = []
        const runner = Layer.succeed(SessionRunner.Service, SessionRunner.Service.of({
          summarize: () => Effect.die("unused"), cacheSafeParams: () => Effect.die("unused"),
          contextRequest: () => Effect.succeed(undefined), drainMemoryExtraction: () => Effect.void,
          compact: () => Effect.die("unused"), releaseCacheSafeParams: () => Effect.void,
          query: () => Effect.die("unused"),
          run: (input) => Deferred.succeed(parentStarted, undefined).pipe(
            Effect.andThen(Deferred.await(remaining)),
            Effect.onInterrupt(() => Effect.sync(() => { interrupted.push(input.sessionID) })),
            Effect.ensuring(Effect.sync(() => { cleaned.push(input.sessionID) })),
          ),
          task: (input) => Effect.gen(function* () {
            yield* Deferred.succeed(input.sessionID === childID ? childStarted : siblingStarted, undefined)
            yield* input.sessionID === childID ? Effect.never : Deferred.await(remaining)
            return { reason: "completed" as const, inputIDs: [], messages: [], text: input.taskID }
          }).pipe(
            Effect.onInterrupt(() => Effect.sync(() => { interrupted.push(input.sessionID) })),
            Effect.ensuring(Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => { cleaned.push(input.sessionID) })))),
          ),
        }))
        const shell = Layer.succeed(SessionShell.Service, SessionShell.Service.of({ run: () => Effect.die("unused") }))
        yield* Effect.gen(function* () {
          const execution = yield* SessionExecution.Service
          if (!execution.prepareTask) return yield* Effect.die("Task registration is unavailable")
          const child = yield* execution.prepareTask({ sessionID: childID, taskID: "task_target" })
          const sibling = yield* execution.prepareTask({ sessionID: siblingID, taskID: "task_sibling" })
          const parent = yield* execution.resume(parentID).pipe(Effect.forkChild)
          const waiter = yield* child.wait.pipe(Effect.exit, Effect.forkChild)
          yield* child.activate
          yield* sibling.activate
          yield* execution.wake(childID)
          yield* execution.wake(siblingID)
          yield* Effect.all([Deferred.await(parentStarted), Deferred.await(childStarted), Deferred.await(siblingStarted)])
          expect(yield* execution.active).toEqual(new Set([parentID, childID, siblingID]))

          yield* (source === "session" ? execution.interrupt(childID) : child.interrupt).pipe(Effect.timeout("1 second"))
          yield* child.release.pipe(Effect.timeout("1 second"))
          const result = yield* Fiber.join(waiter)
          expect(Exit.isFailure(result)).toBeTrue()
          if (Exit.isFailure(result)) expect(Cause.hasInterruptsOnly(result.cause)).toBeTrue()
          expect(interrupted).toEqual([childID])
          expect(cleaned).toEqual([childID])
          expect(yield* execution.active).toEqual(new Set([parentID, siblingID]))
          expect(yield* Deferred.isDone(remaining)).toBeFalse()

          yield* Deferred.succeed(remaining, undefined)
          expect((yield* sibling.wait).text).toBe("task_sibling")
          yield* sibling.release
          yield* Fiber.join(parent)
          expect(interrupted).toEqual([childID])
          expect(new Set(cleaned)).toEqual(new Set([parentID, childID, siblingID]))
          expect((yield* execution.active).size).toBe(0)
        }).pipe(Effect.provide(localLayer(runner, shell)), Effect.scoped)
      }),
      5_000,
    )
  }

  it("keeps Task waiters pending until the owner finishes cleanup", () =>
    Effect.gen(function* () {
      const cleaning = yield* Deferred.make<void>()
      const cleanup = yield* Deferred.make<void>()
      let delivered = false
      const runner = Layer.succeed(SessionRunner.Service, SessionRunner.Service.of({
        summarize: () => Effect.die("unused"), cacheSafeParams: () => Effect.die("unused"),
        contextRequest: () => Effect.succeed(undefined), drainMemoryExtraction: () => Effect.void,
        compact: () => Effect.die("unused"), releaseCacheSafeParams: () => Effect.void,
        query: () => Effect.die("unused"), run: () => Effect.die("unexpected ordinary run"),
        task: () => Effect.succeed<SessionRunner.QueryResult>({ reason: "completed", inputIDs: [], messages: [], text: "Done" })
          .pipe(Effect.ensuring(Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(cleanup))))),
      }))
      const shell = Layer.succeed(SessionShell.Service, SessionShell.Service.of({ run: () => Effect.die("unused") }))
      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        if (!execution.prepareTask) return yield* Effect.die("Task registration is unavailable")
        const handle = yield* execution.prepareTask({ sessionID, taskID: "task_cleanup" })
        const waiter = yield* handle.wait.pipe(Effect.tap(() => Effect.sync(() => { delivered = true })), Effect.forkChild)
        yield* handle.activate
        yield* execution.wake(sessionID)
        yield* Deferred.await(cleaning)
        expect(delivered).toBe(false)
        expect((yield* execution.active).has(sessionID)).toBe(true)
        yield* Deferred.succeed(cleanup, undefined)
        expect((yield* Fiber.join(waiter)).text).toBe("Done")
        expect((yield* execution.active).has(sessionID)).toBe(false)
        yield* handle.release
      }).pipe(Effect.provide(localLayer(runner, shell)), Effect.scoped)
    }),
  )
})

for (const operation of ["compact", "shell"] as const) {
  it(
    `settles ${operation} callers when Location initialization fails`,
    () =>
      Effect.gen(function* () {
        const booted = yield* Deferred.make<void>()
        const failure = new Error("location initialization failed")
        const runner = Layer.effect(
          SessionRunner.Service,
          Deferred.succeed(booted, undefined).pipe(Effect.andThen(Effect.die(failure))),
        )
        const shell = Layer.succeed(SessionShell.Service, SessionShell.Service.of({ run: () => Effect.void }))
        yield* Effect.gen(function* () {
          const execution = yield* SessionExecution.Service
          const caller = yield* (
            operation === "compact"
              ? execution.compact({ sessionID })
              : execution.shell({
                  sessionID,
                  messageID: SessionMessage.ID.create(),
                  callID: "boot-failure",
                  command: "echo hello",
                  resume: false,
                })
          ).pipe(Effect.exit, Effect.forkChild)
          yield* Deferred.await(booted)
          yield* execution.wait(sessionID).pipe(Effect.exit)
          expect((yield* execution.active).size).toBe(0)
          const result = yield* Fiber.join(caller)
          expect(Exit.isFailure(result)).toBeTrue()
          if (Exit.isFailure(result)) expect(Cause.squash(result.cause)).toBe(failure)
        }).pipe(Effect.provide(localLayer(runner, shell)), Effect.scoped)
      }),
    5_000,
  )
}

it(
  "fails remaining queued operations when compaction fails, then accepts fresh work",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const failure = new SessionRunner.CompactionFailedError({ sessionID })
      const calls: string[] = []
      const runner = Layer.succeed(
        SessionRunner.Service,
        SessionRunner.Service.of({
          summarize: () => Effect.die("unused"),
          cacheSafeParams: () => Effect.die("unused"),
          contextRequest: () => Effect.succeed(undefined),
          drainMemoryExtraction: () => Effect.void,
          compact: () => Effect.sync(() => calls.push("compact")).pipe(Effect.andThen(Effect.fail(failure))),
          releaseCacheSafeParams: () => Effect.void,
          query: () => Effect.die("unused"),
          run: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
        }),
      )
      const shell = Layer.succeed(
        SessionShell.Service,
        SessionShell.Service.of({
          run: (input) =>
            Effect.sync(() => {
              calls.push(input.command)
            }),
        }),
      )
      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        yield* execution.resume(sessionID).pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(started)
        const pending = yield* Effect.forEach([1, 2, 3], () =>
          execution.compact({ sessionID }).pipe(Effect.exit, Effect.forkChild),
        )
        yield* Effect.yieldNow
        yield* Deferred.succeed(gate, undefined)
        yield* execution.wait(sessionID)
        for (const caller of pending) {
          const result = yield* Fiber.join(caller)
          expect(Exit.isFailure(result)).toBeTrue()
          if (Exit.isFailure(result)) expect(Cause.squash(result.cause)).toBe(failure)
        }
        expect(calls).toEqual(["compact"])
        expect((yield* execution.active).size).toBe(0)
        yield* execution.shell({
          sessionID,
          messageID: SessionMessage.ID.create(),
          callID: "fresh",
          command: "fresh",
          resume: false,
        })
        expect(calls).toEqual(["compact", "fresh"])
      }).pipe(Effect.provide(localLayer(runner, shell)), Effect.scoped)
    }),
  5_000,
)
