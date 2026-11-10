import { expect, test } from "bun:test"
import path from "node:path"
import { DateTime, Deferred, Effect, Exit, Fiber } from "effect"
import { Message, Model, ToolDefinition } from "@stodex-ai/llm"
import { RequestAdmission } from "@stodex-ai/llm/route"
import { route } from "@stodex-ai/llm/protocols/openai-chat"
import { Project } from "@stodex-ai/schema/project"
import { AgentV2 } from "../src/agent"
import { Config } from "../src/config"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { FSUtil } from "../src/fs-util"
import { Global } from "../src/global"
import { Hook } from "../src/hook"
import { ModelV2 } from "../src/model"
import { ProjectTable } from "../src/project/sql"
import { ProviderV2 } from "../src/provider"
import { AbsolutePath } from "../src/schema"
import { SessionEvent } from "../src/session/event"
import { SessionInput } from "../src/session/input"
import { SessionMessage } from "../src/session/message"
import { SessionProjector } from "../src/session/projector"
import type { CacheSafeParams, QueryParams } from "../src/session/runner"
import { SessionMemoryMaintenance } from "../src/session/runner/session-memory-maintenance"
import { SessionSchema } from "../src/session/schema"
import { SessionTable } from "../src/session/sql"
import { SessionStore } from "../src/session/store"
import { ReadState } from "../src/tool/read-state"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"

