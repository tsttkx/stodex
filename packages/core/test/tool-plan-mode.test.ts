import { expect } from "bun:test"
import { DateTime, Deferred, Effect, Fiber } from "effect"
import { eq } from "drizzle-orm"
import fs from "node:fs/promises"
import path from "node:path"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { AgentV2 } from "../src/agent"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { Location } from "../src/location"
import { PermissionV2 } from "../src/permission"
import { Project } from "../src/project"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionEvent } from "../src/session/event"
import { updateMetadata } from "../src/session/info"
import { SessionMessage } from "../src/session/message"
import { SessionProjector } from "../src/session/projector"
import { SessionSchema } from "../src/session/schema"
import { SessionTable } from "../src/session/sql"
import { SessionStore } from "../src/session/store"
import { SessionPlan } from "../src/session/plan"
import { BashTool } from "../src/tool/bash"
import { WriteTool } from "../src/tool/write"
import { PlanEnterTool } from "../src/tool/plan-enter"
import { PlanExitTool } from "../src/tool/plan-exit"
import { ToolRegistry } from "../src/tool/registry"
import { tempLocationLayer } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { executeTool } from "./lib/tool"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([
  Database.node, EventV2.node, SessionProjector.node, SessionStore.node, Location.node,
  PermissionV2.node, AgentV2.node, ToolRegistry.node, ToolRegistry.toolsNode,
  PlanEnterTool.node, PlanExitTool.node, BashTool.node, WriteTool.node,
]), [[Location.node, tempLocationLayer]]))

function setup(metadata: Record<string, unknown> = { interactive: true, permissionMode: "plan" }) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const agents = yield* AgentV2.Service
    const sessions = yield* SessionStore.Service
    const permissions = yield* PermissionV2.Service
    const registry = yield* ToolRegistry.Service
    const id = SessionSchema.ID.create()
    const messageID = SessionMessage.ID.create()
    yield* database.db.insert(ProjectTable).values({
      id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [],
    }).onConflictDoNothing().run()
    yield* database.db.insert(SessionTable).values({
      id, project_id: Project.ID.global, slug: `plan-test-${id}`, directory: "/project", title: "Plan", version: "test",
      agent: "plan", metadata,
      permission: [
        { permission: "edit", pattern: "*", action: "deny", origin: "mode" },
        { permission: "edit", pattern: "protected.txt", action: "deny" },
      ],
    }).run()
    yield* agents.transform((draft) => draft.update(AgentV2.ID.make("plan"), (agent) => {
      agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
    }))
    yield* events.publish(SessionEvent.Step.Started, {
      sessionID: id, assistantMessageID: messageID, agent: "plan", timestamp: DateTime.makeUnsafe(0),
      model: { id: Model.ID.make("offline"), providerID: Provider.ID.make("test") },
    })
    const execute = (name: string, input: unknown = {}) => executeTool(registry, {
      sessionID: id, agent: AgentV2.ID.make("plan"), assistantMessageID: messageID,
      call: { type: "tool-call", id: name, name, input },
    })
    return { database, events, sessions, permissions, id, execute }
  })
}

for (const choice of ["default", "auto", "acceptEdits", "reject"] as const)
  it.effect(`ordinary ExitPlanMode requires approval and retains the chosen mode: ${choice}`, () => Effect.gen(function* () {
    const ctx = yield* setup()
    const requested = yield* Deferred.make<PermissionV2.Request>()
    const unsubscribe = yield* ctx.events.listen((event) => event.type === PermissionV2.Event.Asked.type
      ? Deferred.succeed(requested, event.data as PermissionV2.Request).pipe(Effect.asVoid) : Effect.void)
    yield* Effect.addFinalizer(() => unsubscribe)
    const fiber = yield* ctx.execute("ExitPlanMode").pipe(Effect.forkScoped)
    const request = yield* Deferred.await(requested).pipe(Effect.timeout("2 seconds"))
    expect(request.action).toBe("plan_exit")
    expect((yield* ctx.sessions.get(ctx.id))?.agent).toBe(AgentV2.ID.make("plan"))
    if (choice === "auto" || choice === "acceptEdits")
      yield* updateMetadata(ctx.database, ctx.events, ctx.id, (metadata) => ({ ...metadata, permissionMode: choice }))
    yield* ctx.permissions.reply({ requestID: request.id, reply: choice === "reject" ? "reject" : "once" })
    yield* Fiber.join(fiber).pipe(Effect.exit)
    expect((yield* ctx.sessions.get(ctx.id))?.agent).toBe(AgentV2.ID.make(choice === "reject" ? "plan" : "general"))
    expect((yield* ctx.sessions.get(ctx.id))?.metadata?.permissionMode).toBe(choice === "reject" ? "plan" : choice)
    expect(yield* ctx.sessions.permissions(ctx.id)).toContainEqual({ action: "edit", resource: "protected.txt", effect: "deny" })
    if (choice === "default") expect(yield* ctx.sessions.permissions(ctx.id)).not.toContainEqual({
      action: "edit", resource: "*", effect: "deny", origin: "mode",
    })
  }))

