export * as OrdinaryTask from "./ordinary-task"

import { Cause, Deferred, Effect, Schema, Semaphore } from "effect"
import { and, desc, eq, gt } from "drizzle-orm"
import { AgentV2 } from "../agent"
import { BackgroundJob } from "../background-job"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { Hook } from "../hook"
import { Location } from "../location"
import { PermissionV2 } from "../permission"
import { Tool } from "../tool/tool"
import { SessionAgentTask } from "./agent-task"
import { SessionExecution } from "./execution"
import { SessionFork } from "./fork"
import { SessionInput } from "./input"
import { SessionMessage } from "./message"
import { Prompt } from "./prompt"
import { TaskExecutionError, type CacheSafeParams, type QueryParams, type QueryResult, type RunError } from "./runner"
import { SessionSchema } from "./schema"
import { SessionStore } from "./store"
import { SessionMessageTable } from "./sql"
import { SessionEvent } from "./event"
import { TaskNotification } from "./task-notification"
import { SubagentPolicy } from "./subagent-policy"

// Only admission is serialized across Locations. Provider execution stays concurrent.
const admission = Semaphore.makeUnsafe(1)

type Entry = {
  task: SessionAgentTask.Task
  prepared?: SessionFork.Prepared
  observation?: SessionExecution.TaskObservation
  result?: QueryResult
  outcome?: SessionAgentTask.Outcome
  inputIDs: Set<SessionMessage.ID>
  messages: Map<SessionMessage.ID, SessionMessage.Message>
  sealed: boolean
  completedHook: boolean
  settlementFailure: Deferred.Deferred<void, TaskExecutionError>
}