const tokens = (input: number) => ({ input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
const modelRef = { id: ModelV2.ID.make("memory-model"), providerID: ProviderV2.ID.make("controlled") }
const notes = (label: string) => `# Current State\n_State_\nVerified ${label}.\n`

function setup(directory: string) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const fs = yield* FSUtil.Service
    const agents = yield* AgentV2.Service
    const readState = yield* ReadState.Service
    const store = yield* SessionStore.Service
    const global = Global.make({ home: path.join(directory, "home"), config: path.join(directory, "config") })
    const config = Config.Service.of({
      entries: () =>
        Effect.succeed([
          new Config.Document({ type: "document", info: Config.Info.make({ autoMemoryEnabled: true }) }),
        ]),
    })
    const unused = () => Effect.die("Unexpected hook in controlled memory fork")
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
    const parentID = SessionSchema.ID.create()
    yield* database.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make(directory), sandboxes: [] })
      .run()
    yield* database.db
      .insert(SessionTable)
      .values({
        id: parentID,
        project_id: Project.ID.global,
        slug: "memory-maintenance",
        directory,
        title: "Memory maintenance",
        version: "test",
        agent: "build",
        model: modelRef,
      })
      .run()
    const parent = yield* store.get(parentID)
    if (!parent) return yield* Effect.die("Parent projection missing")
    yield* fs.writeWithDirs(
      path.join(global.config, "session-memory", "config", "template.md"),
      "# Current State\n_State_\n",
    )
    yield* fs.writeWithDirs(
      path.join(global.config, "session-memory", "config", "prompt.md"),
      "NOTES={{notesPath}}\n{{currentNotes}}",
    )
    const dependencies = {
      config,
      events,
      fs,
      global,
      agents,
      database,
      hooks,
      readState,
      store,
      location: location({ directory: AbsolutePath.make(directory) }),
    }
    const memory = SessionMemoryMaintenance.make(dependencies)
    const calls: string[] = []
    const priorities: (string | undefined)[] = []
    const paths: string[] = []
    const seeds: string[] = []
    const released: SessionSchema.ID[] = []
    let active = 0
    let maxActive = 0
    const input = (
      label: string,
      count: number,
      options: {
        gate?: Deferred.Deferred<void>
        started?: Deferred.Deferred<void>
        edited?: Deferred.Deferred<void>
        finishGate?: Deferred.Deferred<void>
        failEdit?: boolean
        noEdit?: boolean
        empty?: boolean
        assistantError?: boolean
        outputLimit?: boolean
      } = {},
    ) => {
      const history = [
        SessionMessage.Assistant.make({
          id: SessionMessage.ID.make(`msg_memory_${label}`),
          type: "assistant",
          agent: "build",
          model: modelRef,
          tokens: tokens(count),
          finish: "stop",
          content: [SessionMessage.AssistantText.make({ type: "text", id: `text-${label}`, text: label })],
          time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
        }),
      ]
      const cacheSafeParams: CacheSafeParams = {
        systemPrompt: [],
        userContext: {},
        systemContext: {},
        forkContextMessages: [Message.user(label)],
        toolUseContext: {
          agent: AgentV2.ID.make("build"),
          model: Model.make({ id: "memory-model", provider: "controlled", route }),
          promptCacheKey: label,
        },
      }
      return {
        parent,
        messages: history,
        cacheSafeParams,
        runner: {
          releaseCacheSafeParams: (sessionID: SessionSchema.ID) =>
            Effect.sync(() => {
              released.push(sessionID)
            }),
          query: (query: QueryParams) =>
            Effect.gen(function* () {
              calls.push(label)
              active++
              maxActive = Math.max(maxActive, active)
              expect(query.querySource).toBe("session_memory")
              priorities.push(yield* RequestAdmission.Priority)
              const admitted = yield* SessionInput.promoteSteerInputs(
                database.db,
                events,
                query.sessionID,
                Number.MAX_SAFE_INTEGER,
              )
              const prompt = admitted[0]?.prompt.text
              if (!prompt?.startsWith("NOTES=")) return yield* Effect.die("Missing memory notes prompt")
              const target = prompt.split("\n")[0]!.slice("NOTES=".length)
              paths.push(target)
              seeds.push(yield* fs.readFileString(target))
              const entry = yield* readState.get({
                sessionID: query.sessionID,
                agent: AgentV2.ID.make("build"),
                path: target,
              })
              expect(entry?.isPartialView).toBe(false)
              const decision = yield* query.canUseTool!(
                ToolDefinition.make({ name: "edit", description: "Edit notes", inputSchema: { type: "object" } }),
                { path: target },
              )
              expect(decision.behavior).toBe("allow")
              if (options.started) yield* Deferred.succeed(options.started, undefined)
              if (options.gate) yield* Deferred.await(options.gate)
              const assistantMessageID = SessionMessage.ID.create()
              const base = { sessionID: query.sessionID, assistantMessageID, timestamp: DateTime.makeUnsafe(2) }
              yield* events.publish(SessionEvent.Step.Started, { ...base, agent: "build", model: modelRef })
              if (!options.noEdit) {
                yield* events.publish(SessionEvent.Tool.Input.Started, {
                  ...base,
                  callID: "edit-success",
                  name: "edit",
                })
                yield* events.publish(SessionEvent.Tool.Called, {
                  ...base,
                  callID: "edit-success",
                  tool: "edit",
                  input: { path: target },
                  provider: { executed: false },
                })
                yield* fs.writeWithDirs(target, options.empty ? " \n" : notes(label))
                yield* events.publish(SessionEvent.Tool.Success, {
                  ...base,
                  callID: "edit-success",
                  structured: {},
                  content: [],
                  provider: { executed: false },
                })
              }
              if (options.edited) yield* Deferred.succeed(options.edited, undefined)
              if (options.finishGate) yield* Deferred.await(options.finishGate)
              if (options.failEdit) {
                yield* events.publish(SessionEvent.Tool.Input.Started, { ...base, callID: "edit-failed", name: "edit" })
                yield* events.publish(SessionEvent.Tool.Called, {
                  ...base,
                  callID: "edit-failed",
                  tool: "edit",
                  input: { path: target },
                  provider: { executed: false },
                })
                yield* events.publish(SessionEvent.Tool.Failed, {
                  ...base,
                  callID: "edit-failed",
                  error: { type: "unknown", message: "Old text not found" },
                  provider: { executed: false },
                })
              }
              yield* events.publish(SessionEvent.Step.Ended, {
                ...base,
                finish: "tool-calls",
                cost: 0,
                tokens: tokens(1),
              })
              // A later clean assistant must not hide a failed edit from an earlier turn.
              const final = {
                sessionID: query.sessionID,
                assistantMessageID: SessionMessage.ID.create(),
                timestamp: DateTime.makeUnsafe(3),
              }
              yield* events.publish(SessionEvent.Step.Started, { ...final, agent: "build", model: modelRef })
              if (options.assistantError)
                yield* events.publish(SessionEvent.Step.Failed, {
                  ...final,
                  error: { type: "unknown", message: "Memory provider failed" },
                })
              else
                yield* events.publish(SessionEvent.Step.Ended, {
                  ...final,
                  finish: options.outputLimit ? "length" : "stop",
                  cost: 0,
                  tokens: tokens(1),
                })
            }).pipe(
              Effect.orDie,
              Effect.ensuring(
                Effect.sync(() => {
                  active--
                }),
              ),
            ),
        },
      }
    }
    return {
      parent,
      memory,
      input,
      calls,
      priorities,
      paths,
      seeds,
      released,
      fs,
      store,
      fresh: () => SessionMemoryMaintenance.make(dependencies),
      maxActive: () => maxActive,
    }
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
      FSUtil.node,
      AgentV2.node,
      ReadState.node,
    ]),
    [[Database.node, Database.layerFromPath(path.join(tmp.path, "session-memory.sqlite"))]],
  )
  await Effect.runPromise(
    Effect.scoped(setup(tmp.path).pipe(Effect.flatMap(body), Effect.provide(layer), Effect.timeout("15 seconds"))),
  )
}

