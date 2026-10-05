import { describe, expect, setSystemTime } from "bun:test"
import path from "node:path"
import { Effect, Layer, Queue } from "effect"
import { TestClock } from "effect/testing"
import { make } from "@opencode-ai/core/background-job"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilderV1 } from "@/effect/app-node-builder-v1"
import { Event } from "@opencode-ai/schema/event"
import { BackgroundJob } from "../../src/background/job"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { InstanceStore } from "../../src/project/instance-store"
import { CoordinatorReactor } from "../../src/tool/coordinator-reactor"
import { CoordinatorSubagentDispatcher } from "../../src/tool/coordinator-dispatcher"
import { CoordinatorTickEngine } from "../../src/tool/coordinator-tick-engine"
import { CoordinatorMainNotifier } from "../../src/tool/coordinator-main-notifier"
import { openCoordinatorDatabase } from "#coordinator-database"
import { runCoordinatorTick } from "../../src/tool/coordinator"
import {
  cancelCoordinatorExecution,
  claimCoordinatorDispatch,
  claimCoordinatorWakes,
  completeCoordinatorWake,
  confirmCoordinatorDispatch,
  coordinatorDispatchIsIssued,
  coordinatorReactorLeaseOwner,
  createCoordinatorExecution,
  finishCoordinatorJob,
  getCoordinatorExecution,
  issueTaskDispatch,
  listCoordinatorDispatchActions,
  listCoordinatorJobs,
  orphanStaleCoordinatorJobs,
  pauseCoordinatorExecution,
  readTaskRuntime,
  registerCoordinatorJob,
  renewCoordinatorLease,
  startCoordinatorJob,
  taskDispatch,
  writeTaskGraph,
  writeTaskRuntime,
  type CoordinatorDispatchAction,
  type TaskGraph,
} from "../../src/tool/coordinator-state"
import { tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

const fixture = Effect.fn("coordinator reactor recovery fixture")(function* (launch = true, notificationDelay = 0) {
  const now = Date.now()
  setSystemTime(now)
  yield* Effect.addFinalizer(() => Effect.sync(() => setSystemTime()))
  yield* TestClock.setTime(now)
  const directory = yield* Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (directory) => Effect.promise(() => directory[Symbol.asyncDispose]()),
  )
  const background = yield* make
  const execution = createCoordinatorExecution({
    project_directory: directory.path,
    session_id: "reactor-recovery",
    mode: "ensure",
  })
  const graph: TaskGraph = { tasks: [{ id: "task", type: "lesson", title: "Recovery", outputs: [] }] }
  writeTaskGraph(execution, graph)
  const cycles = yield* Queue.unbounded<void>()
  const ticks: number[] = []
  const failures: Error[] = []
  const failuresByExecution = new Map<string, Error[]>()
  const preparationFailures: Error[] = []
  const dispatched: CoordinatorDispatchAction[] = []
  const run = () => runCoordinatorTick(execution, {}, background, coordinatorReactorLeaseOwner(execution.id))
  const layer = AppNodeBuilderV1.build(CoordinatorReactor.node, [
    [
      BackgroundJob.node,
      Layer.succeed(BackgroundJob.Service, {
        ...background,
        list: () =>
          Effect.suspend(() => {
            const failure = preparationFailures.shift()
            return failure ? Effect.die(failure) : background.list()
          }),
      }),
    ],
    [
      InstanceStore.node,
      Layer.mock(InstanceStore.Service, {
        provide: (input, effect) => {
          // The production project registry is process-wide, including other test fixtures.
          // Reject those instances before consuming their wakes or counting their work here.
          if (input.directory !== directory.path) return Effect.die(new Error("Project outside recovery fixture"))
          return effect.pipe(Effect.ensuring(Queue.offer(cycles, undefined)))
        },
      }),
    ],
    [
      CoordinatorTickEngine.node,
      Layer.mock(CoordinatorTickEngine.Service, {
        run: (execution, input = {}) =>
          Effect.gen(function* () {
            ticks.push(Date.now())
            const failure = failuresByExecution.get(execution.id)?.shift() ?? failures.shift()
            if (failure) return yield* Effect.die(failure)
            return yield* runCoordinatorTick(execution, input, background, coordinatorReactorLeaseOwner(execution.id))
          }),
      }),
    ],
    [
      CoordinatorSubagentDispatcher.node,
      Layer.mock(CoordinatorSubagentDispatcher.Service, {
        dispatch: (execution, action) =>
          Effect.gen(function* () {
            if (!coordinatorDispatchIsIssued(execution.project_directory, action.dispatch_key)) return
            dispatched.push(action)
            if (!launch) return
            const jobID = `job-${dispatched.length}`
            if (
              action.subagent_type !== "worker" &&
              action.subagent_type !== "reviewer" &&
              action.subagent_type !== "architect"
            )
              throw new Error(`Unexpected dispatch role ${action.subagent_type}`)
            const claim = claimCoordinatorDispatch(
              execution.project_directory,
              action.dispatch_key,
              action.subagent_type,
              jobID,
            )
            if (!claim.ok) throw new Error(claim.reason)
            const ownership = registerCoordinatorJob({
              execution,
              id: jobID,
              dispatch_key: action.dispatch_key,
              task_id: action.task_id,
              role: action.subagent_type,
            })
            confirmCoordinatorDispatch(execution.project_directory, action.dispatch_key, jobID)
            startCoordinatorJob(execution, jobID, ownership.owner_epoch)
            yield* background.start({
              id: jobID,
              type: "task",
              run: Effect.never.pipe(
                Effect.onExit(() =>
                  Effect.sync(() => {
                    finishCoordinatorJob(execution, jobID, "cancelled", "fixture closed", ownership.owner_epoch)
                  }),
                ),
              ),
            })
          }),
      }),
    ],
    [CoordinatorMainNotifier.node, Layer.mock(CoordinatorMainNotifier.Service, {
      notify: () => notificationDelay > 0 ? Effect.sleep(notificationDelay) : Effect.void,
    })],
    [
      EventV2Bridge.node,
      Layer.mock(EventV2Bridge.Service, {
        publish: (definition, data) => Effect.succeed({ id: Event.ID.create(), type: definition.type, data }),
      }),
    ],
  ])

  const advance = (millis: number) => Effect.gen(function* () {
    setSystemTime(Date.now() + millis)
    yield* TestClock.adjust(millis)
  })
  return {
    execution,
    graph,
    background,
    ticks,
    failures,
    failuresByExecution,
    preparationFailures,
    dispatched,
    run,
    start: Effect.gen(function* () {
      yield* Queue.clear(cycles)
      yield* Layer.build(layer)
      yield* Queue.take(cycles)
    }),
    advance,
    settleNotifications: Effect.scoped(Effect.gen(function* () {
      const database = yield* Effect.acquireRelease(
        Effect.sync(() => openCoordinatorDatabase(path.join(directory.path, ".stodex", "local", "coordinator.sqlite"), { readonly: true })),
        (database) => Effect.sync(() => database.close()),
      )
      const idle = yield* advance(1_000).pipe(Effect.andThen(() => Effect.sync(() => database.statement(
        "SELECT NOT EXISTS(SELECT 1 FROM coordinator_outbox WHERE execution_id = ? AND completed_at IS NULL) " +
        "AND NOT EXISTS(SELECT 1 FROM coordinator_reactor_wake WHERE execution_id = ? AND completed_at IS NULL) AS idle",
      ).get<{ idle: number }>(execution.id, execution.id)?.idle === 1)), Effect.repeat({ until: (idle) => idle, times: 30 }))
      expect(idle).toBe(true)
    })),
  }
})

