export * as PermissionV2 from "./permission"

import { makeLocationNode } from "./effect/app-node"
import { Cause, Context, Deferred, Effect as EffectRuntime, Layer, Option, Schema, Semaphore } from "effect"
import { eq } from "drizzle-orm"
import { Permission } from "@stodex-ai/schema/permission"
import { Database } from "./database/database"
import { EventV2 } from "./event"
import { Location } from "./location"
import { LocationMutation } from "./location-mutation"
import { AgentV2 } from "./agent"
import { SessionV2 } from "./session"
import { SessionV1 } from "./v1/session"
import { SessionPlan } from "./session/plan"
import { TeamPlan } from "./session/team-plan"
import { SessionTable } from "./session/sql"
import { SessionStore } from "./session/store"
import { SessionAgentTask } from "./session/agent-task"
import { Wildcard } from "./util/wildcard"
import { PermissionSaved } from "./permission/saved"
import { ClaudePermissionUpdate } from "./permission/claude-update"
import { TaskPermission } from "./permission/task"
import { AgentDefinition } from "./session/agent-definition"
import type { SkillV2 } from "./skill"
import { Config } from "./config"
import {
  readDynamicWorkflowSessionPermission,
  evaluateDynamicWorkflowToolPermission,
  dynamicWorkflowToolAllowed,
  dynamicWorkflowApprovalMetadata,
  dynamicWorkflowApprovalScope,
} from "./dynamic-workflow/permission"

export { Effect, Rule, Ruleset } from "@stodex-ai/schema/permission"
const missingAgentPermissions: Permission.Ruleset = [{ action: "*", resource: "*", effect: "deny" }]

export const ID = Permission.ID
export type ID = typeof ID.Type

export const Source = Permission.Source
export type Source = typeof Source.Type

const RequestFields = {
  sessionID: Permission.Request.fields.sessionID,
  action: Permission.Request.fields.action,
  resources: Permission.Request.fields.resources,
  save: Permission.Request.fields.save,
  metadata: Permission.Request.fields.metadata,
  source: Permission.Request.fields.source,
}

export const Request = Permission.Request
export type Request = typeof Request.Type

export const Reply = Permission.Reply
export type Reply = typeof Reply.Type

export const AssertInput = Schema.Struct({
  id: ID.pipe(Schema.optional),
  ...RequestFields,
  agent: AgentV2.ID.pipe(Schema.optional),
  // Internal tool identities whose deny rules survive a catalog rename.
  denyAliases: Schema.Array(Schema.String).pipe(Schema.optional),
  /** Worktree entry outside the repository requires a fresh explicit approval. */
  forcePrompt: Schema.Boolean.pipe(Schema.optional),
}).annotate({ identifier: "PermissionV2.AssertInput" })
export type AssertInput = typeof AssertInput.Type

export const ReplyInput = Schema.Struct({
  requestID: ID,
  reply: Reply,
  message: Schema.String.pipe(Schema.optional),
  updatedInput: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.optional),
}).annotate({ identifier: "PermissionV2.ReplyInput" })
export type ReplyInput = typeof ReplyInput.Type

export const AskResult = Schema.Struct({
  id: ID,
  effect: Permission.Effect,
}).annotate({ identifier: "PermissionV2.AskResult" })
export type AskResult = typeof AskResult.Type

export type ToolPermissionRequestDecision = { readonly source?: "classifier" } & (
  | {
      readonly behavior: "allow"
      readonly updatedInput?: Readonly<Record<string, unknown>>
      readonly updatedPermissions?: ReadonlyArray<ClaudePermissionUpdate.Update>
    }
  | { readonly behavior: "deny"; readonly message?: string; readonly interrupt?: boolean })

export const Event = Permission.Event

export class DeclinedError extends Schema.TaggedErrorClass<DeclinedError>()("PermissionV2.DeclinedError", {}) {}

export class CorrectedError extends Schema.TaggedErrorClass<CorrectedError>()("PermissionV2.CorrectedError", {
  feedback: Schema.String,
  source: Schema.Literal("classifier").pipe(Schema.optional),
}) {}

export class UpdatedInputError extends Schema.TaggedErrorClass<UpdatedInputError>()("PermissionV2.UpdatedInputError", {
  sessionID: SessionV2.ID,
  callID: Schema.String,
  input: Schema.Record(Schema.String, Schema.Unknown),
}) {}

export class BlockedError extends Schema.TaggedErrorClass<BlockedError>()("PermissionV2.BlockedError", {
  rules: Permission.Ruleset,
}) {}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("PermissionV2.NotFoundError", {
  requestID: ID,
}) {}

export type Error = BlockedError | CorrectedError | DeclinedError

export function evaluate(action: string, resource: string, ...rulesets: Permission.Ruleset[]): Permission.Rule {
  return (
    rulesets
      .flat()
      .findLast((rule) => Wildcard.match(action, rule.action) && Wildcard.match(resource, rule.resource)) ?? {
      action,
      resource: "*",
      effect: "ask",
    }
  )
}

export function merge(...rulesets: Permission.Ruleset[]): Permission.Ruleset {
  return rulesets.flat()
}

export type TaskAuthorization = {
  readonly snapshot: string
  readonly current: () => EffectRuntime.Effect<string>
}

/** An isolated task evaluates live authority at its source while its tools run in the checkout. */
export class TaskAuthority extends Context.Service<
  TaskAuthority,
  {
    readonly snapshot: () => EffectRuntime.Effect<string, unknown>
    readonly agents?: AgentV2.Interface
    readonly skills?: SkillV2.Interface
    readonly permissions?: Interface
  }
>()("PermissionV2.TaskAuthority") {}

