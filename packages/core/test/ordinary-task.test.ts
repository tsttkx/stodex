import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Schema, Stream } from "effect"
import { eq } from "drizzle-orm"
import { LLMClient, LLMEvent, LLMResponse, Model, type LLMRequest } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { AgentV2 } from "../src/agent"
import { BackgroundJob } from "../src/background-job"
import { Config } from "../src/config"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNodePlatform } from "../src/effect/app-node-platform"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { Global } from "../src/global"
import { Hook } from "../src/hook"
import { Location } from "../src/location"
import { LocationServiceMap } from "../src/location-service-map"
import { ModelV2 } from "../src/model"
import { PermissionV2 } from "../src/permission"
import { ProviderV2 } from "../src/provider"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionAgentTask } from "../src/session/agent-task"
import { SessionEvent } from "../src/session/event"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { SessionInput } from "../src/session/input"
import { SessionMessage } from "../src/session/message"
import { OrdinaryTask } from "../src/session/ordinary-task"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionRunnerModel } from "../src/session/runner/model"
import { SessionRunner } from "../src/session/runner"
import { SessionSchema } from "../src/session/schema"
import { SessionAgentTaskTable, SessionInputTable, SessionTable } from "../src/session/sql"
import { SessionStore } from "../src/session/store"
import { Snapshot } from "../src/snapshot"
import { SystemContextBuiltIns } from "../src/system-context/builtins"
import { tmpdir } from "./fixture/tmpdir"

const final = (id: string, text: string): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }), LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text }),
  LLMEvent.textEnd({ id }), LLMEvent.stepFinish({ index: 0, reason: "stop" }), LLMEvent.finish({ reason: "stop" }),
]