describe("coordinator reactor deadline recovery", () => {
  it.effect("a durable cancellation also stops planning jobs without coordinator_job rows", () =>
    Effect.gen(function* () {
      const test = yield* fixture(false)
      const coordinator = yield* test.background.start({
        id: "planning-coordinator", type: "task",
        metadata: { coordinator_execution: test.execution.id }, run: Effect.never,
      })
      const intake = yield* test.background.start({
        id: "planning-intake", type: "task",
        metadata: { coordinator_execution: test.execution.id }, run: Effect.never,
      })
      const unrelated = yield* test.background.start({
        id: "unrelated", type: "task", metadata: { coordinator_execution: "another" }, run: Effect.never,
      })
      expect(listCoordinatorJobs(test.execution)).toEqual([])
      cancelCoordinatorExecution(test.execution)
      yield* test.start
      expect((yield* test.background.get(coordinator.id))?.status).toBe("cancelled")
      expect((yield* test.background.get(intake.id))?.status).toBe("cancelled")
      expect((yield* test.background.get(unrelated.id))?.status).toBe("running")
      expect(test.ticks).toEqual([])
      expect(test.dispatched).toEqual([])
    }),
  )

  it.effect("isolates recovery from other projects already registered in this process", () =>
    Effect.gen(function* () {
      const other = yield* fixture()
      const test = yield* fixture()
      yield* test.start
      expect(test.ticks).toHaveLength(1)
      expect(test.dispatched).toHaveLength(1)
      expect(listCoordinatorDispatchActions(other.execution)).toHaveLength(0)
      expect(listCoordinatorJobs(other.execution)).toHaveLength(0)
      expect(claimCoordinatorWakes(other.execution.project_directory, "observer")).toHaveLength(1)
    }),
  )

  it.effect("freezes projected job expiry across reads and retains the later persisted orphan time", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      yield* test.run()
      const action = listCoordinatorDispatchActions(test.execution)[0]!
      expect(
        claimCoordinatorDispatch(test.execution.project_directory, action.dispatch_key, "worker", "lost-job").ok,
      ).toBe(true)
      registerCoordinatorJob({
        execution: test.execution,
        id: "lost-job",
        dispatch_key: action.dispatch_key,
        task_id: "task",
        role: "worker",
      })
      const heartbeat = listCoordinatorJobs(test.execution)[0]!.heartbeat_at
      yield* test.advance(120_001)
      expect(listCoordinatorJobs(test.execution)[0]).toMatchObject({
        status: "error",
        finished_at: heartbeat + 120_000,
      })
      yield* test.advance(60_000)
      expect(listCoordinatorJobs(test.execution)[0]).toMatchObject({
        status: "error",
        finished_at: heartbeat + 120_000,
      })
      const reconciledAt = Date.now()
      expect(orphanStaleCoordinatorJobs(test.execution)).toBe(1)
      yield* test.advance(60_000)
      expect(listCoordinatorJobs(test.execution)[0]).toMatchObject({
        status: "orphaned",
        finished_at: reconciledAt,
      })
    }),
  )

  it.effect("reconstructs lease deadline recovery after the Reactor restarts without a pending wake", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      renewCoordinatorLease(test.execution, "previous-process", 120_000)
      yield* Effect.gen(function* () {
        yield* test.start
        yield* test.advance(60_000)
        expect(test.ticks).toHaveLength(1)
      }).pipe(Effect.scoped)
      expect(claimCoordinatorWakes(test.execution.project_directory, "observer")).toHaveLength(0)
      yield* test.start
      expect(test.ticks).toHaveLength(2)
      yield* test.advance(55_000)
      expect(test.ticks).toHaveLength(2)
      yield* test.advance(5_000)
      expect(test.dispatched).toHaveLength(1)
    }),
  )

  it.effect("retries an expired scheduler lease after the original wake has been consumed", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      renewCoordinatorLease(test.execution, "previous-process", 120_000)
      yield* test.start
      expect(test.ticks).toHaveLength(1)
      expect(test.dispatched).toHaveLength(0)
      expect(claimCoordinatorWakes(test.execution.project_directory, "observer")).toHaveLength(0)

      yield* test.advance(115_000)
      expect(test.ticks).toHaveLength(1)
      yield* test.advance(5_000)
      expect(test.ticks.length).toBeGreaterThan(1)
      expect(test.dispatched).toHaveLength(1)
      expect(() => renewCoordinatorLease(test.execution, "previous-process")).toThrow("owned by another scheduler")
      yield* test.advance(5_000)
      const settled = test.ticks.length
      yield* test.advance(60_000)
      expect(test.ticks).toHaveLength(settled)
    }),
  )

  it.effect("respects a renewed foreign lease instead of taking over at its original deadline", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      renewCoordinatorLease(test.execution, "previous-process", 120_000)
      yield* test.start
      yield* test.advance(60_000)
      renewCoordinatorLease(test.execution, "previous-process", 120_000)
      yield* test.advance(60_000)
      expect(test.ticks).toHaveLength(2)
      expect(test.dispatched).toHaveLength(0)
      yield* test.advance(55_000)
      expect(test.ticks).toHaveLength(2)
      yield* test.advance(5_000)
      expect(test.dispatched).toHaveLength(1)
    }),
  )

  it.effect("retries failed startup reconciliation even when no durable wake remains", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      claimCoordinatorWakes(test.execution.project_directory, "setup").forEach((wake) =>
        completeCoordinatorWake(wake, "setup"),
      )
      test.failures.push(new Error("temporary failure"), new Error("temporary failure"))
      yield* test.start
      expect(test.ticks).toHaveLength(1)
      expect(claimCoordinatorWakes(test.execution.project_directory, "observer")).toHaveLength(0)
      yield* test.advance(5_000)
      expect(test.ticks).toHaveLength(2)
      expect(test.dispatched).toHaveLength(0)
      yield* test.advance(5_000)
      expect(test.dispatched).toHaveLength(1)
      yield* test.advance(5_000)
      const settled = test.ticks.length
      yield* test.advance(60_000)
      expect(test.ticks).toHaveLength(settled)
    }),
  )

  it.effect("retries startup after preparation fails before a tick without a durable wake", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      claimCoordinatorWakes(test.execution.project_directory, "setup").forEach((wake) =>
        completeCoordinatorWake(wake, "setup"),
      )
      test.preparationFailures.push(new Error("temporary job registry failure"))
      yield* test.start
      expect(test.ticks).toHaveLength(0)
      expect(test.dispatched).toHaveLength(0)
      expect(claimCoordinatorWakes(test.execution.project_directory, "observer")).toHaveLength(0)
      yield* test.advance(5_000)
      // The successful tick can emit a follow-up wake when it issues the action.
      expect(test.ticks.length).toBeGreaterThan(0)
      expect(test.dispatched).toHaveLength(1)
      expect(listCoordinatorJobs(test.execution)).toHaveLength(1)
      yield* test.advance(5_000)
      const settled = test.ticks.length
      yield* test.advance(60_000)
      expect(test.ticks).toHaveLength(settled)
      expect(test.dispatched).toHaveLength(1)
    }),
  )

  it.effect("keeps another execution recovering when one execution's maintenance tick fails", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      yield* test.advance(1)
      const failing = createCoordinatorExecution({
        project_directory: test.execution.project_directory,
        session_id: "failing-recovery",
        mode: "new",
      })
      writeTaskGraph(failing, test.graph)
      claimCoordinatorWakes(test.execution.project_directory, "setup").forEach((wake) =>
        completeCoordinatorWake(wake, "setup"),
      )
      test.failuresByExecution.set(failing.id, [new Error("persistent tick failure"), new Error("persistent tick failure")])
      yield* test.start
      expect(listCoordinatorJobs(test.execution)).toHaveLength(1)
      expect(listCoordinatorJobs(failing)).toHaveLength(0)
      expect(test.dispatched).toHaveLength(1)
      yield* test.advance(5_000)
      expect(listCoordinatorJobs(test.execution)).toHaveLength(1)
      expect(listCoordinatorJobs(failing)).toHaveLength(0)
      expect(test.dispatched).toHaveLength(1)
      yield* test.advance(5_000)
      expect(listCoordinatorJobs(failing)).toHaveLength(1)
      expect(test.dispatched).toHaveLength(2)
    }),
  )

  it.effect("recovers an expired legacy issued dispatch without a durable action", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const runtime = readTaskRuntime(test.execution, test.graph)
      const key = issueTaskDispatch(test.execution.id, "task", runtime.tasks.task!, "worker")
      writeTaskRuntime(test.execution, runtime)
      yield* test.start
      yield* test.advance(295_000)
      expect(test.dispatched).toHaveLength(0)
      yield* test.advance(5_000)
      expect(test.dispatched).toHaveLength(1)
      expect(test.dispatched[0]!.dispatch_key).not.toBe(key)
    }),
  )

  for (const state of ["claimed", "started"] as const)
    it.effect(`recovers a ${state} dispatch with no job when its registration grace expires`, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        yield* test.run()
        const action = listCoordinatorDispatchActions(test.execution)[0]!
        expect(
          claimCoordinatorDispatch(test.execution.project_directory, action.dispatch_key, "worker", "lost-job").ok,
        ).toBe(true)
        if (state === "started") {
          yield* test.advance(60_000)
          expect(confirmCoordinatorDispatch(test.execution.project_directory, action.dispatch_key, "lost-job")).toBe(
            true,
          )
        }
        yield* test.start
        yield* test.advance(5_000)
        const settled = test.ticks.length
        expect(claimCoordinatorWakes(test.execution.project_directory, "observer")).toHaveLength(0)
        yield* test.advance(290_000)
        expect(test.ticks).toHaveLength(settled)
        expect(test.dispatched).toHaveLength(0)
        yield* test.advance(5_000)
        expect(test.ticks.length).toBeGreaterThan(settled)
        expect(test.dispatched).toHaveLength(1)
        expect(test.dispatched[0]!.dispatch_key).not.toBe(action.dispatch_key)
        expect(readTaskRuntime(test.execution, test.graph).tasks.task!.dispatch_recovery_count).toBe(1)
        expect(
          claimCoordinatorDispatch(test.execution.project_directory, action.dispatch_key, "worker", "late-job").ok,
        ).toBe(false)
      }),
    )

  it.effect("does not run additional ticks for issued actions waiting to be dispatched", () =>
    Effect.gen(function* () {
      const test = yield* fixture(false)
      yield* test.start
      yield* test.advance(5_000)
      const settled = test.ticks.length
      const key = taskDispatch(readTaskRuntime(test.execution, test.graph).tasks.task!)!.key
      yield* test.advance(600_000)
      expect(test.ticks).toHaveLength(settled)
      expect(taskDispatch(readTaskRuntime(test.execution, test.graph).tasks.task!)!.key).toBe(key)
      expect(readTaskRuntime(test.execution, test.graph).tasks.task!.dispatch_recovery_count).toBe(0)
    }),
  )

  it.effect("keeps a live registered job through maintenance after its dispatch grace", () =>
    Effect.gen(function* () {
      const test = yield* fixture(true, 10_000)
      yield* test.run()
      const action = listCoordinatorDispatchActions(test.execution)[0]!
      expect(
        claimCoordinatorDispatch(test.execution.project_directory, action.dispatch_key, "worker", "live-job").ok,
      ).toBe(true)
      const ownership = registerCoordinatorJob({
        execution: test.execution,
        id: "live-job",
        dispatch_key: action.dispatch_key,
        task_id: "task",
        role: "worker",
      })
      confirmCoordinatorDispatch(test.execution.project_directory, action.dispatch_key, "live-job")
      startCoordinatorJob(test.execution, "live-job", ownership.owner_epoch)
      yield* test.background.start({
        id: "live-job",
        type: "task",
        run: Effect.never,
      })
      yield* test.start
      // Notification completion legitimately wakes the reactor. Count idle
      // maintenance ticks only after that startup work has actually settled.
      yield* test.settleNotifications
      const settled = test.ticks.length
      yield* test.advance(600_000)
      expect(test.ticks).toHaveLength(settled)
      expect(taskDispatch(readTaskRuntime(test.execution, test.graph).tasks.task!)!.key).toBe(action.dispatch_key)
      expect(finishCoordinatorJob(test.execution, "live-job", "cancelled", "cleanup", ownership.owner_epoch)).toBe(true)
    }),
  )

  for (const control of ["pause", "cancel"] as const)
    it.effect(`${control} fences a pending lease retry and prevents dispatch after its deadline`, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        renewCoordinatorLease(test.execution, "previous-process", 120_000)
        yield* test.start
        if (control === "pause") pauseCoordinatorExecution(test.execution)
        if (control === "cancel") cancelCoordinatorExecution(test.execution)
        yield* test.advance(5_000)
        const settled = test.ticks.length
        yield* test.advance(120_000)
        expect(test.ticks).toHaveLength(settled)
        expect(test.dispatched).toHaveLength(0)
        expect(listCoordinatorJobs(test.execution)).toHaveLength(0)
        expect(getCoordinatorExecution(test.execution.project_directory, test.execution.id)?.status).toBe(
          control === "pause" ? "paused" : "cancelled",
        )
      }),
    )
})
