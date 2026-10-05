import { Cause, Context, Duration, Effect, Layer, Schedule } from "effect"
import fs from "fs"
import path from "path"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { CoordinatorEvent } from "@opencode-ai/schema/coordinator-event"
import { InstanceStore } from "@/project/instance-store"
import { BackgroundJob } from "@/background/job"
import { Session } from "@/session/session"
import { EventV2Bridge } from "@/event-v2-bridge"
import { CoordinatorSubagentDispatcher } from "./coordinator-dispatcher"
import { ulid } from "ulid"
import {
  claimCoordinatorWakes,
  completeCoordinatorWake,
  CoordinatorLeaseConflictError,
  coordinatorExecutionNeedsMaintenance,
  coordinatorExecutionNeedsReconciliation,
  finalizeCoordinatorControl,
  getCoordinatorExecution,
  listCoordinatorDispatchActions,
  listCoordinatorDeadLetters,
  listCoordinatorExecutions,
  enqueueCoordinatorMainNotification,
  orphanStaleCoordinatorJobs,
  readTaskGraphSnapshot,
  recordCoordinatorEvent,
  type CoordinatorExecution,
} from "./coordinator-state"
import { createHash } from "crypto"
import { drainCoordinatorMainOutbox, drainCoordinatorOutbox } from "./coordinator-outbox"
import { knownCoordinatorProjects, signalCoordinatorProject, subscribeCoordinatorProjects } from "./coordinator-signal"
import { CoordinatorTickEngine } from "./coordinator-tick-engine"
import { CoordinatorMainNotifier } from "./coordinator-main-notifier"
import { WorkflowPermissionNotifier } from "./workflow-permission-notifier"
import { cancelCoordinatorBackgroundJobs } from "./coordinator-cancel"

