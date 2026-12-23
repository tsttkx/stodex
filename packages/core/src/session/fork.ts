export * as SessionFork from "./fork"

import { Context, DateTime, Effect, Exit, Option, Schema, Scope, Semaphore } from "effect"
import { eq } from "drizzle-orm"
import path from "node:path"
import type { Permission } from "@stodex-ai/schema/permission"
import { SessionStatusEvent } from "@stodex-ai/schema/session-status-event"
import { AgentV2 } from "../agent"
import { Catalog } from "../catalog"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { Hook } from "../hook"
import { InstallationVersion } from "../installation/version"
import { Location } from "../location"
import { ModelV2 } from "../model"
import { SessionV1 } from "../v1/session"
import { Slug } from "../util/slug"
import { SessionInput } from "./input"
import { SessionMessage } from "./message"
import { SessionEvent } from "./event"
import { Prompt } from "./prompt"
import { SessionRunner, type CacheSafeParams, type QueryParams, type QueryResult, type RunError } from "./runner"
import { ToolResultBudget } from "./runner/tool-result-budget"
import { SessionRunnerModel } from "./runner/model"
import { SessionSchema } from "./schema"
import { SessionTable } from "./sql"
import { SessionStore } from "./store"
import { TeamStore } from "../team-store"
import { RelativePath } from "../schema"
import { SessionTranscript } from "./transcript"
import { AgentDefinition } from "./agent-definition"
import { AgentUsage } from "./agent-usage"
import { TeamPlan } from "./team-plan"
import { TaskIsolation } from "./task-isolation"
import { BackgroundJob } from "../background-job"
import type { Worktree } from "@stodex-ai/schema/session-agent-task"
import { LocationServiceMap } from "../location-service-map"

export type Input = {
  readonly id?: SessionSchema.ID
  /** Start another lifecycle on an existing direct child without copying its parent prefix again. */
  readonly resume?: boolean
  readonly parent: SessionSchema.Info
  readonly location?: Location.Ref
  readonly subpath?: RelativePath
  readonly prompt: Prompt
  readonly cacheSafeParams: CacheSafeParams
  /** Omitted preserves existing internal and persisted fork behavior. */
  readonly contextMode?: "fresh" | "fork"
  readonly background?: boolean
  readonly querySource: QueryParams["querySource"]
  readonly forkLabel: string
  readonly teamMemberName?: string
  readonly teamMember?: boolean
  readonly agent?: AgentV2.ID
  readonly permissions?: Permission.Ruleset
  readonly model?: ModelV2.Ref
  readonly maxOutputTokensOverride?: number
  readonly maxTurns?: number
  readonly fallbackModel?: ModelV2.Ref
  readonly skipCacheWrite?: boolean
  readonly skipTranscript?: boolean
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly canUseTool?: QueryParams["canUseTool"]
  readonly onMessage?: QueryParams["onMessage"]
  readonly shouldStop?: QueryParams["shouldStop"]
  readonly onStop?: QueryParams["onStop"]
  readonly runStopHooks?: QueryParams["runStopHooks"]
  readonly transcriptPath?: (sessionID: SessionSchema.ID) => Effect.Effect<string>
  readonly useExactTools?: boolean
  readonly prepareChild?: (input: {
    readonly session: SessionSchema.Info
    readonly legacySession: SessionV1.SessionInfo
    readonly agent: AgentV2.ID
  }) => Effect.Effect<void>
}

export type Result = {
  readonly session: SessionSchema.Info
  readonly agentId: string
  readonly messages: ReadonlyArray<SessionMessage.Message>
  readonly totalUsage: Pick<SessionSchema.Info, "cost" | "tokens">
}

export type Prepared = {
  readonly session: SessionSchema.Info
  readonly agentId: string
  readonly queryParams: QueryParams
  readonly cleanup: Effect.Effect<void>
  /** A blocking completion hook continues the same execution before it settles. */
  readonly complete: (result: QueryResult) => Effect.Effect<boolean>
}