it.effect("EnterPlanMode publishes the ordinary interactive mode without removing explicit rules", () => Effect.gen(function* () {
  const ctx = yield* setup({ interactive: true, permissionMode: "auto" })
  yield* ctx.database.db.update(SessionTable).set({ agent: "general" }).where(eq(SessionTable.id, ctx.id)).run()
  yield* ctx.execute("EnterPlanMode")
  expect(yield* ctx.sessions.get(ctx.id)).toMatchObject({ agent: "plan", metadata: { interactive: true, permissionMode: "plan" } })
  expect(yield* ctx.sessions.permissions(ctx.id)).toContainEqual({ action: "edit", resource: "protected.txt", effect: "deny" })
  for (const action of ["workflow.start", "coordinator_execution", "coordinator_graph", "coordinator_tick", "coordinator_control", "coordinator_operations"])
    expect(yield* ctx.permissions.ask({ sessionID: ctx.id, action, resources: ["*"] })).toMatchObject({ effect: "deny" })
}))

it.effect("plan mode permits its real plan Write but rejects project Write and Bash mutation before execution", () => Effect.gen(function* () {
  const ctx = yield* setup()
  const row = yield* ctx.database.db.select({ slug: SessionTable.slug, timeCreated: SessionTable.time_created })
    .from(SessionTable).where(eq(SessionTable.id, ctx.id)).get()
  const plan = SessionPlan.getPlanFilePath(row!)
  yield* Effect.addFinalizer(() => Effect.promise(() => fs.rm(plan, { force: true })))
  yield* ctx.sessions.setPermissions!(ctx.id, [
    { action: "edit", resource: "*", effect: "deny", origin: "mode" },
    { action: "external_directory", resource: "*", effect: "deny", origin: "mode" },
  ])
  expect(yield* ctx.execute("write", { path: plan, content: "Implementation plan" })).toMatchObject({ type: "text" })
  expect(yield* Effect.promise(() => Bun.file(plan).text())).toBe("Implementation plan")
  const location = yield* Location.Service
  const target = path.join(location.directory, "blocked.txt")
  expect(yield* ctx.execute("write", { path: target, content: "no" })).toMatchObject({ type: "error" })
  expect(yield* ctx.execute("bash", { command: "echo changed > blocked.txt" })).toMatchObject({ type: "error" })
  expect(yield* Effect.promise(() => Bun.file(target).exists())).toBe(false)
}))

it.effect("ExitPlanMode keeps explicit denials ahead of forced approval", () => Effect.gen(function* () {
  const ctx = yield* setup()
  yield* ctx.sessions.setPermissions!(ctx.id, [{ action: "plan_exit", resource: "*", effect: "deny" }])
  expect(yield* ctx.execute("ExitPlanMode")).toMatchObject({ type: "error" })
  expect(yield* ctx.permissions.list()).toEqual([])
  expect((yield* ctx.sessions.get(ctx.id))?.agent).toBe(AgentV2.ID.make("plan"))
}))

for (const metadata of [
  { interactive: false, permissionMode: "plan" },
  { interactive: true, staticWorkflow: {}, permissionMode: "plan" },
  { interactive: true, dynamicWorkflow: {}, permissionMode: "plan" },
]) it.effect(`does not add interactive approval to programmatic planning: ${JSON.stringify(metadata)}`, () => Effect.gen(function* () {
  const ctx = yield* setup(metadata)
  yield* ctx.execute("ExitPlanMode").pipe(Effect.timeout("2 seconds"))
  expect(yield* ctx.permissions.list()).toEqual([])
  expect((yield* ctx.sessions.get(ctx.id))?.metadata).toEqual(metadata)
}))
