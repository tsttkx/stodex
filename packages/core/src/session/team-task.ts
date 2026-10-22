export * as TeamTask from "./team-task"

import { createHash } from "node:crypto"
import { Effect, Option, Schema, Scope, Semaphore } from "effect"
import { AgentV2 } from "../agent"
import { BackgroundJob } from "../background-job"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { Hook } from "../hook"
import { Location } from "../location"
import { TeamStore } from "../team-store"
import { Tool } from "../tool/tool"
import { AgentUsage } from "./agent-usage"
import { SessionExecution } from "./execution"
import { AgentViewWorktree } from "./agent-view-worktree"
import { SessionFork } from "./fork"
import { SessionInput } from "./input"
import { updateMetadata } from "./info"
import { TeamPlan } from "./team-plan"
import { SessionMessage } from "./message"
import { Prompt } from "./prompt"
import { TaskExecutionError, type CacheSafeParams, type QueryParams, type QueryResult, type RunError } from "./runner"
import { SessionSchema } from "./schema"
import { SessionStore } from "./store"
import { TaskNotification } from "./task-notification"
import { SessionTranscript } from "./transcript"
import type { SessionRunner } from "./runner"

type Entry = {
  taskID: string
  childID: SessionSchema.ID
  prepared?: SessionFork.Prepared
  observation?: SessionExecution.TaskObservation
  result?: QueryResult
  sealed: boolean
  cancelRequested?: boolean
  messages: Map<SessionMessage.ID, SessionMessage.Message>
  inputIDs: Set<SessionMessage.ID>
}