export const prepare = Effect.fn("SessionFork.prepare")(function* (
  input: Input,
  runner: {
    readonly evaluateSubagentStop?: SessionRunner.Interface["evaluateSubagentStop"]
    readonly releaseCacheSafeParams: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  },
) {
  const db = (yield* Database.Service).db
  const events = yield* EventV2.Service
  const agents = yield* AgentV2.Service
  const hooks = yield* Hook.Service
  const location = yield* Location.Service
  const store = yield* SessionStore.Service
  const teams = Option.getOrUndefined(yield* Effect.serviceOption(TeamStore.Service))
  const childID = input.id ?? SessionSchema.ID.create()
  const existing = input.resume ? yield* store.get(childID) : undefined
  if (input.resume && (!existing || existing.parentID !== input.parent.id))
    return yield* Effect.die(`Cannot resume a fork outside its direct parent: ${childID}`)
  const parentTeam = teams ? yield* teams.findBySession(input.parent.id) : undefined
  const workflow = input.parent.metadata?.staticWorkflow !== undefined || input.parent.metadata?.dynamicWorkflow !== undefined ||
    input.metadata?.staticWorkflow !== undefined || input.metadata?.dynamicWorkflow !== undefined
  const ordinaryAgent = input.querySource.startsWith("agent:") && !workflow
  const runLifecycleHooks = ordinaryAgent || workflow || input.runStopHooks !== false
  // Workflow forks keep their orchestration boundary even when their host is a Team lead.
  const team = ordinaryAgent && input.teamMember === true && parentTeam?.leadSessionID === input.parent.id
    ? parentTeam
    : undefined
  const teamMember = team && ordinaryAgent
  const contextMode = teamMember ? "fresh" : input.contextMode
  const fresh = contextMode === "fresh"
  const dynamic = input.metadata?.dynamicWorkflow
  const canvas = typeof dynamic === "object" && dynamic !== null && "canvas" in dynamic && dynamic.canvas === true
  const placement = input.location ?? input.parent.location
  const agent = input.agent ? yield* agents.get(input.agent) : undefined
  const catalog =
    ordinaryAgent && fresh ? Option.getOrUndefined(yield* Effect.serviceOption(Catalog.Service)) : undefined
  const now = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis))
  const inheritedPermissions = input.permissions ?? (yield* store.permissions(input.parent.id))
  // Ordinary agents inherit the mode together with its rules. Workflow and
  // internal forks retain their separately supplied permission policies.
  const parent =
    input.querySource.startsWith("agent:") && input.permissions === undefined
      ? yield* store.get(input.parent.id)
      : undefined
  const permissionState =
    ordinaryAgent && input.permissions === undefined
      ? AgentDefinition.permissionRules({
          parent:
            teamMember && parent?.agent === "plan"
              ? "plan"
              : typeof parent?.metadata?.permissionMode === "string"
                ? parent.metadata.permissionMode
                : undefined,
          definition: agent,
          teammate: !!teamMember,
          fork: contextMode === "fork",
          permissions: inheritedPermissions,
        })
      : { mode: undefined, permissions: inheritedPermissions }
  const permissions =
    teamMember && permissionState.mode === "plan"
      ? TeamPlan.permissions(permissionState.permissions, true)
      : permissionState.permissions
  const selected = ordinaryAgent && contextMode !== undefined
    ? AgentV2.subagentModel({
        parent: input.parent.model ?? SessionRunnerModel.reference(input.cacheSafeParams.toolUseContext.model),
        explicit: input.model,
        definition: agent,
        fork: contextMode === "fork",
        available: catalog ? yield* catalog.model.available() : undefined,
      })
    : input.model ?? (fresh && !canvas ? agent?.model : undefined) ?? input.parent.model
  // A fork must retain the catalog identity and the choice of default settings
  // even when the parent only resolved a provider alias at request time.
  const model = selected && selected.variant === undefined && (canvas || (ordinaryAgent && !teamMember && contextMode))
    ? { ...selected, variant: ModelV2.VariantID.make("default") }
    : selected
  const info = SessionV1.SessionInfo.make({
    id: childID,
    slug: Slug.create(),
    version: InstallationVersion,
    projectID: input.parent.projectID,
    directory: placement.directory,
    path: input.subpath ?? path.relative(location.project.directory, placement.directory).replaceAll("\\", "/"),
    workspaceID: placement.workspaceID,
    parentID: input.parent.id,
    title: input.forkLabel,
    agent: input.agent ?? input.parent.agent,
    model,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    permission: permissions.map((rule) => ({
      permission: rule.action,
      pattern: rule.resource,
      action: rule.effect,
      ...(rule.origin ? { origin: rule.origin } : {}),
    })),
    metadata: {
      ...(permissionState.mode !== undefined &&
      parent &&
      parent.metadata?.staticWorkflow === undefined &&
      parent.metadata?.dynamicWorkflow === undefined &&
      input.metadata?.staticWorkflow === undefined &&
      input.metadata?.dynamicWorkflow === undefined
        ? { permissionMode: permissionState.mode }
        : {}),
      ...input.metadata,
      forkTranscript: SessionStore.ForkTranscript.make({
        contextMode,
        background: input.background,
        messages: fresh ? [] : input.cacheSafeParams.forkContextMessages,
        systemPrompt: fresh ? [] : input.cacheSafeParams.systemPrompt,
        userContext: fresh ? {} : input.cacheSafeParams.userContext,
        systemContext: fresh ? {} : input.cacheSafeParams.systemContext,
        additionalDirectoryContext: input.cacheSafeParams.additionalDirectoryContext,
        agent: input.agent ?? input.cacheSafeParams.toolUseContext.agent,
        promptCacheKey: fresh ? childID : input.cacheSafeParams.toolUseContext.promptCacheKey,
        querySource: input.querySource,
        useExactTools: fresh ? false : (input.useExactTools ?? input.cacheSafeParams.useExactTools),
        toolNames: input.cacheSafeParams.toolUseContext.toolMaterialization?.definitions.map((tool) => tool.name),
        toolDefinitions: input.contextMode === "fork" ? input.cacheSafeParams.toolUseContext.toolMaterialization?.definitions : undefined,
        runtimeOptions:
          fresh && !teamMember && !canvas
            ? { thinking: input.cacheSafeParams.toolUseContext.thinking }
            : {
              thinking: input.cacheSafeParams.toolUseContext.thinking,
              effort: input.cacheSafeParams.toolUseContext.effort,
            },
        contentReplacementState:
          !fresh && input.cacheSafeParams.toolUseContext.contentReplacementState
            ? {
                seenIds: Array.from(input.cacheSafeParams.toolUseContext.contentReplacementState.seenIds),
                replacements: Array.from(
                  input.cacheSafeParams.toolUseContext.contentReplacementState.replacements,
                  ([toolUseID, replacement]) => ({ toolUseID, replacement }),
                ),
              }
            : null,
        contentReplacements: fresh
          ? []
          : Array.from(
              input.cacheSafeParams.toolUseContext.contentReplacementState?.replacements ?? [],
              ([toolUseID, replacement]) => ({ toolUseID, replacement }),
            ),
      }),
    },
    time: { created: now, updated: now },
  })
  if (!existing) yield* events.publish(SessionV1.Event.Created, { sessionID: childID, info }, { location: placement })
  const child = existing ?? (yield* store.get(childID))
  if (!child) return yield* Effect.die(`Fork Session was not projected: ${childID}`)
  const allocatedName =
    !teamMember &&
    team && teams && input.teamMemberName
      ? yield* teams.allocateMemberName({ teamName: team.name, requested: input.teamMemberName })
      : undefined
  const member =
    team && teams
      ? (yield* teams.addMember({
          teamName: team.name,
          ...(teamMember ? { requestedName: input.teamMemberName ?? input.agent?.toString() ?? "general" } : {}),
          member: {
            agentId: allocatedName ? `${allocatedName}@${team.name}` : child.id,
            name: allocatedName ?? child.id,
            agentType: input.agent?.toString() ?? "general",
            sessionID: child.id,
            ...(teamMember && child.model ? { model: `${child.model.providerID}/${child.model.id}` } : {}),
            cwd: placement.directory,
            joinedAt: Date.now(),
            status: "active",
          },
        }))?.members.find((member) => member.sessionID === child.id)
      : undefined
  if (team && !member) return yield* Effect.die(`Team "${team.name}" disappeared during member registration`)
  const memberName = member?.name
  const memberAgentId = member?.agentId
  const cleaned = new Set<number>()
  const cleanup = Semaphore.makeUnsafe(1).withPermit(
    Effect.gen(function* () {
      // Failed cleanup remains retryable; successful steps must not run twice.
      // In particular, a hook failure must not keep the provider cache alive.
      const exits = yield* Effect.forEach(
        [
          hooks.clearSession(child.id),
          !teamMember && team && teams
            ? teams
                .setMemberStatus({ teamName: team.name, agentId: memberAgentId!, status: "stopped" })
                .pipe(Effect.ignore)
            : Effect.void,
          runner.releaseCacheSafeParams(child.id),
          input.skipTranscript
            ? db
                .delete(SessionTable)
                .where(eq(SessionTable.id, child.id))
                .run()
                .pipe(Effect.orDie, Effect.andThen(events.remove(child.id)))
            : Effect.void,
        ],
        (step, index) =>
          cleaned.has(index)
            ? Effect.succeed(Exit.void)
            : step.pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    cleaned.add(index)
                  }),
                ),
                Effect.exit,
              ),
      )
      const failure = exits.find(Exit.isFailure)
      if (failure) return yield* Effect.failCause(failure.cause)
    }),
  )
  return yield* Effect.gen(function* () {
    const subagentStart = runLifecycleHooks && hooks.subagentStart
      ? yield* hooks.subagentStart({
          sessionID: child.id,
          agentID: memberAgentId ?? child.id,
          agentType: input.agent?.toString() ?? "general",
        })
      : undefined
    for (const context of subagentStart?.additionalContexts ?? [])
      yield* events.publish(SessionEvent.Synthetic, {
        sessionID: child.id,
        messageID: SessionMessage.ID.create(),
        timestamp: yield* DateTime.now,
        text: `<system-reminder>\n${context}\n</system-reminder>`,
        metadata: { modelVisible: true, hook: { event: "SubagentStart" } },
      })
    for (const [configured, matchers] of Object.entries(agent?.hooks ?? {})) {
      const event = Hook.Events.find(
        (event) => event === (configured === "Stop" && ordinaryAgent ? "SubagentStop" : configured),
      )
      if (!event)
        continue
      for (const matcher of matchers ?? []) {
        for (const hook of matcher.hooks) {
          yield* hooks.addSession({ sessionID: child.id, event, matcher: matcher.matcher, hook })
        }
      }
    }
    if (input.prepareChild)
      yield* input.prepareChild({
        session: child,
        legacySession: info,
        agent: input.agent ?? input.cacheSafeParams.toolUseContext.agent,
      })
    const forkCacheSafeParams = fresh
      ? undefined
      : {
          ...input.cacheSafeParams,
          ...(input.useExactTools === undefined ? {} : { useExactTools: input.useExactTools }),
          forkContextMessages: [],
          toolUseContext: {
            ...input.cacheSafeParams.toolUseContext,
            contentReplacementState: input.cacheSafeParams.toolUseContext.contentReplacementState
              ? ToolResultBudget.clone(input.cacheSafeParams.toolUseContext.contentReplacementState)
              : undefined,
          },
        }
    const queryParams: QueryParams = {
      sessionID: child.id,
      ...(ordinaryAgent ? { hookSource: hooks } : {}),
      force: true,
      querySource: input.querySource,
      maxOutputTokensOverride: input.maxOutputTokensOverride,
      maxTurns: input.maxTurns,
      fallbackModel: input.fallbackModel,
      skipCacheWrite: input.skipCacheWrite,
      cacheSafeParams: input.resume ? undefined : forkCacheSafeParams,
      canUseTool: input.canUseTool,
      onMessage: input.onMessage,
      shouldStop: input.shouldStop,
      onStop: input.onStop,
      runStopHooks: ordinaryAgent ? false : input.runStopHooks,
    }
    const completion = { stopHookActive: false }
    const transcripts = Option.getOrUndefined(yield* Effect.serviceOption(SessionTranscript.Service))
    const complete = Effect.fnUntraced(function* (result: QueryResult) {
      if (runLifecycleHooks && hooks.subagentStop) {
        const transcriptPath = input.transcriptPath
          ? yield* input.transcriptPath(child.id)
          : transcripts
            ? yield* transcripts.path(child.id)
            : ""
        const hookInput: Hook.SubagentStopInput = {
          sessionID: child.id,
          agentID: memberAgentId ?? child.id,
          transcriptPath,
          agentTranscriptPath: transcriptPath,
          agentType: input.agent?.toString() ?? "general",
          messages: yield* store.context(child.id).pipe(Effect.orDie),
          stopHookActive: completion.stopHookActive,
          lastAssistantMessage: result.text || undefined,
        }
        const stopped = yield* ordinaryAgent && runner.evaluateSubagentStop
          ? runner.evaluateSubagentStop(hookInput, hooks.subagentStop)
          : hooks.subagentStop(hookInput)
        if (
          ordinaryAgent &&
          result.reason === "completed" &&
          !stopped.aborted &&
          !stopped.preventContinuation &&
          stopped.blockingErrors.length
        ) {
          completion.stopHookActive = true
          for (const error of stopped.blockingErrors)
            yield* events.publish(SessionEvent.Synthetic, {
              sessionID: child.id,
              messageID: SessionMessage.ID.create(),
              timestamp: yield* DateTime.now,
              text: `<system-reminder>\nSubagentStop hook feedback:\n${error}\n</system-reminder>`,
              metadata: { modelVisible: true, hook: { event: "SubagentStop" } },
            })
          return true
        }
      }
      if (team && teams && hooks.teammateIdle && result.reason === "completed") {
        const idle = yield* hooks.teammateIdle({
          sessionID: child.id,
          teammateName: memberName ?? child.id,
          teamName: team.name,
        })
        const stopped = idle.executions.findLast((execution) => execution.preventContinuation)
        if (stopped) {
          const reason = stopped.stopReason ?? "Execution stopped by TeammateIdle hook"
          yield* events.publish(SessionEvent.Synthetic, {
            sessionID: child.id,
            messageID: SessionMessage.ID.create(),
            timestamp: yield* DateTime.now,
            text: `<system-reminder>\n${reason}\n</system-reminder>`,
            metadata: { modelVisible: true, hook: { event: "TeammateIdle", outcome: "blocking", preventContinuation: true, stopReason: reason } },
          })
          return false
        }
        if (idle.blockingErrors.length > 0) {
          for (const blockingError of idle.blockingErrors)
            yield* events.publish(SessionEvent.Synthetic, {
              sessionID: child.id,
              messageID: SessionMessage.ID.create(),
              timestamp: yield* DateTime.now,
              text: `<system-reminder>\nTeammateIdle hook feedback:\n${blockingError}\n</system-reminder>`,
              metadata: { modelVisible: true, hook: { event: "TeammateIdle" } },
            })
          return true
        }
      }
      return false
    })
    return { session: child, agentId: memberAgentId ?? child.id, queryParams, cleanup, complete }
  }).pipe(Effect.onError(() => cleanup))
})