/** Location-local fork preparation and settlement. Only SessionExecution runs the query. */
export const make = Effect.fn("OrdinaryTask.make")(function* (runner: {
  query: (input: QueryParams) => Effect.Effect<QueryResult, RunError>
  releaseCacheSafeParams: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}) {
  const database = yield* Database.Service
  const events = yield* EventV2.Service
  const agents = yield* AgentV2.Service
  const hooks = yield* Hook.Service
  const location = yield* Location.Service
  const store = yield* SessionStore.Service
  const jobs = yield* BackgroundJob.Service
  const permissions = yield* PermissionV2.Service
  const entries = new Map<string, Entry>()

  const reportFailure = (entry: Entry, cause: Cause.Cause<unknown>) => Effect.gen(function* () {
    const error = Cause.pretty(cause)
    // A failed write must also release local waiters when recording that failure fails.
    yield* Deferred.fail(entry.settlementFailure, new TaskExecutionError({ message: `Agent result delivery failed: ${error}` }))
    yield* SessionAgentTask.recordDeliveryError(database.db, events, { taskID: entry.task.taskID, error }).pipe(
      Effect.tapCause((cause) => Effect.logError("Failed to persist Task settlement error", cause)), Effect.ignoreCause,
    )
  })

  const persist = (entry: Entry, background: boolean) => Effect.gen(function* () {
    const task = yield* SessionAgentTask.get(database.db, entry.task.taskID)
    if (!task?.outcome) return yield* new TaskExecutionError({ message: "Task has no durable result to settle" })
    const outcome = task.outcome
    yield* SessionAgentTask.settle(database.db, events, {
      taskID: task.taskID,
      ...(background ? { notification: {
        id: SessionMessage.ID.make(`msg_task_notification_${task.taskID}`),
        parentSessionID: task.reportTo?.sessionID ?? task.source.parentSessionID,
        prompt: Prompt.make({ text: TaskNotification.render({
          taskID: task.taskID,
          toolUseID: task.source.toolCallID,
          outputFile: `task:${task.taskID}`,
          status: outcome.status === "cancelled" ? "killed" : outcome.status,
          summary: `Agent "${task.name}" ${outcome.status}: ${outcome.reason}`,
          ...(outcome.text ? { result: outcome.text } : {}),
          ...(outcome.usage ? { usage: {
            totalTokens: outcome.usage.inputTokens + outcome.usage.outputTokens + outcome.usage.reasoningTokens,
            toolUses: outcome.usage.toolUses,
            durationMs: outcome.usage.durationMs,
          } } : {}),
        }) }),
        metadata: { origin: { kind: "task-notification" }, taskNotification: true },
      } } : {}),
    })
    entries.delete(task.taskID)
  }).pipe(Effect.tapCause((cause) => reportFailure(entry, cause)))

  const start = (input: {
    parent: SessionSchema.Info
    cacheSafeParams: CacheSafeParams
    spawn: Tool.SpawnInput
    execution: SessionExecution.Interface
  }) => Effect.uninterruptibleMask((restore) => admission.withPermit(Effect.gen(function* () {
    const spawn = input.spawn
    if (!spawn.assistantMessageID || !spawn.toolCallID || !spawn.sourceAgent || !spawn.authorization || !input.execution.prepareTask || !permissions.taskAuthorization)
      return yield* new TaskExecutionError({ message: "Ordinary Task requires durable source, authorization, and Session execution" })
    const lineage = yield* SessionAgentTask.lineage(database.db, input.parent.id)
    const root = lineage.rootID === input.parent.id ? input.parent : yield* store.get(lineage.rootID)
    const policy = SubagentPolicy.resolve(root?.metadata?.interactive === true)
    const request = {
      source: {
        parentSessionID: input.parent.id,
        assistantMessageID: spawn.assistantMessageID,
        toolCallID: spawn.toolCallID,
        ...(spawn.messageSenderSessionID ? { senderSessionID: spawn.messageSenderSessionID } : {}),
      },
      prompt: Prompt.make({ text: spawn.prompt }),
      delivery: "steer" as const,
      guard: spawn.authorization,
    }
    // This short gate only orders admission; provider work and hooks never hold it.
    const accepted = yield* Effect.gen(function* () {
      const source = yield* SessionAgentTask.findSource(database.db, request.source)
      const original = source && !spawn.followupTo ? yield* SessionAgentTask.get(database.db, source.taskID) : undefined
      const previous = spawn.followupTo ? yield* SessionAgentTask.latest(database.db, spawn.followupTo) : undefined
      if (spawn.followupTo && (!previous || previous.source.parentSessionID !== input.parent.id))
        return yield* new TaskExecutionError({ message: "Agent is not an ordinary Task child of this Session" })
      if (previous && !source && previous.state !== "settled" && (previous.deliveryError || entries.get(previous.taskID)?.sealed))
        return yield* new TaskExecutionError({ message: "The previous Task is still settling; its result must be saved first" })
      if (previous && !source && previous.state !== "settled") {
        if (previous.state !== "running" || !entries.has(previous.taskID))
          return yield* new TaskExecutionError({ message: "Task is not accepting follow-up input" })
        return yield* SessionAgentTask.admit(database.db, events, { ...request, taskID: previous.taskID })
      }
      if (!source && !previous) {
        if (lineage.depth >= policy.maxDepth)
          return yield* new TaskExecutionError({ message: `Subagent spawn depth limit reached (${policy.maxDepth}). Complete this task without spawning another agent.` })
        const running = yield* jobs.list()
        const count = (yield* Effect.forEach(running.filter((job) => job.type === "task" && job.status === "running" && job.metadata?.ordinaryTask === true), (job) => Effect.gen(function* () {
          if (typeof job.metadata?.rootSessionID === "string") return job.metadata.rootSessionID === lineage.rootID
          const task = yield* SessionAgentTask.get(database.db, job.id)
          return task ? (yield* SessionAgentTask.ordinaryRoot(database.db, task.source.parentSessionID)) === lineage.rootID : false
        }))).filter(Boolean).length
        if (count >= policy.maxConcurrent)
          return yield* new TaskExecutionError({ message: `Concurrent subagent limit reached (${policy.maxConcurrent}). Do not retry this spawn; wait for a running agent to finish.` })
      }
      return yield* SessionAgentTask.reserve(database.db, events, {
        ...request,
        childID: spawn.followupTo,
        name: spawn.name ?? previous?.name ?? spawn.description,
        description: spawn.description,
        agent: spawn.agent ?? previous?.agent ?? "general",
        parentAgent: spawn.sourceAgent,
        query: { ...(previous?.query ?? {
          model: spawn.model, maxTurns: spawn.maxTurns, maxOutputTokens: spawn.maxOutputTokens,
          ...(spawn.name === undefined ? {} : { name: spawn.name }),
          // A precise retry of a pre-mode named Task still means its original fork.
          // All other supplied execution fields continue through ledger comparison.
          contextMode: original && original.query.contextMode === undefined && spawn.contextMode !== "fork"
            ? undefined
            : spawn.contextMode ?? "fresh",
        }), interactive: policy.interactive, background: spawn.runInBackground === true },
      })
    })
    const task = accepted.task
    if (task.state === "settled") return { task, inputID: accepted.receipt.inputID }
    const existing = entries.get(task.taskID)
    if (existing) {
      if (!existing.sealed && task.state === "running") yield* input.execution.wake(task.childID)
      return { task, inputID: accepted.receipt.inputID }
    }
    if (accepted.replayed)
      return yield* new TaskExecutionError({ message: `Task ${task.name} has no live owner; its durable input was retained without rerunning it` })
    const entry: Entry = {
      task, inputIDs: new Set(), messages: new Map(), sealed: false, completedHook: false,
      settlementFailure: yield* Deferred.make<void, TaskExecutionError>(),
    }
    entries.set(task.taskID, entry)
    const childAgent = AgentV2.ID.make(task.agent)
    yield* jobs.start({
      id: task.taskID,
      type: "task",
      title: task.description,
      metadata: {
        parentSessionId: input.parent.id,
        rootSessionID: lineage.rootID,
        sessionId: task.childID,
        agent: childAgent,
        prompt: spawn.prompt,
        name: task.name,
        background: spawn.runInBackground === true,
        ordinaryTask: true,
      },
      run: restore(Effect.gen(function* () {
        entry.observation = yield* input.execution.prepareTask!({ sessionID: task.childID, taskID: task.taskID })
        entry.prepared = yield* SessionFork.prepare({
          id: task.childID,
          resume: spawn.followupTo !== undefined,
          parent: input.parent,
          prompt: request.prompt,
          contextMode: task.query.contextMode ?? "fork",
          background: spawn.runInBackground === true,
          cacheSafeParams: input.cacheSafeParams,
          querySource: `agent:builtin:${childAgent}`,
          forkLabel: task.description,
          agent: childAgent,
          maxTurns: task.query.maxTurns,
          model: task.query.model,
          maxOutputTokensOverride: task.query.maxOutputTokens,
          runStopHooks: false,
          useExactTools: task.query.contextMode === "fork",
        }, runner).pipe(
          Effect.provideService(Database.Service, database),
          Effect.provideService(EventV2.Service, events),
          Effect.provideService(AgentV2.Service, agents),
          Effect.provideService(Hook.Service, hooks),
          Effect.provideService(Location.Service, location),
          Effect.provideService(SessionStore.Service, store),
        )
        // Registration precedes admission/wake, so completion cannot outrun observation.
        const guard = yield* permissions.taskAuthorization!({
          sessionID: input.parent.id, parentAgent: spawn.sourceAgent!, childAgent, childSessionID: task.childID,
        })
        if (guard.snapshot !== request.guard.snapshot)
          return yield* new TaskExecutionError({ message: "Agent permissions changed during task preparation" })
        yield* SessionAgentTask.admit(database.db, events, { ...request, guard, taskID: task.taskID })
        yield* entry.observation.activate
        yield* input.execution.wake(task.childID)
        const outcome = yield* entry.observation.wait
        return { output: outcome.text, failed: outcome.reason !== "completed" }
      })),
      settlement: {
        resolve: (candidate) => Effect.gen(function* () {
          entry.sealed = true
          const partial = yield* Effect.gen(function* () {
            if (candidate.status !== "cancelled") return
            const first = yield* SessionInput.find(database.db, task.inputID)
            if (first?.promotedSeq === undefined) return
            const row = yield* database.db.select().from(SessionMessageTable).where(and(
              eq(SessionMessageTable.session_id, task.childID), eq(SessionMessageTable.type, "assistant"),
              gt(SessionMessageTable.seq, first.promotedSeq),
            )).orderBy(desc(SessionMessageTable.seq)).limit(1).get().pipe(Effect.orDie)
            if (!row) return
            const message = Schema.decodeUnknownSync(SessionMessage.Assistant)({ ...row.data, id: row.id, type: row.type })
            return message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n") || undefined
          })
          const winner = yield* SessionAgentTask.claim(database.db, events, {
            taskID: task.taskID,
            outcome: candidate.status !== "cancelled" && entry.outcome ? entry.outcome : {
              status: candidate.status === "cancelled" ? "cancelled" : "failed",
              ...(candidate.status === "cancelled" ? { cancellationSource: candidate.cancellationSource ?? "user" } : {}),
              reason: candidate.error ?? (candidate.status === "cancelled" ? "stopped" : "execution-failed"),
              ...(partial ? { text: partial } : {}),
              inputIDs: [...entry.inputIDs],
            },
          })
          if (!winner.task.outcome) return yield* new TaskExecutionError({ message: "Task result has not been sealed" })
          const outcome = winner.task.outcome
          return {
            ...candidate,
            status: outcome.status === "failed" ? "error" as const : outcome.status,
            output: outcome.text,
            error: outcome.status === "failed" ? outcome.reason : undefined,
          }
        }).pipe(Effect.tapCause((cause) => reportFailure(entry, cause))),
        cleanup: () => Effect.gen(function* () {
          entry.sealed = true
          // Also interrupt on failed persistence. The capability is bound to this task's owner.
          if (entry.observation) yield* entry.observation.interrupt
          if (entry.prepared && entry.result && !entry.completedHook) {
            entry.completedHook = true
            yield* entry.prepared.complete(entry.result).pipe(Effect.ensuring(entry.prepared.cleanup))
          }
          if (entry.prepared) yield* entry.prepared.cleanup
          yield* Effect.forEach(
            (yield* jobs.list()).filter((job) => job.type === "monitor" && job.status === "running" && job.metadata?.sessionID === task.childID),
            (job) => jobs.cancel(job.id), { discard: true },
          )
          // Release execution ownership and acknowledge completion before delivery,
          // so a saved child can resume while its previous notification is pending.
          if (entry.observation) yield* entry.observation.release
          yield* SessionAgentTask.settle(database.db, events, { taskID: task.taskID })
        }).pipe(Effect.tapCause((cause) => reportFailure(entry, cause))),
        persist: (chosen) => persist(entry, chosen.metadata?.background === true),
      },
    }).pipe(Effect.onError(() => Effect.sync(() => { entry.sealed = true })))
    return { task, inputID: accepted.receipt.inputID }
  })).pipe(Effect.flatMap((accepted) => restore(
    accepted.task.state === "settled"
      ? replay(accepted.task, input.spawn.prompt, accepted.inputID)
      : result(accepted.task, input.spawn, accepted.inputID),
  ))))

  const result = (task: SessionAgentTask.Task, spawn: Tool.SpawnInput, inputID: string): Effect.Effect<Tool.SpawnResult, unknown> => {
    const launched: Tool.SpawnResult = {
      status: "async_launched", ordinary: true, taskID: task.taskID, agentId: task.childID, inputID,
      description: task.description, prompt: spawn.prompt,
      outputFile: `task:${task.taskID}`, canReadOutputFile: false,
    }
    if (spawn.runInBackground === true) return Effect.succeed(launched)
    // CCB's foreground iterator races its background signal. Here both waiters
    // observe the same SessionExecution owner; promotion never restarts the query.
    return Effect.raceFirst(
      jobs.wait({ id: task.taskID }).pipe(Effect.flatMap((waited) => Effect.gen(function* () {
        if (waited.info?.status === "running")
          return yield* new TaskExecutionError({ message: waited.settlementError ?? "Task execution has not finished" })
        const completed = yield* SessionAgentTask.get(database.db, task.taskID)
        if (!completed?.outcome)
          return yield* new TaskExecutionError({ message: "Task execution has no result" })
        return yield* replay(completed, spawn.prompt, inputID)
      }))),
      jobs.waitForPromotion(task.taskID).pipe(Effect.as(launched)),
    ).pipe(Effect.onInterrupt(() => jobs.cancel(task.taskID).pipe(Effect.asVoid)))
  }

  const run = (input: { sessionID: SessionSchema.ID; taskID: string }): Effect.Effect<QueryResult, RunError> => Effect.gen(function* () {
    const entry = entries.get(input.taskID)
    if (!entry?.prepared || entry.task.childID !== input.sessionID || entry.sealed)
      return yield* new TaskExecutionError({ message: "Task does not own this child Session" })
    while (true) {
      const query = yield* runner.query(entry.prepared.queryParams)
      entry.result = query
      // Query provenance also contains hook and tool notifications. The task ledger
      // tracks instructions admitted through Task/SendMessage, not those system inputs.
      const accepted = new Set((yield* SessionAgentTask.inputs(database.db, input.taskID)).map((receipt) => receipt.inputID))
      query.inputIDs.filter((id) => accepted.has(id)).forEach((id) => entry.inputIDs.add(id))
      query.messages.forEach((message) => entry.messages.set(message.id, message))
      if (query.reason === "completed") {
        const changed = yield* Deferred.make<void, TaskExecutionError>()
        const waiting = new Set<string>()
        const deliveryErrors = new Map<string, string>()
        const isSettled = Schema.is(SessionEvent.AgentTask.Settled)
        const isAdmitted = Schema.is(SessionEvent.PromptAdmitted)
        const isDeliveryError = Schema.is(SessionEvent.AgentTask.DeliveryFailed)
        const waited = yield* Effect.acquireUseRelease(
          events.listen((event) => {
            if (isDeliveryError(event)) {
              deliveryErrors.set(event.data.taskID, event.data.error)
              if (waiting.has(event.data.taskID))
                return Deferred.fail(changed, new TaskExecutionError({ message: `Agent result delivery failed: ${event.data.error}` })).pipe(Effect.asVoid)
            }
            return (isSettled(event) && event.data.notification?.parentSessionID === input.sessionID) ||
              (isAdmitted(event) && event.data.sessionID === input.sessionID)
                ? Deferred.succeed(changed, undefined).pipe(Effect.asVoid) : Effect.void
          }),
          () => Effect.gen(function* () {
            const reports = (yield* Effect.forEach(yield* SessionAgentTask.pendingReports(database.db, input.taskID), (report) => Effect.gen(function* () {
              if (report.state !== "settled" || report.query.background !== false) return report
              // A foreground result is already carried by the Task tool; a task
              // promoted with Ctrl+B still owes its completion notification.
              return (yield* jobs.get(report.taskID))?.metadata?.background === true ? report : undefined
            }))).filter((report) => report !== undefined)
            if (!reports.length) return false
            reports.forEach((report) => waiting.add(report.taskID))
            const failed = reports.map((report) => report.deliveryError ?? deliveryErrors.get(report.taskID)).find(Boolean)
            if (failed) return yield* new TaskExecutionError({ message: `Agent result delivery failed: ${failed}` })
            if (!(yield* SessionInput.hasPending(database.db, input.sessionID, "steer")))
              yield* reports.reduce((wait, report) => {
                const failure = entries.get(report.taskID)?.settlementFailure
                return failure ? Effect.raceFirst(wait, Deferred.await(failure)) : wait
              }, Deferred.await(changed))
            return true
          }),
          (unsubscribe) => unsubscribe,
        )
        if (waited || (yield* SessionInput.hasPending(database.db, input.sessionID, "steer"))) continue
      }
      const usage = [...entry.messages.values()].reduce((usage, message) => message.type !== "assistant" ? usage : {
        inputTokens: usage.inputTokens + (message.tokens?.input ?? 0),
        outputTokens: usage.outputTokens + (message.tokens?.output ?? 0),
        reasoningTokens: usage.reasoningTokens + (message.tokens?.reasoning ?? 0),
        cacheReadTokens: usage.cacheReadTokens + (message.tokens?.cache.read ?? 0),
        cacheWriteTokens: usage.cacheWriteTokens + (message.tokens?.cache.write ?? 0),
        toolUses: usage.toolUses + message.content.filter((part) => part.type === "tool").length,
        durationMs: Date.now() - entry.task.timeCreated,
      }, { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, toolUses: 0, durationMs: 0 })
      entry.outcome = {
          status: query.reason === "completed" ? "completed" : query.reason === "stopped" ? "cancelled" : "failed",
          reason: query.reason,
          resultMessageID: query.assistantMessageID,
          text: query.text,
          inputIDs: [...entry.inputIDs],
          usage,
      }
      const winner = yield* SessionAgentTask.claim(database.db, events, {
        taskID: input.taskID,
        outcome: entry.outcome,
      })
      if (winner.task.state === "running") continue
      entry.sealed = true
      return query
    }
  }).pipe(Effect.mapError((error) => new TaskExecutionError({ message: String(error) })))

  return { start, run }
})

