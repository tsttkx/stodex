import { describe, expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import path from "node:path"
import { AgentV2 } from "@stodex-ai/core/agent"
import { Database } from "@stodex-ai/core/database/database"
import { Config } from "@stodex-ai/core/config"
import { ConfigAgentPlugin } from "@stodex-ai/core/config/plugin/agent"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { EventV2 } from "@stodex-ai/core/event"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Global } from "@stodex-ai/core/global"
import { Location } from "@stodex-ai/core/location"
import { LocationMutation } from "@stodex-ai/core/location-mutation"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { AutoMode } from "@stodex-ai/core/permission/auto-mode"
import { PermissionModeRules } from "@stodex-ai/schema/permission-mode"
import { LLMEvent, LLMResponse, Model } from "@stodex-ai/llm"
import { route } from "@stodex-ai/llm/protocols/openai-chat"
import { PermissionTable } from "@stodex-ai/core/permission/sql"
import { PermissionSaved } from "@stodex-ai/core/permission/saved"
import { Project } from "@stodex-ai/core/project"
import { ProjectTable } from "@stodex-ai/core/project/sql"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { SessionPlan } from "@stodex-ai/core/session/plan"
import { SessionTable } from "@stodex-ai/core/session/sql"
import { SessionStore } from "@stodex-ai/core/session/store"
import { Tool } from "@stodex-ai/core/tool/tool"
import { eq } from "drizzle-orm"
import { tempLocationLayer } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { agentHost, host } from "./plugin/host"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      FSUtil.node,
      Global.node,
      Config.node,
      EventV2.node,
      SessionStore.node,
      PermissionSaved.node,
      AgentV2.node,
      Location.node,
      LocationMutation.node,
      PermissionV2.node,
    ]),
    [[Location.node, tempLocationLayer]],
  ),
)

function setup(rules: PermissionV2.Ruleset = []) {
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id: SessionV2.ID.make("ses_test"),
        project_id: Project.ID.global,
        slug: "test",
        directory: "/project",
        title: "test",
        version: "test",
        agent: "test",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* setRules(rules)
  })
}

function setRules(rules: PermissionV2.Ruleset) {
  return Effect.gen(function* () {
    const agents = yield* AgentV2.Service
    yield* agents.transform((editor) =>
      editor.update(AgentV2.ID.make("test"), (agent) => {
        agent.permissions = [...rules]
      }),
    )
  })
}

function assertion(input: Partial<PermissionV2.AssertInput> = {}) {
  return {
    id: PermissionV2.ID.create("per_test"),
    sessionID: SessionV2.ID.make("ses_test"),
    action: "read",
    resources: ["src/index.ts"],
    ...input,
  } satisfies PermissionV2.AssertInput
}

function setupAuto(rules: PermissionV2.Ruleset) {
  return Effect.gen(function* () {
    yield* setup(rules)
    const database = yield* Database.Service
    const sessions = yield* SessionStore.Service
    const sessionID = SessionV2.ID.make("ses_test")
    yield* database.db.update(SessionTable).set({ metadata: { permissionMode: "auto" } })
      .where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
    yield* sessions.setPermissions!(sessionID, PermissionModeRules.autoRules)
  })
}

function waitForRequest(input: Partial<PermissionV2.AssertInput> = {}) {
  return Effect.gen(function* () {
    const service = yield* PermissionV2.Service
    const events = yield* EventV2.Service
    const asked = yield* Deferred.make<PermissionV2.Request>()
    const unsubscribe = yield* events.listen((event) =>
      event.type === PermissionV2.Event.Asked.type
        ? Deferred.succeed(asked, event.data as PermissionV2.Request).pipe(Effect.asVoid)
        : Effect.void,
    )
    yield* Effect.addFinalizer(() => unsubscribe)
    const fiber = yield* service.assert(assertion(input)).pipe(Effect.forkScoped)
    const request = yield* Deferred.await(asked)
    return { service, fiber, request }
  })
}

