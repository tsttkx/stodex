import { expect, test } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { Message, Model, SystemPart } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { Project } from "@opencode-ai/schema/project"
import { AgentV2 } from "../src/agent"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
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
import { createLLMEventPublisher } from "../src/session/runner/publish-llm-event"
import { SessionSchema } from "../src/session/schema"
import { SessionTable } from "../src/session/sql"
import { SessionStore } from "../src/session/store"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"

const parentModel = {
  id: ModelV2.ID.make("parent-model"),
  providerID: ProviderV2.ID.make("controlled"),
  variant: ModelV2.VariantID.make("high"),
}
const ownModel = {
  id: ModelV2.ID.make("own-model"),
  providerID: ProviderV2.ID.make("controlled"),
  variant: ModelV2.VariantID.make("low"),
}

function setup(directory: string) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const agents = yield* AgentV2.Service
    const store = yield* SessionStore.Service
    const unused = () => Effect.die("Unexpected external hook in context fixture")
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
        agent.mode = "subagent"
      })
      draft.update(AgentV2.ID.make("general"), (agent) => {
        agent.mode = "subagent"
      })
    })
    const parentID = SessionSchema.ID.create()
    yield* database.db
      .insert(ProjectTable)
      .values({
        id: Project.ID.global,
        worktree: AbsolutePath.make(directory),
        sandboxes: [],
      })
      .run()
    yield* database.db
      .insert(SessionTable)
      .values({
        id: parentID,
        project_id: Project.ID.global,
        slug: "fork-context",
        directory,
        title: "Context test",
        version: "test",
        agent: "build",
        model: parentModel,
        metadata: { permissionMode: "auto" },
        permission: [{ permission: "bash", pattern: "*", action: "deny" }],
      })
      .run()
    const parent = yield* store.get(parentID)
    if (!parent) return yield* Effect.die("Parent projection missing")
    const cache: CacheSafeParams = {
      systemPrompt: [SystemPart.make("PARENT_ROLE")],
      userContext: { parent: "PARENT_USER" },
      systemContext: { parent: "PARENT_SYSTEM" },
      forkContextMessages: [Message.user("PARENT_HISTORY")],
      additionalDirectoryContext: {
        additionalDirectories: [path.join(directory, "shared")],
        additionalDirectoryInstructions: true,
      },
      useExactTools: true,
      toolUseContext: {
        agent: AgentV2.ID.make("build"),
        model: Model.make({ id: "parent-model", provider: "controlled", route }),
        promptCacheKey: "PARENT_CACHE",
        thinking: { type: "enabled", budgetTokens: 1024 },
        effort: "high",
        contentReplacementState: {
          seenIds: new Set(["parent-tool"]),
          replacements: new Map([["parent-tool", "PARENT_REPLACEMENT"]]),
        },
      },
    }
    const released: SessionSchema.ID[] = []
    const prepare = (options: Partial<SessionFork.Input> = {}) =>
      SessionFork.prepare(
        {
          parent,
          prompt: Prompt.make({ text: "Inspect the assigned component" }),
          cacheSafeParams: cache,
          querySource: "agent:builtin:specialist",
          forkLabel: "Inspect",
          agent: AgentV2.ID.make("specialist"),
          useExactTools: false,
          ...options,
        },
        {
          releaseCacheSafeParams: (id) =>
            Effect.sync(() => {
              released.push(id)
            }),
        },
      ).pipe(
        Effect.provideService(Database.Service, database),
        Effect.provideService(EventV2.Service, events),
        Effect.provideService(AgentV2.Service, agents),
        Effect.provideService(SessionStore.Service, store),
        Effect.provideService(Hook.Service, hooks),
        Effect.provideService(Location.Service, location({ directory: AbsolutePath.make(directory) })),
      )
    return { parent, store, events, cache, prepare, released }
  })
}

async function fixture(body: (ctx: Effect.Success<ReturnType<typeof setup>>) => Effect.Effect<void, unknown>) {
  await using tmp = await tmpdir()
  const layer = AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionStore.node, AgentV2.node]),
    [[Database.node, Database.layerFromPath(path.join(tmp.path, "fork-context.sqlite"))]],
  )
  await Effect.runPromise(Effect.scoped(setup(tmp.path).pipe(Effect.flatMap(body), Effect.provide(layer))))
}