/** Team lifecycle adapter; SessionExecution remains the sole query owner. */
export const make = Effect.fn("TeamTask.make")(function* (runner: {
  evaluateSubagentStop?: SessionRunner.Interface["evaluateSubagentStop"]
  query: (input: QueryParams) => Effect.Effect<QueryResult, RunError>
  cacheSafeParams: (sessionID: SessionSchema.ID) => Effect.Effect<CacheSafeParams, unknown>
  releaseCacheSafeParams: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}) {
  const database = yield* Database.Service
  const events = yield* EventV2.Service
  const agents = yield* AgentV2.Service
  const hooks = yield* Hook.Service
  const location = yield* Location.Service
  const teams = yield* TeamStore.Service
  const store = yield* SessionStore.Service
  const transcripts = Option.getOrUndefined(yield* Effect.serviceOption(SessionTranscript.Service))
  const jobs = yield* BackgroundJob.Service
  const worktrees = yield* AgentViewWorktree.make
  const scope = yield* Scope.Scope
  const admission = Semaphore.makeUnsafe(1)
  const entries = new Map<SessionSchema.ID, Entry>()

  const start = (input: {
    parent: SessionSchema.Info
    spawn: Tool.SpawnInput
    cacheSafeParams: CacheSafeParams
    execution: SessionExecution.Interface
    inputID?: SessionMessage.ID
  }): Effect.Effect<Tool.SpawnResult, unknown> =>
    Effect.uninterruptibleMask((restore) =>
      restore(
        teams.withRuntimeAdmission(
          input.parent.id,
          admission
            .withPermit(
              Effect.gen(function* () {
    if (!input.execution.prepareTask) return yield* new TaskExecutionError({ message: "Team execution ownership is unavailable" })
    const team = yield* teams.findBySession(input.parent.id)
    if (!team) return yield* new TaskExecutionError({ message: "Team no longer exists" })
                const sourceID =
                  input.spawn.assistantMessageID && input.spawn.toolCallID
                    ? createHash("sha256")
                        .update(
                          JSON.stringify([input.parent.id, input.spawn.assistantMessageID, input.spawn.toolCallID]),
                        )
                        .digest("hex")
                    : undefined
    const childID = input.spawn.followupTo ?? (sourceID ? SessionSchema.ID.make(`ses_team_${sourceID}`) : SessionSchema.ID.create())
    const existing = entries.get(childID)
    if (existing) return existing
    const inputID = input.inputID ?? (sourceID ? SessionMessage.ID.make(`msg_team_initial_${sourceID}`) : SessionMessage.ID.create())
                const entry: Entry = {
                  taskID: input.spawn.followupTo ? `team_${inputID}` : childID,
                  childID,
                  sealed: false,
                  messages: new Map(),
                  inputIDs: new Set(),
                }
                if (input.spawn.followupTo) {
      const previous = yield* jobs.get(entry.taskID)
                  // A terminal job has released its execution lease. Its pending
                  // notification must not block a new explicit user continuation.
                  if (previous?.status === "running")
                    return yield* new TaskExecutionError({
                      message: "Team task still has an existing owner or unsettled result",
                    })
      if (previous) entry.taskID = `team_${inputID}_${SessionMessage.ID.create()}`
                }
                if (!input.spawn.followupTo && (yield* store.get(childID))) {
      const admitted = yield* SessionInput.find(database.db, inputID)
                  if (
                    admitted &&
                    !SessionInput.equivalent(admitted, {
                      sessionID: childID,
                      prompt: Prompt.make({ text: input.spawn.prompt }),
                      delivery: "steer",
                    })
                  )
                    return yield* new TaskExecutionError({
                      message: "Team Task source was reused with a different prompt",
                    })
                  if (!(yield* jobs.get(entry.taskID)))
                    return yield* new TaskExecutionError({
                      message: "Team Task has no live owner; its saved input was retained without rerunning it",
                    })
                  return entry
                }
                // Reserve the Session lease before exposing a runnable job. A user
                // wake during preparation must observe this same, not-yet-ready owner.
                const observation = yield* input.execution.prepareTask({
                  sessionID: childID,
                  taskID: entry.taskID,
                  cancel: () =>
                    Effect.sync(() => {
                      entry.cancelRequested = true
                    }).pipe(Effect.andThen(jobs.cancel(entry.taskID)), Effect.asVoid),
                  run: (destination) => run({ sessionID: childID, taskID: entry.taskID }, destination.query),
                })
                entry.observation = observation
                entries.set(childID, entry)
                yield* jobs
                  .start({
                    id: entry.taskID,
                    type: "task",
                    title: input.spawn.description,
                    metadata: {
                      sessionId: childID,
                      parentSessionId: team.leadSessionID,
                      teamName: team.name,
                      agent: input.spawn.agent,
                      name: input.spawn.name,
                      background: input.spawn.runInBackground === true,
                      teamTask: true,
                    },
                    run: restore(
                      Effect.gen(function* () {
                        if (entry.cancelRequested) return yield* Effect.interrupt
                        entry.prepared = yield* SessionFork.prepare(
                          {
                            id: childID,
                            resume: input.spawn.followupTo !== undefined,
                            parent: input.parent,
                            prompt: Prompt.make({ text: input.spawn.prompt }),
                            contextMode: "fresh",
                            background: input.spawn.runInBackground === true,
                            teamMemberName: input.spawn.name,
                            teamMember: true,
                            cacheSafeParams: input.cacheSafeParams,
                            transcriptPath: transcripts?.path,
                            querySource: `agent:builtin:${input.spawn.agent ?? "general"}`,
                            forkLabel: input.spawn.description,
                            agent: input.spawn.agent ?? AgentV2.ID.make("general"),
                            model: input.spawn.model,
                            maxTurns: input.spawn.maxTurns,
                            maxOutputTokensOverride: input.spawn.maxOutputTokens,
                            runStopHooks: false,
                            useExactTools: false,
                          },
                          runner,
                        ).pipe(
                          Effect.provideService(Database.Service, database),
                          Effect.provideService(EventV2.Service, events),
                          Effect.provideService(AgentV2.Service, agents),
                          Effect.provideService(Hook.Service, hooks),
                          Effect.provideService(Location.Service, location),
                          Effect.provideService(SessionStore.Service, store),
                          Effect.provideService(TeamStore.Service, teams),
                        )
                        yield* teams.setMemberStatus({
                          teamName: team.name,
                          agentId: entry.prepared.agentId,
                          status: "active",
                        })
                        if (!input.inputID)
                          yield* SessionInput.admit(database.db, events, {
                            id: inputID,
                            sessionID: childID,
                            prompt: Prompt.make({ text: input.spawn.prompt }),
                            delivery: "steer",
                            metadata: {
                              teamTask: {
                                taskID: entry.taskID,
                                senderSessionID: input.parent.id,
                                assistantMessageID: input.spawn.assistantMessageID,
                                toolCallID: input.spawn.toolCallID,
                              },
                            },
                            provenance: {
                              origin: { kind: "team-task", sessionID: input.parent.id },
                              teamTask: {
                                taskID: entry.taskID,
                                senderSessionID: input.parent.id,
                                assistantMessageID: input.spawn.assistantMessageID,
                                toolCallID: input.spawn.toolCallID,
                              },
                            },
                          })
                        yield* observation.activate
                        yield* input.execution.wake(childID)
                        const result = yield* observation.wait
                        return { output: result.text, failed: result.reason !== "completed" }
                      }),
                    ),
                    settlement: {
                      resolve: (candidate) =>
                        Effect.sync(() => {
                          entry.sealed = true
                          const error = entry.result?.error ??
                            (entry.result?.reason && entry.result.reason !== "completed" ? entry.result.reason : undefined)
                          return {
                            ...candidate,
                            output: entry.result?.text ?? candidate.output,
                            ...(error ? { error } : {}),
                          }
                        }),
                      cleanup: (chosen) =>
                        Effect.gen(function* () {
                          entry.sealed = true
                          yield* Effect.gen(function* () {
            if (entry.observation) yield* entry.observation.interrupt
            if (entry.prepared) yield* entry.prepared.cleanup
                            yield* worktrees.finish(childID, true)
                            const member = (yield* teams.get(team.name))?.members.find(
                              (member) => member.sessionID === childID,
                            )
                            if (member)
                              yield* teams.setMemberStatus({
                                teamName: team.name,
                                agentId: member.agentId,
                                status: chosen.status === "completed" ? "idle" : "stopped",
                              })
          if (entries.get(childID) === entry) entries.delete(childID)
                            // Keep the finished lease until the sealed entry is gone.
                            // It retains explicit user wakes during cleanup and hands
                            // them to the next owner when release completes.
                          }).pipe(Effect.ensuring(Effect.suspend(() => entry.observation?.release ?? Effect.void)))
                          // A message can arrive after the last provider boundary or during cleanup.
                          // Start its own observed drain only after releasing this task's lease.
                          if (
                            chosen.status === "completed" &&
                            ((yield* SessionInput.hasPending(database.db, childID, "steer")) ||
                              (yield* SessionInput.hasPending(database.db, childID, "queue")))
                          )
                            yield* resume(childID, input.execution).pipe(
                              Effect.catchCause((cause) => Effect.logError("Team continuation failed", cause)),
                              Effect.forkIn(scope),
                            )
                        }),
                      persist: (chosen) =>
                        Effect.gen(function* () {
          if (input.spawn.runInBackground !== true || team.leadSessionID === childID) return
                          yield* SessionInput.admit(database.db, events, {
                            id: SessionMessage.ID.make(`msg_team_result_${entry.taskID}`),
                            sessionID: SessionSchema.ID.make(team.leadSessionID),
                            delivery: "steer",
                            prompt: Prompt.make({
                              text: TaskNotification.render({
                                taskID: entry.taskID,
                                ...(input.spawn.toolCallID ? { toolUseID: input.spawn.toolCallID } : {}),
                                outputFile: `task:${entry.taskID}`,
                                status:
                                  chosen.status === "completed"
                                    ? "completed"
                                    : chosen.status === "cancelled"
                                      ? "killed"
                                      : "failed",
                                summary: `Teammate "${input.spawn.name ?? input.spawn.description}" ${
                                  chosen.status === "error"
                                    ? `failed: ${chosen.error ?? "Unknown error"}`
                                    : chosen.status
                                }`,
                                ...(chosen.output ? { result: chosen.output } : {}),
                                usage: {
                                  totalTokens: AgentUsage.total(
                                    AgentUsage.summarize(entry.result?.messages ?? []),
                                  ),
                                  toolUses:
                                    entry.result?.messages.flatMap((message) =>
                                      message.type === "assistant"
                                        ? message.content.filter((part) => part.type === "tool")
                                        : [],
                                    ).length ?? 0,
                                  durationMs: (chosen.completed_at ?? chosen.started_at) - chosen.started_at,
                                },
                              }),
                            }),
                            metadata: {
                              taskNotification: true,
                              teamTask: {
                                taskID: entry.taskID,
                                childSessionID: childID,
                                completedAt: chosen.completed_at ?? chosen.started_at,
                                inputIDs: entry.result?.inputIDs ?? [inputID],
                              },
                            },
                            provenance: {
                              origin: { kind: "task-notification", sessionID: childID, taskID: entry.taskID },
                              taskNotification: true,
                              teamTask: {
                                taskID: entry.taskID,
                                childSessionID: childID,
                                completedAt: chosen.completed_at ?? chosen.started_at,
                                inputIDs: entry.result?.inputIDs ?? [inputID],
                              },
                            },
                          })
                        }),
                    },
                  })
                  .pipe(
                    Effect.onError(() =>
                      Effect.gen(function* () {
                        if (yield* jobs.get(entry.taskID)) return
                        if (entries.get(childID) === entry) entries.delete(childID)
                        if (entry.observation) {
                          yield* entry.observation.interrupt
                          yield* entry.observation.release
                        }
                      }),
                    ),
                  )
                return entry
              }),
            )
            .pipe(Effect.uninterruptible),
        ),
      ).pipe(
        Effect.flatMap((entry) =>
          restore(
            Effect.gen(function* () {
              if (input.spawn.runInBackground === true)
                return {
                  status: "async_launched" as const,
                  teammate: true as const,
                  taskID: entry.taskID,
                  agentId: entry.childID,
                  description: input.spawn.description,
                  prompt: input.spawn.prompt,
                  outputFile: `task:${entry.taskID}`,
                  canReadOutputFile: false,
                }
    const waited = yield* jobs.wait({ id: entry.taskID })
              if (waited.info?.status !== "completed")
                return yield* new TaskExecutionError({
                  message: waited.settlementError ?? waited.info?.error ?? "Team task did not complete",
                })
              const tokens = AgentUsage.summarize(entry.result?.messages ?? [])
              return {
                status: "completed" as const,
                teammate: true as const,
                taskID: entry.taskID,
                agentId: entry.childID,
                prompt: input.spawn.prompt,
                output: waited.info.output ?? "",
                content: [{ type: "text" as const, text: waited.info.output ?? "" }],
                totalToolUseCount:
                  entry.result?.messages.flatMap((message) =>
                    message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
                  ).length ?? 0,
                totalDurationMs: (waited.info.completed_at ?? Date.now()) - waited.info.started_at,
                totalTokens: AgentUsage.total(tokens),
                usage: {
                  input_tokens: tokens.inputTokens,
                  output_tokens: tokens.outputTokens + tokens.reasoningTokens,
                  cache_creation_input_tokens: tokens.cacheWriteTokens,
                  cache_read_input_tokens: tokens.cacheReadTokens,
                  server_tool_use: null,
                  service_tier: null,
                  cache_creation: null,
                },
              }
            }).pipe(Effect.onInterrupt(() => jobs.cancel(entry.taskID).pipe(Effect.asVoid))),
          ),
        ),
      ),
    )

  const resume = (sessionID: SessionSchema.ID, execution: SessionExecution.Interface): Effect.Effect<void, unknown> =>
    Effect.gen(function* () {
    const existing = entries.get(sessionID)
      if (existing?.sealed)
        return yield* new TaskExecutionError({
          message: "Team task is still settling; retry its settlement before resuming",
        })
      if (existing) {
    const team = yield* teams.findBySession(sessionID)
    if (!team) return yield* new TaskExecutionError({ message: "Team no longer exists" })
        yield* teams.withRuntimeAdmission(team.leadSessionID, execution.wake(sessionID))
        return
      }
      const pending =
        (yield* SessionInput.nextPending(database.db, sessionID, "steer")) ??
        (yield* SessionInput.nextPending(database.db, sessionID, "queue"))
    if (!pending) return
    const session = yield* store.get(sessionID)
    const parent = session?.parentID ? yield* store.get(session.parentID) : undefined
    const team = yield* teams.findBySession(sessionID)
    const member = team?.members.find((member) => member.sessionID === sessionID)
    if (!session || !parent || !team || !member) return yield* new TaskExecutionError({ message: "Team member Session is unavailable" })
      yield* start({
        parent,
        execution,
        inputID: pending.id,
        cacheSafeParams: yield* runner.cacheSafeParams(sessionID),
        spawn: {
          followupTo: sessionID,
          name: member.name,
          agent: AgentV2.ID.make(member.agentType),
          prompt: pending.prompt.text,
          description: member.name,
          runInBackground: true,
        },
      })
    })

  const message: NonNullable<Tool.Context["sendTeamMessage"]> = (input) =>
    Effect.gen(function* () {
    const team = yield* teams.findBySession(input.sender.sessionID)
    const sender = team?.members.find((member) => member.sessionID === input.sender.sessionID)
    const recipient = team?.members.find((member) => member.sessionID === input.targetSessionID)
    if (!team || !sender || !recipient) return yield* new TaskExecutionError({ message: "Team sender and recipient must belong to the same team" })
    const source = yield* store.message(input.sender.assistantMessageID)
      if (
        !source ||
        source.sessionID !== input.sender.sessionID ||
        source.message.type !== "assistant" ||
        source.message.agent !== input.sender.agent ||
        !source.message.content.some(
          (part) =>
            part.type === "tool" &&
            part.id === input.sender.toolCallID &&
            (input.type === "plan_approval_request"
              ? ["plan_exit", "ExitPlanMode"].includes(part.name)
              : part.name === "SendMessage"),
        )
      )
        return yield* new TaskExecutionError({ message: "Team message requires its recorded protocol tool source" })
      const previous = (yield* jobs.list()).findLast(
        (job) => job.metadata?.teamTask === true && job.metadata?.sessionId === input.targetSessionID,
      )
      if (previous?.status === "cancelled" && previous.cancellationSource !== "agent")
        return yield* new TaskExecutionError({
          message: "This teammate was stopped by the user and cannot be resumed by SendMessage",
        })
    const execution = yield* Effect.serviceOption(SessionExecution.Service)
    if (Option.isNone(execution)) return yield* new TaskExecutionError({ message: "Team message execution is unavailable" })
      const id = SessionMessage.ID.make(
        `msg_team_${createHash("sha256")
          .update(
            JSON.stringify([
              input.sender.sessionID,
              input.sender.assistantMessageID,
              input.sender.toolCallID,
              input.targetSessionID,
            ]),
          )
          .digest("hex")}`,
      )
      const prompt = Prompt.make({
        text: `<teammate-message from=${JSON.stringify(sender.name)}${input.summary ? ` summary=${JSON.stringify(input.summary)}` : ""}>\n${input.message}\n</teammate-message>`,
      })
      const planRequest =
        input.type === "plan_approval_request"
          ? Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(TeamPlan.Request))(input.message))
          : undefined
      const planResponse =
        input.type === "plan_approval_response"
          ? Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(TeamPlan.Response))(input.message))
          : undefined
      if (input.type === "plan_approval_request") {
        const member = yield* store.get(input.sender.sessionID)
        const prior = TeamPlan.state(member?.metadata)
        if (
          !planRequest?.plan.trim() ||
          planRequest.requestId !== id ||
          team.leadSessionID !== input.targetSessionID ||
          team.leadSessionID === input.sender.sessionID ||
          (!TeamPlan.active(input.sender.sessionID, member?.metadata) &&
            !(prior?.requestId === id && prior.status === "approved"))
        )
          return yield* new TaskExecutionError({
            message: "Only a planning teammate can submit its completed plan to the lead",
          })
      }
      const admitted = yield* teams.withRuntimeAdmission(
        team.leadSessionID,
        Effect.gen(function* () {
          if (input.type === "plan_approval_response") {
            const member = yield* store.get(input.targetSessionID)
            const pending = TeamPlan.state(member?.metadata)
            const requests = yield* teams.listMessages({ teamName: team.name, recipient: sender.name })
            if (
              !planResponse ||
              input.sender.sessionID !== team.leadSessionID ||
              pending?.leadSessionID !== team.leadSessionID ||
              pending.requestId !== planResponse.requestId ||
              pending.status !== "pending" ||
              !TeamPlan.active(input.targetSessionID, member?.metadata) ||
              !requests.some(
                (request) =>
                  request.id === pending.requestId &&
                  request.from === recipient.name &&
                  request.type === "plan_approval_request",
              )
            )
              return yield* new TaskExecutionError({
                message: "Plan approval response must match this teammate's pending request to its lead",
              })
          }
          yield* teams.send({
            id,
            teamName: team.name,
            to: recipient.name,
            from: sender.name,
            text: input.message,
            summary: input.summary,
            type: input.type,
          })
          const admitted = yield* SessionInput.admit(database.db, events, {
            id,
            sessionID: input.targetSessionID,
            prompt,
            delivery: "steer",
            metadata: {
              teamMessage: {
                teamName: team.name,
                from: sender.name,
                senderSessionID: input.sender.sessionID,
                assistantMessageID: input.sender.assistantMessageID,
                toolCallID: input.sender.toolCallID,
              },
            },
            provenance: {
              origin: {
                kind: "team-message",
                sessionID: input.sender.sessionID,
                assistantMessageID: input.sender.assistantMessageID,
                toolCallID: input.sender.toolCallID,
              },
              teamMessage: {
                teamName: team.name,
                from: sender.name,
                senderSessionID: input.sender.sessionID,
                assistantMessageID: input.sender.assistantMessageID,
                toolCallID: input.sender.toolCallID,
              },
            },
          })
    if (!SessionInput.equivalent(admitted, { sessionID: input.targetSessionID, prompt, delivery: "steer" }))
      return yield* new TaskExecutionError({ message: "Team message source was reused with different content" })
          if (planRequest) {
            // Receipt means durable admission to the lead. Auto-approval never
            // waits for the lead's provider, which may be waiting on this task.
            yield* Effect.gen(function* () {
              const prior = TeamPlan.state((yield* store.get(input.sender.sessionID))?.metadata)
              if (prior?.requestId === id && prior.status === "approved") return
              yield* updateMetadata(database, events, input.sender.sessionID, (metadata) => {
                if (!TeamPlan.active(input.sender.sessionID, metadata))
                  throw new Error("The teammate left plan mode before approval")
                return {
                  ...metadata,
                  teamPlanApproval: { requestId: id, leadSessionID: team.leadSessionID, status: "pending" },
                }
              })
              const responseID = SessionMessage.ID.make(`${id}_approval`)
              const text = JSON.stringify({ type: "plan_approval_response", requestId: id, approved: true })
              yield* teams.send({
                id: responseID,
                teamName: team.name,
                from: recipient.name,
                to: sender.name,
                text,
                type: "plan_approval_response",
                summary: "The lead approved the teammate plan",
              })
              yield* SessionInput.admit(database.db, events, {
                id: responseID,
                sessionID: input.sender.sessionID,
                delivery: "steer",
                prompt: Prompt.make({
                  text: `<teammate-message from=${JSON.stringify(recipient.name)}>\n${text}\n</teammate-message>`,
                }),
                provenance: {
                  origin: { kind: "team-plan-approval", sessionID: input.targetSessionID },
                  teamPlanApproval: { requestId: id, approved: true },
                },
              })
              yield* updateMetadata(
                database,
                events,
                input.sender.sessionID,
                (metadata) => {
                  if (!TeamPlan.active(input.sender.sessionID, metadata) || TeamPlan.state(metadata)?.requestId !== id)
                    throw new Error("The teammate plan changed before approval")
                  return {
                    ...metadata,
                    permissionMode: "default",
                    teamPlanApproval: { requestId: id, leadSessionID: team.leadSessionID, status: "approved" },
                  }
                },
                undefined,
                (rules) =>
                  TeamPlan.permissions(
                    rules.map((rule) => ({
                      action: rule.permission,
                      resource: rule.pattern,
                      effect: rule.action,
                      origin: rule.origin,
                    })),
                    false,
                  ).map((rule) => ({
                    permission: rule.action,
                    pattern: rule.resource,
                    action: rule.effect,
                    origin: rule.origin,
                  })),
              )
            }).pipe(Effect.uninterruptible)
          }
          if (planResponse) {
            yield* updateMetadata(
              database,
              events,
              input.targetSessionID,
              (metadata) => {
                const pending = TeamPlan.state(metadata)
                if (
                  !TeamPlan.active(input.targetSessionID, metadata) ||
                  pending?.status !== "pending" ||
                  pending.requestId !== planResponse.requestId ||
                  pending.leadSessionID !== team.leadSessionID
                )
                  throw new Error("The teammate plan changed before approval")
                return {
                  ...metadata,
                  ...(planResponse.approved ? { permissionMode: "default" } : {}),
                  teamPlanApproval: {
                    requestId: planResponse.requestId,
                    leadSessionID: team.leadSessionID,
                    status: planResponse.approved ? "approved" : "rejected",
                  },
                }
              },
              undefined,
              planResponse.approved
                ? (rules) =>
                    TeamPlan.permissions(
                      rules.map((rule) => ({
                        action: rule.permission,
                        resource: rule.pattern,
                        effect: rule.action,
                        origin: rule.origin,
                      })),
                      false,
                    ).map((rule) => ({
                      permission: rule.action,
                      pattern: rule.resource,
                      action: rule.effect,
                      origin: rule.origin,
                    }))
                : undefined,
            )
          }
          if (admitted.promotedSeq === undefined && team.leadSessionID === input.targetSessionID) yield* execution.value.wake(input.targetSessionID)
          return admitted
        }),
      )
      if (admitted.promotedSeq === undefined && team.leadSessionID !== input.targetSessionID) yield* resume(input.targetSessionID, execution.value)
      return {
        inputID: id,
        taskID: entries.get(input.targetSessionID)?.taskID,
        ...(planRequest ? { planApproved: true } : {}),
      }
    })

  const run = (
    input: { sessionID: SessionSchema.ID; taskID: string },
    query = runner.query,
  ): Effect.Effect<QueryResult, RunError> =>
    Effect.gen(function* () {
    const entry = entries.get(input.sessionID)
    if (!entry?.prepared || entry.taskID !== input.taskID || entry.sealed)
      return yield* new TaskExecutionError({ message: "Team task does not own this Session" })
      while (true) {
        const result = yield* query(entry.prepared.queryParams)
      result.messages.forEach((message) => entry.messages.set(message.id, message))
      result.inputIDs.forEach((id) => entry.inputIDs.add(id))
        entry.result = {
          ...result,
          messages: Array.from(entry.messages.values()),
          inputIDs: Array.from(entry.inputIDs),
        }
      if (result.reason === "completed" && ((yield* entry.prepared.complete(result)) ||
          (yield* SessionInput.hasPending(database.db, input.sessionID, "steer")))) continue
      return entry.result
      }
    })
  return {
    start,
    resume,
    message,
    run,
    owns: (sessionID: SessionSchema.ID, taskID: string) => entries.get(sessionID)?.taskID === taskID,
  }
})