function replay(task: SessionAgentTask.Task, prompt: string, inputID: string): Effect.Effect<Tool.SpawnResult, TaskExecutionError> {
  if (task.outcome?.status !== "completed")
    return Effect.fail(new TaskExecutionError({ message:
      `Agent "${task.name}": ${task.outcome?.reason ?? task.deliveryError ?? "result unavailable"}` +
      (task.outcome?.text ? `\n\nPartial result:\n${task.outcome.text}` : ""),
    }))
  const usage = task.outcome.usage
  return Effect.succeed({
    status: "completed", ordinary: true, taskID: task.taskID, agentId: task.childID, inputID, prompt,
    output: task.outcome.text ?? "", content: [{ type: "text", text: task.outcome.text ?? "" }],
    totalToolUseCount: usage?.toolUses ?? 0, totalDurationMs: usage?.durationMs ?? 0,
    totalTokens: (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) + (usage?.reasoningTokens ?? 0),
    usage: {
      input_tokens: usage?.inputTokens ?? 0, output_tokens: usage?.outputTokens ?? 0,
      cache_creation_input_tokens: usage?.cacheWriteTokens ?? 0, cache_read_input_tokens: usage?.cacheReadTokens ?? 0,
      server_tool_use: null, service_tier: null, cache_creation: null,
    },
  })
}