test.each(["fresh", "fork", undefined] as const)(
  "SessionFork persists %s context without changing inherited permissions",
  (contextMode) =>
    fixture((ctx) =>
      Effect.gen(function* () {
        const prepared = yield* ctx.prepare({ contextMode })
        const transcript = yield* ctx.store.forkTranscript(prepared.session.id)
        expect(transcript?.contextMode).toBe(contextMode)
        expect(prepared.session.parentID).toBe(ctx.parent.id)
        expect(prepared.session.agent).toBe(AgentV2.ID.make("specialist"))
        expect(prepared.session.metadata?.permissionMode).toBe("auto")
        expect(yield* ctx.store.permissions(prepared.session.id)).toEqual(yield* ctx.store.permissions(ctx.parent.id))
        expect(transcript?.additionalDirectoryContext).toEqual(ctx.cache.additionalDirectoryContext)
        expect(transcript?.agent).toBe("specialist")
        expect(transcript?.useExactTools).toBe(false)
        if (contextMode === "fresh") {
          expect(prepared.session.model).toEqual(ownModel)
          expect(transcript?.messages).toEqual([])
          expect(transcript?.systemPrompt).toEqual([])
          expect(transcript?.systemContext).toEqual({})
          expect(transcript?.userContext).toEqual({})
          expect(transcript?.runtimeOptions).toEqual({ thinking: ctx.cache.toolUseContext.thinking })
          expect(transcript?.contentReplacementState).toBeNull()
          expect(transcript?.contentReplacements).toEqual([])
          expect(transcript?.promptCacheKey).toBe(prepared.session.id)
          expect(prepared.queryParams.cacheSafeParams).toBeUndefined()
        }
        if (contextMode !== "fresh") {
          expect(prepared.session.model).toEqual(parentModel)
          expect(transcript?.messages).toEqual(ctx.cache.forkContextMessages)
          expect(transcript?.systemPrompt).toEqual(ctx.cache.systemPrompt)
          expect(transcript?.systemContext).toEqual(ctx.cache.systemContext)
          expect(transcript?.userContext).toEqual(ctx.cache.userContext)
          expect(transcript?.runtimeOptions).toEqual({ thinking: ctx.cache.toolUseContext.thinking, effort: "high" })
          expect(transcript?.contentReplacementState?.seenIds).toEqual(["parent-tool"])
          expect(transcript?.promptCacheKey).toBe("PARENT_CACHE")
          expect(prepared.queryParams.cacheSafeParams?.forkContextMessages).toEqual([])
          expect(prepared.queryParams.cacheSafeParams?.toolUseContext.contentReplacementState).not.toBe(
            ctx.cache.toolUseContext.contentReplacementState,
          )
        }
        yield* prepared.cleanup
        yield* prepared.cleanup
        expect(ctx.released).toEqual([prepared.session.id])
        expect(ctx.cache.forkContextMessages).toEqual([Message.user("PARENT_HISTORY")])
      }),
    ),
)

test("fresh model selection uses trusted override, selected agent configuration, then parent fallback", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const override = { ...ownModel, variant: ModelV2.VariantID.make("medium") }
      const selected = yield* ctx.prepare({ contextMode: "fresh", model: override })
      const own = yield* ctx.prepare({ contextMode: "fresh" })
      const fallback = yield* ctx.prepare({ contextMode: "fresh", agent: AgentV2.ID.make("general") })
      expect(selected.session.model).toEqual(override)
      expect(own.session.model).toEqual(ownModel)
      expect(fallback.session.model).toEqual(parentModel)
      yield* selected.cleanup
      yield* own.cleanup
      yield* fallback.cleanup
    }),
  ))

test.each(["fresh", "fork"] as const)("resuming %s retains its original context and model", (contextMode) =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const first = yield* ctx.prepare({ contextMode })
      const original = yield* ctx.store.forkTranscript(first.session.id)
      yield* first.cleanup
      const resumed = yield* ctx.prepare({
        id: first.session.id,
        resume: true,
        contextMode: contextMode === "fresh" ? "fork" : "fresh",
        model: { ...ownModel, variant: ModelV2.VariantID.make("max") },
        cacheSafeParams: { ...ctx.cache, forkContextMessages: [Message.user("LATER_PARENT_HISTORY")] },
      })
      expect(resumed.session.id).toBe(first.session.id)
      expect(resumed.session.model).toEqual(first.session.model)
      expect(yield* ctx.store.forkTranscript(first.session.id)).toEqual(original)
      expect(resumed.queryParams.cacheSafeParams).toBeUndefined()
      yield* resumed.cleanup
    }),
  ),
)

test("a publisher snapshot observes open text and reasoning without ending or mutating the parent stream", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const publisher = createLLMEventPublisher(ctx.events, {
        sessionID: ctx.parent.id,
        agent: "build",
        model: parentModel,
      })
      yield* publisher.publish({ type: "text-start", id: "text" })
      yield* publisher.publish({ type: "text-delta", id: "text", text: "before fork" })
      yield* publisher.publish({ type: "reasoning-start", id: "thought" })
      yield* publisher.publish({ type: "reasoning-delta", id: "thought", text: "ongoing reasoning" })
      const row = yield* ctx.store.message(publisher.messageID()!)
      if (row?.message.type !== "assistant") return yield* Effect.die("Missing assistant")
      const before = JSON.stringify(row.message)
      const snapshot = publisher.snapshot(row.message)
      expect(snapshot.content.find((part) => part.type === "text")?.text).toBe("before fork")
      expect(snapshot.content.find((part) => part.type === "reasoning")?.text).toBe("ongoing reasoning")
      expect(JSON.stringify(row.message)).toBe(before)
      expect((yield* ctx.store.message(row.message.id))?.message).toEqual(row.message)
      yield* publisher.publish({ type: "text-delta", id: "text", text: " and after fork" })
      yield* publisher.publish({ type: "reasoning-delta", id: "thought", text: " continues" })
      yield* publisher.publish({ type: "text-end", id: "text" })
      yield* publisher.publish({ type: "reasoning-end", id: "thought" })
      const completed = yield* ctx.store.message(row.message.id)
      if (completed?.message.type !== "assistant") return yield* Effect.die("Missing completed text")
      expect(completed.message.content.find((part) => part.type === "text")?.text).toBe("before fork and after fork")
      expect(completed.message.content.find((part) => part.type === "reasoning")?.text).toBe(
        "ongoing reasoning continues",
      )
      expect(snapshot.content.find((part) => part.type === "text")?.text).toBe("before fork")
    }),
  ))