test("failed edits cannot publish partial session memory or consume its coverage threshold", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const target = ctx.memory.memoryPath(ctx.parent.id)
      yield* ctx.fs.writeWithDirs(target, notes("old-disk"))
      const failed = ctx.input("partial", 12_000, { failEdit: true })
      yield* ctx.memory.extract(failed)
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBeUndefined()
      expect(ctx.memory.lastSummarizedMessageID(ctx.parent.id)).toBeUndefined()
      expect(yield* ctx.fs.readFileStringSafe(target)).toBe(notes("old-disk"))
      yield* ctx.memory.extract(ctx.input("retry", 12_000))
      expect(ctx.calls).toEqual(["partial", "retry"])
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBe(notes("retry"))
      expect(ctx.memory.lastSummarizedMessageID(ctx.parent.id)).toBe(SessionMessage.ID.make("msg_memory_retry"))
    }),
  ))

test("only a successfully settled extraction exposes memory, including after cold service creation", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const target = ctx.memory.memoryPath(ctx.parent.id)
      yield* ctx.fs.writeWithDirs(target, notes("unverified-disk"))
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBeUndefined()
      const edited = yield* Deferred.make<void>()
      const finishGate = yield* Deferred.make<void>()
      const fiber = yield* ctx.memory
        .extract(ctx.input("complete", 12_000, { edited, finishGate }))
        .pipe(Effect.forkChild)
      yield* Deferred.await(edited)
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBeUndefined()
      expect(yield* ctx.fs.readFileStringSafe(target)).toBe(notes("unverified-disk"))
      expect(ctx.paths[0]).not.toBe(target)
      yield* Deferred.succeed(finishGate, undefined)
      yield* Fiber.join(fiber)
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBe(notes("complete"))
      expect(yield* ctx.fs.readFileStringSafe(target)).toBe(notes("complete"))
      expect(yield* ctx.fresh().memory(ctx.parent.id)).toBeUndefined()
      expect(ctx.released).toHaveLength(1)
    }),
  ))

test("extract coalesces queued snapshots to the current extraction and latest pending input", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const first = yield* ctx.memory.extract(ctx.input("first", 12_000, { started, gate })).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* ctx.memory.extract(ctx.input("obsolete-one", 18_000))
      yield* ctx.memory.extract(ctx.input("obsolete-two", 24_000))
      yield* ctx.memory.extract(ctx.input("latest", 30_000))
      expect(ctx.calls).toEqual(["first"])
      const waiting = yield* ctx.memory.waitForExtraction(ctx.parent.id).pipe(Effect.forkChild)
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(waiting)
      expect(ctx.calls).toEqual(["first", "latest"])
      expect(ctx.maxActive()).toBe(1)
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBe(notes("latest"))
      expect(ctx.memory.lastSummarizedMessageID(ctx.parent.id)).toBe(SessionMessage.ID.make("msg_memory_latest"))
    }),
  ))