export const run = Effect.fn("SessionFork.run")(function* (
  input: Input,
  runner: {
    readonly evaluateSubagentStop?: SessionRunner.Interface["evaluateSubagentStop"]
    readonly query: (input: QueryParams) => Effect.Effect<QueryResult | void, RunError>
    readonly releaseCacheSafeParams: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  },
) {
  const db = (yield* Database.Service).db
  const events = yield* EventV2.Service
  const store = yield* SessionStore.Service
  const prepared = yield* prepare(input, runner)
  return yield* Effect.gen(function* () {
    const admitted = yield* SessionInput.admit(db, events, {
      id: SessionMessage.ID.create(),
      sessionID: prepared.session.id,
      prompt: input.prompt,
      delivery: "steer",
    })
    yield* events.publish(
      SessionStatusEvent.Status,
      { sessionID: prepared.session.id, status: { type: "busy" } },
      { location: prepared.session.location },
    )
    let initial = true
    while (true) {
      const queryResult = yield* runner.query({
        ...prepared.queryParams,
        cacheSafeParams: initial ? prepared.queryParams.cacheSafeParams : undefined,
        onMessage:
          input.onMessage === undefined
            ? undefined
            : (message) => (message.id === admitted.id ? Effect.void : input.onMessage!(message)),
      })
      const completed = yield* store.get(prepared.session.id)
      if (!completed) return yield* Effect.die(`Fork Session disappeared: ${prepared.session.id}`)
      const messages = (yield* store.context(completed.id)).filter((message) => message.id !== admitted.id)
      const assistant = messages.findLast((message) => message.type === "assistant")
      const continued = yield* prepared.complete({
        reason: queryResult?.reason ?? "completed",
        inputIDs: [admitted.id],
        messages,
        assistantMessageID: assistant?.id,
        text:
          assistant?.type === "assistant"
            ? assistant.content
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join("\n")
                .trim()
            : "",
      })
      if (continued) {
        initial = false
        continue
      }
      const usage = AgentUsage.summarize(messages)
      const totalUsage = {
        cost: AgentUsage.cost(messages),
        tokens: {
          input: usage.inputTokens,
          output: usage.outputTokens,
          reasoning: usage.reasoningTokens,
          cache: { read: usage.cacheReadTokens, write: usage.cacheWriteTokens },
        },
      }
      return { session: completed, agentId: prepared.agentId, messages, totalUsage }
    }
  }).pipe(
    Effect.ensuring(prepared.cleanup),
    Effect.ensuring(
      events.publish(
        SessionStatusEvent.Status,
        { sessionID: prepared.session.id, status: { type: "idle" } },
        { location: prepared.session.location },
      ),
    ),
  )
})

