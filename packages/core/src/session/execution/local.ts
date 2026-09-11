import { Cause, Deferred, Effect, Exit, Layer, Schema } from "effect"
import { EventV2 } from "../../event"
import { LocationServiceMap } from "../../location-service-map"
import { makeGlobalNode } from "../../effect/app-node"
import { SessionRunCoordinator } from "../run-coordinator"
import { SessionRunner } from "../runner"
import { SessionSchema } from "../schema"
import { SessionStore } from "../store"
import { SessionExecution } from "../execution"
import { SessionEvent } from "../event"
import { ModelV2 } from "../../model"
import { SessionShell } from "../shell"
import { SessionStatusEvent } from "@opencode-ai/schema/session-status-event"

/** Current-process routing for implicit-local Locations. Future remote placement belongs here. */
const layer = Layer.effect(
  SessionExecution.Service,
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const locations = yield* LocationServiceMap.Service
    const events = yield* EventV2.Service
    const isPromptAdmitted = Schema.is(SessionEvent.PromptAdmitted)
    type Operation =
      | { readonly type: "summary"; readonly done: Deferred.Deferred<void, SessionRunner.RunError> }
      | {
          readonly type: "compact"
          readonly customInstructions?: string
          readonly model?: ModelV2.Ref
          readonly reason?: "auto" | "manual"
          readonly done: Deferred.Deferred<void, SessionRunner.RunError>
        }
      | {
          readonly type: "shell"
          readonly input: SessionShell.Input
          readonly resume: boolean
          readonly done: Deferred.Deferred<void, SessionRunner.RunError>
        }
    const operations = new Map<SessionSchema.ID, Operation[]>()
    const operationWakeups = new Set<SessionSchema.ID>()
    const advisoryWakeups = new Set<SessionSchema.ID>()
    const publishStatus = (sessionID: SessionSchema.ID, status: SessionStatusEvent.Info, location: SessionSchema.Info["location"]) =>
      Effect.suspend(() =>
        typeof events.publish === "function"
          ? events.publish(SessionStatusEvent.Status, { sessionID, status }, { location })
          : Effect.void,
      )
    const coordinator = yield* SessionRunCoordinator.make<SessionSchema.ID, SessionRunner.RunError>({
      drain: Effect.fnUntraced(function* (sessionID: SessionSchema.ID, force) {
        const operationWakeup = operationWakeups.delete(sessionID)
        const advisoryWakeup = advisoryWakeups.delete(sessionID)
        if (!force && operationWakeup && !advisoryWakeup && !operations.has(sessionID)) return
        const session = yield* store.get(sessionID)
        if (!session) return yield* Effect.die(`Session not found: ${sessionID}`)
        yield* publishStatus(sessionID, { type: "busy" }, session.location)
        return yield* SessionRunner.Service.use((runner) => {
          const next: (
            initial: boolean,
          ) => Effect.Effect<void, SessionRunner.RunError, SessionShell.Service> = (initial) =>
            Effect.suspend(() => {
              const queued = operations.get(sessionID)?.shift()
              if (operations.get(sessionID)?.length === 0) operations.delete(sessionID)
              const current = queued
                ? queued.type === "summary" ? runner.summarize(sessionID) : queued.type === "compact"
                  ? runner
                      .compact({
                        sessionID,
                        customInstructions: queued.customInstructions,
                        model: queued.model,
                        reason: queued.reason,
                      })
                      .pipe(Effect.andThen(runner.run({ sessionID, force: false })))
                  : SessionShell.Service.use((shell) => shell.run(queued.input)).pipe(
                      Effect.andThen(queued.resume ? runner.run({ sessionID, force: false }) : Effect.void),
                    )
                : runner.run({ sessionID, force: initial })
              return current.pipe(
                Effect.onExit((exit) =>
                  queued ? Deferred.done(queued.done, exit).pipe(Effect.asVoid) : Effect.void,
                ),
                Effect.andThen(
                  Effect.suspend(() => (operations.has(sessionID) ? next(false) : Effect.void)),
                ),
              )
            })
          return next(force)
        }).pipe(
          Effect.provide(locations.get(session.location).pipe(Layer.orDie)),
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logError("Failed to drain Session", cause).pipe(Effect.annotateLogs({ sessionID })),
          ),
          Effect.ensuring(
            publishStatus(sessionID, { type: "idle" }, session.location).pipe(Effect.asVoid),
          ),
        )
      }, (effect, sessionID) => effect.pipe(
        Effect.onExit((exit) => {
          // Initialization can fail before an operation is shifted from the queue.
          // Settle all waiters on failure; interruption still preserves queued work.
          if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return Effect.void
          return Effect.sync(() => {
            const queued = operations.get(sessionID) ?? []
            operations.delete(sessionID)
            operationWakeups.delete(sessionID)
            for (const operation of queued) Deferred.doneUnsafe(operation.done, exit)
          })
        }),
      )),
    })
    const wake = (sessionID: SessionSchema.ID) =>
      Effect.sync(() => advisoryWakeups.add(sessionID)).pipe(Effect.andThen(coordinator.wake(sessionID)))
    const unsubscribe = yield* events.listen((event) =>
      isPromptAdmitted(event) &&
      (event.metadata?.hookAsyncRewake === true ||
        event.metadata?.taskNotification === true ||
        event.data.prompt.text.trimStart().startsWith("<task-notification>"))
        ? wake(event.data.sessionID)
        : Effect.void,
    )
    yield* Effect.addFinalizer(() => unsubscribe)

    return SessionExecution.Service.of({
      summarize: (sessionID) => Effect.uninterruptibleMask((restore) => {
        const done = Deferred.makeUnsafe<void, SessionRunner.RunError>()
        const queued = operations.get(sessionID) ?? []
        queued.push({ type: "summary", done })
        operations.set(sessionID, queued)
        operationWakeups.add(sessionID)
        return coordinator.wake(sessionID).pipe(Effect.andThen(restore(Deferred.await(done))))
      }),
      active: coordinator.active,
      interrupt: (sessionID) =>
        coordinator.interrupt(sessionID).pipe(
          Effect.andThen(Effect.suspend(() => (operations.has(sessionID) ? coordinator.wake(sessionID) : Effect.void))),
        ),
      compact: (input) =>
        Effect.uninterruptibleMask((restore) => {
          const done = Deferred.makeUnsafe<void, SessionRunner.RunError>()
          const queued = operations.get(input.sessionID) ?? []
          queued.push({
            type: "compact",
            customInstructions: input.customInstructions,
            model: input.model,
            reason: input.reason,
            done,
          })
          operations.set(input.sessionID, queued)
          operationWakeups.add(input.sessionID)
          return coordinator.wake(input.sessionID).pipe(Effect.andThen(restore(Deferred.await(done))))
        }),
      shell: (input) =>
        Effect.uninterruptibleMask((restore) => {
          const done = Deferred.makeUnsafe<void, SessionRunner.RunError>()
          const queued = operations.get(input.sessionID) ?? []
          queued.push({ type: "shell", input, resume: input.resume, done })
          operations.set(input.sessionID, queued)
          operationWakeups.add(input.sessionID)
          return coordinator.wake(input.sessionID).pipe(Effect.andThen(restore(Deferred.await(done))))
        }),
      resume: coordinator.run,
      wait: (sessionID) =>
        coordinator.wait(sessionID).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              store.get(sessionID).pipe(
                Effect.flatMap((session) =>
                  session
                    ? SessionRunner.Service.use((runner) => runner.drainMemoryExtraction()).pipe(
                        Effect.provide(locations.get(session.location).pipe(Layer.orDie)),
                      )
                    : Effect.void,
                ),
              ),
            ),
          ),
        ),
      wake,
    })
  }),
)

export const node = makeGlobalNode({
  service: SessionExecution.Service,
  layer,
  deps: [SessionStore.node, LocationServiceMap.node, EventV2.node],
})

export * as SessionExecutionLocal from "./local"