/** Only provider output and hook barriers are controlled. All task execution, admission and settlement use production services. */
function fixture(options: {
  prepare?: boolean
  child?: boolean
  completion?: boolean
  failure?: boolean
  compact?: boolean
  contextMode?: "fresh" | "fork"
  childResponses?: ReadonlyArray<ReadonlyArray<LLMEvent>>
} = {}) {
  const requests: LLMRequest[] = []
  const preparations: SessionSchema.ID[] = []
  const childSource = options.contextMode === "fork" ? "agent:builtin:build" : "agent:builtin:general"
  const parentResponses: ReadonlyArray<LLMEvent>[] = []
  const prepared = Deferred.makeUnsafe<SessionSchema.ID>()
  const prepareGate = Deferred.makeUnsafe<void>()
  const childStarted = Deferred.makeUnsafe<void>()
  const childGate = Deferred.makeUnsafe<void>()
  const childInterrupted = Deferred.makeUnsafe<void>()
  const completion = Deferred.makeUnsafe<void>()
  const completeGate = Deferred.makeUnsafe<void>()
  const compactStarted = Deferred.makeUnsafe<void>()
  const compactGate = Deferred.makeUnsafe<void>()
  const model = Model.make({ id: "controlled-task", provider: "controlled", route })
  const client = Layer.succeed(LLMClient.Service, LLMClient.Service.of({
    prepare: () => Effect.die("The controlled provider does not prepare HTTP requests"),
    stream: (request) => Stream.unwrap(Effect.gen(function* () {
      requests.push(request)
      if (request.querySource === "compact" && options.compact) {
        yield* Deferred.succeed(compactStarted, undefined)
        yield* Deferred.await(compactGate)
        return Stream.fromIterable(final("task-summary", "## Objective\n- Inspect the parser and report findings.\n## Next Move\n1. Finish the parser inspection and return its report."))
      }
      if (request.querySource === "session_memory") {
        if (requests.filter((item) => item.querySource === "session_memory").length > 1)
          return Stream.fromIterable(final("memory-updated", "Session memory updated."))
        const prompt = request.messages.filter((message) => message.role === "user").at(-1)?.content
          .flatMap((part) => part.type === "text" ? [part.text] : []).join("\n") ?? ""
        const draft = /Use the Edit tool with path: (.+)/.exec(prompt)?.[1]?.trim()
        if (!draft) return yield* Effect.die("Expected a session memory draft path")
        const current = yield* Effect.promise(() => Bun.file(draft).text())
        return Stream.fromIterable([
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "memory-draft-edit", name: "edit", input: {
            path: draft, oldString: current, newString: `${current}\nParser inspection completed.\n`,
          } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
        ])
      }
      if (request.querySource === childSource) {
        yield* Deferred.succeed(childStarted, undefined)
        if (options.child) yield* Deferred.await(childGate).pipe(Effect.onInterrupt(() => Deferred.succeed(childInterrupted, undefined)))
        if (options.failure) return Stream.fromIterable([
          LLMEvent.stepStart({ index: 0 }), LLMEvent.providerError({ message: "Controlled Task provider failure" }),
        ])
        if (options.childResponses) return Stream.fromIterable(
          options.childResponses[requests.filter((item) => item.querySource === childSource).length - 1] ??
          [LLMEvent.providerError({ message: "Unexpected extra Task provider turn" })],
        )
        return Stream.fromIterable(final("child-result", "Inspected the parser."))
      }
      if (request.querySource === "repl_main_thread" && requests.filter((item) => item.querySource === "repl_main_thread").length === 1)
        return Stream.fromIterable<LLMEvent>([
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "lifecycle-task", name: "Task", input: {
            name: "inspect-parser", description: "Inspect parser", prompt: "Inspect the parser and report findings.",
            subagent_type: options.contextMode === "fork" ? "fork" : "general", run_in_background: true,
          } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
        ])
      if (request.querySource === "repl_main_thread" && parentResponses.length > 0)
        return Stream.fromIterable(parentResponses.shift()!)
      return Stream.fromIterable(final("parent-result", "Acknowledged."))
    })),
    generate: () => Effect.succeed(LLMResponse.fromEvents(final("generated", "Task lifecycle"))!),
  }))
  const hooks = Layer.succeed(Hook.Service, Hook.Service.of({
    hasStop: false,
    preToolUse: () => Effect.succeed({ executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: [] }),
    postToolUse: () => Effect.succeed({ executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: [] }),
    postToolUseFailure: () => Effect.succeed({ executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: [] }),
    permissionDenied: () => Effect.succeed({ executions: [], retry: false }),
    permissionRequest: () => Effect.succeed({ executions: [] }),
    userPromptSubmit: () => Effect.succeed({ executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: [] }),
    stop: () => Effect.succeed({ executions: [], blockingErrors: [], preventContinuation: false, aborted: false }),
    preCompact: () => Effect.succeed({ executions: [] }), postCompact: () => Effect.succeed({ executions: [] }),
    sessionStart: () => Effect.succeed({ executions: [], additionalContexts: [], watchPaths: [] }),
    subagentStart: (input) => Effect.gen(function* () {
      preparations.push(input.sessionID)
      yield* Deferred.succeed(prepared, input.sessionID)
      if (options.prepare) yield* Deferred.await(prepareGate)
      return { executions: [], blockingErrors: [], preventContinuation: false, additionalContexts: [] }
    }),
    subagentStop: () => Effect.gen(function* () {
      yield* Deferred.succeed(completion, undefined)
      if (options.completion) yield* Deferred.await(completeGate)
      return { executions: [], blockingErrors: [], preventContinuation: false, aborted: false }
    }),
    taskCreated: () => Effect.succeed({ executions: [], blockingErrors: [] }),
    taskCompleted: () => Effect.succeed({ executions: [], blockingErrors: [] }),
    addSession: () => Effect.void, removeSession: () => Effect.void, clearSession: () => Effect.void,
    register: () => Effect.die("No external hooks in this fixture"), unregister: () => Effect.void,
    addFunction: () => Effect.die("No external hooks in this fixture"), removeFunction: () => Effect.void,
  }))
  const setup = Effect.gen(function* () {
    const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) => Effect.promise(() => temp[Symbol.asyncDispose]()))
    const layer = AppNodeBuilder.build(LayerNode.group([
      Database.node, BackgroundJob.node, EventV2.node, SessionProjector.node, SessionStore.node,
      SessionV2.node, SessionExecutionLocal.node, LocationServiceMap.node,
    ]), [
      [LayerNodePlatform.llmClient, client],
      [SessionRunnerModel.node, SessionRunnerModel.layerWith(() => Effect.succeed(model), undefined, () => [])],
      [Snapshot.node, Snapshot.noopLayer], [SystemContextBuiltIns.node, Layer.empty],
      [Global.node, Global.layerWith({ config: path.join(temp.path, "config"), data: path.join(temp.path, "data") })],
      [Config.node, Layer.succeed(Config.Service, Config.Service.of({ entries: () => Effect.succeed([
        new Config.Document({ type: "document", path: path.join(temp.path, "config.json"), info: new Config.Info({
          autoMemoryEnabled: false, autoDreamEnabled: false,
        }) }),
      ]) }))],
      [Hook.node, hooks], [SessionExecution.node, SessionExecutionLocal.node],
    ])
    return { layer, location: Location.Ref.make({ directory: AbsolutePath.make(temp.path) }) }
  })
  const services = Effect.gen(function* () {
    const session = yield* SessionV2.Service
    const execution = yield* SessionExecution.Service
    const database = yield* Database.Service
    const jobs = yield* BackgroundJob.Service
    const events = yield* EventV2.Service
    const store = yield* SessionStore.Service
    const locations = yield* LocationServiceMap.Service
    return { session, execution, database, db: database.db, jobs, events, store, locations }
  })
  type Services = Effect.Success<typeof services>
  return {
    requests, preparations, parentResponses, prepared, prepareGate, childStarted, childGate, childInterrupted, completion, completeGate, compactStarted, compactGate,
    run: (body: (ctx: Services & { parent: SessionSchema.Info }) => Effect.Effect<void, unknown>) =>
      Effect.gen(function* () {
        const env = yield* setup
        yield* Effect.gen(function* () {
          const ctx = yield* services
          const agents = yield* AgentV2.Service.pipe(Effect.provide(ctx.locations.get(env.location)))
          yield* agents.transform((draft) => {
            draft.update(AgentV2.ID.make("build"), (agent) => { agent.permissions = [{ action: "*", resource: "*", effect: "allow" }] })
            draft.update(AgentV2.ID.make("general"), (agent) => {
              agent.mode = "subagent"
              agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
            })
          })
          const parent = yield* ctx.session.create({ location: env.location, agent: AgentV2.ID.make("build"), title: "Lifecycle test",
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          })
          yield* body({ ...ctx, parent }).pipe(Effect.ensuring(Effect.all([
            Deferred.succeed(prepareGate, undefined), Deferred.succeed(childGate, undefined), Deferred.succeed(completeGate, undefined),
            Deferred.succeed(compactGate, undefined),
          ])))
        }).pipe(Effect.provide(env.layer))
      }).pipe(Effect.scoped, Effect.runPromise),
    launch: (ctx: Services & { parent: SessionSchema.Info }) => Effect.gen(function* () {
      yield* ctx.session.prompt({ sessionID: ctx.parent.id, prompt: Prompt.make({ text: "Delegate inspection to a general agent." }), resume: false })
      yield* ctx.session.resume(ctx.parent.id)
      const job = (yield* ctx.jobs.list()).find((item) => item.metadata?.ordinaryTask === true && item.metadata?.parentSessionId === ctx.parent.id)
      if (!job) return yield* Effect.die(`Task was not launched: ${JSON.stringify(yield* ctx.session.context(ctx.parent.id))}`)
      return job
    }),
  }
}