test("reset clears coverage and pending work and invalidates an extraction already in flight", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      yield* ctx.memory.extract(ctx.input("baseline", 50_000))
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const old = yield* ctx.memory.extract(ctx.input("stale", 60_000, { started, gate })).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* ctx.memory.extract(ctx.input("stale-pending", 65_000))
      yield* ctx.memory.resetLastSummarizedMessageID(ctx.parent.id)
      expect(ctx.memory.lastSummarizedMessageID(ctx.parent.id)).toBeUndefined()
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBeUndefined()
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(old)
      expect(ctx.calls).toEqual(["baseline", "stale"])
      expect(ctx.memory.lastSummarizedMessageID(ctx.parent.id)).toBeUndefined()
      expect(yield* ctx.fs.readFileStringSafe(ctx.memory.memoryPath(ctx.parent.id))).toBe(notes("baseline"))
      yield* ctx.memory.extract(ctx.input("after-reset", 12_000))
      expect(ctx.calls).toEqual(["baseline", "stale", "after-reset"])
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBe(notes("after-reset"))
    }),
  ))

test("forced summarize owns the same serial extraction lane as automatic maintenance", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const force = yield* ctx.memory.summarize(ctx.input("forced", 1_000, { started, gate })).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      const automatic = yield* ctx.memory.extract(ctx.input("automatic", 20_000)).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      expect(ctx.calls).toEqual(["forced"])
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(force)
      yield* Fiber.join(automatic)
      yield* ctx.memory.waitForExtraction(ctx.parent.id)
      expect(ctx.calls).toEqual(["forced", "automatic"])
      expect(ctx.maxActive()).toBe(1)
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBe(notes("automatic"))
    }),
  ))

test("forced summarize reports failed edits even when its last assistant stopped normally", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const exit = yield* ctx.memory.summarize(ctx.input("failed-force", 1_000, { failEdit: true })).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBeUndefined()
      expect(ctx.memory.lastSummarizedMessageID(ctx.parent.id)).toBeUndefined()
    }),
  ))

test("a failed refresh preserves the successful disk and cursor while revoking its cached memory", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      yield* ctx.memory.extract(ctx.input("verified", 12_000))
      const cursor = ctx.memory.lastSummarizedMessageID(ctx.parent.id)
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBe(notes("verified"))
      yield* ctx.memory.extract(ctx.input("failed-refresh", 18_000, { failEdit: true }))
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBeUndefined()
      expect(ctx.memory.lastSummarizedMessageID(ctx.parent.id)).toBe(cursor)
      expect(yield* ctx.fs.readFileStringSafe(ctx.memory.memoryPath(ctx.parent.id))).toBe(notes("verified"))
      yield* ctx.memory.extract(ctx.input("recovered-refresh", 18_000))
      expect(ctx.calls).toEqual(["verified", "failed-refresh", "recovered-refresh"])
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBe(notes("recovered-refresh"))
    }),
  ))

test.each(["assistantError", "outputLimit", "noEdit", "empty"] as const)(
  "forced memory extraction rejects %s without publishing its working file",
  (outcome) =>
    fixture((ctx) =>
      Effect.gen(function* () {
        const target = ctx.memory.memoryPath(ctx.parent.id)
        yield* ctx.fs.writeWithDirs(target, notes("saved"))
        const exit = yield* ctx.memory.summarize(ctx.input(outcome, 1_000, { [outcome]: true })).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        expect(yield* ctx.memory.memory(ctx.parent.id)).toBeUndefined()
        expect(ctx.memory.lastSummarizedMessageID(ctx.parent.id)).toBeUndefined()
        expect(yield* ctx.fs.readFileStringSafe(target)).toBe(notes("saved"))
      }),
    ),
)

test("forced summaries wait behind an active extraction and never overlap one another", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const first = yield* ctx.memory
        .extract(ctx.input("automatic-first", 12_000, { started, gate }))
        .pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* ctx.memory.extract(ctx.input("superseded-by-force", 18_000))
      const forceStarted = yield* Deferred.make<void>()
      const forceGate = yield* Deferred.make<void>()
      const forceOne = yield* ctx.memory
        .summarize(ctx.input("force-one", 20_000, { started: forceStarted, gate: forceGate }))
        .pipe(Effect.forkChild)
      const forceTwo = yield* ctx.memory.summarize(ctx.input("force-two", 22_000)).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      expect(ctx.calls).toEqual(["automatic-first"])
      yield* Deferred.succeed(gate, undefined)
      yield* Deferred.await(forceStarted)
      const automatic = yield* ctx.memory.extract(ctx.input("automatic-after-force", 30_000)).pipe(Effect.forkChild)
      expect(ctx.calls).toEqual(["automatic-first", "force-one"])
      yield* Deferred.succeed(forceGate, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(forceOne)
      yield* Fiber.join(forceTwo)
      yield* Fiber.join(automatic)
      yield* ctx.memory.waitForExtraction(ctx.parent.id)
      expect(ctx.calls).toEqual(["automatic-first", "force-one", "force-two", "automatic-after-force"])
      expect(ctx.priorities).toEqual([undefined, "foreground", "foreground", undefined])
      expect(ctx.maxActive()).toBe(1)
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBe(notes("automatic-after-force"))
    }),
  ))

