import { Cause, Deferred, Effect, Exit, Layer, RcMap, Schema } from "effect"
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
import { SessionStatusEvent } from "@stodex-ai/schema/session-status-event"
import { SessionV1 } from "@stodex-ai/schema/v1/session"
import { AgentMessage } from "../agent-message"
import { Database } from "../../database/database"
import { TeamStore } from "../../team-store"
import { SessionInput } from "../input"
import { SessionRevert } from "../revert"
import { Revert } from "@stodex-ai/schema/revert"
import { Snapshot } from "../../snapshot"
import { Location } from "../../location"
import { WebSessionHost } from "../web-host"

/** Current-process routing for implicit-local Locations. Future remote placement belongs here. */
const layer = Layer.effect(
  SessionExecution.Service,
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const locations = yield* LocationServiceMap.Service
    const events = yield* EventV2.Service
    const database = yield* Database.Service
    const teams = yield* TeamStore.Service
    // A Session can move into a worktree. Visit already-created Locations only, without
    // booting a missing/idle Session's filesystem just to cancel its old maintenance.
    const maintenance = (sessionID: SessionSchema.ID, interrupt = false) =>
      Effect.gen(function* () {
        const placements = yield* RcMap.keys(locations.rcMap)
        yield* Effect.forEach(
          placements,
          (placement) =>
            SessionRunner.Service.use((runner) =>
              interrupt
                ? (runner.interruptMaintenance?.(sessionID) ?? Effect.void)
                : runner.drainMemoryExtraction(undefined, sessionID),
            ).pipe(Effect.provide(locations.get(placement).pipe(Layer.orDie))),
          { concurrency: 4, discard: true },
        )
      })
    const isPromptAdmitted = Schema.is(SessionEvent.PromptAdmitted)
    const isTaskSettled = Schema.is(SessionEvent.AgentTask.Settled)
    type Operation =
      | {
          readonly type: "revert"
          readonly input: SessionExecution.RevertOperation
          readonly result: Deferred.Deferred<
            Revert.State | undefined,
            SessionRevert.MessageNotFoundError | Snapshot.Error
          >
          readonly done: Deferred.Deferred<void, SessionRunner.RunError>
        }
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
    const userWakeups = new Set<SessionSchema.ID>()
    // A stopped conversation must not restart when a child finishes later.
    // Keep its durable notification; explicit user input/resume releases the hold.
    const stopped = new Set<SessionSchema.ID>()
    type Adoption = {
      sessionID: SessionSchema.ID
      active: boolean
      claimed: boolean
      ready: Deferred.Deferred<void, SessionRunner.RunError>
    }
    const tasks = new Map<
      SessionSchema.ID,
      {
        taskID: string
        done: Deferred.Deferred<SessionRunner.QueryResult, SessionRunner.RunError>
        result?: SessionRunner.QueryResult
        finished: boolean
        ready: boolean
        started: boolean
        run?: (runner: SessionRunner.Interface) => Effect.Effect<SessionRunner.QueryResult, SessionRunner.RunError>
        cancel?: () => Effect.Effect<void>
      }
    >()
    const publishStatus = (
      sessionID: SessionSchema.ID,
      status: SessionStatusEvent.Info,
      location: SessionSchema.Info["location"],
    ) =>
      Effect.suspend(() =>
        typeof events.publish === "function"
          ? events.publish(SessionStatusEvent.Status, { sessionID, status }, { location })
          : Effect.void,
      )
    const coordinator: SessionRunCoordinator.Coordinator<SessionSchema.ID, SessionRunner.RunError> =
      yield* SessionRunCoordinator.make<SessionSchema.ID, SessionRunner.RunError>({
        owner: (sessionID) => tasks.get(sessionID)?.taskID,
        drain: Effect.fnUntraced(
          function* (sessionID: SessionSchema.ID, force) {
            const registered = tasks.get(sessionID)
            if (registered && !registered.ready) return
            if (registered) registered.started = true
            const operationWakeup = operationWakeups.delete(sessionID)
            const advisoryWakeup = advisoryWakeups.delete(sessionID)
            const userWakeup = userWakeups.delete(sessionID)
            if (!force && !userWakeup && !operationWakeup && stopped.has(sessionID)) return
            if (!force && operationWakeup && !advisoryWakeup && !operations.has(sessionID)) return
            const session = yield* store.get(sessionID)
            if (!session) return yield* Effect.die(`Session not found: ${sessionID}`)
            const copied = session.metadata?.copiedSession
            if (copied && typeof copied === "object" && "complete" in copied && copied.complete === false)
              return yield* new SessionRunner.TaskExecutionError({
                message: "The conversation copy is not finished; retry the fork operation before continuing",
              })
            const hostSessionID = process.env.STODEX_HOST_SESSION_ID
            if (hostSessionID) {
              const ancestry = [session]
              const visited = new Set<string>()
              while (ancestry.at(-1)?.parentID) {
                const current = ancestry.at(-1)!
                if (visited.has(current.id))
                  return yield* new SessionRunner.TaskExecutionError({ message: "Invalid session ancestry" })
                visited.add(current.id)
                const parent = yield* store.get(current.parentID!)
                if (!parent)
                  return yield* new SessionRunner.TaskExecutionError({ message: "Session parent is unavailable" })
                ancestry.push(parent)
              }
              if (WebSessionHost.owner(ancestry.at(-1)!) !== hostSessionID)
                return yield* new SessionRunner.TaskExecutionError({
                  message: "This session belongs to another local host",
                })
            }
            yield* publishStatus(sessionID, { type: "busy" }, session.location)
            return yield* Effect.gen(function* () {
              const binding = session.metadata?.teamTaskBinding
              const member =
                session.parentID !== undefined &&
                session.metadata?.staticWorkflow === undefined &&
                session.metadata?.dynamicWorkflow === undefined &&
                binding &&
                typeof binding === "object" &&
                "leadSessionID" in binding &&
                binding.leadSessionID === session.parentID
              // Notifications retain their admitted input, but cannot restart a
              // stopped teammate through an unowned ordinary runner drain.
              if (member && !tasks.has(sessionID) && !userWakeup && !force && !operationWakeup) return
              if (userWakeup && !tasks.has(sessionID) && session.parentID && member) {
                const team = yield* teams.findBySession(sessionID)
                const parent = yield* store.get(session.parentID)
                if (
                  !team ||
                  !parent ||
                  team.leadSessionID !== parent.id ||
                  !team.members.some((member) => member.sessionID === sessionID)
                )
                  return yield* new SessionRunner.TaskExecutionError({
                    message: "This teammate is no longer available in the current team. Its input was saved.",
                  })
                if (
                  !(yield* SessionInput.hasPending(database.db, sessionID, "steer")) &&
                  !(yield* SessionInput.hasPending(database.db, sessionID, "queue"))
                )
                  return
                const adoption: Adoption = { sessionID, active: true, claimed: false, ready: Deferred.makeUnsafe() }
                yield* Effect.gen(function* () {
                  yield* SessionRunner.Service.use((runner) =>
                    runner.resumeTeam
                      ? runner.resumeTeam(sessionID)
                      : Effect.fail(
                          new SessionRunner.TaskExecutionError({
                            message: "Team continuation is unavailable in this Location",
                          }),
                        ),
                  ).pipe(
                    Effect.provideService(SessionExecution.Service, {
                      ...execution,
                      prepareTask: (input) => prepareTask(input, adoption.claimed ? undefined : adoption),
                    }),
                    Effect.provide(locations.get(parent.location).pipe(Layer.orDie)),
                  )
                  yield* Deferred.await(adoption.ready)
                }).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      adoption.active = false
                    }),
                  ),
                )
              }
              return yield* SessionRunner.Service.use((runner) => {
                const task = tasks.get(sessionID)
                if (task) {
                  if (task.finished)
                    return Effect.gen(function* () {
                      if (
                        userWakeup &&
                        ((yield* SessionInput.hasPending(database.db, sessionID, "steer")) ||
                          (yield* SessionInput.hasPending(database.db, sessionID, "queue")))
                      )
                        userWakeups.add(sessionID)
                    })
                  if (!task.run && !runner.task)
                    return Effect.fail(
                      new SessionRunner.TaskExecutionError({
                        message: "Ordinary Task execution is unavailable in this Location",
                      }),
                    )
                  return (task.run ? task.run(runner) : runner.task!({ sessionID, taskID: task.taskID })).pipe(
                    Effect.tap((result) =>
                      Effect.sync(() => {
                        task.result = result
                      }),
                    ),
                    Effect.asVoid,
                  )
                }
                const next: (
                  initial: boolean,
                ) => Effect.Effect<
                  void,
                  SessionRunner.RunError,
                  SessionShell.Service | Snapshot.Service | Location.Service
                > = (initial) =>
                  Effect.suspend(() => {
                    const queued = operations.get(sessionID)?.shift()
                    if (operations.get(sessionID)?.length === 0) operations.delete(sessionID)
                    const current: Effect.Effect<
                      void,
                      SessionRunner.RunError,
                      SessionShell.Service | Snapshot.Service | Location.Service
                    > = queued
                      ? queued.type === "revert"
                        ? Effect.gen(function* () {
                            const fresh = yield* store.get(sessionID)
                            if (!fresh) return yield* Effect.die(`Session not found: ${sessionID}`)
                            return yield* queued.input.action === "stage"
                              ? SessionRevert.stage({ ...queued.input, session: fresh })
                              : queued.input.action === "clear"
                                ? SessionRevert.clear(fresh).pipe(Effect.as(undefined))
                                : SessionRevert.commit(fresh).pipe(Effect.as(undefined))
                          }).pipe(
                            Effect.provideService(Database.Service, database),
                            Effect.provideService(EventV2.Service, events),
                            Effect.exit,
                            Effect.flatMap((exit) => Deferred.done(queued.result, exit)),
                            Effect.asVoid,
                          )
                        : queued.type === "summary"
                          ? runner.summarize(sessionID)
                          : queued.type === "compact"
                            ? Effect.gen(function* () {
                                // Manual compaction continues the selected history, as legacy summarize does.
                                // Commit inline under this owner; enqueuing another operation would deadlock.
                                const fresh = yield* store.get(sessionID)
                                if (fresh?.revert)
                                  yield* SessionRevert.commit(fresh).pipe(
                                    Effect.provideService(EventV2.Service, events),
                                  )
                                yield* runner.compact({
                                  sessionID,
                                  requestID: queued.requestID,
                                  customInstructions: queued.customInstructions,
                                  model: queued.model,
                                  reason: queued.reason,
                                })
                                yield* runner.run({ sessionID, force: false })
                              })
                            : SessionShell.Service.use((shell) => shell.run(queued.input)).pipe(
                                Effect.andThen(queued.resume ? runner.run({ sessionID, force: false }) : Effect.void),
                              )
                      : runner.run({ sessionID, force: initial })
                    return current.pipe(
                      Effect.onExit((exit) =>
                        queued ? Deferred.done(queued.done, exit).pipe(Effect.asVoid) : Effect.void,
                      ),
                      Effect.andThen(Effect.suspend(() => (operations.has(sessionID) ? next(false) : Effect.void))),
                    )
                  })
                return next(force)
              })
            }).pipe(
              Effect.provideService(SessionExecution.Service, execution),
              Effect.provideService(LocationServiceMap.Service, locations),
              Effect.provide(locations.get(session.location).pipe(Layer.orDie)),
              Effect.tapCause((cause) =>
                Effect.gen(function* () {
                  if (Cause.hasInterruptsOnly(cause)) return
                  yield* Effect.logError("Failed to drain Session", cause).pipe(Effect.annotateLogs({ sessionID }))
                  // Pre-provider failures have no assistant step to carry an error.
                  // Advisory wakes have no HTTP waiter either, so notify the owning UI.
                  if (typeof events.publish !== "function") return
                  const error = Cause.squash(cause)
                  yield* events.publish(
                    SessionV1.Event.Error,
                    {
                      sessionID,
                      error: {
                        name: "UnknownError",
                        data: { message: error instanceof Error ? error.message : String(error) },
                      },
                    },
                    { location: session.location },
                  )
                }),
              ),
              Effect.ensuring(publishStatus(sessionID, { type: "idle" }, session.location).pipe(Effect.asVoid)),
            )
          },
          (effect, sessionID) =>
            effect.pipe(
              Effect.onExit((exit) => {
                const task = tasks.get(sessionID)
                if (task?.started && !task.finished) {
                  task.finished = true
                  Deferred.doneUnsafe(
                    task.done,
                    Exit.isFailure(exit)
                      ? Exit.failCause(exit.cause)
                      : task.result
                        ? Exit.succeed(task.result)
                        : Exit.fail(
                            new SessionRunner.TaskExecutionError({
                              message: "Task execution ended without an outcome",
                            }),
                          ),
                  )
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
            ),
        ),
      })
    const wake = (sessionID: SessionSchema.ID) =>
      Effect.suspend(() => stopped.has(sessionID)
        ? Effect.void
        : Effect.sync(() => advisoryWakeups.add(sessionID)).pipe(Effect.andThen(coordinator.wake(sessionID))))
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

    const prepareTask = (
      input: Parameters<NonNullable<SessionExecution.Interface["prepareTask"]>>[0],
      adoption?: Adoption,
    ): Effect.Effect<SessionExecution.TaskObservation, SessionRunner.RunError> =>
      Effect.suspend(() => {
        if (adoption && (!adoption.active || adoption.sessionID !== input.sessionID))
          return Effect.fail(
            new SessionRunner.TaskExecutionError({ message: "The preparing Session owner was interrupted" }),
          )
        const previous = tasks.get(input.sessionID)
        if (previous && previous.taskID !== input.taskID)
          return Effect.fail(new SessionRunner.TaskExecutionError({ message: "The previous task is still settling" }))
        const task = previous ?? {
          taskID: input.taskID,
          run: input.run,
          cancel: input.cancel,
          done: Deferred.makeUnsafe<SessionRunner.QueryResult, SessionRunner.RunError>(),
          finished: false,
          ready: false,
          started: adoption !== undefined,
        }
        tasks.set(input.sessionID, task)
        if (adoption) adoption.claimed = true
        return coordinator.active.pipe(
          Effect.flatMap((active) => {
            if (!previous && active.has(input.sessionID) && !adoption) {
              if (tasks.get(input.sessionID) === task) tasks.delete(input.sessionID)
              return Effect.fail(
                new SessionRunner.TaskExecutionError({ message: "The child Session already has an execution owner" }),
              )
            }
            if (!previous) stopped.delete(input.sessionID)
            return Effect.succeed({
              activate: Effect.sync(() => {
                if (tasks.get(input.sessionID) === task && !task.finished) {
                  task.ready = true
                  if (adoption) Deferred.doneUnsafe(adoption.ready, Effect.void)
                }
              }),
              // Cancellation of a waiter must not await the owner it is about to stop.
              wait: Deferred.await(task.done).pipe(Effect.tap(() => coordinator.wait(input.sessionID))),
              interrupt: Effect.suspend(() =>
                adoption && !task.ready
                  ? Deferred.fail(
                      adoption.ready,
                      new SessionRunner.TaskExecutionError({ message: "Teammate preparation failed before execution" }),
                    ).pipe(Effect.asVoid)
                  : coordinator.interrupt(input.sessionID, input.taskID),
              ),
              release: Effect.suspend(() => {
                if (tasks.get(input.sessionID) !== task) return Effect.void
                if (adoption && !task.ready)
                  Deferred.doneUnsafe(
                    adoption.ready,
                    Effect.fail(
                      new SessionRunner.TaskExecutionError({ message: "Teammate preparation failed before execution" }),
                    ),
                  )
                return coordinator.wait(input.sessionID).pipe(
                  Effect.andThen(
                    Effect.suspend(() => {
                      if (tasks.get(input.sessionID) !== task) return Effect.void
                      tasks.delete(input.sessionID)
                      // Task drains defer manual operations until lifecycle cleanup releases
                      // the child. Their earlier wakeups may have already been consumed.
                      return operations.has(input.sessionID) || userWakeups.has(input.sessionID)
                        ? coordinator.wake(input.sessionID)
                        : Effect.void
                    }),
                  ),
                )
              }),
            })
          }),
        )
      })

    const execution: SessionExecution.Interface = SessionExecution.Service.of({
      wakeUser: (sessionID) => Effect.sync(() => {
        stopped.delete(sessionID)
        userWakeups.add(sessionID)
      }).pipe(Effect.andThen(wake(sessionID))),
      messageTask: (input) =>
        Effect.gen(function* () {
          yield* AgentMessage.validateSender(database.db, input.sender)
          const target = yield* AgentMessage.resolve(database.db, input.sender.sessionID, input.targetSessionID)
          if (!target.task)
            return yield* new SessionRunner.TaskExecutionError({
              message: "Task messaging requires an ordinary agent recipient",
            })
          return yield* SessionRunner.Service.use((runner) =>
            runner.messageTask
              ? runner.messageTask(input)
              : Effect.fail(
                  new SessionRunner.TaskExecutionError({
                    message: "Agent messaging is unavailable in the owner's Location",
                  }),
                ),
          ).pipe(
            Effect.provideService(SessionExecution.Service, execution),
            Effect.provide(locations.get(target.owner.location).pipe(Layer.orDie)),
          )
        }),
      prepareTask,
      summarize: (sessionID) =>
        Effect.uninterruptibleMask((restore) => {
          const done = Deferred.makeUnsafe<void, SessionRunner.RunError>()
          const queued = operations.get(sessionID) ?? []
          queued.push({ type: "summary", done })
          operations.set(sessionID, queued)
          operationWakeups.add(sessionID)
          return coordinator.wake(sessionID).pipe(Effect.andThen(restore(Deferred.await(done))))
        }),
      active: coordinator.active,
      interrupt: (sessionID) =>
        coordinator.active.pipe(Effect.flatMap((active) => {
          if (active.has(sessionID)) stopped.add(sessionID)
          advisoryWakeups.delete(sessionID)
          const task = tasks.get(sessionID)
          // Team tasks expose a lifecycle cancellation callback. Inputs submitted
          // before cancelling that owner must not revive it when its lease is released.
          // Later explicit input gets a new wake; other execution paths are unchanged.
          if (task?.cancel) userWakeups.delete(sessionID)
          return coordinator
            .interrupt(sessionID)
            .pipe(
              Effect.andThen(Effect.suspend(() => task?.cancel?.() ?? Effect.void)),
              Effect.andThen(maintenance(sessionID, true)),
              Effect.andThen(
                Effect.suspend(() => (operations.has(sessionID) ? coordinator.wake(sessionID) : Effect.void)),
              ),
            )
        })),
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
      revert: (input) =>
        Effect.uninterruptibleMask((restore) => {
          if (tasks.has(input.sessionID))
            return Effect.fail(
              new Snapshot.Error({
                operation: "restore",
                message: "An agent task owns this session; stop it before changing its history",
              }),
            )
          const done = Deferred.makeUnsafe<void, SessionRunner.RunError>()
          const result = Deferred.makeUnsafe<
            Revert.State | undefined,
            SessionRevert.MessageNotFoundError | Snapshot.Error
          >()
          const queued = operations.get(input.sessionID) ?? []
          queued.push({ type: "revert", input, result, done })
          operations.set(input.sessionID, queued)
          operationWakeups.add(input.sessionID)
          return coordinator.wake(input.sessionID).pipe(
            Effect.andThen(restore(Deferred.await(done))),
            Effect.mapError(
              (cause) =>
                new Snapshot.Error({ operation: "restore", message: "Session maintenance did not complete", cause }),
            ),
            Effect.andThen(Deferred.await(result)),
          )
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
      resume: (sessionID) => Effect.sync(() => stopped.delete(sessionID)).pipe(Effect.andThen(coordinator.run(sessionID))),
      wait: (sessionID) => coordinator.wait(sessionID).pipe(Effect.andThen(maintenance(sessionID))),
      wake,
    })
    return execution
  }),
)

export const node = makeGlobalNode({
  service: SessionExecution.Service,
  layer,
  deps: [SessionStore.node, LocationServiceMap.node, EventV2.node, Database.node, TeamStore.node],
})

export * as SessionExecutionLocal from "./local"