describe("OrdinaryTask post-compaction task identities", () => {
  test("preserves legacy session job IDs and excludes malformed or unrelated task transcript identities", () => {
    const env = fixture({ compact: true, child: true })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      yield* Deferred.await(env.childStarted)
      yield* ctx.execution.wait(ctx.parent.id)
      const childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
      const metadata = { parentSessionId: ctx.parent.id, background: true }
      const jobs = yield* Effect.forEach([
        { id: childID, metadata },
        { id: "task_invalid_child", metadata: { ...metadata, sessionId: "task_not_a_session" } },
        { id: "task_missing_child", metadata },
        { id: "task_parent_transcript", metadata: { ...metadata, sessionId: ctx.parent.id } },
        { id: "task_foreign_parent", metadata: { ...metadata, parentSessionId: SessionSchema.ID.create(), sessionId: childID } },
        { id: "task_foreground", metadata: { ...metadata, background: false, sessionId: childID } },
      ], (input) => ctx.jobs.start({ ...input, type: "task", run: Effect.succeed("Saved report.") }))
      yield* Effect.forEach(jobs, (item) => ctx.jobs.wait({ id: item.id }))
      yield* Deferred.succeed(env.compactGate, undefined)
      yield* ctx.execution.compact({ sessionID: ctx.parent.id })
      const history = yield* ctx.session.context(ctx.parent.id)
      const attachments = history.filter((message) => message.type === "synthetic")
        .flatMap((message) => message.metadata?.compactionAttachment ? [message.metadata.compactionAttachment] : [])
        .filter((attachment) => typeof attachment === "object" && attachment !== null && "type" in attachment && attachment.type === "task_status")
      expect(history.some((message) => message.type === "compaction")).toBe(true)
      expect(attachments).toHaveLength(2)
      expect(attachments).toContainEqual(expect.objectContaining({ taskId: job.id, status: "running" }))
      expect(attachments).toContainEqual(expect.objectContaining({ taskId: childID, status: "completed" }))
      expect(JSON.stringify(attachments)).not.toContain("task_invalid_child")
      yield* ctx.jobs.cancel(job.id)
    }))
  }, 30_000)

  for (const status of ["running", "completed", "retrieved"] as const)
    test(`compacts the parent with a ${status} ordinary Task using its child transcript`, () => {
      const env = fixture({ compact: true, child: true })
      return env.run((ctx) => Effect.gen(function* () {
        const job = yield* env.launch(ctx)
        yield* Deferred.await(env.childStarted)
        yield* ctx.execution.wait(ctx.parent.id)
        const childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
        expect(job.id.startsWith("task_msg_")).toBe(true)
        if (status !== "running") {
          yield* Deferred.succeed(env.childGate, undefined)
          yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("10 seconds"))
          yield* ctx.execution.wait(ctx.parent.id)
        }
        if (status === "retrieved") yield* ctx.jobs.updateMetadata(job.id, { retrieved: true })
        yield* Deferred.succeed(env.compactGate, undefined)
        yield* ctx.execution.compact({ sessionID: ctx.parent.id })
        const history = yield* ctx.session.context(ctx.parent.id)
        expect(history.some((message) => message.type === "compaction")).toBe(true)
        const attachments = history.filter((message) => message.type === "synthetic")
          .flatMap((message) => message.metadata?.compactionAttachment ? [message.metadata.compactionAttachment] : [])
          .filter((attachment) => typeof attachment === "object" && attachment !== null && "type" in attachment && attachment.type === "task_status")
        expect(attachments).toHaveLength(status === "retrieved" ? 0 : 1)
        if (status !== "retrieved") {
          expect(attachments[0]).toMatchObject({ taskId: job.id, status })
          expect(JSON.stringify(attachments[0])).toContain(childID)
          expect(JSON.stringify(attachments[0])).not.toContain(`${job.id}.jsonl`)
        }
        expect(env.requests.filter((request) => request.querySource === "compact")).toHaveLength(1)
        if (status === "running") {
          expect((yield* ctx.jobs.get(job.id))?.status).toBe("running")
          yield* ctx.jobs.cancel(job.id)
        }
      }))
    }, 30_000)
})