export class WorktreeCreationError extends Schema.TaggedErrorClass<WorktreeCreationError>()("SessionFork.WorktreeCreationError", {
  message: Schema.String,
}) {}

/** Workflow attempts own their checkout without entering the ordinary Task ledger. */
export const makeIsolatedRunner = Effect.gen(function* () {
  const isolation = yield* TaskIsolation.make
  const jobs = Option.getOrUndefined(yield* Effect.serviceOption(BackgroundJob.Service))
  const locations = Option.getOrUndefined(yield* Effect.serviceOption(LocationServiceMap.Service))
  return Effect.fn("SessionFork.runWithIsolation")(function* (
    input: Input & { readonly isolation?: "worktree" },
    runner: Parameters<typeof run>[1],
  ) {
    if (!input.isolation) return { ...(yield* run(input, runner)), worktree: undefined as Worktree | undefined }
    const id = input.id ?? SessionSchema.ID.create()
    return yield* Effect.scoped(Effect.gen(function* () {
      const scope = yield* Effect.scope
      const tree = yield* isolation.prepare({
        parent: input.parent,
        childID: id,
        // Install cleanup in the placement commit, before cancellation can resume.
        commit: (tree) => Effect.addFinalizer((exit) => Effect.gen(function* () {
          if (Exit.isFailure(exit) && jobs)
            yield* jobs.list().pipe(Effect.flatMap((entries) => Effect.forEach(
              entries.filter((job) => job.status === "running" && job.metadata?.sessionID === id &&
                (job.type === "bash" || job.type === "monitor")),
              (job) => jobs.cancel(job.id),
              { discard: true },
            )))
        }).pipe(Effect.ensuring(
          tree.finish.pipe(Effect.onError(() => tree.release.pipe(Effect.orDie)), Effect.orDie),
        ))).pipe(Effect.provideService(Scope.Scope, scope)),
      }).pipe(Effect.mapError((error) => new WorktreeCreationError({ message: String(error) })))
      const cleanup = { cache: Effect.void }
      const result = yield* run({
        ...input,
        id,
        location: tree.location,
        subpath: tree.state.subpath,
        metadata: { ...input.metadata, taskIsolation: tree.state },
      }, {
        ...runner,
        query: (params) => Effect.gen(function* () {
          if (locations) {
            const destination = yield* locations.contextEffect(tree.location).pipe(Effect.orDie)
            cleanup.cache = Context.get(destination, SessionRunner.Service).releaseCacheSafeParams(id)
          }
          return yield* runner.query(params)
        }).pipe(Effect.provideService(Scope.Scope, scope)),
      }).pipe(Effect.ensuring(Effect.suspend(() => cleanup.cache)))
      const worktree = yield* tree.finish.pipe(Effect.onError(() => tree.release.pipe(Effect.orDie)), Effect.orDie)
      return { ...result, worktree }
    }))
  })
})