export interface Interface {
  /** Refresh persisted rule sources while retaining Session and CLI grants. */
  readonly reload?: () => EffectRuntime.Effect<void>
  readonly taskAuthorization?: (input: {
    sessionID: SessionV2.ID
    parentAgent: AgentV2.ID
    childAgent: AgentV2.ID
    childSessionID?: SessionV2.ID
    contextMode?: "fresh" | "fork"
  }) => EffectRuntime.Effect<TaskAuthorization, Error | SessionV2.NotFoundError>
  readonly ask: (input: AssertInput) => EffectRuntime.Effect<AskResult, SessionV2.NotFoundError>
  readonly assert: (input: AssertInput) => EffectRuntime.Effect<void, Error | SessionV2.NotFoundError>
  readonly reply: (input: ReplyInput) => EffectRuntime.Effect<void, NotFoundError>
  readonly registerToolCall?: (input: {
    sessionID: SessionV2.ID
    callID: string
    name: string
    input: Record<string, unknown>
  }) => EffectRuntime.Effect<void>
  readonly setToolHookDecision?: (input: {
    sessionID: SessionV2.ID
    callID: string
    behavior: "allow" | "ask"
    reason?: string
  }) => EffectRuntime.Effect<void>
  readonly setToolPermissionRequestHook?: (input: {
    sessionID: SessionV2.ID
    callID: string
    availableTools?: ReadonlyArray<string>
    run: (request: Request, context?: { explicitAsk: boolean }) => EffectRuntime.Effect<ToolPermissionRequestDecision | undefined>
  }) => EffectRuntime.Effect<void>
  readonly clearToolCall?: (sessionID: SessionV2.ID, callID: string) => EffectRuntime.Effect<void>
  readonly get: (id: ID) => EffectRuntime.Effect<Request | undefined>
  readonly forSession: (sessionID: SessionV2.ID) => EffectRuntime.Effect<ReadonlyArray<Request>>
  readonly list: () => EffectRuntime.Effect<ReadonlyArray<Request>>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/Permission") {}

interface Pending {
  readonly request: Request
  readonly agent?: AgentV2.ID
  readonly denyAliases?: readonly string[]
  readonly forcePrompt?: boolean
  readonly deferred: Deferred.Deferred<void, DeclinedError | CorrectedError | BlockedError>
  state: "publishing" | "waiting" | "auto-released"
}

const layer = Layer.effect(
  Service,
  EffectRuntime.gen(function* () {
    const events = yield* EventV2.Service
    const location = yield* Location.Service
    const agents = yield* AgentV2.Service
    const database = yield* Database.Service
    const mutation = yield* LocationMutation.Service
    const sessions = yield* SessionStore.Service
    const saved = yield* PermissionSaved.Service
    const config = yield* Config.Service
    const pending = new Map<ID, Pending>()
    const toolCalls = new Map<string, { name: string; input: Record<string, unknown> }>()
    const toolHookDecisions = new Map<string, { behavior: "allow" | "ask"; reason?: string }>()
    const toolPermissionRequestHooks = new Map<
      string,
      {
        readonly availableTools: ReadonlyArray<string>
        readonly run: (request: Request, context?: { explicitAsk: boolean }) => EffectRuntime.Effect<ToolPermissionRequestDecision | undefined>
      }
    >()
    const sessionPermissionSources = new Map<
      SessionV2.ID,
      Map<ClaudePermissionUpdate.Destination, ClaudePermissionUpdate.Settings>
    >()
    const sessionPermissionRules = new Map<SessionV2.ID, Permission.Ruleset>()
    const permissionUpdates = yield* Semaphore.make(1)
    const workflowGrants = new Map<string, Permission.Rule[]>()
    const promptToolGrants = new Set<string>()
    const classifierGrants = new Map<string, Permission.Ruleset>()
    const sessionPlanPermissions = new Map<SessionV2.ID, Permission.Ruleset>()

    function toolCallKey(sessionID: SessionV2.ID, callID: string) {
      return `${sessionID}\u0000${callID}`
    }

    yield* EffectRuntime.addFinalizer(() =>
      EffectRuntime.forEach(pending.values(), (item) => Deferred.fail(item.deferred, new DeclinedError()), {
        discard: true,
      }).pipe(
        EffectRuntime.ensuring(
          EffectRuntime.sync(() => {
            pending.clear()
          }),
        ),
      ),
    )

    const savedRules = EffectRuntime.fnUntraced(function* () {
      return (yield* saved.list({ projectID: location.project.id })).map(
        (item): Permission.Rule => ({ action: item.action, resource: item.resource, effect: "allow" }),
      )
    })

    const planPermissions = EffectRuntime.fnUntraced(function* (sessionID: SessionV2.ID) {
      const cached = sessionPlanPermissions.get(sessionID)
      if (cached) return cached
      const row = yield* database.db
        .select({ slug: SessionTable.slug, timeCreated: SessionTable.time_created })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(EffectRuntime.orDie)
      if (!row) {
        sessionPlanPermissions.set(sessionID, [])
        return []
      }
      const target = yield* mutation
        .resolve({ path: SessionPlan.getPlanFilePath(row), kind: "file" })
        .pipe(EffectRuntime.orDie)
      const rules: Permission.Ruleset = [
        ...(target.externalDirectory
          ? [
              {
                action: "external_directory" as const,
                resource: target.externalDirectory.resource,
                effect: "allow" as const,
              },
            ]
          : []),
        { action: "edit", resource: target.resource, effect: "allow" },
      ]
      sessionPlanPermissions.set(sessionID, rules)
      return rules
    })

    const configured = EffectRuntime.fn("PermissionV2.configured")(function* (
      sessionID: SessionV2.ID,
      agentID?: AgentV2.ID,
    ) {
      const session = yield* sessions.get(sessionID)
      if (!session) return yield* new SessionV2.NotFoundError({ sessionID })
      const agent = yield* agents.resolve(agentID ?? session.agent)
      if (!agent) return missingAgentPermissions
      const sessionRules = sessionPermissionRules.get(sessionID) ?? (yield* sessions.permissions(sessionID))
      const teamPlan = TeamPlan.active(sessionID, session.metadata)
      const ordinaryPlan = session.metadata?.staticWorkflow === undefined &&
        session.metadata?.dynamicWorkflow === undefined &&
        (session.agent === "plan" || session.metadata?.permissionMode === "plan")
      const planRules = agent.id === AgentV2.ID.make("plan") || ordinaryPlan || teamPlan ? yield* planPermissions(sessionID) : []
      if (teamPlan)
        return merge(
          agent.permissions,
          planRules,
          sessionRules.filter((rule) => rule.origin !== "mode"),
        )
      if (ordinaryPlan)
        return merge(
          agent.permissions,
          planRules,
          sessionRules,
          planRules.map((rule) => ({
            ...rule,
            effect: sessionRules.findLast((explicit) => explicit.origin !== "mode" &&
              Wildcard.match(rule.action, explicit.action) && Wildcard.match(rule.resource, explicit.resource))?.effect ?? rule.effect,
          })),
        )
      return merge(agent.permissions, planRules, sessionRules)
    })

    // Transaction-safe authorization reads: SessionStore and saved use the
    // current DB transaction; Agent and permission updates are in memory.
    const taskSnapshot = EffectRuntime.fn("PermissionV2.taskSnapshot")(function* (
      input: Parameters<NonNullable<Interface["taskAuthorization"]>>[0],
    ) {
      const parent = yield* sessions.get(input.sessionID)
      if (!parent) return yield* new SessionV2.NotFoundError({ sessionID: input.sessionID })
      const inherited = yield* sessions.permissions(input.sessionID)
      const child = input.childSessionID ? yield* sessions.get(input.childSessionID) : undefined
      if (input.childSessionID && (!child || child.parentID !== input.sessionID || child.agent !== input.childAgent))
        return yield* new BlockedError({ rules: missingAgentPermissions })
      const principal = EffectRuntime.fnUntraced(function* (
        sessionID: SessionV2.ID | undefined,
        agentID: AgentV2.ID,
        scope: string,
      ) {
        const session = sessionID ? yield* sessions.get(sessionID) : parent
        if (!session) return yield* new SessionV2.NotFoundError({ sessionID: sessionID ?? input.sessionID })
        const agent = yield* agents.get(agentID)
        if (!agent) return yield* new BlockedError({ rules: missingAgentPermissions })
        const virtual =
          sessionID === undefined
            ? AgentDefinition.permissionRules({
                parent:
                  typeof parent.metadata?.permissionMode === "string" ? parent.metadata.permissionMode : undefined,
                definition: agent,
                fork: input.contextMode === "fork",
                permissions: inherited,
              })
            : undefined
        const rules = sessionID ? yield* sessions.permissions(sessionID) : virtual!.permissions
        return {
          session: scope,
          agent: agentID,
          mode: (session.metadata?.staticWorkflow !== undefined || session.metadata?.dynamicWorkflow !== undefined) &&
            session.metadata?.permissionMode === "plan" ? ""
            : session.metadata?.staticWorkflow === undefined && session.metadata?.dynamicWorkflow === undefined &&
            (agentID === "plan" || (sessionID !== undefined && session.agent === "plan"))
            ? "plan"
            : virtual ? (virtual.mode ?? "")
              : typeof session.metadata?.permissionMode === "string" ? session.metadata.permissionMode : "",
          agentRules: agent.permissions,
          sessionRules: rules,
          effectiveSessionRules: sessionID ? sessionPermissionRules.get(sessionID) ?? rules : rules,
        } satisfies TaskPermission.Principal
      })
      const principals: TaskPermission.Principal[] = [
        yield* principal(input.sessionID, input.parentAgent, input.sessionID),
        yield* principal(input.childSessionID, input.childAgent, "child"),
      ]
      const visited = new Set<string>()
      const ancestors = [input.sessionID]
      while (ancestors.length) {
        const sessionID = ancestors.pop()!
        if (visited.has(sessionID)) return yield* new BlockedError({ rules: missingAgentPermissions })
        visited.add(sessionID)
        const task = yield* SessionAgentTask.latest(database.db, sessionID)
        if (!task) continue
        const snapshot = TaskPermission.decode(task.authorization).valueOrUndefined
        if (!snapshot || snapshot.parentSessionID !== task.source.parentSessionID || snapshot.childAgent !== task.agent)
          return yield* new BlockedError({ rules: missingAgentPermissions })
        principals.push(...snapshot.principals.map((item) => ({
          ...item, session: item.session === "child" ? sessionID : item.session,
        })))
        principals.push(yield* principal(task.source.parentSessionID, AgentV2.ID.make(snapshot.parentAgent), task.source.parentSessionID))
        ancestors.push(task.source.parentSessionID)
      }
      return {
        version: 1,
        parentSessionID: input.sessionID,
        parentAgent: input.parentAgent,
        childAgent: input.childAgent,
        principals: [...new Map(principals.map((item) => [JSON.stringify(item), item])).values()],
        saved: (yield* savedRules()).toSorted((a, b) => a.action.localeCompare(b.action) || a.resource.localeCompare(b.resource)),
      } satisfies TaskPermission.Snapshot
    })

    const taskAuthorization = EffectRuntime.fn("PermissionV2.taskAuthorization")(function* (
      input: Parameters<NonNullable<Interface["taskAuthorization"]>>[0],
    ) {
      const snapshot = JSON.stringify(yield* taskSnapshot(input))
      return {
        snapshot,
        current: () => taskSnapshot(input).pipe(
          EffectRuntime.map(JSON.stringify),
          // A vanished/changed source rejects the ledger comparison rather
          // than turning a permission rejection into an execution defect.
          EffectRuntime.catch(() => EffectRuntime.succeed("authorization-source-unavailable")),
        ),
      } satisfies TaskAuthorization
    })

    const loadPermissionSources = () =>
      EffectRuntime.forEach(["userSettings", "projectSettings", "localSettings"] as const, (source) =>
        (config.getPermissionSource
          ? config.getPermissionSource(source)
          : EffectRuntime.succeed<ClaudePermissionUpdate.Settings>({ permission: {} })
        ).pipe(EffectRuntime.map((settings) => [source, settings] as const)),
      )

    const permissionSources = EffectRuntime.fnUntraced(function* (sessionID: SessionV2.ID) {
      const existing = sessionPermissionSources.get(sessionID)
      if (existing) return existing
      const sources = new Map<ClaudePermissionUpdate.Destination, ClaudePermissionUpdate.Settings>(yield* loadPermissionSources())
      sources.set(
        "session",
        ClaudePermissionUpdate.rulesSettings(
          (yield* sessions.permissions(sessionID)).filter((rule) => rule.origin !== "mode").map((rule) => ({
            permission: rule.action,
            pattern: rule.resource,
            action: rule.effect,
          })),
        ),
      )
      sources.set("cliArg", { permission: {} })
      sessionPermissionSources.set(sessionID, sources)
      return sources
    })

    const cachePermissionRules = EffectRuntime.fnUntraced(function* (
      sessionID: SessionV2.ID,
      sources: Map<ClaudePermissionUpdate.Destination, ClaudePermissionUpdate.Settings>,
    ) {
      const order: ClaudePermissionUpdate.Destination[] = [
        "userSettings",
        "projectSettings",
        "localSettings",
        "cliArg",
        "session",
      ]
      const mode = order.map((source) => sources.get(source)?.permissionMode).findLast((value) => value !== undefined)
      const modeRules = (yield* sessions.permissions(sessionID)).filter((rule) => rule.origin === "mode")
      const permissions = merge(modeRules, [
        ...ClaudePermissionUpdate.modeRules(mode),
        ...order.flatMap((source) =>
          ClaudePermissionUpdate.settingsRules({ permission: sources.get(source)?.permission ?? {} }, []),
        ),
      ].map((rule): Permission.Rule => ({ action: rule.permission, resource: rule.pattern, effect: rule.action })))
      sessionPermissionRules.set(sessionID, permissions)
      return modeRules
    })

    const reload = EffectRuntime.fn("PermissionV2.reload")(function* () {
      if (!sessionPermissionSources.size) return
      const loaded = yield* loadPermissionSources()
      yield* EffectRuntime.forEach(sessionPermissionSources, ([sessionID, sources]) =>
        EffectRuntime.gen(function* () {
          const next = new Map(sources)
          loaded.forEach(([source, settings]) => next.set(source, settings))
          yield* cachePermissionRules(sessionID, next)
          sessionPermissionSources.set(sessionID, next)
        }),
        { discard: true },
      )
    }, permissionUpdates.withPermit)

    const applyPermissionUpdates = EffectRuntime.fn("PermissionV2.applyPermissionUpdates")(function* (
      sessionID: SessionV2.ID,
      updates: ReadonlyArray<ClaudePermissionUpdate.Update>,
      availableTools: ReadonlyArray<string>,
    ) {
      if (!updates.length) return
      const sources = yield* permissionSources(sessionID)
      yield* EffectRuntime.forEach(
        updates,
        EffectRuntime.fnUntraced(function* (update) {
          const settings = ClaudePermissionUpdate.apply(
            sources.get(update.destination) ?? { permission: {} },
            update,
            availableTools,
          )
          sources.set(update.destination, settings)
          if (
            update.destination !== "userSettings" &&
            update.destination !== "projectSettings" &&
            update.destination !== "localSettings"
          )
            return
          yield* config.updatePermissionSource?.({ source: update.destination, settings }) ?? EffectRuntime.void
        }),
        { discard: true },
      )
      const modeRules = yield* cachePermissionRules(sessionID, sources)
      if (!updates.some((update) => update.destination === "session" && update.type !== "setMode")) return
      const sessionPermissions = merge(modeRules, ClaudePermissionUpdate.settingsRules(
        { permission: sources.get("session")?.permission ?? {} },
        availableTools,
      ).map((rule): Permission.Rule => ({ action: rule.permission, resource: rule.pattern, effect: rule.action })))
      yield* sessions.setPermissions?.(sessionID, sessionPermissions) ?? EffectRuntime.void
    }, permissionUpdates.withPermit)

    function denied(input: AssertInput, rules: Permission.Ruleset) {
      return (
        input.resources.some((resource) => evaluate(input.action, resource, rules).effect === "deny") ||
        aliasDenied(input, rules)
      )
    }

    function aliasDenied(input: AssertInput, rules: Permission.Ruleset) {
      return (
        input.denyAliases?.some((action) =>
          input.resources.some((resource) => {
            const rule = evaluate(action, resource, rules)
            // A broad rule shared with the current identity is already evaluated there.
            return rule.effect === "deny" && !Wildcard.match(input.action, rule.action)
          }),
        ) ?? false
      )
    }

    function relevant(input: AssertInput, rules: Permission.Ruleset) {
      return rules.filter((rule) =>
        [input.action, ...(input.denyAliases ?? [])].some((action) => Wildcard.match(action, rule.action)),
      )
    }

    const deniedRules = EffectRuntime.fnUntraced(function* (input: AssertInput) {
      const result = yield* evaluateInput(input)
      if (result.effect === "deny") return result.rules
    })

    const autoDirectoryAccess = EffectRuntime.fnUntraced(function* (input: AssertInput) {
      if (input.action !== "external_directory" || input.metadata?.securityCheck === true) return false
      const session = yield* sessions.get(input.sessionID)
      const workflow = session?.metadata?.staticWorkflow ?? readDynamicWorkflowSessionPermission(session?.metadata)
      // Workflow children use the host's live mode, not a stale launch snapshot.
      const owner =
        workflow && typeof workflow === "object" && "hostSessionID" in workflow && typeof workflow.hostSessionID === "string"
          ? yield* sessions.get(SessionV2.ID.make(workflow.hostSessionID))
          : session
      return owner?.metadata?.permissionMode === "auto"
    })

    const evaluateTask = EffectRuntime.fnUntraced(function* (input: AssertInput, task: SessionAgentTask.Task) {
      const initial = TaskPermission.decode(task.authorization).valueOrUndefined
      if (
        task.state !== "running" || !initial || !task.parentAgent ||
        initial.parentSessionID !== task.source.parentSessionID || initial.parentAgent !== task.parentAgent ||
        initial.childAgent !== task.agent || (input.agent !== undefined && input.agent !== task.agent)
      ) return { effect: "deny" as const, rules: missingAgentPermissions }
      const authority = yield* EffectRuntime.serviceOption(TaskAuthority)
      const current = yield* (
        Option.isSome(authority)
          ? authority.value
              .snapshot()
              .pipe(EffectRuntime.map((snapshot) => TaskPermission.decode(snapshot).valueOrUndefined))
          : taskSnapshot({
        sessionID: task.source.parentSessionID,
        parentAgent: AgentV2.ID.make(task.parentAgent),
        childAgent: AgentV2.ID.make(task.agent),
        childSessionID: task.childID,
      })
      ).pipe(EffectRuntime.catch(() => EffectRuntime.succeed(undefined)))
      if (
        !current ||
        current.parentSessionID !== initial.parentSessionID ||
        current.parentAgent !== initial.parentAgent ||
        current.childAgent !== initial.childAgent
      )
        return { effect: "deny" as const, rules: missingAgentPermissions }
      const principals = yield* EffectRuntime.forEach([...initial.principals, ...current.principals],
        EffectRuntime.fnUntraced(function* (principal) {
          return {
            principal,
            plan: principal.agent === "plan" || principal.mode === "plan"
              ? yield* planPermissions(SessionV2.ID.make(principal.session === "child" ? task.childID : principal.session))
              : [],
          }
        }),
      )
      const rules = principals.flatMap((item) => [
        ...item.principal.agentRules, ...item.plan, ...item.principal.sessionRules, ...item.principal.effectiveSessionRules,
      ])
      const decisions = input.resources.map((resource) => ({
        resource,
        checks: principals.map((item) => TaskPermission.evaluate({ action: input.action, resource, ...item })),
      }))
      if (decisions.some((item) => item.checks.some((check) => check.effect === "deny")) || principals.some((item) =>
        [merge(item.principal.agentRules, item.plan), item.principal.sessionRules, item.principal.effectiveSessionRules]
          .some((rules) => aliasDenied(input, rules)),
      )) return { effect: "deny" as const, rules }
      const key = input.source?.type === "tool" ? toolCallKey(input.sessionID, input.source.callID) : undefined
      if (key && promptToolGrants.has(key)) return { effect: "allow" as const, rules }
      if (input.metadata?.securityCheck === true || (key && toolHookDecisions.get(key)?.behavior === "ask"))
        return { effect: "ask" as const, rules }
      if (yield* autoDirectoryAccess(input)) return { effect: "allow" as const, rules }
      const asks = decisions.filter((item) => item.checks.some((check) => check.effect === "ask") &&
        evaluate(input.action, item.resource, current.saved).effect !== "allow")
      if (!asks.length) return { effect: "allow" as const, rules }
      const explicitAsk = asks.some((item) => item.checks.some((check) => check.explicitAsk))
      const classified = key ? classifierGrants.get(key) ?? [] : []
      if (!explicitAsk && asks.every((item) => classified.some((rule) => rule.action === input.action && rule.resource === item.resource)))
        return { effect: "allow" as const, rules }
      return { effect: "ask" as const, rules, explicitAsk }
    })

    const evaluateInput = EffectRuntime.fnUntraced(function* (input: AssertInput) {
      const session = yield* sessions.get(input.sessionID)
      const ordinaryPlan = session?.metadata?.staticWorkflow === undefined &&
        session?.metadata?.dynamicWorkflow === undefined &&
        (session?.agent === "plan" || session?.metadata?.permissionMode === "plan")
      // A tool already in flight can carry the previous agent after EnterPlanMode.
      // Enforce the live Session state before hook grants or saved approvals.
      if (ordinaryPlan && ["edit", "bash"].includes(input.action)) {
        const allowed = yield* planPermissions(input.sessionID)
        if (input.resources.some((resource) => !allowed.some((rule) =>
          rule.action === input.action && Wildcard.match(resource, rule.resource),
        ))) return {
          effect: "deny" as const,
          rules: [{ action: input.action, resource: "*", effect: "deny" as const, origin: "mode" as const }],
        }
      }
      const task = yield* SessionAgentTask.latest(database.db, input.sessionID)
      if (task) return yield* evaluateTask(input, task)
      if (TeamPlan.active(input.sessionID, session?.metadata) && ["edit", "bash"].includes(input.action)) {
        const allowed = yield* planPermissions(input.sessionID)
        if (
          input.resources.some(
            (resource) =>
              !allowed.some((rule) => rule.action === input.action && Wildcard.match(resource, rule.resource)),
          )
        )
          return {
            effect: "deny" as const,
            rules: [{ action: input.action, resource: "*", effect: "deny" as const, origin: "mode" as const }],
          }
      }
      const workflow = readDynamicWorkflowSessionPermission(session?.metadata)
      const workflowScope = workflow?.hostSessionID ?? dynamicWorkflowApprovalScope(input.metadata ?? {})
      const grants = workflowScope ? workflowGrants.get(workflowScope) ?? [] : []
      if (workflow && session) {
        const agent = yield* agents.resolve(input.agent ?? session.agent)
        const inherited = sessionPermissionRules.get(input.sessionID) ?? (yield* sessions.permissions(input.sessionID))
        const rules = merge(agent?.permissions ?? missingAgentPermissions, inherited)
        const toLegacy = (rules: Permission.Ruleset) => rules.map((rule) => ({
          permission: rule.action, pattern: rule.resource, action: rule.effect,
        }))
        const call = input.source?.type === "tool" ? toolCalls.get(toolCallKey(input.sessionID, input.source.callID)) : undefined
        const effect = evaluateDynamicWorkflowToolPermission({
          permission: input.action,
          patterns: input.resources,
          agentPermission: toLegacy(agent?.permissions ?? missingAgentPermissions),
          inheritedPermission: toLegacy(inherited),
        })
        if (effect === "deny" || aliasDenied(input, rules) || !dynamicWorkflowToolAllowed(workflow, call?.name ?? input.action))
          return { effect: "deny" as const, rules }
        const owner = Schema.is(SessionV2.ID)(workflow.hostSessionID)
          ? yield* sessions.get(workflow.hostSessionID)
          : undefined
        // Auto authorizes interactive Workflow tool requests at the live host.
        // Capability restrictions and explicit denials above remain authoritative.
        if (workflow.interactive && owner?.metadata?.permissionMode === "auto")
          return { effect: "allow" as const, rules }
        if (input.metadata?.securityCheck === true) return { effect: workflow.interactive ? "ask" as const : "deny" as const, rules }
        if (yield* autoDirectoryAccess(input)) return { effect: "allow" as const, rules }
        if (input.resources.every((resource) => evaluate(input.action, resource, grants).effect === "allow"))
          return { effect: "allow" as const, rules }
        return { effect: effect === "ask" && !workflow.interactive ? "deny" as const : effect, rules }
      }
      const rules = yield* configured(input.sessionID, input.agent)
      const policy = rules.filter((rule) => rule.origin !== "mode")
      const automatic = session?.metadata?.permissionMode === "auto" && session.metadata.staticWorkflow === undefined
      // Interactive mode defaults never erase an ordinary session's explicit denial.
      // Static Workflow retains its existing programmatic permission ordering.
      const explicit = session?.metadata?.staticWorkflow === undefined ? input.resources.flatMap((resource) => {
        const rule = policy.findLast((rule) => Wildcard.match(input.action, rule.action) && Wildcard.match(resource, rule.resource))
        return rule ? [{ resource, effect: rule.effect, origin: rule.origin }] : []
      }) : []
      if (denied(input, rules) || explicit.some((rule) => rule.effect === "deny")) return { effect: "deny" as const, rules }
      if (yield* autoDirectoryAccess(input)) return { effect: "allow" as const, rules }
      if (input.source?.type === "tool" && promptToolGrants.has(toolCallKey(input.sessionID, input.source.callID)))
        return { effect: "allow" as const, rules: [] }
      const asks = automatic ? explicit.filter((rule) => rule.effect === "ask" && rule.origin !== "default") : []
      const remembered = asks.length ? workflowScope ? grants : yield* savedRules() : undefined
      // A remembered human approval can satisfy an explicit ask for its scope.
      // Classifier grants cannot; security checks must still be evaluated.
      if (asks.length && (input.metadata?.securityCheck === true || asks.some(
        (rule) => evaluate(input.action, rule.resource, remembered ?? []).effect !== "allow",
      ))) return { effect: "ask" as const, rules, explicitAsk: true }
      if (input.source?.type === "tool") {
        const grants = classifierGrants.get(toolCallKey(input.sessionID, input.source.callID)) ?? []
        if (input.resources.every((resource) => grants.some((rule) => rule.action === input.action && rule.resource === resource)))
          return { effect: "allow" as const, rules }
      }
      if (input.metadata?.securityCheck === true) return { effect: "ask" as const, rules }
      if (workflowScope && input.resources.every((resource) => evaluate(input.action, resource, grants).effect === "allow"))
        return { effect: "allow" as const, rules }
      const autoLaunch = input.action === "workflow.start" && automatic && !ordinaryPlan && !TeamPlan.active(input.sessionID, session?.metadata)
      if (!autoLaunch && input.action === "workflow.start" && input.metadata?.askOnMissingWorkflowRule === true &&
          session?.metadata?.permissionMode !== "bypassPermissions")
        return { effect: "ask" as const, rules }
      const hookDecision =
        input.source?.type === "tool"
          ? toolHookDecisions.get(toolCallKey(input.sessionID, input.source.callID))
          : undefined
      if (autoLaunch && hookDecision?.behavior !== "ask")
        return { effect: "allow" as const, rules, automaticWorkflowLaunch: true }
      if (hookDecision) {
        if (input.metadata?.securityCheck === true || hookDecision.behavior === "ask")
          return { effect: "ask" as const, rules }
        const effects = input.resources.flatMap((resource) => {
          const rule = rules.findLast(
            (rule) => Wildcard.match(input.action, rule.action) && Wildcard.match(resource, rule.resource),
          )
          return rule ? [rule.effect] : []
        })
        if (effects.includes("ask")) return { effect: "ask" as const, rules }
        return { effect: "allow" as const, rules }
      }
      const all = workflowScope ? rules : [...rules, ...(remembered ?? (yield* savedRules()))]
      // Claude's Bash security validators run before ordinary allow rules. A
      // security-marked request must still reach the user even when a broad
      // `bash * allow` rule exists; the user can approve the exact command once.
      if (input.metadata?.securityCheck === true) return { effect: "ask" as const, rules: all }
      const effects = input.resources.map((resource) => evaluate(input.action, resource, all).effect)
      const effect: Permission.Effect = effects.includes("deny") ? "deny" : effects.includes("ask") ? "ask" : "allow"
      return { effect, rules: all }
    })

    const workflowRequest = EffectRuntime.fnUntraced(function* (input: AssertInput) {
      const session = yield* sessions.get(input.sessionID)
      const workflow = readDynamicWorkflowSessionPermission(session?.metadata)
      return workflow ? { ...input, metadata: { ...input.metadata, ...dynamicWorkflowApprovalMetadata(workflow, input.action) } } : input
    })

    function request(input: AssertInput): Request {
      const hookDecision =
        input.source?.type === "tool"
          ? toolHookDecisions.get(toolCallKey(input.sessionID, input.source.callID))
          : undefined
      const call =
        input.source?.type === "tool" ? toolCalls.get(toolCallKey(input.sessionID, input.source.callID)) : undefined
      return {
        id: input.id ?? ID.create(),
        sessionID: input.sessionID,
        action: input.action,
        resources: input.resources,
        save: input.save,
        metadata: call
          ? {
              ...input.metadata,
              toolName: call.name,
              toolInput: call.input,
              ...(hookDecision?.reason === undefined ? {} : { hookPermissionDecisionReason: hookDecision.reason }),
            }
          : input.metadata,
        source: input.source,
      }
    }

    const releaseAutoCanvas = EffectRuntime.fnUntraced(function* (item: Pending) {
      if (item.state !== "waiting" || item.forcePrompt || item.request.action !== "workflow.start" ||
        item.request.metadata?.workflowKind !== "canvas" || pending.get(item.request.id) !== item) return
      const result = yield* evaluateInput({ ...item.request, agent: item.agent, denyAliases: item.denyAliases }).pipe(
        EffectRuntime.catchTag("Session.NotFoundError", () => EffectRuntime.succeed(undefined)),
      )
      if (!result || !("automaticWorkflowLaunch" in result) || pending.get(item.request.id) !== item) return
      item.state = "auto-released"
      pending.delete(item.request.id)
      yield* Deferred.succeed(item.deferred, undefined)
      yield* events.publish(Event.Replied, {
        sessionID: item.request.sessionID, requestID: item.request.id, reply: "once",
      }, { location })
    })

    const unsubscribe = yield* events.listen((event) => {
      if (!pending.size || event.type !== SessionV1.Event.Updated.type) return EffectRuntime.void
      const update = event.data as EventV2.Data<typeof SessionV1.Event.Updated>
      if (update.info.metadata?.permissionMode !== "auto") return EffectRuntime.void
      return EffectRuntime.forEach([...pending.values()].filter((item) => item.request.sessionID === update.sessionID),
        releaseAutoCanvas, { discard: true })
    })
    yield* EffectRuntime.addFinalizer(() => unsubscribe)

    const create = (request: Request, agent?: AgentV2.ID, denyAliases?: readonly string[], forcePrompt?: boolean) =>
      EffectRuntime.uninterruptible(
        EffectRuntime.gen(function* () {
          const deferred = yield* Deferred.make<void, DeclinedError | CorrectedError | BlockedError>()
          const item: Pending = { request, agent, denyAliases, forcePrompt, deferred, state: "publishing" }
          if (pending.has(request.id)) return yield* EffectRuntime.die(`Duplicate pending permission ID: ${request.id}`)
          pending.set(request.id, item)
          yield* events
            .publish(Event.Asked, request, { location })
            .pipe(EffectRuntime.onError(() => EffectRuntime.sync(() => {
              if (pending.get(request.id) === item) pending.delete(request.id)
            })))
          item.state = "waiting"
          // A mode change can commit between the first policy evaluation and publication of this card.
          yield* releaseAutoCanvas(item)
          return item
        }),
      )

    const ask = EffectRuntime.fn("PermissionV2.ask")(function* (original: AssertInput) {
      const input = yield* workflowRequest(original)
      const result = yield* evaluateInput(input)
      const value = request(input)
      if (input.forcePrompt && result.effect !== "deny") {
        yield* create(value, input.agent, input.denyAliases, true)
        return { id: value.id, effect: "ask" as const }
      }
      const hook =
        result.effect === "ask" && input.source?.type === "tool"
          ? toolPermissionRequestHooks.get(toolCallKey(input.sessionID, input.source.callID))
          : undefined
      const decision = hook ? yield* hook.run(value, { explicitAsk: "explicitAsk" in result && result.explicitAsk === true }) : undefined
      if (decision?.behavior === "allow" && decision.updatedPermissions)
        yield* applyPermissionUpdates(input.sessionID, decision.updatedPermissions, hook?.availableTools ?? [])
      if (decision?.behavior === "allow" && (yield* deniedRules(input)))
        return { id: value.id, effect: "deny" as const }
      if (decision?.behavior === "allow") return { id: value.id, effect: "allow" as const }
      if (decision?.behavior === "deny") return { id: value.id, effect: "deny" as const }
      if (result.effect === "ask") {
        const item = yield* create(value, input.agent, input.denyAliases)
        if (item.state === "auto-released") return { id: value.id, effect: "allow" as const }
      }
      return { id: value.id, effect: result.effect }
    })

    const assert = EffectRuntime.fn("PermissionV2.assert")((original: AssertInput) =>
      EffectRuntime.uninterruptibleMask((restore) =>
        EffectRuntime.gen(function* () {
          const input = yield* workflowRequest(original)
          const result = yield* evaluateInput(input)
          if (result.effect === "deny") {
            return yield* new BlockedError({
              rules: relevant(input, result.rules),
            })
          }
          if (result.effect === "allow" && !input.forcePrompt) return
          const value = request(input)
          const hook =
            !input.forcePrompt && input.source?.type === "tool"
              ? toolPermissionRequestHooks.get(toolCallKey(input.sessionID, input.source.callID))
              : undefined
          const decision = hook ? yield* restore(hook.run(value, { explicitAsk: "explicitAsk" in result && result.explicitAsk === true })) : undefined
          if (decision?.behavior === "allow") {
            if (decision.updatedPermissions)
              yield* applyPermissionUpdates(input.sessionID, decision.updatedPermissions, hook?.availableTools ?? [])
            const denied = yield* deniedRules(input)
            if (denied) return yield* new BlockedError({ rules: relevant(input, denied) })
            if (input.source?.type === "tool") {
              const key = toolCallKey(input.sessionID, input.source.callID)
              if (decision.source === "classifier") classifierGrants.set(key, [
                ...(classifierGrants.get(key) ?? []),
                ...input.resources.map((resource) => ({ action: input.action, resource, effect: "allow" as const })),
              ])
              if (decision.source !== "classifier") promptToolGrants.add(key)
            }
            if (!decision.updatedInput || input.source?.type !== "tool") return
            return yield* EffectRuntime.die(
              new UpdatedInputError({
                sessionID: input.sessionID,
                callID: input.source.callID,
                input: { ...decision.updatedInput },
              }),
            )
          }
          if (decision?.behavior === "deny") {
            if (decision.interrupt) return yield* EffectRuntime.interrupt
            return yield* decision.message ? new CorrectedError({ feedback: decision.message, ...(decision.source ? { source: decision.source } : {}) }) : new DeclinedError()
          }
          const item = yield* create(value, input.agent, input.denyAliases, input.forcePrompt)
          return yield* restore(Deferred.await(item.deferred)).pipe(
            EffectRuntime.onInterrupt(() => EffectRuntime.gen(function* () {
              if (pending.get(item.request.id) !== item) return
              pending.delete(item.request.id)
              // Withdrawal only closes this prompt; reply() would reject sibling requests too.
              yield* events.publish(
                Event.Replied,
                { sessionID: item.request.sessionID, requestID: item.request.id, reply: "reject" },
                { location },
              )
            })),
            EffectRuntime.ensuring(
              EffectRuntime.sync(() => {
                if (pending.get(item.request.id) === item) pending.delete(item.request.id)
              }),
            ),
          )
        }),
      ),
    )

    const reply = EffectRuntime.fn("PermissionV2.reply")((input: ReplyInput) =>
      EffectRuntime.uninterruptible(
        EffectRuntime.gen(function* () {
          const existing = pending.get(input.requestID)
          if (!existing) return yield* new NotFoundError({ requestID: input.requestID })
          yield* events.publish(
            Event.Replied,
            {
              sessionID: existing.request.sessionID,
              requestID: existing.request.id,
              reply: input.reply,
            },
            { location },
          )
          // The request can be withdrawn or replaced while listeners are running.
          if (pending.get(input.requestID) !== existing) return yield* new NotFoundError({ requestID: input.requestID })

          if (input.reply === "reject") {
            yield* Deferred.fail(
              existing.deferred,
              input.message ? new CorrectedError({ feedback: input.message }) : new DeclinedError(),
            )
            if (pending.get(input.requestID) === existing) pending.delete(input.requestID)
            for (const [id, item] of pending) {
              if (item.request.sessionID !== existing.request.sessionID) continue
              yield* events.publish(
                Event.Replied,
                {
                  sessionID: item.request.sessionID,
                  requestID: item.request.id,
                  reply: "reject",
                },
                { location },
              )
              if (pending.get(id) !== item) continue
              yield* Deferred.fail(item.deferred, new DeclinedError())
              if (pending.get(id) === item) pending.delete(id)
            }
            return
          }

          const currentRules = yield* deniedRules({
            ...existing.request,
            agent: existing.agent,
            denyAliases: existing.denyAliases,
          }).pipe(EffectRuntime.catchTag("Session.NotFoundError", () => EffectRuntime.succeed(missingAgentPermissions)))
          if (pending.get(input.requestID) !== existing) return yield* new NotFoundError({ requestID: input.requestID })
          if (currentRules) {
            yield* Deferred.fail(existing.deferred, new BlockedError({ rules: currentRules }))
            if (pending.get(input.requestID) === existing) pending.delete(input.requestID)
            return
          }
          if (input.reply === "always" && existing.request.save?.length) {
            const scope = dynamicWorkflowApprovalScope(existing.request.metadata ?? {})
            if (scope) {
              workflowGrants.set(scope, [...(workflowGrants.get(scope) ?? []), ...existing.request.save.map((resource) => ({
                action: existing.request.action, resource, effect: "allow" as const,
              }))])
            }
            if (!scope) {
              yield* saved.add({
                projectID: location.project.id,
                action: existing.request.action,
                resources: existing.request.save,
              })
            }
          }
          if (pending.get(input.requestID) !== existing) return yield* new NotFoundError({ requestID: input.requestID })
          if (input.updatedInput && existing.request.source?.type === "tool") {
            const key = toolCallKey(existing.request.sessionID, existing.request.source.callID)
            promptToolGrants.add(key)
            yield* Deferred.failCause(
              existing.deferred,
              Cause.die(
                new UpdatedInputError({
                  sessionID: existing.request.sessionID,
                  callID: existing.request.source.callID,
                  input: input.updatedInput,
                }),
              ),
            )
            if (pending.get(input.requestID) === existing) pending.delete(input.requestID)
            return
          }
          yield* Deferred.succeed(existing.deferred, undefined)
          if (pending.get(input.requestID) === existing) pending.delete(input.requestID)
          if (input.reply !== "always" || !existing.request.save?.length) return

          for (const [id, item] of pending) {
            if (item.forcePrompt) continue
            const input = { ...item.request, agent: item.agent, denyAliases: item.denyAliases }
            const result = yield* evaluateInput(input).pipe(
              EffectRuntime.catchTag("Session.NotFoundError", () => EffectRuntime.succeed(undefined)),
            )
            if (result?.effect !== "allow" || pending.get(id) !== item) continue
            yield* events.publish(
              Event.Replied,
              {
                sessionID: item.request.sessionID,
                requestID: item.request.id,
                reply: "always",
              },
              { location },
            )
            if (pending.get(id) !== item) continue
            yield* Deferred.succeed(item.deferred, undefined)
            if (pending.get(id) === item) pending.delete(id)
          }
        }),
      ),
    )

    const list = EffectRuntime.fn("PermissionV2.list")(function* () {
      return Array.from(pending.values(), (item) => item.request)
    })

    const get = EffectRuntime.fn("PermissionV2.get")(function* (id: ID) {
      return pending.get(id)?.request
    })

    const forSession = EffectRuntime.fn("PermissionV2.forSession")(function* (sessionID: SessionV2.ID) {
      return Array.from(pending.values(), (item) => item.request).filter((request) => request.sessionID === sessionID)
    })

    const registerToolCall = EffectRuntime.fn("PermissionV2.registerToolCall")(function* (input: {
      sessionID: SessionV2.ID
      callID: string
      name: string
      input: Record<string, unknown>
    }) {
      toolCalls.set(toolCallKey(input.sessionID, input.callID), { name: input.name, input: input.input })
    })

    const setToolHookDecision = EffectRuntime.fn("PermissionV2.setToolHookDecision")(function* (input: {
      sessionID: SessionV2.ID
      callID: string
      behavior: "allow" | "ask"
      reason?: string
    }) {
      toolHookDecisions.set(toolCallKey(input.sessionID, input.callID), {
        behavior: input.behavior,
        reason: input.reason,
      })
    })

    const setToolPermissionRequestHook = EffectRuntime.fn("PermissionV2.setToolPermissionRequestHook")(
      function* (input: {
        sessionID: SessionV2.ID
        callID: string
        availableTools?: ReadonlyArray<string>
        run: (request: Request, context?: { explicitAsk: boolean }) => EffectRuntime.Effect<ToolPermissionRequestDecision | undefined>
      }) {
        toolPermissionRequestHooks.set(toolCallKey(input.sessionID, input.callID), {
          availableTools: input.availableTools ?? [],
          run: input.run,
        })
      },
    )

    const clearToolCall = EffectRuntime.fn("PermissionV2.clearToolCall")(function* (
      sessionID: SessionV2.ID,
      callID: string,
    ) {
      const key = toolCallKey(sessionID, callID)
      toolCalls.delete(key)
      toolHookDecisions.delete(key)
      toolPermissionRequestHooks.delete(key)
      promptToolGrants.delete(key)
      classifierGrants.delete(key)
    })

    return Service.of({
      reload,
      taskAuthorization,
      ask,
      assert,
      reply,
      get,
      forSession,
      list,
      registerToolCall,
      setToolHookDecision,
      setToolPermissionRequestHook,
      clearToolCall,
    })
  }),
)

export const locationLayer = layer.pipe(Layer.provideMerge(AgentV2.locationLayer))

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    EventV2.node,
    Location.node,
    LocationMutation.node,
    AgentV2.node,
    SessionStore.node,
    PermissionSaved.node,
    Config.node,
    Database.node,
  ],
})