describe("PermissionV2", () => {
  it.effect("always approval does not release a separate request requiring a fresh prompt", () =>
    Effect.gen(function* () {
      yield* setup([{ action: "EnterWorktree", resource: "*", effect: "allow" }])
      const first = yield* waitForRequest({ save: ["src/*"] })
      const second = yield* waitForRequest({
        id: PermissionV2.ID.create(), action: "EnterWorktree", resources: ["/outside"], forcePrompt: true,
      })
      yield* first.service.reply({ requestID: first.request.id, reply: "always" })
      yield* Fiber.join(first.fiber)
      expect(yield* first.service.get(second.request.id)).toEqual(second.request)
      expect(second.fiber.pollUnsafe()).toBeUndefined()
      yield* first.service.reply({ requestID: second.request.id, reply: "once" })
      yield* Fiber.join(second.fiber)
    }),
  )

  it.effect("ask keeps fresh prompts above allow rules and permission hooks while retaining denial", () =>
    Effect.gen(function* () {
      yield* setup([{ action: "EnterWorktree", resource: "*", effect: "allow" }])
      const service = yield* PermissionV2.Service
      const input = assertion({ action: "EnterWorktree", forcePrompt: true,
        source: { type: "tool", messageID: "msg_fresh", callID: "fresh" } })
      const called = { count: 0 }
      yield* service.setToolPermissionRequestHook!({ sessionID: input.sessionID, callID: "fresh",
        run: () => Effect.sync(() => { called.count++; return { behavior: "allow" as const } }),
      })
      expect(yield* service.ask(input)).toMatchObject({ effect: "ask" })
      expect(called.count).toBe(0)
      yield* service.reply({ requestID: input.id, reply: "once" })
      yield* setRules([])
      const unknown = { ...input, id: PermissionV2.ID.create() }
      expect(yield* service.ask(unknown)).toMatchObject({ effect: "ask" })
      expect(called.count).toBe(0)
      yield* service.reply({ requestID: unknown.id, reply: "once" })
      yield* setRules([{ action: "EnterWorktree", resource: "*", effect: "deny" }])
      expect(yield* service.ask({ ...input, id: PermissionV2.ID.create() })).toMatchObject({ effect: "deny" })
      expect(yield* service.list()).toEqual([])
    }),
  )

  for (const mode of ["default", "acceptEdits"] as const) for (const source of ["agent", "session"] as const) {
    it.effect(`${mode} preserves explicit ${source} denial above generated mode rules`, () => Effect.gen(function* () {
      const deny = { action: "edit", resource: "private/*", effect: "deny" as const }
      yield* setup(source === "agent" ? [deny] : [{ action: "edit", resource: "*", effect: "allow" }])
      const database = yield* Database.Service
      const sessions = yield* SessionStore.Service
      const service = yield* PermissionV2.Service
      const input = assertion({ action: "edit", resources: ["private/key.txt"] })
      yield* database.db.update(SessionTable).set({ metadata: { permissionMode: mode } })
        .where(eq(SessionTable.id, input.sessionID)).run().pipe(Effect.orDie)
      yield* sessions.setPermissions!(input.sessionID, [
        ...(source === "session" ? [deny] : []),
        { action: "edit", resource: "*", effect: mode === "acceptEdits" ? "allow" : "ask", origin: "mode" },
      ])
      expect(yield* service.ask(input)).toMatchObject({ effect: "deny" })
      expect(yield* service.list()).toEqual([])
    }))
  }

  it.effect("interrupting an assertion withdraws only its request and never saves approval", () =>
    Effect.gen(function* () {
      yield* setup()
      const events = yield* EventV2.Service
      const replies: EventV2.Data<typeof PermissionV2.Event.Replied>[] = []
      const unsubscribe = yield* events.listen((event) => Effect.sync(() => {
        if (event.type === PermissionV2.Event.Replied.type)
          replies.push(Schema.decodeUnknownSync(PermissionV2.Event.Replied.data)(event.data))
      }))
      yield* Effect.addFinalizer(() => unsubscribe)
      const waiting = yield* waitForRequest({ save: ["src/*"] })
      const other = assertion({ id: PermissionV2.ID.create(), resources: ["src/other.ts"] })
      expect(yield* waiting.service.ask(other)).toMatchObject({ effect: "ask" })
      yield* Fiber.interrupt(waiting.fiber)
      const exit = yield* Fiber.await(waiting.fiber)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      expect((yield* waiting.service.list()).map((request) => request.id)).toEqual([other.id])
      expect(replies).toEqual([{
        sessionID: waiting.request.sessionID,
        requestID: waiting.request.id,
        reply: "reject",
      }])
      expect(yield* waiting.service.reply({ requestID: waiting.request.id, reply: "always" }).pipe(Effect.flip))
        .toBeInstanceOf(PermissionV2.NotFoundError)
      expect(yield* waiting.service.get(other.id)).toBeDefined()
      yield* waiting.service.reply({ requestID: other.id, reply: "once" })
      const replacement = yield* waitForRequest({ id: PermissionV2.ID.create() })
      yield* replacement.service.reply({ requestID: replacement.request.id, reply: "once" })
      yield* Fiber.join(replacement.fiber)
      yield* Fiber.interrupt(replacement.fiber)
      expect(replies).toHaveLength(3)
      expect(replies.at(-1)).toMatchObject({ requestID: replacement.request.id, reply: "once" })
      expect(yield* replacement.service.list()).toEqual([])
    }),
  )

  for (const action of ["bash", "workflow.start"] as const) {
    it.effect(`remembered ${action} approvals retain their scope when manual approval is required`, () => Effect.gen(function* () {
      yield* setupAuto([{ action: "*", resource: "*", effect: "ask" }])
      if (action === "workflow.start") {
        const database = yield* Database.Service
        yield* database.db.update(SessionTable).set({ metadata: { permissionMode: "default" } })
          .where(eq(SessionTable.id, SessionV2.ID.make("ses_test"))).run()
      }
      const service = yield* PermissionV2.Service
      const input = assertion({ action, resources: ["approved/first"], save: ["approved/*"],
        ...(action === "workflow.start" ? { metadata: {
          approvalScope: "dynamic-workflow-session", approvalSessionID: "ses_test",
        } } : {}),
      })
      const waiting = { ...input, id: PermissionV2.ID.create(), resources: ["approved/second"] }
      expect(yield* service.ask(input)).toMatchObject({ effect: "ask" })
      expect(yield* service.ask(waiting)).toMatchObject({ effect: "ask" })
      yield* service.reply({ requestID: input.id, reply: "always" })
      expect(yield* service.list()).toEqual([])
      expect(yield* service.ask({ ...waiting, id: PermissionV2.ID.create() })).toMatchObject({ effect: "allow" })
      yield* service.assert({ ...waiting, id: PermissionV2.ID.create() })

      const outside = { ...input, id: PermissionV2.ID.create(), resources: ["other/first"] }
      expect(yield* service.ask(outside)).toMatchObject({ effect: "ask" })
      yield* service.reply({ requestID: outside.id, reply: "reject" })
      const otherAction = { ...input, id: PermissionV2.ID.create(), action: "unapproved-tool" }
      expect(yield* service.ask(otherAction)).toMatchObject({ effect: "ask" })
      yield* service.reply({ requestID: otherAction.id, reply: "reject" })

      const security = { ...input, id: PermissionV2.ID.create(), metadata: { ...input.metadata, securityCheck: true } }
      expect(yield* service.ask(security)).toMatchObject({ effect: "ask" })
      yield* service.reply({ requestID: security.id, reply: "reject" })
      if (action === "workflow.start") {
        const otherHost = { ...input, id: PermissionV2.ID.create(), metadata: {
          ...input.metadata, approvalSessionID: "other-host",
        } }
        expect(yield* service.ask(otherHost)).toMatchObject({ effect: "ask" })
        yield* service.reply({ requestID: otherHost.id, reply: "reject" })
        const saved = yield* PermissionSaved.Service
        expect(yield* saved.list()).toEqual([])
      }
      yield* setRules([{ action, resource: "*", effect: "deny" }])
      expect(yield* service.ask({ ...input, id: PermissionV2.ID.create() })).toMatchObject({ effect: "deny" })
      expect(yield* service.assert(input).pipe(Effect.flip)).toBeInstanceOf(PermissionV2.BlockedError)
    }))
  }

  for (const kind of ["ordinary", "static", "dynamic"] as const) it.effect(`auto directory access follows the live ${kind} owner without prompting`, () => Effect.gen(function* () {
    yield* setupAuto([{ action: "*", resource: "*", effect: "ask" }])
    const service = yield* PermissionV2.Service
    const database = yield* Database.Service
    const sessionID = kind === "ordinary" ? SessionV2.ID.make("ses_test") : SessionV2.ID.make("ses_static_child")
    if (kind !== "ordinary") yield* database.db.insert(SessionTable).values({
      id: sessionID, parent_id: SessionV2.ID.make("ses_test"), project_id: Project.ID.global,
      slug: "static", directory: "/project", title: "Static", version: "test", agent: "test",
      metadata: kind === "static" ? { staticWorkflow: { hostSessionID: "ses_test", role: "worker" } }
        : { dynamicWorkflow: { workflowID: "wf", hostSessionID: "ses_test", interactive: true } },
    }).run()
    const input = assertion({ sessionID, action: "external_directory", resources: ["C:/outside/*", "D:/other/*", "/tmp/*"] })
    expect(yield* service.ask(input)).toMatchObject({ effect: "allow" })
    expect(yield* service.list()).toEqual([])
    const command = assertion({ sessionID, action: "bash", resources: ["unapproved command"] })
    expect(yield* service.ask(command)).toMatchObject({ effect: kind === "dynamic" ? "allow" : "ask" })
    if (kind !== "dynamic") yield* service.reply({ requestID: command.id, reply: "reject" })
    yield* setRules([{ action: "external_directory", resource: "*", effect: "deny" }])
    expect(yield* service.ask(input)).toMatchObject({ effect: "deny" })
    yield* setRules([{ action: "external_directory", resource: "*", effect: "ask" }])
    yield* database.db.update(SessionTable).set({ metadata: { permissionMode: "default" } })
      .where(eq(SessionTable.id, SessionV2.ID.make("ses_test"))).run()
    expect(yield* service.ask(input)).toMatchObject({ effect: "ask" })
    yield* service.reply({ requestID: input.id, reply: "reject" })
  }))

  it.effect("Auto launches workflows and authorizes child commands using the live host, retaining denials and capabilities", () => Effect.gen(function* () {
    yield* setupAuto([{ action: "*", resource: "*", effect: "ask" }])
    const service = yield* PermissionV2.Service
    const database = yield* Database.Service
    const hostID = SessionV2.ID.make("ses_test")
    const childID = SessionV2.ID.make("ses_auto_workflow_child")
    const workflow = { workflowID: "wf-auto", hostSessionID: hostID, interactive: true, allowedTools: ["bash"] }
    yield* database.db.insert(SessionTable).values({
      id: childID, parent_id: hostID, project_id: Project.ID.global, slug: "child",
      directory: "/project", title: "Child", version: "test", agent: "test",
      metadata: { dynamicWorkflow: workflow },
    }).run()
    expect(yield* service.ask(assertion({ action: "workflow.start" }))).toMatchObject({ effect: "allow" })
    const command = assertion({ sessionID: childID, action: "bash", resources: ["@'\nprint(1)\n'@ | python -"], metadata: { securityCheck: true } })
    yield* service.assert(command)
    expect(yield* service.list()).toEqual([])
    expect(yield* service.ask(assertion({ sessionID: childID, action: "edit" }))).toMatchObject({ effect: "deny" })
    yield* setRules([{ action: "*", resource: "*", effect: "deny" }])
    expect(yield* service.ask(command)).toMatchObject({ effect: "deny" })
    expect(yield* service.ask(assertion({ action: "workflow.start" }))).toMatchObject({ effect: "deny" })
    yield* setRules([{ action: "*", resource: "*", effect: "ask" }])
    yield* database.db.update(SessionTable).set({ metadata: { permissionMode: "default" } }).where(eq(SessionTable.id, hostID)).run()
    expect(yield* service.ask(command)).toMatchObject({ effect: "ask" })
    yield* service.reply({ requestID: command.id, reply: "reject" })
    yield* database.db.update(SessionTable).set({ metadata: { permissionMode: "auto" } }).where(eq(SessionTable.id, hostID)).run()
    yield* database.db.update(SessionTable).set({ metadata: { dynamicWorkflow: { ...workflow, interactive: false } } })
      .where(eq(SessionTable.id, childID)).run()
    expect(yield* service.ask(command)).toMatchObject({ effect: "deny" })
  }))

  it.effect("auto mode checks each resource against remembered approvals and explicit asks", () => Effect.gen(function* () {
    yield* setupAuto([
      { action: "read", resource: "*", effect: "allow" },
      { action: "read", resource: "private/*", effect: "ask" },
    ])
    const service = yield* PermissionV2.Service
    const input = assertion({ resources: ["private/approved"], save: ["private/approved"] })
    yield* service.ask(input)
    yield* service.reply({ requestID: input.id, reply: "always" })
    expect(yield* service.ask({ ...input, id: PermissionV2.ID.create(),
      resources: ["private/approved", "public/file"],
    })).toMatchObject({ effect: "allow" })
    const partial = { ...input, id: PermissionV2.ID.create(), resources: ["private/approved", "private/unapproved"] }
    expect(yield* service.ask(partial)).toMatchObject({ effect: "ask" })
    yield* service.reply({ requestID: partial.id, reply: "reject" })
  }))

  it.effect("auto mode keeps PreToolUse ask effective after a remembered approval", () => Effect.gen(function* () {
    yield* setupAuto([{ action: "read", resource: "*", effect: "ask" }])
    const service = yield* PermissionV2.Service
    const input = assertion({ save: ["src/*"] })
    yield* service.ask(input)
    yield* service.reply({ requestID: input.id, reply: "always" })
    yield* service.setToolHookDecision!({ sessionID: input.sessionID, callID: "remembered-hook", behavior: "ask" })
    const next = { ...input, id: PermissionV2.ID.create(), source: {
      type: "tool" as const, messageID: "msg_remembered_hook", callID: "remembered-hook",
    } }
    expect(yield* service.ask(next)).toMatchObject({ effect: "ask" })
    yield* service.reply({ requestID: next.id, reply: "reject" })
  }))

  it.effect("auto mode does not treat a classifier grant as a remembered human approval", () => Effect.gen(function* () {
    yield* setupAuto([{ action: "*", resource: "*", effect: "allow" }])
    const service = yield* PermissionV2.Service
    const input = assertion({ action: "bash", resources: ["echo example"], source: {
      type: "tool", messageID: "msg_classifier_grant", callID: "classifier-grant",
    } })
    yield* service.setToolPermissionRequestHook!({ sessionID: input.sessionID, callID: "classifier-grant",
      run: () => Effect.succeed({ behavior: "allow", source: "classifier" }),
    })
    yield* service.assert(input)
    yield* setRules([{ action: "bash", resource: "*", effect: "ask" }])
    const policies: boolean[] = []
    yield* service.setToolPermissionRequestHook!({ sessionID: input.sessionID, callID: "classifier-grant",
      run: (_, policy) => Effect.sync(() => {
        policies.push(policy?.explicitAsk === true)
        return undefined
      }),
    })
    expect(yield* service.ask(input)).toMatchObject({ effect: "ask" })
    expect(policies).toEqual([true])
    yield* service.reply({ requestID: input.id, reply: "reject" })
    const saved = yield* PermissionSaved.Service
    expect(yield* saved.list()).toEqual([])
  }))

  it.effect("keeps workflow launch grants within the host session", () => Effect.gen(function* () {
    yield* setup([{ action: "workflow.start", resource: "*", effect: "ask" }])
    const service = yield* PermissionV2.Service
    const saved = yield* PermissionSaved.Service
    const input = assertion({ action: "workflow.start", resources: ["source:one"], save: ["source:one"],
      metadata: { approvalScope: "dynamic-workflow-session", approvalSessionID: "ses_test" } })
    expect(yield* service.ask(input)).toMatchObject({ effect: "ask" })
    yield* service.reply({ requestID: input.id, reply: "always" })
    expect(yield* service.ask({ ...input, id: PermissionV2.ID.create() })).toMatchObject({ effect: "allow" })
    expect(yield* service.ask({ ...input, id: PermissionV2.ID.create(),
      metadata: { ...input.metadata, approvalSessionID: "another-host" } })).toMatchObject({ effect: "ask" })
    const location = yield* Location.Service
    expect(yield* saved.list({ projectID: location.project.id })).toEqual([])
  }))

  it.effect("intersects workflow agent and inherited rules before session grants", () => Effect.gen(function* () {
    yield* setup([{ action: "read", resource: "*", effect: "deny" }])
    const database = yield* Database.Service
    yield* database.db.update(SessionTable).set({
      permission: [{ permission: "read", pattern: "*", action: "allow" }],
      metadata: { dynamicWorkflow: { workflowID: "wf", hostSessionID: "host", interactive: true, allowedTools: ["read"] } },
    }).where(eq(SessionTable.id, SessionV2.ID.make("ses_test"))).run().pipe(Effect.orDie)
    const service = yield* PermissionV2.Service
    expect(yield* service.ask(assertion())).toMatchObject({ effect: "deny" })
    yield* setRules([{ action: "*", resource: "*", effect: "allow" }])
    expect(yield* service.ask(assertion({ action: "Bash" }))).toMatchObject({ effect: "deny" })
    expect(yield* service.ask(assertion({ action: "Read" }))).toMatchObject({ effect: "allow" })
  }))

  it.effect("keeps a new workflow deny effective while approval is pending", () => Effect.gen(function* () {
    yield* setup([{ action: "read", resource: "*", effect: "ask" }])
    const service = yield* PermissionV2.Service
    const database = yield* Database.Service
    yield* database.db.update(SessionTable).set({ metadata: { dynamicWorkflow: { workflowID: "wf", hostSessionID: "host", interactive: true } } }).where(eq(SessionTable.id, SessionV2.ID.make("ses_test"))).run().pipe(Effect.orDie)
    const input = assertion({ save: ["src/*"] })
    yield* service.ask(input)
    yield* setRules([{ action: "read", resource: "*", effect: "deny" }])
    yield* service.reply({ requestID: input.id, reply: "always" })
    expect(yield* service.list()).toEqual([])
    expect(yield* service.ask(assertion({ id: PermissionV2.ID.create("per_after_deny") }))).toMatchObject({ effect: "deny" })
  }))

  it.effect("routes workflow child approvals to the host and refuses noninteractive asks", () => Effect.gen(function* () {
    yield* setup([{ action: "read", resource: "*", effect: "ask" }])
    const database = yield* Database.Service
    const metadata = { dynamicWorkflow: { workflowID: "wf", hostSessionID: "host", interactive: true } }
    yield* database.db.update(SessionTable).set({ metadata }).where(eq(SessionTable.id, SessionV2.ID.make("ses_test"))).run().pipe(Effect.orDie)
    const service = yield* PermissionV2.Service
    const input = assertion()
    expect(yield* service.ask(input)).toMatchObject({ effect: "ask" })
    expect((yield* service.get(input.id))?.metadata).toMatchObject({ approvalSessionID: "host", workflowID: "wf" })
    yield* service.reply({ requestID: input.id, reply: "once" })
    yield* database.db.update(SessionTable).set({ metadata: { dynamicWorkflow: { ...metadata.dynamicWorkflow, interactive: false } } })
      .where(eq(SessionTable.id, SessionV2.ID.make("ses_test"))).run().pipe(Effect.orDie)
    expect(yield* service.ask(assertion())).toMatchObject({ effect: "deny" })
    expect(yield* service.list()).toEqual([])
  }))

  for (const action of ["Monitor", "monitor"]) {
    it.effect(`honors explicit ${action} denies despite allowed Bash commands and prompt grants`, () =>
      Effect.gen(function* () {
        yield* setup([{ action: "bash", resource: "*", effect: "allow" }])
        const service = yield* PermissionV2.Service
        const input = assertion({ action: "bash", resources: ["printf heartbeat"], denyAliases: ["Monitor", "monitor"],
          source: { type: "tool", messageID: SessionMessage.ID.make("msg_monitor_deny"), callID: "monitor_deny" } })
        yield* service.setToolPermissionRequestHook!({ sessionID: input.sessionID, callID: "monitor_deny",
          run: () => Effect.succeed({ behavior: "allow" as const }) })
        yield* service.assert(input)
        yield* setRules([{ action: "bash", resource: "*", effect: "allow" }, { action, resource: "*", effect: "deny" }])
        expect(Exit.isFailure(yield* service.assert(input).pipe(Effect.exit))).toBe(true)
        expect(yield* service.ask(input)).toMatchObject({ effect: "deny" })
        // A Monitor-only deny must not disable the ordinary Bash tool.
        yield* service.assert(assertion({ action: "bash", resources: ["printf heartbeat"] }))
        expect(yield* service.list()).toEqual([])
      }),
    )
  }

  it.effect("uses aliases only for denies, before tool hook and prompt grants", () =>
    Effect.gen(function* () {
      yield* setup([{ action: "old_tool", resource: "*", effect: "allow" }])
      const service = yield* PermissionV2.Service
      const input = assertion({ action: "current_tool", resources: ["*"], denyAliases: ["old_tool"] })
      expect(yield* service.ask(input)).toMatchObject({ effect: "ask" })
      expect(yield* service.get(input.id)).not.toHaveProperty("denyAliases")
      yield* service.reply({ requestID: input.id, reply: "once" })
      yield* setRules([
        { action: "current_tool", resource: "*", effect: "allow" },
        { action: "old_tool", resource: "*", effect: "ask" },
      ])
      yield* service.assert(input)
      expect(yield* service.list()).toEqual([])
      yield* setRules([
        { action: "*", resource: "*", effect: "deny" },
        { action: "current_tool", resource: "*", effect: "allow" },
      ])
      yield* service.assert(input)
      expect(yield* service.ask(input)).toMatchObject({ effect: "allow" })
      const source = { type: "tool" as const, messageID: SessionMessage.ID.make("msg_alias"), callID: "call_alias" }
      yield* setRules([])
      yield* service.setToolPermissionRequestHook!({
        sessionID: input.sessionID,
        callID: source.callID,
        run: () => Effect.succeed({ behavior: "allow" as const }),
      })
      yield* service.assert({ ...input, source })
      yield* setRules([{ action: "old_tool", resource: "*", effect: "deny" }])
      const result = yield* service.assert({ ...input, source }).pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* service.ask({ ...input, source })).toMatchObject({ effect: "deny" })
    }),
  )

  it.effect("rechecks alias denies added by PermissionRequest hooks", () =>
    Effect.gen(function* () {
      yield* setup()
      const service = yield* PermissionV2.Service
      for (const operation of ["ask", "assert"] as const) {
        const alias = `mcp__alias_${operation}`
        const input = assertion({
          action: `mcp__current_${operation}`,
          resources: ["*"],
          denyAliases: [alias],
          source: { type: "tool", messageID: SessionMessage.ID.make("msg_alias"), callID: operation },
        })
        yield* service.setToolPermissionRequestHook!({
          sessionID: input.sessionID,
          callID: operation,
          availableTools: [alias, input.action],
          run: () =>
            Effect.succeed({
              behavior: "allow" as const,
              updatedPermissions: [
                {
                  type: "addRules" as const,
                  destination: "session" as const,
                  behavior: "deny" as const,
                  rules: [{ toolName: alias }],
                },
              ],
            }),
        })
        if (operation === "ask") expect(yield* service.ask(input)).toMatchObject({ effect: "deny" })
        if (operation === "assert") expect(Exit.isFailure(yield* service.assert(input).pipe(Effect.exit))).toBe(true)
      }
      expect(yield* service.list()).toEqual([])
    }),
  )

  it.effect("retains alias restrictions while pending and during always replies", () =>
    Effect.gen(function* () {
      yield* setup()
      const service = yield* PermissionV2.Service
      const first = assertion({
        id: PermissionV2.ID.create("per_alias_first"),
        action: "current_tool",
        resources: ["*"],
        save: ["*"],
      })
      const second = { ...first, id: PermissionV2.ID.create("per_alias_second"), denyAliases: ["old_tool"] }
      yield* service.ask(first)
      yield* service.ask(second)
      yield* setRules([{ action: "old_tool", resource: "*", effect: "deny" }])
      yield* service.reply({ requestID: first.id, reply: "always" })
      expect((yield* service.list()).map((item) => item.id)).toEqual([second.id])
      yield* service.reply({ requestID: second.id, reply: "once" })
      expect(yield* service.list()).toEqual([])
      const events = yield* EventV2.Service
      const ready = yield* Deferred.make<PermissionV2.Request>()
      const unsubscribe = yield* events.listen((event) =>
        event.type === PermissionV2.Event.Asked.type
          ? Deferred.succeed(ready, event.data as PermissionV2.Request).pipe(Effect.asVoid)
          : Effect.void,
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      yield* setRules([{ action: "other_tool", resource: "*", effect: "ask" }])
      const fiber = yield* service
        .assert({ ...second, id: PermissionV2.ID.create("per_alias_direct"), action: "other_tool" })
        .pipe(Effect.forkScoped)
      const request = yield* Deferred.await(ready)
      yield* setRules([{ action: "old_tool", resource: "*", effect: "deny" }])
      yield* service.reply({ requestID: request.id, reply: "always", updatedInput: { value: "changed" } })
      expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true)
    }),
  )

  it.effect("returns the evaluated effect and only queues prompts", () =>
    Effect.gen(function* () {
      yield* setup([{ action: "read", resource: "*", effect: "allow" }])
      const service = yield* PermissionV2.Service
      expect(yield* service.ask(assertion())).toEqual({ id: PermissionV2.ID.create("per_test"), effect: "allow" })
      expect(yield* service.list()).toEqual([])
      yield* setRules([{ action: "read", resource: "*", effect: "deny" }])
      expect(yield* service.ask(assertion())).toEqual({ id: PermissionV2.ID.create("per_test"), effect: "deny" })
      expect(yield* service.list()).toEqual([])
      yield* setRules([])
      expect(yield* service.ask(assertion())).toEqual({ id: PermissionV2.ID.create("per_test"), effect: "ask" })
      expect(yield* service.get(PermissionV2.ID.create("per_test"))).toBeDefined()
    }),
  )

  it.effect("evaluates against an explicit provider-turn agent", () =>
    Effect.gen(function* () {
      yield* setup([{ action: "read", resource: "*", effect: "allow" }])
      const agents = yield* AgentV2.Service
      yield* agents.transform((editor) =>
        editor.update(AgentV2.ID.make("reviewer"), (agent) => {
          agent.permissions.push({ action: "read", resource: "*", effect: "deny" })
        }),
      )
      const service = yield* PermissionV2.Service

      expect(yield* service.ask(assertion())).toMatchObject({ effect: "allow" })
      expect(yield* service.ask(assertion({ agent: AgentV2.ID.make("reviewer") }))).toMatchObject({ effect: "deny" })
      yield* agents.transform((editor) =>
        editor.update(AgentV2.ID.make("reviewer"), (agent) => {
          agent.permissions = []
        }),
      )
      expect(yield* service.ask(assertion({ agent: AgentV2.ID.make("reviewer") }))).toMatchObject({ effect: "ask" })
      expect(yield* service.get(PermissionV2.ID.create("per_test"))).not.toHaveProperty("agent")
    }),
  )

  it.effect("applies existing Session permission rules after agent rules", () =>
    Effect.gen(function* () {
      yield* setup([{ action: "read", resource: "*", effect: "allow" }])
      const { db } = yield* Database.Service
      yield* db
        .update(SessionTable)
        .set({ permission: [{ permission: "read", pattern: "*", action: "deny" }] })
        .where(eq(SessionTable.id, SessionV2.ID.make("ses_test")))
        .run()
        .pipe(Effect.orDie)
      const service = yield* PermissionV2.Service

      expect(yield* service.ask(assertion())).toMatchObject({ effect: "deny" })
      yield* setRules([{ action: "read", resource: "*", effect: "deny" }])
      yield* db
        .update(SessionTable)
        .set({ permission: [{ permission: "read", pattern: "*", action: "allow" }] })
        .where(eq(SessionTable.id, SessionV2.ID.make("ses_test")))
        .run()
        .pipe(Effect.orDie)
      expect(yield* service.ask(assertion())).toMatchObject({ effect: "allow" })
    }),
  )

  it.effect("enforces live ordinary plan mode and preserves the current plan file exception", () =>
    Effect.gen(function* () {
      yield* setup([{ action: "*", resource: "*", effect: "allow" }])
      const database = yield* Database.Service
      yield* database.db.update(SessionTable).set({
        metadata: { permissionMode: "plan" },
        permission: [
          { permission: "bash", pattern: "*", action: "deny", origin: "mode" },
          { permission: "external_directory", pattern: "*", action: "deny", origin: "mode" },
          { permission: "edit", pattern: "*", action: "deny", origin: "mode" },
        ],
      }).where(eq(SessionTable.id, SessionV2.ID.make("ses_test"))).run().pipe(Effect.orDie)
      const row = yield* database.db.select({ slug: SessionTable.slug, timeCreated: SessionTable.time_created })
        .from(SessionTable).where(eq(SessionTable.id, SessionV2.ID.make("ses_test"))).get().pipe(Effect.orDie)
      const mutation = yield* LocationMutation.Service
      const target = yield* mutation.resolve({ path: SessionPlan.getPlanFilePath(row!), kind: "file" })
      const service = yield* PermissionV2.Service
      expect(yield* service.ask(assertion({ action: "edit", resources: [target.resource] })))
        .toMatchObject({ effect: "allow" })
      expect(target.externalDirectory).toBeDefined()
      expect(yield* service.ask(assertion({ action: "external_directory", resources: [target.externalDirectory!.resource] })))
        .toMatchObject({ effect: "allow" })
      expect(yield* service.ask(assertion({ action: "edit", resources: ["src/file.ts"] })))
        .toMatchObject({ effect: "deny" })
      expect(yield* service.ask(assertion({ action: "bash", resources: ["echo changed > file.txt"] })))
        .toMatchObject({ effect: "deny" })
      yield* database.db.update(SessionTable).set({ permission: [
        { permission: "edit", pattern: target.resource, action: "deny" },
        { permission: "external_directory", pattern: target.externalDirectory!.resource, action: "deny" },
      ] }).where(eq(SessionTable.id, SessionV2.ID.make("ses_test"))).run().pipe(Effect.orDie)
      expect(yield* service.ask(assertion({ action: "edit", resources: [target.resource] })))
        .toMatchObject({ effect: "deny" })
      expect(yield* service.ask(assertion({ action: "external_directory", resources: [target.externalDirectory!.resource] })))
        .toMatchObject({ effect: "deny" })
    }),
  )

  it.effect("blocks mutations immediately after switching the ordinary session agent to plan", () =>
    Effect.gen(function* () {
      yield* setup([{ action: "*", resource: "*", effect: "allow" }])
      const database = yield* Database.Service
      yield* database.db.update(SessionTable).set({ agent: "plan" })
        .where(eq(SessionTable.id, SessionV2.ID.make("ses_test"))).run().pipe(Effect.orDie)
      const service = yield* PermissionV2.Service
      for (const action of ["edit", "bash"]) {
        expect(yield* service.ask(assertion({ agent: AgentV2.ID.make("test"), action, resources: ["unsafe"] })))
          .toMatchObject({ effect: "deny" })
      }
    }),
  )

  for (const workflow of ["staticWorkflow", "dynamicWorkflow"])
    it.effect(`keeps the existing ${workflow} policy separate from ordinary plan mode`, () =>
      Effect.gen(function* () {
        yield* setup([{ action: "*", resource: "*", effect: "allow" }])
        const database = yield* Database.Service
        yield* database.db.update(SessionTable).set({ metadata: { permissionMode: "plan", [workflow]: {} } })
          .where(eq(SessionTable.id, SessionV2.ID.make("ses_test"))).run().pipe(Effect.orDie)
        const service = yield* PermissionV2.Service
        for (const action of ["edit", "bash"])
          expect(yield* service.ask(assertion({ action, resources: ["unsafe"] }))).toMatchObject({ effect: "allow" })
      }),
    )

  it.effect("allows only the current Session Plan file and keeps Session rules last", () =>
    Effect.gen(function* () {
      yield* setup()
      const agents = yield* AgentV2.Service
      yield* agents.transform((editor) =>
        editor.update(AgentV2.ID.make("plan"), (agent) => {
          agent.permissions = [{ action: "edit", resource: "*", effect: "deny" }]
        }),
      )
      const database = yield* Database.Service
      const row = yield* database.db
        .select({ slug: SessionTable.slug, timeCreated: SessionTable.time_created })
        .from(SessionTable)
        .where(eq(SessionTable.id, SessionV2.ID.make("ses_test")))
        .get()
        .pipe(Effect.orDie)
      expect(row).toBeDefined()
      const mutation = yield* LocationMutation.Service
      const currentPlan = yield* mutation.resolve({ path: SessionPlan.getPlanFilePath(row!), kind: "file" })
      const otherPlan = yield* mutation.resolve({
        path: path.join(path.dirname(currentPlan.canonical), "other-session.md"),
        kind: "file",
      })
      const service = yield* PermissionV2.Service
      const input = assertion({
        agent: AgentV2.ID.make("plan"),
        action: "edit",
        resources: [currentPlan.resource],
      })

      expect(yield* service.ask(input)).toMatchObject({ effect: "allow" })
      expect(yield* service.ask({ ...input, resources: [otherPlan.resource] })).toMatchObject({ effect: "deny" })
      if (currentPlan.externalDirectory)
        expect(
          yield* service.ask({
            ...input,
            action: "external_directory",
            resources: [currentPlan.externalDirectory.resource],
          }),
        ).toMatchObject({ effect: "allow" })

      yield* database.db
        .update(SessionTable)
        .set({ permission: [{ permission: "edit", pattern: currentPlan.resource, action: "deny" }] })
        .where(eq(SessionTable.id, SessionV2.ID.make("ses_test")))
        .run()
        .pipe(Effect.orDie)
      expect(yield* service.ask(input)).toMatchObject({ effect: "deny" })
    }),
  )

  it.effect("allows and denies from explicit rules without asking", () =>
    Effect.gen(function* () {
      yield* setup([{ action: "read", resource: "*", effect: "allow" }])
      const service = yield* PermissionV2.Service
      yield* service.assert(assertion())
      yield* setRules([{ action: "read", resource: "*", effect: "deny" }])
      const blocked = yield* service.assert(assertion()).pipe(Effect.flip)
      expect(blocked).toBeInstanceOf(PermissionV2.BlockedError)
      expect(yield* service.list()).toEqual([])
    }),
  )

  it.effect("allows managed output reads without granting external directory access", () =>
    Effect.gen(function* () {
      yield* setup([
        { action: "*", resource: "*", effect: "deny" },
        { action: "read", resource: "*", effect: "allow" },
      ])
      const service = yield* PermissionV2.Service

      expect(yield* service.ask(assertion({ resources: ["tool_123"] }))).toMatchObject({ effect: "allow" })
      expect(
        yield* service.ask(assertion({ action: "external_directory", resources: ["/tmp/tool-output/*"] })),
      ).toMatchObject({ effect: "deny" })
    }),
  )

  it.effect("uses build permissions when the Session agent is omitted", () =>
    Effect.gen(function* () {
      yield* setup()
      const { db } = yield* Database.Service
      yield* db
        .update(SessionTable)
        .set({ agent: null })
        .where(eq(SessionTable.id, SessionV2.ID.make("ses_test")))
        .run()
        .pipe(Effect.orDie)
      const agents = yield* AgentV2.Service
      yield* agents.transform((editor) =>
        editor.update(AgentV2.ID.make("build"), (agent) => {
          agent.permissions = [{ action: "todowrite", resource: "*", effect: "allow" }]
        }),
      )

      const service = yield* PermissionV2.Service
      expect(yield* service.ask(assertion({ action: "todowrite", resources: ["*"] }))).toEqual({
        id: PermissionV2.ID.create("per_test"),
        effect: "allow",
      })
      expect(yield* service.list()).toEqual([])
    }),
  )

  it.effect("denies omitted-agent permissions when no primary default agent exists", () =>
    Effect.gen(function* () {
      yield* setup()
      const { db } = yield* Database.Service
      yield* db
        .update(SessionTable)
        .set({ agent: null })
        .where(eq(SessionTable.id, SessionV2.ID.make("ses_test")))
        .run()
        .pipe(Effect.orDie)
      const agents = yield* AgentV2.Service
      yield* agents.transform((editor) => {
        editor.remove(AgentV2.ID.make("test"))
        editor.remove(AgentV2.ID.make("build"))
      })

      const service = yield* PermissionV2.Service
      expect(yield* service.ask(assertion())).toEqual({ id: PermissionV2.ID.create("per_test"), effect: "deny" })
      expect(yield* service.list()).toEqual([])
    }),
  )

  it.effect("evaluates bash with the normal configured-rule semantics", () =>
    Effect.gen(function* () {
      yield* setup([{ action: "*", resource: "*", effect: "allow" }])
      const service = yield* PermissionV2.Service
      const bash = assertion({ action: "bash", resources: ["pwd"] })
      expect(yield* service.ask(bash)).toEqual({ id: PermissionV2.ID.create("per_test"), effect: "allow" })

      yield* setRules([])
      expect(yield* service.ask(bash)).toEqual({ id: PermissionV2.ID.create("per_test"), effect: "ask" })
      expect(yield* service.get(PermissionV2.ID.create("per_test"))).toBeDefined()
    }),
  )

  it.effect("keeps Claude Bash security checks ahead of broad allow rules", () =>
    Effect.gen(function* () {
      yield* setup([{ action: "bash", resource: "*", effect: "allow" }])
      const service = yield* PermissionV2.Service
      expect(
        yield* service.ask(
          assertion({
            action: "bash",
            resources: ["echo $(id)"],
            metadata: { securityCheck: true, check: "command-substitution" },
          }),
        ),
      ).toEqual({ id: PermissionV2.ID.create("per_test"), effect: "ask" })
    }),
  )

  for (const testCase of [
    { label: "approved", rule: "ask", block: false, effect: "allow", checks: 1 },
    { label: "denied by policy", rule: "deny", block: false, effect: "deny", checks: 0 },
    { label: "blocked by classifier", rule: "ask", block: true, effect: "deny", checks: 1 },
    { label: "unparseable verdict", rule: "ask", invalid: true, effect: "deny", checks: 1 },
  ] as const) {
    it.effect(`auto mode shell security review is ${testCase.label} without a manual prompt`, () => Effect.gen(function* () {
      yield* setup([{ action: "bash", resource: "*", effect: testCase.rule }])
      const service = yield* PermissionV2.Service
      const checks: string[] = []
      const auto = AutoMode.make({ generate: () => {
        checks.push("classifier")
        return Effect.succeed(LLMResponse.fromEvents([
          ...("invalid" in testCase ? [] : [LLMEvent.toolCall({ id: "classification", name: "classify_result", input: {
            thinking: "Review the complete command", shouldBlock: testCase.block, reason: "Test verdict",
          } })]),
          LLMEvent.finish({ reason: "stop" }),
        ])!)
      } })
      const source = { type: "tool" as const, messageID: SessionMessage.ID.make("msg_auto_shell"), callID: "auto-shell" }
      yield* service.setToolPermissionRequestHook?.({
        sessionID: SessionV2.ID.make("ses_test"), callID: source.callID,
        run: (request) => auto.classify({
          sessionID: request.sessionID, model: Model.make({ id: "test", provider: "test", route }),
          messages: [], tool: "bash", args: { command: request.resources[0] },
        }),
      }) ?? Effect.void
      expect(yield* service.ask(assertion({
        action: "bash", resources: ["for item in one two; do echo value; done"], source,
        metadata: { securityCheck: true, check: "ast-too-complex" },
      }))).toMatchObject({ effect: testCase.effect })
      expect(checks).toHaveLength(testCase.checks)
      expect(yield* service.list()).toEqual([])
    }))
  }

  it.effect("applies Claude PreToolUse allow and ask without overriding explicit policy", () =>
    Effect.gen(function* () {
      yield* setup()
      const service = yield* PermissionV2.Service
      const callID = "call-hook-decision"
      const input = assertion({
        action: "bash",
        resources: ["pwd"],
        source: {
          type: "tool",
          messageID: SessionMessage.ID.make("msg_hook_decision"),
          callID,
        },
      })
      yield* service.registerToolCall?.({
        sessionID: input.sessionID,
        callID,
        name: "Bash",
        input: { command: "pwd" },
      }) ?? Effect.void
      yield* service.setToolHookDecision!({
        sessionID: input.sessionID,
        callID,
        behavior: "allow",
        reason: "approved by PreToolUse",
      })
      expect(yield* service.ask(input)).toMatchObject({ effect: "allow" })

      yield* setRules([{ action: "bash", resource: "*", effect: "ask" }])
      expect(yield* service.ask({ ...input, id: PermissionV2.ID.create("per_hook_ask") })).toMatchObject({
        effect: "ask",
      })
      expect(yield* service.get(PermissionV2.ID.create("per_hook_ask"))).toMatchObject({
        metadata: {
          toolName: "Bash",
          toolInput: { command: "pwd" },
          hookPermissionDecisionReason: "approved by PreToolUse",
        },
      })
      yield* service.reply({ requestID: PermissionV2.ID.create("per_hook_ask"), reply: "once" })

      yield* setRules([{ action: "bash", resource: "*", effect: "deny" }])
      expect(yield* service.ask({ ...input, id: PermissionV2.ID.create("per_hook_deny") })).toMatchObject({
        effect: "deny",
      })

      yield* setRules([{ action: "bash", resource: "*", effect: "allow" }])
      yield* service.setToolHookDecision!({
        sessionID: input.sessionID,
        callID,
        behavior: "ask",
        reason: "review this command",
      })
      expect(yield* service.ask({ ...input, id: PermissionV2.ID.create("per_hook_forced_ask") })).toMatchObject({
        effect: "ask",
      })
      yield* service.reply({ requestID: PermissionV2.ID.create("per_hook_forced_ask"), reply: "once" })
      yield* service.clearToolCall?.(input.sessionID, callID) ?? Effect.void
    }),
  )

  it.effect("resolves PermissionRequest hooks with updated input or denial before asking the user", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* PermissionV2.Service
      const requests: PermissionV2.Request[] = []
      const tool = Tool.make({
        description: "permission hook input test",
        input: Schema.Struct({ value: Schema.String }),
        output: Schema.String,
        execute: (input, context) =>
          permission
            .assert({
              action: "permission-hook-test",
              resources: [input.value],
              sessionID: context.sessionID,
              agent: context.agent,
              source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
            })
            .pipe(
              Effect.catchTag("Session.NotFoundError", () =>
                Effect.fail(new Tool.Failure({ message: "test session not found" })),
              ),
              Effect.as(input.value),
            ),
      })
      yield* permission.setToolPermissionRequestHook!({
        sessionID: SessionV2.ID.make("ses_test"),
        callID: "call-permission-hook",
        run: (request) =>
          Effect.sync(() => {
            requests.push(request)
            return {
              behavior: "allow" as const,
              updatedInput: { value: "updated by hook" },
              updatedPermissions: [
                {
                  type: "addRules" as const,
                  rules: [{ toolName: "permission-hook-test", ruleContent: "remembered" }],
                  behavior: "allow" as const,
                  destination: "session" as const,
                },
              ],
            }
          }),
      })
      const output = yield* Tool.settle(
        tool,
        {
          type: "tool-call",
          id: "call-permission-hook",
          name: "PermissionHook",
          input: { value: "original" },
        },
        {
          sessionID: SessionV2.ID.make("ses_test"),
          agent: AgentV2.ID.make("test"),
          assistantMessageID: SessionMessage.ID.make("msg_permission_hook"),
          toolCallID: "call-permission-hook",
        },
      )
      expect(output.content).toEqual([{ type: "text", text: "updated by hook" }])
      expect(requests).toMatchObject([
        {
          action: "permission-hook-test",
          resources: ["original"],
          metadata: { toolName: "PermissionHook", toolInput: { value: "original" } },
        },
      ])
      expect(yield* permission.list()).toEqual([])
      expect(
        yield* permission.ask(
          assertion({
            id: PermissionV2.ID.create("per_permission_hook_remembered"),
            action: "permission-hook-test",
            resources: ["remembered"],
          }),
        ),
      ).toMatchObject({ effect: "allow" })

      const deniedCallID = "call-permission-hook-denied"
      yield* permission.registerToolCall?.({
        sessionID: SessionV2.ID.make("ses_test"),
        callID: deniedCallID,
        name: "Bash",
        input: { command: "blocked" },
      }) ?? Effect.void
      yield* permission.setToolPermissionRequestHook!({
        sessionID: SessionV2.ID.make("ses_test"),
        callID: deniedCallID,
        run: () => Effect.succeed({ behavior: "deny", message: "denied by PermissionRequest hook" }),
      })
      expect(
        yield* permission
          .assert(
            assertion({
              id: PermissionV2.ID.create("per_permission_hook_denied"),
              action: "bash",
              resources: ["blocked"],
              source: {
                type: "tool",
                messageID: SessionMessage.ID.make("msg_permission_hook_denied"),
                callID: deniedCallID,
              },
            }),
          )
          .pipe(Effect.flip),
      ).toEqual(new PermissionV2.CorrectedError({ feedback: "denied by PermissionRequest hook" }))
      expect(yield* permission.list()).toEqual([])

      const interruptCallID = "call-permission-hook-interrupt"
      yield* permission.setToolPermissionRequestHook!({
        sessionID: SessionV2.ID.make("ses_test"),
        callID: interruptCallID,
        run: () => Effect.succeed({ behavior: "deny", message: "stop", interrupt: true }),
      })
      const interrupted = yield* permission
        .assert(
          assertion({
            id: PermissionV2.ID.create("per_permission_hook_interrupt"),
            action: "bash",
            resources: ["interrupt"],
            source: {
              type: "tool",
              messageID: SessionMessage.ID.make("msg_permission_hook_interrupt"),
              callID: interruptCallID,
            },
          }),
        )
        .pipe(Effect.exit)
      expect(Exit.isFailure(interrupted) && Cause.hasInterrupts(interrupted.cause)).toBeTrue()
    }),
  )

  it.effect("keeps persistent Claude permission updates out of the Session permission source", () =>
    Effect.gen(function* () {
      yield* setup()
      const { db } = yield* Database.Service
      yield* db
        .update(SessionTable)
        .set({ permission: [{ permission: "bash", pattern: "*", action: "deny" }] })
        .where(eq(SessionTable.id, SessionV2.ID.make("ses_test")))
        .run()
        .pipe(Effect.orDie)
      const permission = yield* PermissionV2.Service
      const callID = "call-persistent-permission-update"
      yield* permission.setToolPermissionRequestHook!({
        sessionID: SessionV2.ID.make("ses_test"),
        callID,
        availableTools: ["read"],
        run: () =>
          Effect.succeed({
            behavior: "allow" as const,
            updatedPermissions: [
              {
                type: "addRules" as const,
                rules: [{ toolName: "Read", ruleContent: "src/**" }],
                behavior: "allow" as const,
                destination: "projectSettings" as const,
              },
            ],
          }),
      })

      expect(
        yield* permission.ask(
          assertion({
            action: "read",
            resources: ["src/index.ts"],
            source: {
              type: "tool",
              messageID: SessionMessage.ID.make("msg_persistent_permission_update"),
              callID,
            },
          }),
        ),
      ).toMatchObject({ effect: "allow" })
      expect(yield* (yield* Config.Service).getPermissionSource!("projectSettings")).toEqual({
        permission: { read: { "src/**": "allow" } },
      })
      expect(yield* (yield* SessionStore.Service).permissions(SessionV2.ID.make("ses_test"))).toEqual([
        { action: "bash", resource: "*", effect: "deny" },
      ])
      expect(
        yield* permission.ask(
          assertion({
            id: PermissionV2.ID.create("per_persistent_permission_update"),
            action: "read",
            resources: ["src/index.ts"],
          }),
        ),
      ).toMatchObject({ effect: "allow" })
    }),
  )

  for (const source of ["projectSettings", "localSettings"] as const) {
    for (const effect of ["deny", "ask"] as const) {
      it.effect(`refreshes cached permission updates after ${source} changes to ${effect}`, () =>
        Effect.gen(function* () {
          yield* setup()
          const config = yield* Config.Service
          const agents = yield* AgentV2.Service
          const permission = yield* PermissionV2.Service
          yield* config.updatePermissionSource!({ source, settings: { permission: { read: "ask" } } })
          yield* config.reload!()
          yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
          expect(PermissionV2.evaluate("read", "src/index.ts", (yield* agents.get(AgentV2.ID.make("test")))!.permissions).effect).toBe("ask")
          const callID = "call-permission-source-refresh"
          yield* permission.setToolPermissionRequestHook!({
            sessionID: SessionV2.ID.make("ses_test"), callID, availableTools: ["read"],
            run: () => Effect.succeed({
              behavior: "allow",
              updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Read", ruleContent: "src/**" }], behavior: "allow", destination: source }],
            } as const),
          })
          expect(yield* permission.ask(assertion({
            source: { type: "tool", messageID: SessionMessage.ID.make("msg_permission_source_refresh"), callID },
          }))).toMatchObject({ effect: "allow" })
          yield* config.updatePermissionSource!({ source, settings: { permission: { read: effect } } })
          yield* config.reload!()
          yield* agents.reload()
          yield* permission.reload!()
          expect(PermissionV2.evaluate("read", "src/index.ts", (yield* agents.get(AgentV2.ID.make("test")))!.permissions).effect).toBe(effect)
          expect(yield* permission.ask(assertion({ id: PermissionV2.ID.create() }))).toMatchObject({ effect })
        }),
      )
    }
  }

  for (const destination of ["session", "cliArg"] as const) {
    it.effect(`permission reload retains ${destination} grants and mode`, () =>
      Effect.gen(function* () {
        yield* setup()
        const permission = yield* PermissionV2.Service
        const config = yield* Config.Service
        const sessions = yield* SessionStore.Service
        yield* sessions.setPermissions!(SessionV2.ID.make("ses_test"), [{ action: "glob", resource: "*", effect: "allow", origin: "mode" }])
        const callID = "call-transient-permission"
        yield* permission.setToolPermissionRequestHook!({
          sessionID: SessionV2.ID.make("ses_test"), callID, availableTools: ["read"],
          run: () => Effect.succeed({ behavior: "allow", updatedPermissions: [
            { type: "addRules", rules: [{ toolName: "Read", ruleContent: "src/**" }], behavior: "allow", destination },
            { type: "setMode", mode: "acceptEdits", destination },
          ] } as const),
        })
        expect(yield* permission.ask(assertion({ source: { type: "tool", messageID: SessionMessage.ID.make("msg_transient"), callID } })))
          .toMatchObject({ effect: "allow" })
        yield* config.updatePermissionSource!({ source: "projectSettings", settings: { permission: { bash: "deny" } } })
        yield* config.reload!()
        yield* permission.reload!()
        for (const [action, expected] of [["read", "allow"], ["edit", "allow"], ["glob", "allow"], ["bash", "deny"]] as const) {
          expect(yield* permission.ask(assertion({ id: PermissionV2.ID.create(), action }))).toMatchObject({ effect: expected })
        }
        const durable = yield* sessions.permissions(SessionV2.ID.make("ses_test"))
        expect(durable.some((rule) => rule.origin === "mode" && rule.action === "glob")).toBe(true)
        expect(durable.some((rule) => rule.action === "read")).toBe(destination === "session")
        expect(durable.some((rule) => rule.action === "bash" || rule.action === "edit")).toBe(false)
      }),
    )
  }

  it.effect("serializes permission reload with concurrent session grants", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* PermissionV2.Service
      const sessions = yield* SessionStore.Service
      const paths = Array.from({ length: 8 }, (_, index) => `src/file-${index}.ts`)
      for (const file of paths) {
        yield* permission.setToolPermissionRequestHook!({
          sessionID: SessionV2.ID.make("ses_test"), callID: file, availableTools: ["read"],
          run: () => Effect.succeed({ behavior: "allow", updatedPermissions: [
            { type: "addRules", rules: [{ toolName: "Read", ruleContent: file }], behavior: "allow", destination: "session" },
          ] } as const),
        })
      }
      const request = (file: string) => permission.ask(assertion({
        id: PermissionV2.ID.create(), resources: [file],
        source: { type: "tool", messageID: SessionMessage.ID.make("msg_concurrent_permissions"), callID: file },
      })).pipe(Effect.tap((result) => Effect.sync(() => expect(result.effect).toBe("allow"))))
      yield* request(paths[0]!)
      yield* Effect.all([permission.reload!(), ...paths.slice(1).map(request)], { concurrency: "unbounded" })
      expect((yield* sessions.permissions(SessionV2.ID.make("ses_test"))).map((rule) => rule.resource).sort()).toEqual(paths)
      for (const file of paths) {
        expect(yield* permission.ask(assertion({ id: PermissionV2.ID.create(), resources: [file] }))).toMatchObject({ effect: "allow" })
      }
    }),
  )

  it.effect("uses saved bash approvals while preserving configured deny precedence", () =>
    Effect.gen(function* () {
      yield* setup()
      const saved = yield* PermissionSaved.Service
      yield* saved.add({ projectID: Project.ID.global, action: "bash", resources: ["pwd"] })

      const service = yield* PermissionV2.Service
      expect(yield* service.ask(assertion({ action: "bash", resources: ["pwd"] }))).toEqual({
        id: PermissionV2.ID.create("per_test"),
        effect: "allow",
      })
      expect(yield* service.list()).toEqual([])

      yield* setRules([{ action: "bash", resource: "*", effect: "deny" }])
      expect(yield* service.ask(assertion({ action: "bash", resources: ["pwd"] }))).toEqual({
        id: PermissionV2.ID.create("per_test"),
        effect: "deny",
      })
    }),
  )

  it.effect("resolves an asked permission once", () =>
    Effect.gen(function* () {
      yield* setup()
      const { service, fiber, request } = yield* waitForRequest()
      expect(yield* service.list()).toEqual([request])
      expect(yield* service.forSession(request.sessionID)).toEqual([request])
      expect(yield* service.forSession(SessionV2.ID.make("ses_other"))).toEqual([])
      expect(yield* service.get(request.id)).toEqual(request)
      yield* service.reply({ requestID: request.id, reply: "once" })
      yield* Fiber.join(fiber)
      expect(yield* service.list()).toEqual([])
      expect(yield* service.get(request.id)).toBeUndefined()
    }),
  )

  it.effect("restarts the current tool with permission-prompt updated input", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* PermissionV2.Service
      const events = yield* EventV2.Service
      const asked = yield* Deferred.make<PermissionV2.Request>()
      const unsubscribe = yield* events.listen((event) =>
        event.type === PermissionV2.Event.Asked.type
          ? Deferred.succeed(asked, event.data as PermissionV2.Request).pipe(Effect.asVoid)
          : Effect.void,
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const tool = Tool.make({
        description: "permission prompt input test",
        input: Schema.Struct({ value: Schema.String }),
        output: Schema.String,
        execute: (input, context) =>
          permission
            .assert({
              action: "updated-input-test",
              resources: [input.value],
              sessionID: context.sessionID,
              agent: context.agent,
              source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
            })
            .pipe(
              Effect.catchTag("Session.NotFoundError", () =>
                Effect.fail(new Tool.Failure({ message: "test session not found" })),
              ),
              Effect.as(input.value),
            ),
      })
      const fiber = yield* Tool.settle(
        tool,
        { type: "tool-call", id: "call-updated", name: "UpdatedInput", input: { value: "original" } },
        {
          sessionID: SessionV2.ID.make("ses_test"),
          agent: AgentV2.ID.make("test"),
          assistantMessageID: SessionMessage.ID.make("msg_updated"),
          toolCallID: "call-updated",
        },
      ).pipe(Effect.forkScoped)
      const request = yield* Deferred.await(asked)
      expect(request.metadata).toMatchObject({
        toolName: "UpdatedInput",
        toolInput: { value: "original" },
      })
      yield* permission.reply({ requestID: request.id, reply: "once", updatedInput: { value: "updated" } })
      expect((yield* Fiber.join(fiber)).content).toEqual([{ type: "text", text: "updated" }])
      expect(yield* permission.list()).toEqual([])
    }),
  )

  it.effect("publishes asked and replied events with the owning location", () =>
    Effect.gen(function* () {
      yield* setup()
      const service = yield* PermissionV2.Service
      const events = yield* EventV2.Service
      const currentLocation = yield* Location.Service
      const asked = yield* Deferred.make<PermissionV2.Request>()
      const replied = yield* Deferred.make<void>()
      const locations: unknown[] = []
      const unsubscribe = yield* events.listen((event) => {
        if (event.type !== PermissionV2.Event.Asked.type && event.type !== PermissionV2.Event.Replied.type)
          return Effect.void
        locations.push(event.location)
        if (event.type === PermissionV2.Event.Asked.type)
          return Deferred.succeed(asked, event.data as PermissionV2.Request).pipe(Effect.asVoid)
        return Deferred.succeed(replied, undefined).pipe(Effect.asVoid)
      })
      yield* Effect.addFinalizer(() => unsubscribe)
      const fiber = yield* service.assert(assertion()).pipe(Effect.forkScoped)
      const request = yield* Deferred.await(asked)
      yield* service.reply({ requestID: request.id, reply: "once" })
      yield* Fiber.join(fiber)
      yield* Deferred.await(replied)

      expect(locations).toHaveLength(2)
      expect(locations[0]).toMatchObject({ directory: currentLocation.directory })
      expect(locations[1]).toMatchObject({ directory: currentLocation.directory })
    }),
  )

  it.effect("fails when an asked permission is declined", () =>
    Effect.gen(function* () {
      yield* setup()
      const { service, fiber, request } = yield* waitForRequest()
      yield* service.reply({ requestID: request.id, reply: "reject" })
      expect(yield* Fiber.join(fiber).pipe(Effect.flip)).toBeInstanceOf(PermissionV2.DeclinedError)
      expect(yield* service.list()).toEqual([])
    }),
  )

  it.effect("stores and removes saved resources for a project", () =>
    Effect.gen(function* () {
      yield* setup()
      const service = yield* PermissionV2.Service
      const asked = yield* Deferred.make<PermissionV2.Request>()
      const events = yield* EventV2.Service
      const unsubscribe = yield* events.listen((event) =>
        event.type === PermissionV2.Event.Asked.type
          ? Deferred.succeed(asked, event.data as PermissionV2.Request).pipe(Effect.asVoid)
          : Effect.void,
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const fiber = yield* service.assert(assertion({ save: ["src/*"] })).pipe(Effect.forkScoped)
      const request = yield* Deferred.await(asked)
      yield* service.reply({ requestID: request.id, reply: "always" })
      yield* Fiber.join(fiber)

      const { db } = yield* Database.Service
      expect(
        yield* db.select().from(PermissionTable).where(eq(PermissionTable.project_id, Project.ID.global)).all(),
      ).toMatchObject([{ action: "read", resource: "src/*" }])
      const saved = yield* PermissionSaved.Service
      const id = (yield* saved.list())[0]!.id
      expect(yield* saved.list()).toEqual([{ id, projectID: Project.ID.global, action: "read", resource: "src/*" }])
      yield* service.assert(assertion({ id: PermissionV2.ID.create("per_next"), resources: ["src/next.ts"] }))
      yield* saved.remove(id)
      expect(yield* saved.list()).toEqual([])
    }),
  )
})


it.effect("interrupts an in-flight auto classifier before creating a permission prompt", () => Effect.gen(function* () {
  yield* setup([{ action: "bash", resource: "*", effect: "ask" }])
  const permission = yield* PermissionV2.Service
  const started = yield* Deferred.make<void>()
  const id = SessionV2.ID.make("ses_test")
  yield* permission.setToolPermissionRequestHook!({ sessionID: id, callID: "auto-classify", run: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)) })
  const running = yield* permission.assert({ sessionID: id, action: "bash", resources: ["bun test"], source: { type: "tool", messageID: SessionMessage.ID.make("msg_auto"), callID: "auto-classify" } }).pipe(Effect.forkChild)
  yield* Deferred.await(started)
  yield* Fiber.interrupt(running)
  expect(yield* permission.list()).toEqual([])
}))

for (const source of [undefined, "classifier"] as const) it.effect(`tool grant from ${source ?? "hook"} cannot override a later deny`, () => Effect.gen(function* () {
  yield* setup([{ action: "*", resource: "*", effect: "ask" }])
  const permission = yield* PermissionV2.Service
  const input = assertion({ source: { type: "tool", messageID: "msg_grant", callID: "grant" } })
  yield* permission.setToolPermissionRequestHook!({ sessionID: input.sessionID, callID: "grant", run: () => Effect.succeed({ behavior: "allow", source }) })
  yield* permission.assert(input)
  yield* setRules([{ action: "*", resource: "*", effect: "deny" }])
  expect(yield* permission.assert(input).pipe(Effect.flip)).toBeInstanceOf(PermissionV2.BlockedError)
  expect(yield* permission.list()).toEqual([])
}))

it.effect("classifier grants are exact in action and resource and are cleared with the tool", () => Effect.gen(function* () {
  yield* setup([{ action: "*", resource: "*", effect: "ask" }])
  const permission = yield* PermissionV2.Service
  const input = assertion({ resources: ["src/*"], source: { type: "tool", messageID: "msg_scoped", callID: "scoped" } })
  const checks: string[] = []
  const run = (request: PermissionV2.Request) => Effect.sync(() => {
    checks.push(`${request.action}:${request.resources.join()}`)
    return { behavior: "allow" as const, source: "classifier" as const }
  })
  yield* permission.setToolPermissionRequestHook!({ sessionID: input.sessionID, callID: "scoped", run })
  yield* permission.assert(input)
  yield* permission.assert(input)
  yield* permission.assert({ ...input, resources: ["src/new.ts"] })
  yield* permission.assert({ ...input, action: "edit" })
  expect(checks).toEqual(["read:src/*", "read:src/new.ts", "edit:src/*"])
  yield* permission.clearToolCall!(input.sessionID, "scoped")
  yield* permission.setToolPermissionRequestHook!({ sessionID: input.sessionID, callID: "scoped", run })
  yield* permission.assert(input)
  expect(checks).toHaveLength(4)
}))

it.effect("rechecks ordinary policy denies changed by an approval hook", () => Effect.gen(function* () {
  yield* setup([{ action: "read", resource: "*", effect: "ask" }])
  const permission = yield* PermissionV2.Service
  const input = assertion({ source: { type: "tool", messageID: "msg_deny", callID: "deny" } })
  yield* permission.setToolPermissionRequestHook!({ sessionID: input.sessionID, callID: "deny", run: () => Effect.succeed({
    behavior: "allow", updatedPermissions: [{ type: "addRules", behavior: "deny", destination: "session", rules: [{ toolName: "Read" }] }],
  }) })
  expect(yield* permission.assert(input).pipe(Effect.flip)).toBeInstanceOf(PermissionV2.BlockedError)
  expect(yield* permission.list()).toEqual([])
}))

it.effect("rechecks ordinary policy while an approval is pending without saving an invalid grant", () => Effect.gen(function* () {
  yield* setup([{ action: "read", resource: "*", effect: "ask" }])
  const waiting = yield* waitForRequest({ save: ["src/*"] })
  yield* setRules([{ action: "read", resource: "*", effect: "deny" }])
  yield* waiting.service.reply({ requestID: waiting.request.id, reply: "always" })
  expect(yield* Fiber.join(waiting.fiber).pipe(Effect.flip)).toBeInstanceOf(PermissionV2.BlockedError)
  const saved = yield* PermissionSaved.Service
  expect(yield* saved.list()).toEqual([])
}))

it.effect("session permission updates preserve mode provenance for later drains", () => Effect.gen(function* () {
  yield* setup([{ action: "*", resource: "*", effect: "allow" }])
  const permission = yield* PermissionV2.Service
  const sessions = yield* SessionStore.Service
  const database = yield* Database.Service
  const input = assertion({ action: "bash", source: { type: "tool", messageID: "msg_origin", callID: "origin" } })
  yield* database.db.update(SessionTable).set({ metadata: { permissionMode: "auto" } }).where(eq(SessionTable.id, input.sessionID)).run().pipe(Effect.orDie)
  yield* sessions.setPermissions!(input.sessionID, PermissionModeRules.autoRules)
  yield* permission.setToolPermissionRequestHook!({ sessionID: input.sessionID, callID: "origin", run: () => Effect.succeed({
    behavior: "allow", updatedPermissions: [{ type: "addRules", behavior: "ask", destination: "session", rules: [{ toolName: "Read", ruleContent: ".env" }] }],
  }) })
  yield* permission.assert(input)
  const stored = yield* sessions.permissions(input.sessionID)
  expect(stored.filter((rule) => rule.origin === "mode")).toEqual([...PermissionModeRules.autoRules])
  expect(stored).toContainEqual({ action: "read", resource: ".env", effect: "ask" })
  const contexts: boolean[] = []
  yield* permission.setToolPermissionRequestHook!({ sessionID: input.sessionID, callID: "next", run: (_, context) => Effect.sync(() => {
    contexts.push(context?.explicitAsk === true)
    return undefined
  }) })
  expect(yield* permission.ask({ ...input, action: "read", resources: [".env"], source: { type: "tool", messageID: "msg_origin", callID: "next" } })).toMatchObject({ effect: "ask" })
  expect(contexts).toEqual([true])
  yield* permission.reply({ requestID: input.id, reply: "reject" })
}))
