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
import { SessionV1 } from "@opencode-ai/schema/v1/session"

/** Current-process routing for implicit-local Locations. Future remote placement belongs here. */
const layer = Layer.effect(
  SessionExecution.Service,
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const locations = yield* LocationServiceMap.Service
    const events = yield* EventV2.Service
    const isPromptAdmitted = Schema.is(SessionEvent.PromptAdmitted)
    const isTaskSettled = Schema.is(SessionEvent.AgentTask.Settled)
    type Operation =
      | { readonly type: "summary"; readonly done: Deferred.Deferred<void, SessionRunner.RunError> }
      | {
          readonly type: "compact"
          readonly requestID?: string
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
    const tasks = new Map<SessionSchema.ID, {
      taskID: string
      done: Deferred.Deferred<SessionRunner.QueryResult, SessionRunner.RunError>
      result?: SessionRunner.QueryResult
      finished: boolean
      ready: boolean
      started: boolean
    }>()
    const publishStatus = (sessionID: SessionSchema.ID, status: SessionStatusEvent.Info, location: SessionSchema.Info["location"]) =>
      Effect.suspend(() =>
        typeof events.publish === "function"
          ? events.publish(SessionStatusEvent.Status, { sessionID, status }, { location })
          : Effect.void,
      )
    const coordinator = yield* SessionRunCoordinator.make<SessionSchema.ID, SessionRunner.RunError>({
      owner: (sessionID) => tasks.get(sessionID)?.taskID,
      drain: Effect.fnUntraced(function* (sessionID: SessionSchema.ID, force) {
        const registered = tasks.get(sessionID)
        if (registered && !registered.ready) return
        if (registered) registered.started = true
        const operationWakeup = operationWakeups.delete(sessionID)
        const advisoryWakeup = advisoryWakeups.delete(sessionID)
        if (!force && operationWakeup && !advisoryWakeup && !operations.has(sessionID)) return
        const session = yield* store.get(sessionID)
        if (!session) return yield* Effect.die(`Session not found: ${sessionID}`)
        yield* publishStatus(sessionID, { type: "busy" }, session.location)
        return yield* SessionRunner.Service.use((runner) => {
          const task = tasks.get(sessionID)
          if (task) {
            if (task.finished) return Effect.void
            if (!runner.task) return Effect.fail(new SessionRunner.TaskExecutionError({ message: "Ordinary Task execution is unavailable in this Location" }))
            return runner.task({ sessionID, taskID: task.taskID }).pipe(Effect.tap((result) => Effect.sync(() => {
              task.result = result
            })), Effect.asVoid)
          }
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
                        requestID: queued.requestID,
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
          Effect.provideService(SessionExecution.Service, execution),
          Effect.provide(locations.get(session.location).pipe(Layer.orDie)),
          Effect.tapCause((cause) => Effect.gen(function* () {
            if (Cause.hasInterruptsOnly(cause)) return
            yield* Effect.logError("Failed to drain Session", cause).pipe(Effect.annotateLogs({ sessionID }))
            // Pre-provider failures have no assistant step to carry an error.
            // Advisory wakes have no HTTP waiter either, so notify the owning UI.
            if (typeof events.publish !== "function") return
            const error = Cause.squash(cause)
            yield* events.publish(SessionV1.Event.Error, {
              sessionID,
              error: { name: "UnknownError", data: { message: error instanceof Error ? error.message : String(error) } },
            }, { location: session.location })
          })),
          Effect.ensuring(
            publishStatus(sessionID, { type: "idle" }, session.location).pipe(Effect.asVoid),
          ),
        )
      }, (effect, sessionID) => effect.pipe(
        Effect.onExit((exit) => {
          const task = tasks.get(sessionID)
          if (task?.started && !task.finished) {
            task.finished = true
            Deferred.doneUnsafe(task.done, Exit.isFailure(exit)
              ? Exit.failCause(exit.cause)
              : task.result ? Exit.succeed(task.result)
                : Exit.fail(new SessionRunner.TaskExecutionError({ message: "Task execution ended without an outcome" })))
          }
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
      isTaskSettled(event) && event.data.notification
        ? wake(event.data.notification.parentSessionID)
        : isPromptAdmitted(event) &&
      (event.metadata?.hookAsyncRewake === true ||
        event.metadata?.taskNotification === true ||
        event.metadata?.ordinaryTaskProgress === true ||
        event.data.prompt.text.trimStart().startsWith("<task-notification>"))
        ? wake(event.data.sessionID)
        : Effect.void,
    )
    yield* Effect.addFinalizer(() => unsubscribe)

    const execution: SessionExecution.Interface = SessionExecution.Service.of({
      prepareTask: (input) => Effect.suspend(() => {
        const previous = tasks.get(input.sessionID)
        if (previous && previous.taskID !== input.taskID)
          return Effect.fail(new SessionRunner.TaskExecutionError({ message: "The previous task is still settling" }))
        const task = previous ?? { taskID: input.taskID, done: Deferred.makeUnsafe<SessionRunner.QueryResult, SessionRunner.RunError>(), finished: false, ready: false, started: false }
        tasks.set(input.sessionID, task)
        return coordinator.active.pipe(Effect.flatMap((active) => {
          if (!previous && active.has(input.sessionID)) {
            if (tasks.get(input.sessionID) === task) tasks.delete(input.sessionID)
            return Effect.fail(new SessionRunner.TaskExecutionError({ message: "The child Session already has an execution owner" }))
          }
          return Effect.succeed({
            activate: Effect.sync(() => {
              if (tasks.get(input.sessionID) === task && !task.finished) task.ready = true
            }),
            // Cancellation of a waiter must not await the owner it is about to stop.
            wait: Deferred.await(task.done).pipe(Effect.tap(() => coordinator.wait(input.sessionID))),
            interrupt: coordinator.interrupt(input.sessionID, input.taskID),
            release: Effect.suspend(() => {
              if (tasks.get(input.sessionID) !== task) return Effect.void
              return coordinator.wait(input.sessionID).pipe(Effect.andThen(Effect.suspend(() => {
                if (tasks.get(input.sessionID) !== task) return Effect.void
                tasks.delete(input.sessionID)
                // Task drains defer manual operations until lifecycle cleanup releases
                // the child. Their earlier wakeups may have already been consumed.
                return operations.has(input.sessionID) ? coordinator.wake(input.sessionID) : Effect.void
              })))
            }),
          })
        }))
      }),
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
            requestID: input.requestID,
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
    return execution
  }),
)

export const node = makeGlobalNode({
  service: SessionExecution.Service,
  layer,
  deps: [SessionStore.node, LocationServiceMap.node, EventV2.node],
})

export * as SessionExecutionLocal from "./local"