describe("OrdinaryTask production lifecycle", () => {
  test("delivers child progress while its parent waits for the same Task without deadlocking", () => {
    const progress = "Parser inspection found the cause; regression verification is still running."
    const env = fixture({ child: true, childResponses: [
      [LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "child-progress", name: "SendMessage", input: {
        to: "parent", summary: "Parser progress", message: progress,
      } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })],
      final("child-deliverable", "Parser inspection and regression verification completed."),
    ] })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      yield* ctx.execution.wait(ctx.parent.id)
      const waiting = yield* Deferred.make<void>()
      yield* ctx.events.listen((event) => Schema.is(SessionEvent.Tool.Called)(event) && event.data.callID === "wait-progress-child"
        ? Deferred.succeed(waiting, undefined).pipe(Effect.asVoid) : Effect.void)
      env.parentResponses.push([
        LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "wait-progress-child", name: "TaskOutput", input: {
          task_id: job.id, block: true, timeout: 30_000,
        } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
      ])
      yield* ctx.session.prompt({ sessionID: ctx.parent.id, prompt: Prompt.make({ text: "Wait for the child's complete inspection report." }), resume: false })
      const parent = yield* ctx.session.resume(ctx.parent.id).pipe(Effect.forkChild)
      yield* Deferred.await(waiting).pipe(Effect.timeout("5 seconds"))
      yield* Deferred.succeed(env.childGate, undefined)
      const completed = yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("10 seconds"))
      expect(completed.info?.status).toBe("completed")
      yield* Fiber.join(parent).pipe(Effect.timeout("10 seconds"))
      yield* ctx.execution.wait(ctx.parent.id)
      const childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
      const child = yield* ctx.session.context(childID)
      const call = child.flatMap((message) => message.type === "assistant" ? message.content : [])
        .find((part) => part.type === "tool" && part.id === "child-progress")
      expect(call).toMatchObject({ type: "tool", state: { status: "completed", structured: { success: true, target: ctx.parent.id } } })
      const history = yield* ctx.session.context(ctx.parent.id)
      const messages = history.filter((message) => message.type === "user").map((message) => message.text)
      expect(messages.filter((text) => text.startsWith("<agent-message>") && text.includes(progress))).toHaveLength(1)
      expect(history.find((message) => message.type === "user" && message.text.startsWith("<agent-message>"))?.metadata)
        .toMatchObject({ ordinaryTaskProgress: true, origin: { kind: "agent-message", taskID: job.id, sessionID: childID } })
      expect(messages.filter((text) => text.startsWith("<task-notification>") && text.includes(job.id))).toHaveLength(1)
      expect((yield* SessionAgentTask.get(ctx.db, job.id))?.outcome?.text).toBe("Parser inspection and regression verification completed.")
    }))
  }, 30_000)

  test("separates inherited parent instructions from the child's assigned task", () => {
    const env = fixture({ contextMode: "fork" })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("5 seconds"))
      const child = env.requests.find((request) => request.querySource === "agent:builtin:build")
      const parent = env.requests.find((request) => request.querySource === "repl_main_thread")
      if (!child || !parent) return yield* Effect.die("Expected both parent and child requests")
      const text = child.messages.flatMap((message) => message.content.flatMap((part) => part.type === "text" ? [part.text] : []))
      expect(text[0]).toContain("<parent_context>")
      expect(child.messages.slice(1, 1 + parent.messages.length)).toEqual([...parent.messages])
      expect(text.at(-2)).toContain("</parent_context>")
      expect(text.at(-2)).toContain('"inspect-parser"')
      expect(text.at(-1)).toBe("Inspect the parser and report findings.")
      expect(parent.messages.flatMap((message) => message.content).some((part) => part.type === "text" && part.text.includes("<parent_context>"))).toBe(false)
      expect(child.system.some((part) => part.text.includes("Your final response ends this Task"))).toBe(true)
      expect(parent.system.some((part) => part.text.includes("Your final response ends this Task"))).toBe(false)
      const ledger = yield* SessionAgentTask.get(ctx.db, job.id)
      if (!ledger) return yield* Effect.die("Task ledger is missing")
      expect(ledger.outcome?.inputIDs).toEqual([ledger.inputID])
      const context = yield* ctx.session.context(ledger.childID)
      expect(context.filter((message) => message.type === "user")).toHaveLength(1)
    }))
  }, 30_000)

  test("starts a default named task with fresh context and its own assignment", () => {
    const env = fixture()
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("5 seconds"))
      const child = env.requests.find((request) => request.querySource === "agent:builtin:general")
      if (!child) return yield* Effect.die("Expected a child request")
      const text = child.messages.flatMap((message) => message.content.flatMap((part) => part.type === "text" ? [part.text] : []))
      expect(text).toEqual(["Inspect the parser and report findings."])
      expect(JSON.stringify(child.messages)).not.toContain("<parent_context>")
      expect(JSON.stringify(child.messages)).not.toContain("Delegate inspection to a general agent.")
      expect(child.system.some((part) => part.text.includes("Your final response ends this Task"))).toBe(true)
      expect((yield* SessionAgentTask.get(ctx.db, job.id))?.query.contextMode).toBe("fresh")
    }))
  }, 30_000)

  for (const contextMode of ["legacy", "fresh", "fork"] as const)
    test(`replays a settled ${contextMode} Task from its exact source without preparing or running again`, () => {
      const env = fixture({ contextMode: contextMode === "fork" ? "fork" : "fresh" })
      return env.run((ctx) => Effect.gen(function* () {
        const job = yield* env.launch(ctx)
        yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("5 seconds"))
        yield* ctx.execution.wait(ctx.parent.id)
        const saved = yield* SessionAgentTask.get(ctx.db, job.id)
        if (!saved || saved.state !== "settled") return yield* Effect.die("Expected a settled task")
        // A pre-mode ledger has no contextMode property at all.
        const task = contextMode === "legacy" ? { ...saved, query: {
          model: saved.query.model, maxTurns: saved.query.maxTurns, maxOutputTokens: saved.query.maxOutputTokens,
        } } : saved
        if (contextMode === "legacy")
          yield* ctx.db.update(SessionAgentTaskTable).set({ data: task }).where(eq(SessionAgentTaskTable.task_id, task.taskID)).run()
        const services = yield* Effect.gen(function* () {
          const permission = yield* PermissionV2.Service
          const runner = yield* SessionRunner.Service
          const ordinary = yield* OrdinaryTask.make(runner)
          return { permission, runner, ordinary }
        }).pipe(
          Effect.provide(ctx.locations.get(ctx.parent.location)),
          Effect.provideService(Database.Service, ctx.database),
          Effect.provideService(EventV2.Service, ctx.events),
          Effect.provideService(BackgroundJob.Service, ctx.jobs),
          Effect.provideService(SessionStore.Service, ctx.store),
        )
        if (!services.permission.taskAuthorization) return yield* Effect.die("Task authorization unavailable")
        const spawn: Parameters<typeof services.ordinary.start>[0]["spawn"] = {
          prompt: "Inspect the parser and report findings.", description: task.description, name: task.name,
          assistantMessageID: task.source.assistantMessageID, toolCallID: task.source.toolCallID,
          sourceAgent: AgentV2.ID.make(task.parentAgent ?? "build"), agent: AgentV2.ID.make(task.agent),
          model: task.query.model, maxTurns: task.query.maxTurns, maxOutputTokens: task.query.maxOutputTokens,
          contextMode: contextMode === "fork" ? "fork" : "fresh", runInBackground: true,
          authorization: yield* services.permission.taskAuthorization({
            sessionID: ctx.parent.id, parentAgent: AgentV2.ID.make(task.parentAgent ?? "build"),
            childAgent: AgentV2.ID.make(task.agent),
          }),
        }
        const input = { parent: ctx.parent, execution: ctx.execution, cacheSafeParams: yield* services.runner.cacheSafeParams(ctx.parent.id), spawn }
        const counts = { requests: env.requests.length, preparations: env.preparations.length, jobs: (yield* ctx.jobs.list()).length }
        const sequence = yield* EventV2.latestSequence(ctx.db, task.childID)
        expect(yield* services.ordinary.start(input)).toMatchObject({
          status: "completed", taskID: task.taskID, agentId: task.childID, inputID: task.inputID, output: "Inspected the parser.",
        })
        for (const changed of [
          { prompt: "A different assignment" },
          { model: { id: ModelV2.ID.make("different-model"), providerID: ProviderV2.ID.make("controlled") } },
          ...(contextMode === "legacy" ? [] : [{ contextMode: contextMode === "fresh" ? "fork" as const : "fresh" as const }]),
        ]) {
          const rejected = yield* services.ordinary.start({ ...input, spawn: { ...spawn, ...changed } }).pipe(Effect.exit)
          expect(Exit.isFailure(rejected) ? Cause.pretty(rejected.cause) : "unexpected success").toContain("source-conflict")
        }
        expect(env.requests).toHaveLength(counts.requests)
        expect(env.preparations).toHaveLength(counts.preparations)
        expect(yield* ctx.jobs.list()).toHaveLength(counts.jobs)
        expect(yield* EventV2.latestSequence(ctx.db, task.childID)).toBe(sequence)
        expect(yield* SessionAgentTask.get(ctx.db, task.taskID)).toEqual(task)
      }))
    }, 30_000)

  test("restores the assignment contract when SendMessage resumes a child saved before the contract existed", () => {
    const env = fixture()
    return env.run((ctx) => Effect.gen(function* () {
      const initial = yield* env.launch(ctx)
      yield* ctx.jobs.wait({ id: initial.id }).pipe(Effect.timeout("10 seconds"))
      yield* ctx.execution.wait(ctx.parent.id)
      const childID = SessionSchema.ID.make(String(initial.metadata?.sessionId))
      const child = yield* ctx.store.get(childID)
      const fork = yield* ctx.store.forkTranscript(childID)
      if (!child || !fork) return yield* Effect.die("Child fork was not persisted")
      // Only this temporary fixture snapshot is changed to represent a pre-fix session.
      const previous = { ...fork, systemPrompt: fork.systemPrompt.filter((part) => !part.text.includes("Your final response ends this Task")) }
      yield* ctx.db.update(SessionTable).set({ metadata: { ...child.metadata, forkTranscript: previous } })
        .where(eq(SessionTable.id, childID)).run().pipe(Effect.orDie)
      env.parentResponses.push([
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "resume-review", name: "SendMessage", input: {
          to: childID, message: "Continue the parser review and return the updated report.", summary: "Update parser review",
        } }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
      ])
      yield* ctx.session.prompt({ sessionID: ctx.parent.id, prompt: Prompt.make({ text: "Ask the same child to update its parser review." }), resume: false })
      yield* ctx.session.resume(ctx.parent.id)
      const resumed = yield* SessionAgentTask.latest(ctx.db, childID)
      if (!resumed || resumed.taskID === initial.id) return yield* Effect.die(`Child was not resumed: ${JSON.stringify(yield* ctx.session.context(ctx.parent.id))}`)
      const result = yield* ctx.jobs.wait({ id: resumed.taskID }).pipe(Effect.timeout("10 seconds"))
      expect(result.info?.status).toBe("completed")
      const requests = env.requests.filter((request) => request.querySource === "agent:builtin:general")
      expect(requests).toHaveLength(2)
      expect(requests[1]!.system.filter((part) => part.text.includes("Your final response ends this Task"))).toHaveLength(1)
      expect(requests[1]!.messages.flatMap((message) => message.content).some((part) => part.type === "text" && part.text === "Continue the parser review and return the updated report.")).toBe(true)
      expect(yield* ctx.store.forkTranscript(childID)).toEqual(previous)
    }))
  }, 30_000)

  test("retains the assignment contract after compaction and direct user steering through the final report", () => {
    const env = fixture({
      compact: true,
      childResponses: [
        [LLMEvent.stepStart({ index: 0 }), LLMEvent.providerError({ message: "prompt too long", classification: "context-overflow" })],
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "status" }),
          LLMEvent.textDelta({ id: "status", text: "Continuing the parser review after compaction." }),
          LLMEvent.textEnd({ id: "status" }),
          LLMEvent.toolCall({ id: "review-check", name: "Bash", input: { command: "echo parser-check", description: "Check parser" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
        ],
        final("review-report", "Parser review report: the inspection check completed; no additional findings."),
      ],
    })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      yield* Deferred.await(env.compactStarted).pipe(Effect.timeout("10 seconds"))
      const childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
      const question = yield* ctx.session.prompt({ sessionID: childID, prompt: Prompt.make({ text: "是刚compact吗" }) })
      yield* Deferred.succeed(env.compactGate, undefined)
      const result = yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("15 seconds"))
      expect(result.info?.status).toBe("completed")
      expect(result.info?.output).toBe("Parser review report: the inspection check completed; no additional findings.")
      expect(result.settlementError).toBeUndefined()
      const requests = env.requests.filter((request) => request.querySource === "agent:builtin:general")
      expect(requests).toHaveLength(3)
      requests.forEach((request) => {
        const continuity = request.system.filter((part) => part.text.includes("Your final response ends this Task"))
        expect(continuity).toHaveLength(1)
        expect(continuity[0]?.text).toContain("context compaction")
        expect(continuity[0]?.text).toContain("user or parent explicitly cancels, pauses, replaces, or narrows it")
        expect(continuity[0]?.text).toContain("Do not expand the authorized scope")
      })
      const recovered = requests[1]!.messages.flatMap((message) => message.content.flatMap((part) => part.type === "text" ? [part.text] : []))
      expect(recovered.some((text) => text.includes("## Objective\n- Inspect the parser and report findings."))).toBe(true)
      expect(recovered.some((text) => text.includes("<parent_context>"))).toBe(false)
      expect(requests[2]!.messages.flatMap((message) => message.content).some((part) => part.type === "text" && part.text === "是刚compact吗")).toBe(true)
      const messages = yield* ctx.session.context(childID)
      expect(messages.filter((message) => message.type === "compaction")).toHaveLength(1)
      expect(messages.filter((message) => message.type === "user" && message.id === question.id)).toHaveLength(1)
      const task = yield* SessionAgentTask.get(ctx.db, job.id)
      if (!task) return yield* Effect.die("Task was not persisted")
      expect(task.outcome?.inputIDs).toEqual([task.inputID])
      expect(task.outcome?.usage?.toolUses).toBe(1)
      expect((yield* SessionInput.find(ctx.db, SessionMessage.ID.make(`msg_task_notification_${job.id}`)))?.prompt.text).toContain(result.info!.output!)
    }))
  }, 30_000)

  test.each([
    { prompt: "Stop the inspection now and return the current findings only.", result: "Stopped at your request. Current finding: the parser has not yet been inspected." },
    { prompt: "Replace the inspection with this task: answer only READY.", result: "READY" },
  ])("respects explicit direct task changes without forcing the old deliverable: $prompt", ({ prompt, result }) => {
    const env = fixture({ child: true, childResponses: [final("earlier-progress", "Inspection is underway."), final("changed-result", result)] })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      yield* Deferred.await(env.childStarted)
      const childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
      const changed = yield* ctx.session.prompt({ sessionID: childID, prompt: Prompt.make({ text: prompt }) })
      yield* Deferred.succeed(env.childGate, undefined)
      const completed = yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("10 seconds"))
      expect(completed.info?.status).toBe("completed")
      expect(completed.info?.output).toBe(result)
      const requests = env.requests.filter((request) => request.querySource === "agent:builtin:general")
      expect(requests).toHaveLength(2)
      expect(requests[1]!.messages.flatMap((message) => message.content).some((part) => part.type === "text" && part.text === prompt)).toBe(true)
      expect((yield* SessionInput.find(ctx.db, changed.id))?.promotedSeq).toBeDefined()
    }))
  }, 30_000)

  for (const operation of ["compact", "summary", "shell", "shell-resume"] as const)
    test(`finishes a queued ${operation} after Task cleanup without restarting the Agent`, () => {
      const env = fixture({ child: true, completion: true })
      return env.run((ctx) => Effect.gen(function* () {
        const job = yield* env.launch(ctx)
        yield* Deferred.await(env.childStarted)
        const childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
        const replied = yield* Deferred.make<void>()
        const caller = yield* (operation === "compact"
          ? ctx.execution.compact({ sessionID: childID })
          : operation === "summary"
            ? ctx.execution.summarize(childID)
            : ctx.execution.shell({ sessionID: childID, messageID: SessionMessage.ID.create(), callID: "review-shell", command: "echo review", resume: operation === "shell-resume" })
        ).pipe(Effect.exit, Effect.tap(() => Deferred.succeed(replied, undefined)), Effect.forkChild)
        yield* Effect.yieldNow
        expect(yield* Deferred.isDone(replied)).toBe(false)
        yield* Deferred.succeed(env.childGate, undefined)
        yield* Deferred.await(env.completion)
        expect(yield* Deferred.isDone(replied)).toBe(false)
        expect((yield* ctx.session.context(childID)).some((message) => message.type === "shell" || message.type === "compaction")).toBe(false)
        yield* Deferred.succeed(env.completeGate, undefined)
        const completed = yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("10 seconds"))
        expect(completed.info?.status).toBe("completed")
        const reply = yield* Fiber.join(caller).pipe(Effect.timeout("10 seconds"))
        expect(Exit.isFailure(reply) ? Cause.pretty(reply.cause) : undefined).toBeUndefined()
        yield* ctx.execution.wait(childID).pipe(Effect.timeout("10 seconds"))
        expect((yield* ctx.execution.active).has(childID)).toBe(false)
        const messages = yield* ctx.session.context(childID)
        if (operation === "compact") expect(messages.some((message) => message.type === "compaction")).toBe(true)
        if (operation.startsWith("shell")) expect(messages.find((message) => message.type === "shell")).toMatchObject({ output: "review", exitCode: 0 })
        expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
      }))
    }, 30_000)

  test.each([
    { name: "asynchronous hook", metadata: { hookAsyncRewake: true } },
    { name: "background notification", metadata: { taskNotification: true } },
  ])("completes after consuming $name input alongside Task instructions", ({ metadata }) => {
    const env = fixture({ prepare: true })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      const childID = yield* Deferred.await(env.prepared)
      const systemInputID = SessionMessage.ID.create()
      yield* SessionInput.admit(ctx.db, ctx.events, {
        id: systemInputID, sessionID: childID,
        prompt: Prompt.make({ text: "Preparation hook context" }),
        delivery: "steer", metadata,
      })
      yield* Deferred.succeed(env.prepareGate, undefined)
      const result = yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("10 seconds"))
      expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
      expect(result.settlementError).toBeUndefined()
      expect(result.info?.status).toBe("completed")
      expect(result.info?.output).toBe("Inspected the parser.")
      expect((yield* SessionInput.find(ctx.db, systemInputID))?.promotedSeq).toBeDefined()
      const task = yield* SessionAgentTask.get(ctx.db, job.id)
      if (!task) return yield* Effect.die("Completed Task is missing from the ledger")
      expect(task.outcome?.inputIDs).toEqual([task.inputID])
      expect(task.state).toBe("settled")
    }))
  }, 30_000)

  test.each(["cancelled", "error"] as const)("runs queued commands after Task is %s", (status) => {
    const env = fixture({ child: true, failure: status === "error" })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      yield* Deferred.await(env.childStarted)
      const childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
      const command = yield* ctx.execution.shell({
        sessionID: childID, messageID: SessionMessage.ID.create(), callID: "after-task", command: "echo after-task", resume: true,
      }).pipe(Effect.exit, Effect.forkChild)
      yield* Effect.yieldNow
      if (status === "cancelled") yield* ctx.jobs.cancel(job.id).pipe(Effect.timeout("5 seconds"))
      if (status === "error") yield* Deferred.succeed(env.childGate, undefined)
      expect((yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("10 seconds"))).info?.status).toBe(status)
      expect(Exit.isSuccess(yield* Fiber.join(command).pipe(Effect.timeout("10 seconds")))).toBe(true)
      yield* ctx.execution.wait(childID).pipe(Effect.timeout("10 seconds"))
      expect((yield* ctx.session.context(childID)).find((message) => message.type === "shell"))
        .toMatchObject({ output: "after-task", exitCode: 0 })
      expect((yield* ctx.execution.active).has(childID)).toBe(false)
      expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
      // Explicit resume still cannot bypass Task/SendMessage admission after release.
      expect(Exit.isFailure(yield* ctx.execution.resume(childID).pipe(Effect.exit))).toBe(true)
      expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
    }))
  }, 30_000)

  test("cancels an active query without waiting for the owner before interrupting it", () => {
    const env = fixture({ child: true })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      yield* Deferred.await(env.childStarted)
      expect((yield* ctx.execution.active).has(SessionSchema.ID.make(String(job.metadata?.sessionId)))).toBe(true)
      const stopped = yield* ctx.jobs.cancel(job.id).pipe(Effect.timeout("5 seconds"))
      yield* Deferred.await(env.childInterrupted)
      expect(stopped?.status).toBe("cancelled")
      expect((yield* SessionAgentTask.get(ctx.db, job.id))?.outcome?.status).toBe("cancelled")
      expect((yield* ctx.execution.active).has(SessionSchema.ID.make(String(job.metadata?.sessionId)))).toBe(false)
      expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
    }))
  }, 30_000)

  test("does not execute a preparing child when an asynchronous hook admits input and wakes it", () => {
    const env = fixture({ prepare: true, child: true })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      const childID = yield* Deferred.await(env.prepared)
      expect((yield* SessionAgentTask.get(ctx.db, job.id))?.state).toBe("preparing")
      const before = env.requests.length
      yield* SessionInput.admit(ctx.db, ctx.events, {
        id: SessionMessage.ID.create(), sessionID: childID, prompt: Prompt.make({ text: "Preparation hook context" }),
        delivery: "steer", metadata: { hookAsyncRewake: true },
      })
      yield* ctx.execution.wait(childID).pipe(Effect.timeout("5 seconds"))
      expect(env.requests).toHaveLength(before)
      expect((yield* SessionAgentTask.get(ctx.db, job.id))?.state).toBe("preparing")
      yield* Deferred.succeed(env.prepareGate, undefined)
      yield* Deferred.await(env.childStarted)
      yield* ctx.jobs.cancel(job.id).pipe(Effect.timeout("5 seconds"))
    }))
  }, 30_000)

  test("resolves cancellation to the completed ledger winner before the query has returned", () => {
    const env = fixture()
    return env.run((ctx) => Effect.gen(function* () {
      const claimed = Deferred.makeUnsafe<void>()
      const isClaimed = Schema.is(SessionEvent.AgentTask.Claimed)
      yield* ctx.events.listen((event) => isClaimed(event) && event.data.outcome.status === "completed"
        ? Deferred.succeed(claimed, undefined).pipe(Effect.andThen(Deferred.await(env.completeGate))) : Effect.void)
      const job = yield* env.launch(ctx)
      yield* Deferred.await(claimed)
      const winner = (yield* SessionAgentTask.get(ctx.db, job.id))?.outcome
      expect(winner?.status).toBe("completed")
      expect((yield* ctx.jobs.get(job.id))?.settlement).toBeUndefined()
      expect((yield* ctx.jobs.cancel(job.id).pipe(Effect.timeout("5 seconds")))?.status).toBe("completed")
      expect((yield* SessionAgentTask.get(ctx.db, job.id))?.outcome).toEqual(winner)
      const result = yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("5 seconds"))
      expect(result.info?.status).toBe("completed")
      expect(result.info?.output).toBe("Inspected the parser.")
      expect((yield* SessionAgentTask.get(ctx.db, job.id))?.outcome).toEqual(winner)
      expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
    }))
  }, 30_000)

  test("keeps failed persistence observable, hides completion, and retries the same result without provider work", () => {
    const env = fixture({ child: true })
    return env.run((ctx) => Effect.gen(function* () {
      const fault = { enabled: true }
      yield* ctx.events.project(SessionEvent.AgentTask.Settled, () => fault.enabled ? Effect.die("settlement disk unavailable") : Effect.void)
      const job = yield* env.launch(ctx)
      yield* Deferred.await(env.childStarted)
      const childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
      const command = yield* ctx.execution.shell({
        sessionID: childID, messageID: SessionMessage.ID.create(), callID: "settlement-command", command: "echo saved", resume: false,
      }).pipe(Effect.exit, Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(env.childGate, undefined)
      const first = yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("5 seconds"))
      expect(first.settlementError).toContain("settlement disk unavailable")
      expect(first.info?.status).toBe("running")
      expect((yield* ctx.jobs.wait({ id: job.id, timeout: 0 })).settlementError).toBe(first.settlementError)
      expect(Exit.isSuccess(yield* Fiber.join(command).pipe(Effect.timeout("10 seconds")))).toBe(true)
      yield* ctx.execution.wait(childID).pipe(Effect.timeout("10 seconds"))
      expect((yield* ctx.session.context(childID)).find((message) => message.type === "shell"))
        .toMatchObject({ output: "saved", exitCode: 0 })
      const winner = (yield* SessionAgentTask.get(ctx.db, job.id))?.outcome
      expect(winner?.status).toBe("completed")
      const notificationID = SessionMessage.ID.make(`msg_task_notification_${job.id}`)
      expect(yield* SessionInput.find(ctx.db, notificationID)).toBeUndefined()
      const count = env.requests.filter((request) => request.querySource === "agent:builtin:general").length
      expect(count).toBe(1)
      fault.enabled = false
      const retried = yield* Effect.all([ctx.jobs.retrySettlement(job.id), ctx.jobs.retrySettlement(job.id)], { concurrency: "unbounded" })
      expect(retried.map((item) => item?.status)).toEqual(["completed", "completed"])
      expect((yield* SessionAgentTask.get(ctx.db, job.id))?.outcome).toEqual(winner)
      expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(count)
      expect((yield* ctx.session.context(childID)).filter((message) => message.type === "shell")).toHaveLength(1)
      expect(yield* ctx.db.select().from(SessionInputTable).where(eq(SessionInputTable.id, notificationID)).all()).toHaveLength(1)
    }))
  }, 30_000)
})
