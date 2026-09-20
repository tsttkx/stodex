import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Exit, Layer } from "effect"
import { Message, Model, SystemPart } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { Project } from "@opencode-ai/schema/project"
import { AgentV2 } from "../src/agent"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { Global } from "../src/global"
import { Hook } from "../src/hook"
import { Location } from "../src/location"
import { ModelV2 } from "../src/model"
import { ProjectTable } from "../src/project/sql"
import { ProviderV2 } from "../src/provider"
import { AbsolutePath } from "../src/schema"
import { SessionFork } from "../src/session/fork"
import { SessionProjector } from "../src/session/projector"
import { Prompt } from "../src/session/prompt"
import type { CacheSafeParams } from "../src/session/runner"
import { SessionSchema } from "../src/session/schema"
import { SessionTable } from "../src/session/sql"
import { SessionStore } from "../src/session/store"
import { TeamStore } from "../src/team-store"
import { ToolOutputStore } from "../src/tool-output-store"
import { ToolRegistry } from "../src/tool/registry"
import { TeamCreateTool } from "../src/tool/team"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool, toolIdentity } from "./lib/tool"

const parentModel = {
  id: ModelV2.ID.make("lead-model"),
  providerID: ProviderV2.ID.make("controlled"),
  variant: ModelV2.VariantID.make("high"),
}
const ownModel = {
  id: ModelV2.ID.make("member-model"),
  providerID: ProviderV2.ID.make("controlled"),
  variant: ModelV2.VariantID.make("low"),
}

function setup(directory: string) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const agents = yield* AgentV2.Service
    const store = yield* SessionStore.Service
    const teams = yield* TeamStore.Service
    const registry = yield* ToolRegistry.Service
    const unused = () => Effect.die("Unexpected external hook in Team member fixture")
    const hooks = Hook.Service.of({
      hasStop: false,
      preToolUse: unused,
      postToolUse: unused,
      postToolUseFailure: unused,
      permissionDenied: unused,
      permissionRequest: unused,
      userPromptSubmit: unused,
      stop: unused,
      preCompact: unused,
      postCompact: unused,
      sessionStart: unused,
      taskCreated: unused,
      taskCompleted: unused,
      addSession: () => Effect.void,
      removeSession: () => Effect.void,
      clearSession: () => Effect.void,
      register: unused,
      unregister: () => Effect.void,
      addFunction: unused,
      removeFunction: () => Effect.void,
    })
    yield* agents.transform((draft) => {
      draft.update(AgentV2.ID.make("specialist"), (agent) => {
        agent.model = ownModel
      })
      draft.update(AgentV2.ID.make("general"), () => {})
    })
    yield* database.db
      .insert(ProjectTable)
      .values({
        id: Project.ID.global,
        worktree: AbsolutePath.make(directory),
        sandboxes: [],
      })
      .run()
    const parentID = SessionSchema.ID.create()
    yield* database.db
      .insert(SessionTable)
      .values({
        id: parentID,
        project_id: Project.ID.global,
        slug: "team-members",
        directory,
        title: "Team lead",
        version: "test",
        agent: "build",
        model: parentModel,
        metadata: { permissionMode: "auto" },
        permission: [{ permission: "bash", pattern: "*", action: "deny" }],
      })
      .run()
    const parent = yield* store.get(parentID)
    if (!parent) return yield* Effect.die("Missing Team lead")
    const cache: CacheSafeParams = {
      systemPrompt: [SystemPart.make("LEAD_ROLE")],
      userContext: { lead: "LEAD_USER_CONTEXT" },
      systemContext: { lead: "LEAD_SYSTEM_CONTEXT" },
      forkContextMessages: [Message.user("LEAD_HISTORY")],
      toolUseContext: {
        agent: AgentV2.ID.make("build"),
        model: Model.make({ id: "lead-model", provider: "controlled", route }),
        promptCacheKey: "LEAD_CACHE",
        thinking: { type: "enabled", budgetTokens: 1024 },
        effort: "high",
      },
    }
    const create = () =>
      teams.create({
        name: "research",
        leadAgentId: "team-lead@research",
        leadSessionID: parent.id,
        leadAgentType: "team-lead",
        cwd: directory,
      })
    const prepare = (options: Partial<SessionFork.Input> = {}) =>
      SessionFork.prepare(
        {
          parent,
          prompt: Prompt.make({ text: "Review the assigned component" }),
          cacheSafeParams: cache,
          querySource: "agent:builtin:specialist",
          forkLabel: "Review component",
          agent: AgentV2.ID.make("specialist"),
          teamMemberName: "worker",
          ...options,
        },
        { releaseCacheSafeParams: () => Effect.void },
      ).pipe(
        Effect.provideService(Database.Service, database),
        Effect.provideService(EventV2.Service, events),
        Effect.provideService(AgentV2.Service, agents),
        Effect.provideService(SessionStore.Service, store),
        Effect.provideService(TeamStore.Service, teams),
        Effect.provideService(Hook.Service, hooks),
        Effect.provideService(Location.Service, location({ directory: AbsolutePath.make(directory) })),
      )
    return { parent, store, teams, registry, create, prepare, cache, directory }
  })
}

