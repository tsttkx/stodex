import { describe, expect } from "bun:test"
import { Cause, DateTime, Deferred, Effect, Exit, Fiber } from "effect"
import { eq } from "drizzle-orm"
import { AgentV2 } from "../src/agent"
import { Database } from "../src/database/database"
import { Config } from "../src/config"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { Location } from "../src/location"
import { LocationMutation } from "../src/location-mutation"
import { PermissionV2 } from "../src/permission"
import { PermissionSaved } from "../src/permission/saved"
import { TaskPermission } from "../src/permission/task"
import { AgentPlugin } from "../src/plugin/agent"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionAgentTask } from "../src/session/agent-task"
import { SessionEvent } from "../src/session/event"
import { SessionMessage } from "../src/session/message"
import { SessionPlan } from "../src/session/plan"
import { SessionProjector } from "../src/session/projector"
import { SessionSchema } from "../src/session/schema"
import { SessionTable } from "../src/session/sql"
import { SessionStore } from "../src/session/store"
import { Prompt } from "../src/session/prompt"
import { Model } from "@stodex-ai/schema/model"
import { Provider } from "@stodex-ai/schema/provider"
import { Project } from "@stodex-ai/schema/project"
import { PermissionModeRules } from "@stodex-ai/schema/permission-mode"
import { tempLocationLayer } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { agentHost, host } from "./plugin/host"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([
  Database.node, Config.node, EventV2.node, SessionStore.node, SessionProjector.node,
  PermissionSaved.node, AgentV2.node, Location.node, LocationMutation.node, PermissionV2.node,
]), [[Location.node, tempLocationLayer]]))
const allow: PermissionV2.Ruleset = [{ action: "*", resource: "*", effect: "allow" }]
const parentAgent = AgentV2.ID.make("parent")
const childAgent = AgentV2.ID.make("general")
const model = { id: Model.ID.make("controlled"), providerID: Provider.ID.make("test") }

function setup(input: {
  parent?: PermissionV2.Ruleset
  child?: PermissionV2.Ruleset
  inherited?: PermissionV2.Ruleset
  mode?: string
  childAgent?: AgentV2.ID
} = {}) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const agents = yield* AgentV2.Service
    const events = yield* EventV2.Service
    const permission = yield* PermissionV2.Service
    const sessions = yield* SessionStore.Service
    const saved = yield* PermissionSaved.Service
    const location = yield* Location.Service
    const parentSessionID = SessionSchema.ID.create()
    yield* database.db.insert(ProjectTable).values({
      id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [],
    }).onConflictDoNothing().run()
    yield* database.db.insert(SessionTable).values({
      id: parentSessionID, project_id: Project.ID.global, slug: "parent", directory: "/project",
      title: "Parent", version: "test", agent: parentAgent,
      metadata: input.mode ? { permissionMode: input.mode } : {},
    }).run()
    yield* agents.transform((draft) => {
      draft.update(parentAgent, (agent) => { agent.permissions = [...input.parent ?? allow] })
      draft.update(input.childAgent ?? childAgent, (agent) => { agent.permissions = [...input.child ?? allow] })
    })
    yield* sessions.setPermissions!(parentSessionID, input.inherited ?? [])
    return { db: database.db, agents, events, permission, sessions, saved, location, parentSessionID, childAgent: input.childAgent ?? childAgent }
  })
}

