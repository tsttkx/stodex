import { describe, expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import path from "node:path"
import { AgentV2 } from "@opencode-ai/core/agent"
import { Database } from "@opencode-ai/core/database/database"
import { Config } from "@opencode-ai/core/config"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { Location } from "@opencode-ai/core/location"
import { LocationMutation } from "@opencode-ai/core/location-mutation"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { PermissionTable } from "@opencode-ai/core/permission/sql"
import { PermissionSaved } from "@opencode-ai/core/permission/saved"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionPlan } from "@opencode-ai/core/session/plan"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionStore } from "@opencode-ai/core/session/store"
import { Tool } from "@opencode-ai/core/tool/tool"
import { eq } from "drizzle-orm"
import { tempLocationLayer } from "./fixture/location"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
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

function waitForRequest() {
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
    const fiber = yield* service.assert(assertion()).pipe(Effect.forkScoped)
    const request = yield* Deferred.await(asked)
    return { service, fiber, request }
  })
}

describe("PermissionV2", () => {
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