async function fixture(body: (ctx: Effect.Success<ReturnType<typeof setup>>) => Effect.Effect<void, unknown>) {
  await using tmp = await tmpdir()
  const layer = AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      EventV2.node,
      SessionProjector.node,
      SessionStore.node,
      AgentV2.node,
      TeamStore.node,
      ToolRegistry.node,
      ToolRegistry.toolsNode,
      TeamCreateTool.node,
    ]),
    [
      [Database.node, Database.layerFromPath(path.join(tmp.path, "members.sqlite"))],
      [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
      [
        Location.node,
        Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(tmp.path) }))),
      ],
      [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    ],
  )
  await Effect.runPromise(Effect.scoped(setup(tmp.path).pipe(Effect.flatMap(body), Effect.provide(layer))))
}

test("Team registration allocates and persists concurrent same-name members without replacing a session", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      yield* ctx.create()
      const sessions = Array.from({ length: 8 }, () => SessionSchema.ID.create())
      yield* Effect.forEach(
        sessions,
        (sessionID) =>
          ctx.teams.addMember({
            teamName: "research",
            requestedName: "worker",
            member: {
              agentId: "worker@research",
              name: "worker",
              agentType: "general",
              sessionID,
              cwd: ctx.directory,
              joinedAt: Date.now(),
              status: "active",
            },
          }),
        { concurrency: "unbounded" },
      )
      const team = yield* ctx.teams.get("research")
      expect(team?.members).toHaveLength(9)
      expect(new Set(team?.members.map((member) => member.name.toLowerCase())).size).toBe(9)
      expect(new Set(team?.members.map((member) => member.agentId)).size).toBe(9)
      for (const sessionID of sessions) expect((yield* ctx.teams.findBySession(sessionID))?.name).toBe("research")
    }),
  ))

test("Team member preparation registers every parallel worker with its returned unique identity", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      yield* ctx.create()
      const workers = yield* Effect.forEach(Array.from({ length: 8 }), () => ctx.prepare({ teamMember: true }), {
        concurrency: "unbounded",
      })
      const team = yield* ctx.teams.get("research")
      expect(team?.members).toHaveLength(9)
      expect(new Set(workers.map((worker) => worker.agentId)).size).toBe(8)
      for (const worker of workers) {
        expect(team?.members.find((member) => member.agentId === worker.agentId)?.sessionID).toBe(worker.session.id)
        yield* worker.cleanup
      }
    }),
  ))

test("Team members start with isolated context and use override, definition, then lead model", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      yield* ctx.create()
      const override = { ...ownModel, id: ModelV2.ID.make("explicit-model") }
      const selected = yield* ctx.prepare({ teamMember: true, model: override })
      const own = yield* ctx.prepare({ teamMember: true })
      const fallback = yield* ctx.prepare({ teamMember: true, agent: AgentV2.ID.make("general") })
      expect(selected.session.model).toEqual(override)
      expect(own.session.model).toEqual(ownModel)
      expect(fallback.session.model).toEqual(parentModel)
      for (const member of [selected, own, fallback]) {
        const transcript = yield* ctx.store.forkTranscript(member.session.id)
        expect(transcript?.contextMode).toBe("fresh")
        expect(transcript?.messages).toEqual([])
        expect(transcript?.systemPrompt).toEqual([])
        expect(transcript?.userContext).toEqual({})
        expect(transcript?.systemContext).toEqual({})
        expect(transcript?.promptCacheKey).toBe(member.session.id)
        expect(member.queryParams.cacheSafeParams).toBeUndefined()
        expect(yield* ctx.store.permissions(member.session.id)).toEqual(yield* ctx.store.permissions(ctx.parent.id))
        expect(member.session.metadata?.permissionMode).toBe("auto")
        yield* member.cleanup
      }
      expect(ctx.cache.forkContextMessages).toEqual([Message.user("LEAD_HISTORY")])
    }),
  ))