function spawn(ctx: Effect.Success<ReturnType<typeof setup>>, parentID = ctx.parentSessionID, fromAgent = parentAgent) {
  return Effect.gen(function* () {
    const assistantMessageID = SessionMessage.ID.create()
    yield* ctx.events.publish(SessionEvent.Step.Started, {
      sessionID: parentID, assistantMessageID, agent: fromAgent, model, timestamp: DateTime.makeUnsafe(0),
    })
    const source = { parentSessionID: parentID, assistantMessageID, toolCallID: "task" }
    const guard = yield* ctx.permission.taskAuthorization!({ sessionID: parentID, parentAgent: fromAgent, childAgent: ctx.childAgent })
    const input = {
      source, prompt: Prompt.make({ text: "Inspect sources" }), delivery: "steer" as const,
      guard, agent: ctx.childAgent, parentAgent: fromAgent, name: "inspect", description: "Inspect sources", query: {},
    }
    const reservation = yield* SessionAgentTask.reserve(ctx.db, ctx.events, input)
    const parent = yield* ctx.sessions.get(parentID)
    yield* ctx.db.insert(SessionTable).values({
      id: reservation.task.childID, parent_id: parentID, project_id: Project.ID.global,
      slug: "child", directory: "/project", title: "Child", version: "test", agent: ctx.childAgent,
      metadata: { permissionMode: parent?.metadata?.permissionMode },
    }).run()
    yield* ctx.sessions.setPermissions!(reservation.task.childID, yield* ctx.sessions.permissions(parentID))
    const prepared = yield* ctx.permission.taskAuthorization!({
      sessionID: parentID, parentAgent: fromAgent, childAgent: ctx.childAgent, childSessionID: reservation.task.childID,
    })
    expect(prepared.snapshot).toBe(guard.snapshot)
    yield* SessionAgentTask.admit(ctx.db, ctx.events, { ...input, guard: prepared, taskID: reservation.task.taskID })
    return { ...ctx, task: reservation.task, input: { ...input, guard: prepared } }
  })
}

function assertion(sessionID: SessionSchema.ID, input: Partial<PermissionV2.AssertInput> = {}) {
  return { sessionID, action: "read", resources: ["src/file.ts"], ...input } satisfies PermissionV2.AssertInput
}

const reason = <A, E>(exit: Exit.Exit<A, E>) => Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "unexpected success"

