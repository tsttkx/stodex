import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { EventV2 } from "@opencode-ai/core/event"
import { Location } from "@opencode-ai/core/location"
import { LocationServiceMap } from "@opencode-ai/core/location-service-map"
import type { LocationError, LocationServices } from "@opencode-ai/core/location-services"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionExecutionLocal } from "@opencode-ai/core/session/execution/local"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { Prompt } from "@opencode-ai/core/session/prompt"
import { SessionRunner } from "@opencode-ai/core/session/runner"
import { SessionShell } from "@opencode-ai/core/session/shell"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionStore } from "@opencode-ai/core/session/store"
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Layer, LayerMap } from "effect"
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
      const assertWake = (text: string, metadata?: Record<string, unknown>) =>
        Effect.gen(function* () {
          const ran = yield* Deferred.make<{ readonly sessionID: SessionV2.ID; readonly force: boolean }>()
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
              run: (input) => Deferred.succeed(ran, input),
            }),
          )
          const location = { directory: AbsolutePath.make("/project") }
          const map = Layer.succeed(
            LocationServiceMap.Service,
            {
              get: () => runner,
            } as unknown as LayerMap.LayerMap<Location.Ref, LocationServices, LocationError>,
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
            [SessionStore.node, store],
            [LocationServiceMap.node, map],
          ])

          yield* Effect.gen(function* () {
            yield* SessionExecution.Service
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
                delivery: "steer",
              },
            } as EventV2.Payload<typeof SessionEvent.PromptAdmitted>)
            expect(yield* Deferred.await(ran)).toEqual({ sessionID, force: false })
          }).pipe(Effect.provide(layer), Effect.scoped)
        })

      yield* assertWake("continue", { hookAsyncRewake: true })
      yield* assertWake("<task-notification>completed</task-notification>")
    }),
  )

  it("serializes manual compaction after active provider work and then drains pending input", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const compacted = yield* Deferred.make<void>()
      const calls: string[] = []
      let runs = 0
      const runner = Layer.succeed(
        SessionRunner.Service,
        SessionRunner.Service.of({
          summarize: () => Effect.die("unused"),
          cacheSafeParams: () => Effect.die("unused"),
          contextRequest: () => Effect.succeed(undefined),
          drainMemoryExtraction: () => Effect.void,
          compact: (input) =>
            Effect.sync(() => calls.push(`compact:${input.reason}:${input.customInstructions}`)).pipe(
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
      const map = Layer.succeed(
        LocationServiceMap.Service,
        {
          get: () => runner,
        } as unknown as LayerMap.LayerMap<Location.Ref, LocationServices, LocationError>,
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
        [SessionStore.node, store],
        [LocationServiceMap.node, map],
      ])

      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        const running = yield* execution.resume(sessionID).pipe(Effect.forkChild)
        yield* Deferred.await(started)
        const compacting = yield* execution
          .compact({ sessionID, customInstructions: "preserve paths", reason: "manual" })
          .pipe(Effect.forkChild)
        yield* Effect.yieldNow
        expect(yield* Deferred.isDone(compacted)).toBeFalse()

        yield* Deferred.succeed(gate, undefined)
        yield* Effect.all([Fiber.join(running), Fiber.join(compacting)])
        expect(calls).toEqual(["run:true", "compact:manual:preserve paths", "run:false"])
      }).pipe(Effect.provide(layer), Effect.scoped)
    }),
  )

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
      const map = Layer.succeed(LocationServiceMap.Service, {
        get: () => runner,
      } as unknown as LayerMap.LayerMap<Location.Ref, LocationServices, LocationError>)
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
) {
  const location = { directory: AbsolutePath.make("/project") }
  const services = Layer.merge(runner, shell)
  const map = Layer.succeed(
    LocationServiceMap.Service,
    {
      get: () => services,
    } as unknown as LayerMap.LayerMap<Location.Ref, LocationServices, LocationError>,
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
    [EventV2.node, events],
    [SessionStore.node, store],
    [LocationServiceMap.node, map],
  ])
}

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