test("an old extraction failure after reset cannot erase newly queued memory", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      yield* ctx.memory.extract(ctx.input("before-reset", 50_000))
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const old = yield* ctx.memory
        .extract(ctx.input("failed-old-generation", 60_000, { started, gate, failEdit: true }))
        .pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* ctx.memory.resetLastSummarizedMessageID(ctx.parent.id)
      yield* ctx.memory.extract(ctx.input("new-generation", 12_000))
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(old)
      expect(ctx.calls).toEqual(["before-reset", "failed-old-generation", "new-generation"])
      expect(ctx.maxActive()).toBe(1)
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBe(notes("new-generation"))
      expect(ctx.memory.lastSummarizedMessageID(ctx.parent.id)).toBe(
        SessionMessage.ID.make("msg_memory_new-generation"),
      )
      expect(yield* ctx.fs.readFileStringSafe(ctx.memory.memoryPath(ctx.parent.id))).toBe(notes("new-generation"))
    }),
  ))

test("cancelling a queued forced summary releases its wait without cancelling automatic extraction", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const automatic = yield* ctx.memory
        .extract(ctx.input("running", 12_000, { started, gate }))
        .pipe(Effect.forkChild)
      yield* Deferred.await(started)
      const forced = yield* ctx.memory.summarize(ctx.input("cancelled-force", 18_000)).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Fiber.interrupt(forced)
      yield* ctx.memory.extract(ctx.input("latest-after-cancel", 24_000))
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(automatic)
      expect(ctx.calls).toEqual(["running", "latest-after-cancel"])
      expect(ctx.maxActive()).toBe(1)
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBe(notes("latest-after-cancel"))
    }),
  ))

test("an extract effect created before reset cannot admit its old snapshot when scheduled later", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      yield* ctx.memory.extract(ctx.input("before-delayed-reset", 12_000))
      const delayed = ctx.memory.extract(ctx.input("delayed-old-snapshot", 30_000))
      yield* ctx.memory.resetLastSummarizedMessageID(ctx.parent.id)
      yield* delayed
      expect(ctx.calls).toEqual(["before-delayed-reset"])
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBeUndefined()
      expect(ctx.memory.lastSummarizedMessageID(ctx.parent.id)).toBeUndefined()
      yield* ctx.memory.extract(ctx.input("newly-scheduled", 12_000))
      expect(ctx.calls).toEqual(["before-delayed-reset", "newly-scheduled"])
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBe(notes("newly-scheduled"))
    }),
  ))

test("a forced summary captured before reset cannot consume the new generation's pending snapshot", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const stale = ctx.memory.summarize(ctx.input("old-force", 12_000))
      yield* ctx.memory.resetLastSummarizedMessageID(ctx.parent.id)
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const running = yield* ctx.memory.extract(ctx.input("current", 12_000, { started, gate })).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* ctx.memory.extract(ctx.input("latest", 24_000))
      const waiting = yield* stale.pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(waiting)
      yield* Fiber.join(running)
      expect(ctx.calls).toEqual(["current", "latest"])
      expect(ctx.maxActive()).toBe(1)
      expect(yield* ctx.fs.readFileString(ctx.memory.memoryPath(ctx.parent.id))).toBe(notes("latest"))
    }),
  ))

test("cancelling a forced summary preserves an automatic snapshot queued before it", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const automatic = yield* ctx.memory
        .extract(ctx.input("running-before-force", 12_000, { started, gate }))
        .pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* ctx.memory.extract(ctx.input("pending-before-force", 18_000))
      const forced = yield* ctx.memory.summarize(ctx.input("cancelled-queued-force", 24_000)).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Fiber.interrupt(forced)
      expect(ctx.calls).toEqual(["running-before-force"])
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(automatic)
      yield* ctx.memory.waitForExtraction(ctx.parent.id)
      expect(ctx.calls).toEqual(["running-before-force", "pending-before-force"])
      expect(ctx.maxActive()).toBe(1)
      expect(yield* ctx.memory.memory(ctx.parent.id)).toBe(notes("pending-before-force"))
      expect(ctx.memory.lastSummarizedMessageID(ctx.parent.id)).toBe(
        SessionMessage.ID.make("msg_memory_pending-before-force"),
      )
    }),
  ))

