export * as SessionFork from "./fork"

import { DateTime, Effect, Option } from "effect"
import { eq } from "drizzle-orm"
import path from "node:path"
import type { Permission } from "@opencode-ai/schema/permission"
import { SessionStatusEvent } from "@opencode-ai/schema/session-status-event"
import { AgentV2 } from "../agent"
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
import type { CacheSafeParams, QueryParams, RunError } from "./runner"
import { ToolResultBudget } from "./runner/tool-result-budget"
import { SessionSchema } from "./schema"
import { SessionTable } from "./sql"
import { SessionStore } from "./store"
import { TeamStore } from "../team-store"

export type Input = {
  readonly id?: SessionSchema.ID
  readonly parent: SessionSchema.Info
  readonly prompt: Prompt
  readonly cacheSafeParams: CacheSafeParams
  readonly querySource: QueryParams["querySource"]
  readonly forkLabel: string
  readonly teamMemberName?: string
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

export const run = Effect.fn("SessionFork.run")(function* (
  input: Input,
  runner: {
    readonly query: (input: QueryParams) => Effect.Effect<void, RunError>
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
  const now = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis))
  const permissions = input.permissions ?? (yield* store.permissions(input.parent.id))
  // Ordinary agents inherit the mode together with its rules. Workflow and
  // internal forks retain their separately supplied permission policies.
  const parent =
    input.querySource.startsWith("agent:") && input.permissions === undefined
      ? yield* store.get(input.parent.id)
      : undefined
  const info = SessionV1.SessionInfo.make({
    id: childID,
    slug: Slug.create(),
    version: InstallationVersion,
    projectID: input.parent.projectID,
    directory: input.parent.location.directory,
    path: path.relative(location.project.directory, input.parent.location.directory).replaceAll("\\", "/"),
    workspaceID: input.parent.location.workspaceID,
    parentID: input.parent.id,
    title: input.forkLabel,
    agent: input.agent ?? input.parent.agent,
    model: input.model ?? input.parent.model,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    permission: permissions.map((rule) => ({
      permission: rule.action,
      pattern: rule.resource,
      action: rule.effect,
      ...(rule.origin ? { origin: rule.origin } : {}),
    })),
    metadata: {
      ...(parent?.metadata?.permissionMode !== undefined &&
      parent.metadata.staticWorkflow === undefined &&
      parent.metadata.dynamicWorkflow === undefined &&
      input.metadata?.staticWorkflow === undefined &&
      input.metadata?.dynamicWorkflow === undefined
        ? { permissionMode: parent.metadata.permissionMode }
        : {}),
      ...input.metadata,
      forkTranscript: SessionStore.ForkTranscript.make({
        messages: input.cacheSafeParams.forkContextMessages,
        systemPrompt: input.cacheSafeParams.systemPrompt,
        userContext: input.cacheSafeParams.userContext,
        systemContext: input.cacheSafeParams.systemContext,
        additionalDirectoryContext: input.cacheSafeParams.additionalDirectoryContext,
        agent: input.agent ?? input.cacheSafeParams.toolUseContext.agent,
        promptCacheKey: input.cacheSafeParams.toolUseContext.promptCacheKey,
        querySource: input.querySource,
        contentReplacements: Array.from(
          input.cacheSafeParams.toolUseContext.contentReplacementState?.replacements ?? [],
          ([toolUseID, replacement]) => ({ toolUseID, replacement }),
        ),
      }),
    },
    time: { created: now, updated: now },
  })
  yield* events.publish(SessionV1.Event.Created, { sessionID: childID, info }, { location: input.parent.location })
  const child = yield* store.get(childID)
  if (!child) return yield* Effect.die(`Fork Session was not projected: ${childID}`)
  const team = teams ? yield* teams.findBySession(input.parent.id) : undefined
  const memberName = team && teams && input.teamMemberName
    ? yield* teams.allocateMemberName({ teamName: team.name, requested: input.teamMemberName })
    : undefined
  const memberAgentId = team && teams ? (memberName ? `${memberName}@${team.name}` : child.id) : undefined
  if (team && teams) {
    yield* teams.addMember({
      teamName: team.name,
      member: {
        agentId: memberAgentId!,
        name: memberName ?? child.id,
        agentType: input.agent?.toString() ?? "general",
        sessionID: child.id,
        cwd: location.directory,
        joinedAt: Date.now(),
        status: "active",
      },
    })
  }
  const agent = input.agent ? yield* agents.get(input.agent) : undefined
  const subagentStart = hooks.subagentStart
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
  for (const event of ["Stop", "PreCompact", "PostCompact", "SessionStart"] as const) {
    for (const matcher of agent?.hooks?.[event] ?? []) {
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
  const admitted = yield* SessionInput.admit(db, events, {
    id: SessionMessage.ID.create(),
    sessionID: child.id,
    prompt: input.prompt,
    delivery: "steer",
  })
  const cleanup = hooks.clearSession(child.id).pipe(
    Effect.andThen(
      team && teams
        ? teams.setMemberStatus({ teamName: team.name, agentId: memberAgentId!, status: "stopped" }).pipe(Effect.ignore)
        : Effect.void,
    ),
    Effect.andThen(runner.releaseCacheSafeParams(child.id)),
    Effect.andThen(
      input.skipTranscript
        ? db
            .delete(SessionTable)
            .where(eq(SessionTable.id, child.id))
            .run()
            .pipe(Effect.orDie, Effect.andThen(events.remove(child.id)))
        : Effect.void,
    ),
  )
  const hiddenMessageIDs = new Set([admitted.id])
  const forkCacheSafeParams = {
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
  const runChild = Effect.fnUntraced(function* (initial: boolean): Effect.fn.Return<Result, RunError> {
    yield* runner.query({
      sessionID: child.id,
      force: true,
      querySource: input.querySource,
      maxOutputTokensOverride: input.maxOutputTokensOverride,
      maxTurns: input.maxTurns,
      fallbackModel: input.fallbackModel,
      skipCacheWrite: input.skipCacheWrite,
      cacheSafeParams: initial ? forkCacheSafeParams : undefined,
      canUseTool: input.canUseTool,
      onMessage:
        input.onMessage === undefined
          ? undefined
          : (message) => (hiddenMessageIDs.has(message.id) ? Effect.void : input.onMessage!(message)),
      shouldStop: input.shouldStop,
      onStop: input.onStop,
      runStopHooks: input.runStopHooks,
    })
    const completed = yield* store.get(child.id)
    if (!completed) return yield* Effect.die(`Fork Session disappeared: ${child.id}`)
    const messages = (yield* store.context(child.id)).filter((message) => !hiddenMessageIDs.has(message.id))
    const totalUsage = messages.reduce(
      (total, message) =>
        message.type === "assistant"
          ? {
              cost: total.cost + (message.cost ?? 0),
              tokens: {
                input: total.tokens.input + (message.tokens?.input ?? 0),
                output: total.tokens.output + (message.tokens?.output ?? 0),
                reasoning: total.tokens.reasoning + (message.tokens?.reasoning ?? 0),
                cache: {
                  read: total.tokens.cache.read + (message.tokens?.cache.read ?? 0),
                  write: total.tokens.cache.write + (message.tokens?.cache.write ?? 0),
                },
              },
            }
          : total,
      {
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    )
    if (hooks.subagentStop)
      yield* hooks.subagentStop({
        sessionID: child.id,
        agentID: memberAgentId ?? child.id,
        agentTranscriptPath: "",
        agentType: input.agent?.toString() ?? "general",
        stopHookActive: false,
        lastAssistantMessage: messages
          .findLast((message) => message.type === "assistant")
          ?.content.filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
          .trim() || undefined,
      })
    if (team && teams && hooks.teammateIdle) {
      const idle = yield* hooks.teammateIdle({
        sessionID: child.id,
        teammateName: memberName ?? child.id,
        teamName: team.name,
      })
      if (idle.blockingErrors.length > 0) {
        for (const blockingError of idle.blockingErrors)
          yield* events.publish(SessionEvent.Synthetic, {
            sessionID: child.id,
            messageID: SessionMessage.ID.create(),
            timestamp: yield* DateTime.now,
            text: `<system-reminder>\nTeammateIdle hook feedback:\n${blockingError}\n</system-reminder>`,
            metadata: { modelVisible: true, hook: { event: "TeammateIdle" } },
          })
        return yield* runChild(false)
      }
    }
    return { session: completed, agentId: memberAgentId ?? child.id, messages, totalUsage }
  })
  yield* events.publish(SessionStatusEvent.Status, { sessionID: child.id, status: { type: "busy" } }, { location: child.location })
  return yield* runChild(true).pipe(
    Effect.ensuring(cleanup),
    Effect.ensuring(
      events.publish(SessionStatusEvent.Status, { sessionID: child.id, status: { type: "idle" } }, { location: child.location }),
    ),
  )
})