test("internal maintenance forks never register as Team members", () =>
  fixture((ctx) => Effect.gen(function* () {
    yield* ctx.create()
    for (const querySource of ["side_question", "extract_memories", "session_memory", "auto_dream"] as const) {
      const child = yield* ctx.prepare({ querySource, forkLabel: querySource, teamMemberName: undefined })
      expect(yield* ctx.teams.findBySession(child.session.id)).toBeUndefined()
      expect((yield* ctx.store.forkTranscript(child.session.id))?.querySource).toBe(querySource)
      yield* child.cleanup
    }
    expect((yield* ctx.teams.findBySession(ctx.parent.id))?.members).toHaveLength(1)
  })),
)

test("unnamed teammates use their role instead of a Session ID", () =>
  fixture((ctx) => Effect.gen(function* () {
    yield* ctx.create()
    const first = yield* ctx.prepare({ teamMember: true, teamMemberName: undefined })
    const second = yield* ctx.prepare({ teamMember: true, teamMemberName: undefined })
    const team = yield* ctx.teams.findBySession(first.session.id)
    expect(team?.members.find(member => member.sessionID === first.session.id)?.name).toBe("specialist")
    expect(team?.members.find(member => member.sessionID === second.session.id)?.name).toBe("specialist-2")
    yield* first.cleanup
    yield* second.cleanup
  })),
)

test("non-Team forks retain inherited context and model", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const child = yield* ctx.prepare()
      const transcript = yield* ctx.store.forkTranscript(child.session.id)
      expect(transcript?.contextMode).toBeUndefined()
      expect(transcript?.messages).toEqual(ctx.cache.forkContextMessages)
      expect(child.session.model).toEqual(parentModel)
      expect(child.queryParams.cacheSafeParams?.systemPrompt).toEqual(ctx.cache.systemPrompt)
      yield* child.cleanup
    }),
  ))

test("legacy addMember calls cannot replace an active identity with another session", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      yield* ctx.create()
      const first = {
        agentId: "worker@research",
        name: "worker",
        agentType: "general",
        sessionID: SessionSchema.ID.create(),
        cwd: ctx.directory,
        joinedAt: Date.now(),
        status: "active" as const,
      }
      yield* ctx.teams.addMember({ teamName: "research", member: first })
      const overwritten = yield* ctx.teams
        .addMember({
          teamName: "research",
          member: { ...first, sessionID: SessionSchema.ID.create() },
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(overwritten)).toBe(true)
      expect((yield* ctx.teams.get("research"))?.members.find((member) => member.agentId === first.agentId)).toEqual(
        first,
      )
      yield* ctx.teams.addMember({ teamName: "research", member: { ...first, status: "idle" } })
      expect(
        (yield* ctx.teams.get("research"))?.members.find((member) => member.agentId === first.agentId)?.status,
      ).toBe("idle")
    }),
  ))

test("Team resume preserves its registered identity, history boundary, and model", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      yield* ctx.create()
      const first = yield* ctx.prepare({ teamMember: true })
      const original = yield* ctx.store.forkTranscript(first.session.id)
      yield* first.cleanup
      const resumed = yield* ctx.prepare({
        teamMember: true,
        id: first.session.id,
        resume: true,
        teamMemberName: "worker",
        model: parentModel,
        cacheSafeParams: { ...ctx.cache, forkContextMessages: [Message.user("LATER_LEAD_HISTORY")] },
      })
      expect(resumed.agentId).toBe(first.agentId)
      expect(resumed.session.model).toEqual(first.session.model)
      expect(yield* ctx.store.forkTranscript(first.session.id)).toEqual(original)
      expect((yield* ctx.teams.get("research"))?.members).toHaveLength(2)
      expect(resumed.queryParams.cacheSafeParams).toBeUndefined()
      yield* resumed.cleanup
    }),
  ))