export interface Interface {
  readonly wake: (projectDirectory: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/CoordinatorReactor") {}

export type DispatchFailure = { fingerprint: string; count: number; recorded_at: number }

export function trackDispatchFailure(previous: DispatchFailure | undefined, fingerprint: string, now: number) {
  const count = previous?.fingerprint === fingerprint ? previous.count + 1 : 1
  const recordedAt = previous?.fingerprint === fingerprint ? previous.recorded_at : 0
  const shouldRecord = count === 1 || count === 3 || now - recordedAt >= 30_000
  return {
    state: { fingerprint, count, recorded_at: shouldRecord ? now : recordedAt },
    should_record: shouldRecord,
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const instances = yield* InstanceStore.Service
    const dispatcher = yield* CoordinatorSubagentDispatcher.Service
    const tick = yield* CoordinatorTickEngine.Service
    const notifier = yield* CoordinatorMainNotifier.Service
    const events = yield* EventV2Bridge.Service
    const pending = new Set(knownCoordinatorProjects())
    const sweptAt = new Map<string, number>()
    const recovered = new Set<string>()
    const reportedDeadLetters = new Set<string>()
    const tickFailures = new Map<string, number>()
    const deferredTicks = new Map<string, number>()
    const dispatchFailures = new Map<string, DispatchFailure>()
    const notifying = new Set<string>()
    const ownerID = `reactor-${process.pid}-${ulid().toLowerCase()}`
    const off = subscribeCoordinatorProjects((project) => pending.add(project))
    yield* Effect.addFinalizer(() => Effect.sync(off))

    const scheduleMainNotifications = Effect.fnUntraced(function* (
      execution: CoordinatorExecution,
      background: Pick<BackgroundJob.Interface, "cancel">,
    ) {
      if (notifying.has(execution.id)) return
      notifying.add(execution.id)
      yield* drainCoordinatorMainOutbox(execution, background, notifier, `${ownerID}:notify:${execution.id}`).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            notifying.delete(execution.id)
          }),
        ),
        Effect.forkScoped,
      )
    })

    const processExecution = Effect.fn("CoordinatorReactor.processExecution")(function* (
      execution: CoordinatorExecution,
      runTick = true,
    ) {
      const background = yield* BackgroundJob.Service
      yield* cancelCoordinatorBackgroundJobs(execution, background)
      orphanStaleCoordinatorJobs(
        execution,
        new Set((yield* background.list()).filter((job) => job.status === "running").map((job) => job.id)),
      )
      yield* drainCoordinatorOutbox(execution, background, ownerID)
      yield* scheduleMainNotifications(execution, background)
      // paused/终态只做 outbox 维护；active 正常调度；pausing/cancelling 走 quiesce tick + 收敛转换
      if (execution.status === "paused" || execution.status === "cancelled" || execution.status === "completed") {
        deferredTicks.delete(execution.id)
        return
      }
      if (!runTick && execution.graph_revision === 0) readTaskGraphSnapshot(execution)

      if (runTick) {
        // tick 异常绝不静默：落持久事件（coordinator_status 会展示）；连续失败 3 次视为引擎级故障，
        // durable 通知叫醒 Main 向用户报告——静默停摆是最坏的故障形态
        yield* tick.run(execution).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              tickFailures.delete(execution.id)
              deferredTicks.delete(execution.id)
            }),
          ),
          Effect.catchCause((cause) => {
            const error = Cause.squash(cause)
            if (error instanceof CoordinatorLeaseConflictError) {
              tickFailures.delete(execution.id)
              // This wake may be acknowledged before the other owner's lease expires.
              deferredTicks.set(execution.id, error.expiresAt)
              return Effect.logDebug("coordinator tick deferred to lease owner", {
                execution: execution.id,
                owner: error.ownerID,
                expires_at: error.expiresAt,
              })
            }
            return Effect.sync(() => {
              deferredTicks.set(execution.id, Date.now() + 5_000)
              const detail = String(cause).slice(0, 600)
              recordCoordinatorEvent(execution, { type: "tick_error", error: detail })
              const failures = (tickFailures.get(execution.id) ?? 0) + 1
              tickFailures.set(execution.id, failures)
              if (failures === 3) {
                const fingerprint = createHash("sha256").update(detail).digest("hex").slice(0, 16)
                enqueueCoordinatorMainNotification(execution, {
                  notification_id: `${execution.id}:tick_error:${fingerprint}`,
                  status: "failed",
                  text: [
                    `<coordinator-event execution="${execution.id}" status="failed">`,
                    `调度引擎连续 ${failures} 次 tick 失败，任务无法推进。最近错误：`,
                    detail.slice(0, 400),
                    "请调用 coordinator_status 查看「调度引擎最近一次 tick 报错」，把根因如实报告用户；这是引擎级故障，不要盲目 cancel 或重派任务。",
                    "</coordinator-event>",
                  ].join("\n"),
                })
              }
            }).pipe(Effect.andThen(Effect.failCause(cause)))
          }),
        )
      }
      yield* drainCoordinatorOutbox(execution, background, ownerID)
      yield* scheduleMainNotifications(execution, background)
      yield* Effect.forEach(
        listCoordinatorDeadLetters(execution).filter((record) => !reportedDeadLetters.has(record.id)),
        (record) => {
          reportedDeadLetters.add(record.id)
          return Effect.logError("coordinator outbox dead-lettered", {
            execution: execution.id,
            outbox: record.id,
            kind: record.kind,
            attempts: record.attempts,
            error: record.last_error,
          })
        },
        { discard: true },
      )
      if (execution.status === "pausing" || execution.status === "cancelling") {
        if (finalizeCoordinatorControl(execution).transitioned) {
          yield* drainCoordinatorOutbox(execution, background, ownerID)
        }
        yield* scheduleMainNotifications(execution, background)
        return
      }
      if (execution.status !== "active") return
      yield* Effect.forEach(
        listCoordinatorDispatchActions(execution),
        (action) =>
          dispatcher.dispatch(execution, action).pipe(
            Effect.tap(() => Effect.sync(() => dispatchFailures.delete(action.dispatch_key))),
            Effect.catchCause((cause) => {
              const detail = String(Cause.squash(cause)).slice(0, 600)
              const fingerprint = createHash("sha256").update(detail).digest("hex").slice(0, 16)
              const now = Date.now()
              const tracked = trackDispatchFailure(dispatchFailures.get(action.dispatch_key), fingerprint, now)
              const count = tracked.state.count
              dispatchFailures.set(action.dispatch_key, tracked.state)
              return Effect.sync(() => {
                if (tracked.should_record) {
                  recordCoordinatorEvent(execution, {
                    type: "dispatch_error",
                    dispatch_key: action.dispatch_key,
                    task_id: action.task_id,
                    action: action.action,
                    error: detail,
                    count,
                  })
                }
                if (count === 3) {
                  enqueueCoordinatorMainNotification(execution, {
                    notification_id: `${execution.id}:dispatch_error:${action.dispatch_key}:${fingerprint}`,
                    status: "failed",
                    text: [
                      `<coordinator-event execution="${execution.id}" status="failed">`,
                      `派发 ${action.dispatch_key} 连续 ${count} 次失败，任务 ${action.task_id} 尚未被 worker/reviewer 领取。`,
                      `最近错误：${detail.slice(0, 400)}`,
                      "请调用 coordinator_status 查看「最近一次派发错误」并如实报告；不要把 issued 误诊成任务失败，也不要盲目 cancel 或手动改任务图。",
                      "</coordinator-event>",
                    ].join("\n"),
                  })
                }
              }).pipe(
                Effect.andThen(
                  Effect.logWarning("coordinator dispatch deferred", {
                    cause,
                    execution: execution.id,
                    dispatch: action.dispatch_key,
                    count,
                  }),
                ),
              )
            }),
          ),
        { concurrency: execution.max_concurrency, discard: true },
      )
      yield* scheduleMainNotifications(execution, background)
    })

    // 状态变更信号（UI 数据通路）：每处理完一个执行实例就发一个轻量事件，
    // TUI 收到后按需拉 /experimental/coordinator/state。所有变更源（tick/控制动作/job 结束）
    // 都经 wake 汇聚到 Reactor，单一发布点即可覆盖；发布失败绝不影响调度。
    const publishUpdated = (execution: CoordinatorExecution) =>
      events
        .publish(CoordinatorEvent.Event.Updated, {
          directory: execution.project_directory,
          executionID: execution.id,
          status: execution.status,
        })
        .pipe(Effect.ignore)

    const processProject = Effect.fn("CoordinatorReactor.processProject")(function* (project: string) {
      const wakes = claimCoordinatorWakes(project, ownerID)
      const now = Date.now()
      const sweep = now - (sweptAt.get(project) ?? 0) >= 5_000
      if (sweep) sweptAt.set(project, now)
      const direct = sweep
        ? listCoordinatorExecutions(project).filter(
            (execution) =>
              !wakes.some((wake) => wake.execution_id === execution.id) &&
              (execution.status === "active" ||
                execution.status === "pausing" ||
                execution.status === "cancelling" ||
                coordinatorExecutionNeedsMaintenance(execution)),
          )
        : []

      yield* Effect.forEach(
        wakes,
        (wake) =>
          Effect.gen(function* () {
            const execution = getCoordinatorExecution(project, wake.execution_id)
            if (execution) {
              yield* processExecution(execution)
              recovered.add(execution.id)
              yield* publishUpdated(execution)
            }
            completeCoordinatorWake(wake, ownerID)
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("coordinator wake failed", {
                cause,
                project,
                execution: wake.execution_id,
                revision: wake.revision,
              }),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      )
      yield* Effect.forEach(
        direct,
        (execution) => {
          const firstRecovery = !recovered.has(execution.id)
          const retryAt = deferredTicks.get(execution.id)
          // Registration deadlines do not emit events. Inspect only overdue missing jobs;
          // healthy jobs and durable actions waiting for capacity keep their event-driven path.
          const runTick =
            firstRecovery ||
            (retryAt === undefined ? coordinatorExecutionNeedsReconciliation(execution, now) : retryAt <= now)
          return processExecution(execution, runTick).pipe(
            Effect.andThen(() => {
              // Preparation can fail before tick's retry handler. Keep startup recovery
              // pending until processing succeeds, including when no durable wake exists.
              recovered.add(execution.id)
              return publishUpdated(execution)
            }),
            Effect.catchCause((cause) =>
              Effect.logWarning("coordinator execution maintenance failed", {
                cause,
                project,
                execution: execution.id,
              }),
            ),
          )
        },
        { concurrency: "unbounded", discard: true },
      )
    })

    const cycle = Effect.gen(function* () {
      const now = Date.now()
      const maintenance = knownCoordinatorProjects().filter((project) => now - (sweptAt.get(project) ?? 0) >= 5_000)
      // 项目目录或其 coordinator 库已消失（被删除的临时目录/项目）→ 不拉起实例，也不重建空库
      const projects = [...new Set([...maintenance, ...pending])].filter((project) =>
        fs.existsSync(path.join(project, ".stodex", "local", "coordinator.sqlite")),
      )
      pending.clear()
      yield* Effect.forEach(
        projects,
        (project) =>
          instances
            .provide({ directory: project }, processProject(project))
            .pipe(
              Effect.catchCause((cause) => Effect.logWarning("coordinator project cycle failed", { cause, project })),
            ),
        { concurrency: "unbounded", discard: true },
      )
    })
    yield* cycle.pipe(Effect.repeat(Schedule.spaced(Duration.seconds(1))), Effect.forkScoped)

    return Service.of({
      wake: (projectDirectory) => Effect.sync(() => signalCoordinatorProject(projectDirectory)),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    InstanceStore.node,
    CoordinatorTickEngine.node,
    CoordinatorSubagentDispatcher.node,
    CoordinatorMainNotifier.node,
    WorkflowPermissionNotifier.node,
    BackgroundJob.node,
    Session.node,
    EventV2Bridge.node,
  ],
})

export * as CoordinatorReactor from "./coordinator-reactor"