test.each([false, true])(
  "a successful forced summary supersedes its earlier pending snapshot and preserves a later one: %s",
  (later) =>
    fixture((ctx) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const gate = yield* Deferred.make<void>()
        const automatic = yield* ctx.memory
          .extract(ctx.input("initial-snapshot", 12_000, { started, gate }))
          .pipe(Effect.forkChild)
        yield* Deferred.await(started)
        // This snapshot would still pass the token threshold after the forced update.
        yield* ctx.memory.extract(ctx.input("superseded-snapshot", 30_000))
        const forceStarted = yield* Deferred.make<void>()
        const forceGate = yield* Deferred.make<void>()
        const forced = yield* ctx.memory
          .summarize(ctx.input("successful-force", 20_000, { started: forceStarted, gate: forceGate }))
          .pipe(Effect.forkChild)
        yield* Effect.yieldNow
        expect(ctx.calls).toEqual(["initial-snapshot"])
        yield* Deferred.succeed(gate, undefined)
        yield* Deferred.await(forceStarted)
        const subsequent = later
          ? yield* ctx.memory.extract(ctx.input("later-snapshot", 40_000)).pipe(Effect.forkChild)
          : undefined
        yield* Effect.yieldNow
        expect(ctx.calls).toEqual(["initial-snapshot", "successful-force"])
        yield* Deferred.succeed(forceGate, undefined)
        yield* Fiber.join(forced)
        yield* Fiber.join(automatic)
        if (subsequent) yield* Fiber.join(subsequent)
        yield* ctx.memory.waitForExtraction(ctx.parent.id)
        expect(ctx.calls).toEqual(
          later ? ["initial-snapshot", "successful-force", "later-snapshot"] : ["initial-snapshot", "successful-force"],
        )
        expect(ctx.maxActive()).toBe(1)
        const latest = later ? "later-snapshot" : "successful-force"
        expect(yield* ctx.memory.memory(ctx.parent.id)).toBe(notes(latest))
        expect(ctx.memory.lastSummarizedMessageID(ctx.parent.id)).toBe(SessionMessage.ID.make(`msg_memory_${latest}`))
        expect(yield* ctx.fs.readFileStringSafe(ctx.memory.memoryPath(ctx.parent.id))).toBe(notes(latest))
      }),
    ),
)

test("memory seeds require a current-generation cursor and never reuse unverified disk history after reset or restart", () =>
  fixture((ctx) =>
    Effect.gen(function* () {
      const target = ctx.memory.memoryPath(ctx.parent.id)
      yield* ctx.fs.writeWithDirs(target, notes("unverified-old-tail"))
      const first = ctx.input("first-verified", 12_000)
      yield* ctx.memory.extract(first)
      expect(ctx.seeds[0]).not.toContain("unverified-old-tail")
      const second = ctx.input("second-verified", 20_000)
      yield* ctx.memory.extract({ ...second, messages: [...first.messages, ...second.messages] })
      expect(ctx.seeds[1]).toBe(notes("first-verified"))
      yield* ctx.memory.resetLastSummarizedMessageID(ctx.parent.id)
      expect(yield* ctx.fs.readFileString(target)).toBe(notes("second-verified"))
      const restored = ctx.input("restored-full-tail", 30_000)
      yield* ctx.memory.extract({
        ...restored,
        messages: [...first.messages, ...second.messages, ...restored.messages],
      })
      expect(ctx.seeds[2]).not.toContain("second-verified")
      const fresh = ctx.fresh()
      yield* fresh.extract(ctx.input("after-restart", 40_000))
      expect(ctx.seeds[3]).not.toContain("restored-full-tail")
      yield* fresh.extract(ctx.input("cursor-not-in-view", 50_000))
      expect(ctx.seeds[4]).not.toContain("after-restart")
      expect(yield* fresh.memory(ctx.parent.id)).toBe(notes("cursor-not-in-view"))
    }),
  ))