test("Team names are unique across case variants and avoid reserved lead identity", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      yield* ctx.create()
      const workers = yield* Effect.forEach(
        ["worker", "WORKER", "team-lead"],
        (teamMemberName) => ctx.prepare({ teamMember: true, teamMemberName }),
        { concurrency: "unbounded" },
      )
      const team = yield* ctx.teams.get("research")
      expect(team?.members).toHaveLength(4)
      expect(new Set(team?.members.map((member) => member.name.toLowerCase())).size).toBe(4)
      expect(team?.members.find((member) => member.name === "team-lead")?.sessionID).toBe(ctx.parent.id)
      for (const worker of workers) yield* worker.cleanup
    }),
  ))

for (const workflow of ["staticWorkflow", "dynamicWorkflow"] as const) {
  for (const target of ["parent", "input"] as const) {
    test(`${workflow} ${target} keeps its existing context and model when the parent belongs to a Team`, () =>
      fixture((ctx) =>
        Effect.gen(function* () {
          yield* ctx.create()
          const metadata = { [workflow]: { runID: "preserved-workflow" } }
          const child = yield* ctx.prepare(target === "parent" ? { parent: { ...ctx.parent, metadata } } : { metadata })
          const transcript = yield* ctx.store.forkTranscript(child.session.id)
          expect(transcript?.contextMode).toBeUndefined()
          expect(transcript?.messages).toEqual(ctx.cache.forkContextMessages)
          expect(child.session.model).toEqual(parentModel)
          expect(child.queryParams.cacheSafeParams?.systemPrompt).toEqual(ctx.cache.systemPrompt)
          yield* child.cleanup
        }),
      ))
  }
}

test("Team mailbox retries preserve one message and reject changed payloads or unsafe IDs", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      yield* ctx.create()
      const request = {
        teamName: "research",
        id: "msg_team_retry",
        to: "team-lead",
        from: "worker",
        text: "Review complete",
        summary: "Review complete",
      }
      const first = yield* ctx.teams.send(request)
      const retries = yield* Effect.forEach(Array.from({ length: 4 }), () => ctx.teams.send(request), {
        concurrency: "unbounded",
      })
      for (const retry of retries) expect(retry).toEqual(first)
      expect(first.id).toBe(request.id)
      expect(yield* ctx.teams.listMessages({ teamName: "research", recipient: "team-lead" })).toEqual([first])
      for (const invalid of [
        { ...request, text: "Changed result" },
        { ...request, id: "nested/message" },
      ]) {
        expect(Exit.isFailure(yield* ctx.teams.send(invalid).pipe(Effect.exit))).toBe(true)
      }
      expect(yield* ctx.teams.listMessages({ teamName: "research", recipient: "team-lead" })).toEqual([first])
    }),
  ))

test("TeamCreate rejects a member creating a nested team", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      yield* ctx.create()
      const child = yield* ctx.prepare({ teamMember: true })
      const result = yield* settleTool(ctx.registry, {
        sessionID: child.session.id,
        ...toolIdentity,
        call: { type: "tool-call", id: "nested-team", name: "TeamCreate", input: { team_name: "nested" } },
      })
      expect(result.result.type).toBe("error")
      expect(result.result.value).toContain("already")
      expect((yield* ctx.teams.list()).map((team) => team.name)).toEqual(["research"])
      expect((yield* ctx.teams.findBySession(child.session.id))?.name).toBe("research")
      yield* child.cleanup
    }),
  ))

test("concurrent TeamCreate calls with different names admit one team per lead", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const attempts = yield* Effect.forEach(
        ["alpha", "beta", "gamma", "delta"],
        (name) =>
          settleTool(ctx.registry, {
            sessionID: ctx.parent.id,
            ...toolIdentity,
            call: { type: "tool-call", id: `create-${name}`, name: "TeamCreate", input: { team_name: name } },
          }),
        { concurrency: "unbounded" },
      )
      expect(attempts.filter((attempt) => attempt.result.type !== "error")).toHaveLength(1)
      expect(attempts.filter((attempt) => attempt.result.type === "error")).toHaveLength(3)
      expect(yield* ctx.teams.list()).toHaveLength(1)
      expect((yield* ctx.teams.findByLeadSession(ctx.parent.id))?.leadSessionID).toBe(ctx.parent.id)
    }),
  ))