describe("PermissionV2 ordinary Task boundary", () => {
  for (const explicit of [false, true]) it.effect(`auto child allows ${explicit ? "explicit" : "default"} external-directory asks without a prompt`, () => Effect.gen(function* () {
    const ctx = yield* setup({ mode: "auto", inherited: PermissionModeRules.autoRules })
    yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(ctx.agents) }))
    const general = yield* ctx.agents.get(childAgent)
    expect(general).toBeDefined()
    yield* ctx.agents.transform((draft) => draft.update(parentAgent, (agent) => {
      agent.permissions = [...general!.permissions, ...(explicit ? [{ action: "external_directory", resource: "*", effect: "ask" as const }] : [])]
    }))
    const child = yield* spawn(ctx)
    const input = assertion(child.task.childID, { action: "external_directory", resources: ["C:/outside/memory/*"],
      source: { type: "tool", messageID: "msg_external", callID: "external" },
    })
    const policies: boolean[] = []
    yield* ctx.permission.setToolPermissionRequestHook!({ sessionID: child.task.childID, callID: "external", run: (_, policy) =>
      Effect.sync(() => { policies.push(policy?.explicitAsk === true); return undefined }),
    })
    const request = yield* ctx.permission.ask(input)
    expect(request.effect).toBe("allow")
    expect(policies).toEqual([])
    expect(TaskPermission.decode(child.input.guard.snapshot).valueOrUndefined?.principals.flatMap((principal) => principal.agentRules))
      .toContainEqual({ action: "external_directory", resource: "*", effect: "ask", origin: "default" })
    expect(yield* ctx.permission.list()).toEqual([])
  }))

  for (const mode of ["default", "acceptEdits"] as const) it.effect(`keeps a ${mode} child's explicit denial above mode defaults`, () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup())
    yield* ctx.db.update(SessionTable).set({ metadata: { permissionMode: mode } })
      .where(eq(SessionTable.id, ctx.task.childID)).run()
    yield* ctx.sessions.setPermissions!(ctx.task.childID, [
      { action: "edit", resource: "private/*", effect: "deny" },
      { action: "edit", resource: "*", effect: mode === "acceptEdits" ? "allow" : "ask", origin: "mode" },
    ])
    expect(yield* ctx.permission.ask(assertion(ctx.task.childID, { action: "edit", resources: ["private/key.txt"] })))
      .toMatchObject({ effect: "deny" })
    expect(yield* ctx.permission.list()).toEqual([])
  }))

  it.effect("keeps a live ordinary parent's plan mode as a mutation ceiling for existing children", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup())
    yield* ctx.db.update(SessionTable).set({ metadata: { permissionMode: "plan" } })
      .where(eq(SessionTable.id, ctx.parentSessionID)).run()
    for (const action of ["edit", "bash"]) {
      expect(yield* ctx.permission.ask(assertion(ctx.task.childID, { action, resources: ["unsafe"] })))
        .toMatchObject({ effect: "deny" })
    }
  }))

  it.effect("keeps a planning parent's ceiling when a fresh child selects another mode", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup({ mode: "plan" }))
    yield* ctx.db.update(SessionTable).set({ metadata: { permissionMode: "acceptEdits" } })
      .where(eq(SessionTable.id, ctx.task.childID)).run()
    yield* ctx.sessions.setPermissions!(ctx.task.childID, allow)
    for (const action of ["edit", "bash"])
      expect(yield* ctx.permission.ask(assertion(ctx.task.childID, { action, resources: ["unsafe"] })))
        .toMatchObject({ effect: "deny" })
    expect(yield* ctx.permission.ask(assertion(ctx.task.childID))).toMatchObject({ effect: "allow" })
  }))

  it.effect("keeps generated workflow denials when a planning child also has explicit allow rules", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup({ mode: "plan", inherited: [
      { action: "workflow.start", resource: "*", effect: "allow" }, ...PermissionModeRules.planRules,
    ] }))
    expect(yield* ctx.permission.ask(assertion(ctx.task.childID, { action: "workflow.start", resources: ["*"] })))
      .toMatchObject({ effect: "deny" })
  }))

  it.effect("lets a child switched to metadata plan write only its own plan file", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup())
    yield* ctx.db.update(SessionTable).set({ metadata: { permissionMode: "plan" } })
      .where(eq(SessionTable.id, ctx.task.childID)).run()
    yield* ctx.sessions.setPermissions!(ctx.task.childID, PermissionModeRules.planRules)
    const row = yield* ctx.db.select({ slug: SessionTable.slug, timeCreated: SessionTable.time_created })
      .from(SessionTable).where(eq(SessionTable.id, ctx.task.childID)).get()
    const mutation = yield* LocationMutation.Service
    const plan = yield* mutation.resolve({ path: SessionPlan.getPlanFilePath(row!), kind: "file" })
    expect(yield* ctx.permission.ask(assertion(ctx.task.childID, { action: "edit", resources: [plan.resource] })))
      .toMatchObject({ effect: "allow" })
    expect(yield* ctx.permission.ask(assertion(ctx.task.childID, { action: "edit", resources: ["file.ts"] })))
      .toMatchObject({ effect: "deny" })
  }))

  it.effect("keeps the pre-fork and cloned authorization identical and reads live DB, agent, mode and saved rules", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup({ inherited: PermissionModeRules.autoRules, mode: "auto" }))
    const guard = ctx.input.guard
    expect(yield* guard.current()).toBe(guard.snapshot)
    expect(TaskPermission.decode(guard.snapshot).valueOrUndefined?.principals).toHaveLength(2)
    yield* ctx.saved.add({ projectID: ctx.location.project.id, action: "read", resources: ["saved/*"] })
    expect(yield* guard.current()).not.toBe(guard.snapshot)
    for (const item of yield* ctx.saved.list({ projectID: ctx.location.project.id })) yield* ctx.saved.remove(item.id)
    expect(yield* guard.current()).toBe(guard.snapshot)
    yield* ctx.sessions.setPermissions!(ctx.task.childID, [{ action: "read", resource: "*", effect: "deny" }])
    expect(yield* guard.current()).not.toBe(guard.snapshot)
    yield* ctx.sessions.setPermissions!(ctx.task.childID, PermissionModeRules.autoRules)
    yield* ctx.db.update(SessionTable).set({ metadata: { permissionMode: "default" } })
      .where(eq(SessionTable.id, ctx.parentSessionID)).run()
    expect(yield* guard.current()).not.toBe(guard.snapshot)
    yield* ctx.db.update(SessionTable).set({ metadata: { permissionMode: "auto" } })
      .where(eq(SessionTable.id, ctx.parentSessionID)).run()
    expect(yield* guard.current()).toBe(guard.snapshot)
    yield* ctx.agents.transform((draft) => draft.update(childAgent, (agent) => {
      agent.permissions = [{ action: "read", resource: "src/*", effect: "ask" }]
    }))
    expect(yield* guard.current()).not.toBe(guard.snapshot)
  }))

  for (const source of ["parent", "child", "inherited"] as const) {
    it.effect(`keeps ${source} deny dominant over other sources, saved approvals and tool hooks`, () => Effect.gen(function* () {
      const ctx = yield* spawn(yield* setup({ [source]: [
        ...allow, { action: "read", resource: "private/*", effect: "deny" },
      ] }))
      yield* ctx.saved.add({ projectID: ctx.location.project.id, action: "read", resources: ["*"] })
      yield* ctx.permission.setToolHookDecision!({ sessionID: ctx.task.childID, callID: "read", behavior: "allow" })
      const input = assertion(ctx.task.childID, { resources: ["private/secret", "src/file.ts"], source: {
        type: "tool", messageID: "msg_read", callID: "read",
      } })
      expect(yield* ctx.permission.ask(input)).toMatchObject({ effect: "deny" })
      expect(yield* ctx.permission.assert(input).pipe(Effect.flip)).toBeInstanceOf(PermissionV2.BlockedError)
      expect(yield* ctx.permission.ask(assertion(ctx.task.childID))).toMatchObject({ effect: "allow" })
      expect(yield* ctx.permission.ask(assertion(ctx.task.childID, { action: "glob", resources: ["private/*"] })))
        .toMatchObject({ effect: "allow" })
    }))
  }

  it.effect("retains startup restrictions after live rules relax, but a new settled logical Task gets a new boundary", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup({ parent: [{ action: "read", resource: "*", effect: "deny" }] }))
    yield* ctx.agents.transform((draft) => draft.update(parentAgent, (agent) => { agent.permissions = [...allow] }))
    expect(yield* ctx.permission.ask(assertion(ctx.task.childID))).toMatchObject({ effect: "deny" })
    const followup = { ...ctx.input, taskID: ctx.task.taskID, source: { ...ctx.input.source, toolCallID: "followup" } }
    expect(reason(yield* SessionAgentTask.admit(ctx.db, ctx.events, followup).pipe(Effect.exit)))
      .toContain("authorization-changed")
    yield* SessionAgentTask.claim(ctx.db, ctx.events, { taskID: ctx.task.taskID, outcome: { status: "cancelled", reason: "stop" } })
    yield* SessionAgentTask.settle(ctx.db, ctx.events, { taskID: ctx.task.taskID })
    const guard = yield* ctx.permission.taskAuthorization!({
      sessionID: ctx.parentSessionID, parentAgent, childAgent, childSessionID: ctx.task.childID,
    })
    const next = { ...ctx.input, source: followup.source, guard, childID: ctx.task.childID }
    const reserved = yield* SessionAgentTask.reserve(ctx.db, ctx.events, next)
    yield* SessionAgentTask.admit(ctx.db, ctx.events, { ...next, taskID: reserved.task.taskID })
    expect(yield* ctx.permission.ask(assertion(ctx.task.childID))).toMatchObject({ effect: "allow" })
  }))

  it.effect("reads live permission changes inside the ledger commit and rolls back admission", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup())
    yield* ctx.events.project(SessionEvent.PromptAdmitted, () => ctx.sessions.setPermissions!(ctx.parentSessionID, [
      { action: "read", resource: "*", effect: "deny" },
    ]))
    const input = { ...ctx.input, taskID: ctx.task.taskID, source: { ...ctx.input.source, toolCallID: "transaction" } }
    expect(reason(yield* SessionAgentTask.admit(ctx.db, ctx.events, input).pipe(Effect.exit)))
      .toContain("authorization-changed")
    expect(yield* SessionAgentTask.findSource(ctx.db, input.source)).toBeUndefined()
    expect(yield* ctx.sessions.permissions(ctx.parentSessionID)).toEqual([])
  }))

  it.effect("rejects a followup after approval when non-deny authorization changes while approval is pending", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup({ parent: [{ action: "read", resource: "*", effect: "ask" }] }))
    const asked = yield* Deferred.make<PermissionV2.Request>()
    yield* ctx.events.listen((event) => event.type === PermissionV2.Event.Asked.type
      ? Deferred.succeed(asked, event.data as PermissionV2.Request).pipe(Effect.asVoid) : Effect.void)
    const fiber = yield* ctx.permission.assert(assertion(ctx.task.childID)).pipe(Effect.forkScoped)
    const request = yield* Deferred.await(asked)
    yield* ctx.agents.transform((draft) => draft.update(parentAgent, (agent) => { agent.permissions = [...allow] }))
    yield* ctx.permission.reply({ requestID: request.id, reply: "once" })
    yield* Fiber.join(fiber)
    const input = { ...ctx.input, taskID: ctx.task.taskID, source: { ...ctx.input.source, toolCallID: "after-approval" } }
    expect(reason(yield* SessionAgentTask.admit(ctx.db, ctx.events, input).pipe(Effect.exit)))
      .toContain("authorization-changed")
    expect(yield* SessionAgentTask.findSource(ctx.db, input.source)).toBeUndefined()
  }))

  it.effect("rechecks a new parent deny before releasing approval or saving a grant", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup({ parent: [{ action: "read", resource: "*", effect: "ask" }] }))
    const asked = yield* Deferred.make<PermissionV2.Request>()
    yield* ctx.events.listen((event) => event.type === PermissionV2.Event.Asked.type
      ? Deferred.succeed(asked, event.data as PermissionV2.Request).pipe(Effect.asVoid) : Effect.void)
    const fiber = yield* ctx.permission.assert(assertion(ctx.task.childID, { save: ["src/*"] })).pipe(Effect.forkScoped)
    const request = yield* Deferred.await(asked)
    yield* ctx.sessions.setPermissions!(ctx.parentSessionID, [{ action: "read", resource: "*", effect: "deny" }])
    yield* ctx.permission.reply({ requestID: request.id, reply: "always" })
    expect(yield* Fiber.join(fiber).pipe(Effect.flip)).toBeInstanceOf(PermissionV2.BlockedError)
    expect(yield* ctx.saved.list()).toEqual([])
  }))

  it.effect("captures in-memory permission updates without relying on mode names or disk configuration reads", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup({ parent: [{ action: "read", resource: "*", effect: "ask" }] }))
    yield* ctx.permission.setToolPermissionRequestHook!({ sessionID: ctx.parentSessionID, callID: "mode", run: () =>
      Effect.succeed({ behavior: "allow", updatedPermissions: [{
        type: "setMode", destination: "session", mode: "bypassPermissions",
      }] }),
    })
    yield* ctx.permission.assert(assertion(ctx.parentSessionID, { source: { type: "tool", messageID: "msg_mode", callID: "mode" } }))
    expect(yield* ctx.sessions.permissions(ctx.parentSessionID)).toEqual([])
    expect(yield* ctx.input.guard.current()).not.toBe(ctx.input.guard.snapshot)
  }))

  it.effect("carries the parent Task startup ceiling through nested ordinary delegation", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup({ parent: [{ action: "read", resource: "*", effect: "deny" }] }))
    yield* ctx.agents.transform((draft) => draft.update(parentAgent, (agent) => { agent.permissions = [...allow] }))
    const nested = yield* spawn(ctx, ctx.task.childID, childAgent)
    expect(yield* nested.permission.ask(assertion(nested.task.childID))).toMatchObject({ effect: "deny" })
    yield* ctx.sessions.setPermissions!(ctx.parentSessionID, [{ action: "glob", resource: "*", effect: "deny" }])
    expect(yield* nested.permission.ask(assertion(nested.task.childID, { action: "glob" }))).toMatchObject({ effect: "deny" })
  }))

  it.effect("rejects foreign children, role switches and sealed Task tool attempts", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup())
    expect(yield* ctx.permission.taskAuthorization!({
      sessionID: ctx.parentSessionID, parentAgent, childAgent, childSessionID: ctx.parentSessionID,
    }).pipe(Effect.flip)).toBeInstanceOf(PermissionV2.BlockedError)
    expect(yield* ctx.permission.ask(assertion(ctx.task.childID, { agent: parentAgent }))).toMatchObject({ effect: "deny" })
    yield* SessionAgentTask.claim(ctx.db, ctx.events, { taskID: ctx.task.taskID, outcome: { status: "cancelled", reason: "stop" } })
    expect(yield* ctx.permission.ask(assertion(ctx.task.childID))).toMatchObject({ effect: "deny" })
  }))

  it.effect("retains parent alias denies after a permission hook grants a call", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup({ parent: [{ action: "bash", resource: "*", effect: "ask" }] }))
    const input = assertion(ctx.task.childID, { action: "bash", resources: ["echo ok"], denyAliases: ["Monitor"],
      source: { type: "tool", messageID: "msg_alias", callID: "alias" },
    })
    yield* ctx.permission.setToolPermissionRequestHook!({ sessionID: ctx.task.childID, callID: "alias", run: () =>
      Effect.succeed({ behavior: "allow" }),
    })
    yield* ctx.permission.assert(input)
    yield* ctx.agents.transform((draft) => draft.update(parentAgent, (agent) => {
      agent.permissions = [...allow, { action: "Monitor", resource: "*", effect: "deny" }]
    }))
    expect(yield* ctx.permission.assert(input).pipe(Effect.flip)).toBeInstanceOf(PermissionV2.BlockedError)
  }))

  it.effect("keeps auto mode explicit asks above classifier grants and preserves remembered human approval", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup({ mode: "auto", inherited: PermissionModeRules.autoRules }))
    const input = assertion(ctx.task.childID, { action: "bash", resources: ["echo ok"],
      source: { type: "tool", messageID: "msg_auto", callID: "auto" },
    })
    yield* ctx.permission.setToolPermissionRequestHook!({ sessionID: ctx.task.childID, callID: "auto", run: () =>
      Effect.succeed({ behavior: "allow", source: "classifier" }),
    })
    yield* ctx.permission.assert(input)
    const explicit: boolean[] = []
    yield* ctx.permission.setToolPermissionRequestHook!({ sessionID: ctx.task.childID, callID: "auto", run: (_, context) =>
      Effect.sync(() => { explicit.push(context?.explicitAsk === true); return undefined }),
    })
    yield* ctx.agents.transform((draft) => draft.update(parentAgent, (agent) => {
      agent.permissions = [...allow, { action: "bash", resource: "*", effect: "ask" }]
    }))
    const request = yield* ctx.permission.ask(input)
    expect(request.effect).toBe("ask")
    expect(explicit).toEqual([true])
    yield* ctx.permission.reply({ requestID: request.id, reply: "reject" })
    yield* ctx.saved.add({ projectID: ctx.location.project.id, action: "bash", resources: ["echo ok"] })
    expect(yield* ctx.permission.ask(input)).toMatchObject({ effect: "allow" })
    const security = yield* ctx.permission.ask({ ...input, metadata: { securityCheck: true } })
    expect(security.effect).toBe("ask")
    yield* ctx.permission.reply({ requestID: security.id, reply: "reject" })
  }))

  it.effect("resolves the plan child file exception during tool evaluation without changing its authorization snapshot", () => Effect.gen(function* () {
    const ctx = yield* spawn(yield* setup({ mode: "auto", inherited: PermissionModeRules.autoRules, childAgent: AgentV2.ID.make("plan"), child: [
      ...allow, { action: "edit", resource: "*", effect: "deny" },
    ] }))
    const row = yield* ctx.db.select({ slug: SessionTable.slug, timeCreated: SessionTable.time_created })
      .from(SessionTable).where(eq(SessionTable.id, ctx.task.childID)).get()
    const mutation = yield* LocationMutation.Service
    const plan = yield* mutation.resolve({ path: SessionPlan.getPlanFilePath(row!), kind: "file" })
    expect(yield* ctx.permission.ask(assertion(ctx.task.childID, { action: "edit", resources: [plan.resource] })))
      .toMatchObject({ effect: "allow" })
    expect(yield* ctx.input.guard.current()).toBe(ctx.input.guard.snapshot)
    expect(yield* ctx.permission.ask(assertion(ctx.task.childID, { action: "edit", resources: ["src/file.ts"] })))
      .toMatchObject({ effect: "deny" })
  }))
})
