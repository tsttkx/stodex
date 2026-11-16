import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Schema, Stream } from "effect"
import { eq, sql } from "drizzle-orm"
import { LLMClient, LLMEvent, LLMResponse, Model, type LLMRequest } from "@stodex-ai/llm"
import { route } from "@stodex-ai/llm/protocols/openai-chat"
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
import { TeamStore } from "../src/team-store"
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
  background?: boolean
  databasePath?: string
  directory?: string
  initialTask?: boolean
  childResponses?: ReadonlyArray<ReadonlyArray<LLMEvent>>
  interactive?: boolean
  agents?: string[]
  stream?: (request: LLMRequest, turn: number) => Stream.Stream<LLMEvent>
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
      if (options.stream) return options.stream(request, requests.filter((item) => item.querySource === request.querySource).length)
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
      if (options.initialTask !== false && request.querySource === "repl_main_thread" && requests.filter((item) => item.querySource === "repl_main_thread").length === 1)
        return Stream.fromIterable<LLMEvent>([
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "lifecycle-task", name: "Task", input: {
            description: "Inspect parser", prompt: "Inspect the parser and report findings.",
            subagent_type: options.contextMode === "fork" ? "fork" : "general",
            ...(options.contextMode === "fork" ? {} : { run_in_background: options.background ?? true }),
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
      SessionV2.node, SessionExecutionLocal.node, LocationServiceMap.node, TeamStore.node,
    ]), [
      ...(options.databasePath ? [[Database.node, Database.layerFromPath(options.databasePath)] as const] : []),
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
    return { layer, location: Location.Ref.make({ directory: AbsolutePath.make(options.directory ?? temp.path) }) }
  })
  const services = Effect.gen(function* () {
    const session = yield* SessionV2.Service
    const execution = yield* SessionExecution.Service
    const database = yield* Database.Service
    const jobs = yield* BackgroundJob.Service
    const events = yield* EventV2.Service
    const store = yield* SessionStore.Service
    const locations = yield* LocationServiceMap.Service
    const teams = yield* TeamStore.Service
    return { session, execution, database, db: database.db, jobs, events, store, locations, teams }
  })
  type Services = Effect.Success<typeof services>
  return {
    requests, preparations, parentResponses, prepared, prepareGate, childStarted, childGate, childInterrupted, completion, completeGate, compactStarted, compactGate,
    run: <A>(body: (ctx: Services & { parent: SessionSchema.Info }) => Effect.Effect<A, unknown>) =>
      Effect.gen(function* () {
        const env = yield* setup
        return yield* Effect.gen(function* () {
          const ctx = yield* services
          const agents = yield* AgentV2.Service.pipe(Effect.provide(ctx.locations.get(env.location)))
          yield* agents.transform((draft) => {
            draft.update(AgentV2.ID.make("build"), (agent) => { agent.permissions = [{ action: "*", resource: "*", effect: "allow" }] })
            draft.update(AgentV2.ID.make("general"), (agent) => {
              agent.mode = "subagent"
              agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
            })
            for (const name of options.agents ?? []) draft.update(AgentV2.ID.make(name), (agent) => {
              agent.mode = "subagent"
              agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
            })
          })
          const parent = yield* ctx.session.create({ location: env.location, agent: AgentV2.ID.make("build"), title: "Lifecycle test",
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          })
          return yield* body({ ...ctx, parent }).pipe(Effect.ensuring(Effect.all([
            Deferred.succeed(prepareGate, undefined), Deferred.succeed(childGate, undefined), Deferred.succeed(completeGate, undefined),
            Deferred.succeed(compactGate, undefined),
          ])))
        }).pipe(Effect.provide(env.layer))
      }).pipe(Effect.scoped, Effect.runPromise),
    launch: (ctx: Services & { parent: SessionSchema.Info }) => Effect.gen(function* () {
      yield* ctx.session.prompt({ sessionID: ctx.parent.id, prompt: Prompt.make({ text: "Delegate inspection to a general agent.", execution: { interactive: options.interactive ?? options.contextMode === "fork" } }), resume: false })
      yield* ctx.session.resume(ctx.parent.id)
      const job = (yield* ctx.jobs.list()).find((item) => item.metadata?.ordinaryTask === true && item.metadata?.parentSessionId === ctx.parent.id)
      if (!job) return yield* Effect.die(`Task was not launched: ${JSON.stringify(yield* ctx.session.context(ctx.parent.id))}`)
      return job
    }),
  }
}

function waitNotification(db: Database.Interface["db"], events: EventV2.Interface, taskID: string) {
  const changed = Deferred.makeUnsafe<void>()
  return Effect.acquireUseRelease(events.listen((event) =>
    Schema.is(SessionEvent.AgentTask.Settled)(event) && event.data.taskID === taskID && event.data.notification
      ? Deferred.succeed(changed, undefined).pipe(Effect.asVoid) : Effect.void,
  ), () => Effect.gen(function* () {
    const id = SessionMessage.ID.make(`msg_task_notification_${taskID}`)
    const current = yield* SessionInput.find(db, id)
    if (current) return current
    yield* Deferred.await(changed)
    return yield* SessionInput.find(db, id)
  }), (unsubscribe) => unsubscribe)
}

describe("Claude ordinary scheduling", () => {
  test("rejects an empty inherited tool pool before requesting child provider work", async () => {
    const previous = process.env.STODEX_MAX_SUBAGENT_SPAWN_DEPTH
    process.env.STODEX_MAX_SUBAGENT_SPAWN_DEPTH = "1"
    const env = fixture({ interactive: true, initialTask: false })
    try {
      await env.run((ctx) => Effect.gen(function* () {
        env.parentResponses.push([
          LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "empty-tools", name: "Task", input: {
            subagent_type: "general", description: "Inspect evidence", prompt: "Inspect evidence",
          } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
        ])
        yield* ctx.session.prompt({ sessionID: ctx.parent.id, prompt: Prompt.make({ text: "Delegate", tools: { "*": false, Task: true }, execution: { interactive: true } }), resume: false })
        expect(yield* ctx.session.closeRuntime(ctx.parent.id, { force: true, ifIdle: true })).toBe(false)
        yield* ctx.session.resume(ctx.parent.id)
        const job = (yield* ctx.jobs.list()).find((job) => job.metadata?.ordinaryTask === true)!
        expect((yield* ctx.jobs.wait({ id: job.id })).info?.status).toBe("error")
        const report = yield* waitNotification(ctx.db, ctx.events, job.id)
        expect(report?.prompt.text).toContain("zero tools")
        expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(0)
      }))
    } finally {
      if (previous === undefined) delete process.env.STODEX_MAX_SUBAGENT_SPAWN_DEPTH
      else process.env.STODEX_MAX_SUBAGENT_SPAWN_DEPTH = previous
    }
  }, 30_000)

  test("resuming a completed agent bypasses admission capacity but occupies a live slot", async () => {
    const previous = process.env.STODEX_MAX_CONCURRENT_SUBAGENTS
    process.env.STODEX_MAX_CONCURRENT_SUBAGENTS = "1"
    const gate = Deferred.makeUnsafe<void>()
    const batches: LLMEvent[][] = []
    const call = (id: string, name: string, input: Record<string, unknown>): LLMEvent[] => [LLMEvent.stepStart({ index: 0 }),
      LLMEvent.toolCall({ id, name, input }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })]
    const spawn = (name: string) => call(name, "Task", { subagent_type: "general", prompt: "Inspect evidence", description: name })
    batches.push(spawn("seed"))
    const env = fixture({ interactive: true, stream: (request, turn) => request.querySource === "agent:builtin:general" && turn > 1
      ? Stream.fromEffect(Deferred.await(gate)).pipe(Stream.flatMap(() => Stream.fromIterable(final(`child-${turn}`, "Evidence done"))))
      : Stream.fromIterable(request.querySource === "repl_main_thread" ? batches.shift() ?? final(`main-${turn}`, "Awaiting results") : final(`child-${turn}`, "Evidence done")),
    })
    try {
      await env.run((ctx) => Effect.gen(function* () {
        const seed = yield* env.launch(ctx)
        yield* ctx.jobs.wait({ id: seed.id })
        yield* waitNotification(ctx.db, ctx.events, seed.id)
        yield* ctx.execution.wait(ctx.parent.id)
        const invoke = (text: string) => ctx.session.prompt({ sessionID: ctx.parent.id, prompt: Prompt.make({ text, execution: { interactive: true } }), resume: false })
          .pipe(Effect.andThen(ctx.session.resume(ctx.parent.id)))
        batches.push(spawn("active"))
        yield* invoke("Start another inspection")
        expect((yield* ctx.jobs.list()).filter((job) => job.status === "running")).toHaveLength(1)
        batches.push(call("resume-seed", "SendMessage", {
          to: String(seed.metadata?.sessionId), message: "Verify one more detail", summary: "Verify detail",
        }))
        yield* invoke("Continue seed inspection")
        const jobs = yield* ctx.jobs.list()
        expect(jobs.filter((job) => job.status === "running")).toHaveLength(2)
        expect(jobs.filter((job) => job.metadata?.sessionId === seed.metadata?.sessionId)).toHaveLength(2)
        batches.push(spawn("blocked"))
        yield* invoke("Attempt another agent")
        expect(yield* ctx.jobs.list()).toHaveLength(3)
        expect(JSON.stringify(yield* ctx.session.context(ctx.parent.id))).toContain("Concurrent subagent limit reached (1)")
        yield* Deferred.succeed(gate, undefined)
        yield* Effect.forEach(jobs, (job) => ctx.jobs.wait({ id: job.id }), { concurrency: "unbounded" })
      }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined))))
    } finally {
      if (previous === undefined) delete process.env.STODEX_MAX_CONCURRENT_SUBAGENTS
      else process.env.STODEX_MAX_CONCURRENT_SUBAGENTS = previous
    }
  }, 30_000)

  for (const fork of [false, true]) {
    test(`${fork ? "fork keeps Agent but the leaf rejects nesting at one layer" : "ordinary nesting stops at three layers"}`, async () => {
      const previous = process.env.STODEX_MAX_SUBAGENT_SPAWN_DEPTH
      if (fork) process.env.STODEX_MAX_SUBAGENT_SPAWN_DEPTH = "1"
      const call = (id: string, type: string): LLMEvent[] => [LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id, name: "Task", input: {
        subagent_type: type, description: `Review ${type}`, prompt: `Review ${type}`,
      } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })]
      const env = fixture({ interactive: true, agents: ["middle", "leaf"], stream: (request, turn) => {
        if (turn !== 1) return Stream.fromIterable(final(`${request.querySource}-${turn}`, "Completed nested review"))
        const type = request.querySource === "repl_main_thread" ? fork ? "fork" : "general"
          : request.querySource === "agent:builtin:general" ? "middle"
          : request.querySource === "agent:builtin:middle" ? "leaf" : "general"
        return Stream.fromIterable(call(`spawn-${request.querySource}`, type))
      } })
      try {
        await env.run((ctx) => Effect.gen(function* () {
          const parent = yield* env.launch(ctx)
          expect((yield* ctx.jobs.wait({ id: parent.id })).info?.status).toBe("completed")
          const jobs = (yield* ctx.jobs.list()).filter((job) => job.metadata?.ordinaryTask === true)
          expect(jobs).toHaveLength(fork ? 1 : 3)
          const deepest = jobs.find((job) => job.metadata?.agent === (fork ? "build" : "leaf"))!
          const lineage = yield* SessionAgentTask.lineage(ctx.db, SessionSchema.ID.make(String(deepest.metadata?.sessionId)))
          expect(lineage).toEqual({ rootID: ctx.parent.id, depth: fork ? 1 : 3 })
          const request = env.requests.find((request) => request.querySource === (fork ? "agent:builtin:build" : "agent:builtin:leaf"))!
          expect(request.tools.some((tool) => tool.name === "Task")).toBe(fork)
          const history = JSON.stringify(yield* ctx.session.context(SessionSchema.ID.make(String(deepest.metadata?.sessionId))))
          expect(history).toContain(fork ? "Subagent spawn depth limit reached (1)" : "Task")
          if (!fork) expect((yield* ctx.session.context(SessionSchema.ID.make(String(deepest.metadata?.sessionId))))
            .flatMap((message) => message.type === "assistant" ? message.content : [])
            .some((part) => part.type === "tool" && part.state.status === "error")).toBe(true)
        }))
      } finally {
        if (previous === undefined) delete process.env.STODEX_MAX_SUBAGENT_SPAWN_DEPTH
        else process.env.STODEX_MAX_SUBAGENT_SPAWN_DEPTH = previous
      }
    }, 30_000)
  }

  for (const limit of [2, 20]) {
    test(`concurrent admission enforces ${limit} live slots, frees stopped slots, and isolates roots`, async () => {
      const previous = process.env.STODEX_MAX_CONCURRENT_SUBAGENTS
      process.env.STODEX_MAX_CONCURRENT_SUBAGENTS = String(limit)
      const gate = Deferred.makeUnsafe<void>()
      const batches: LLMEvent[][] = []
      const calls = (count: number, prefix: string): LLMEvent[] => [
        LLMEvent.stepStart({ index: 0 }), ...Array.from({ length: count }, (_, index) => LLMEvent.toolCall({
          id: `${prefix}-${index}`, name: "Task", input: {
            description: `${prefix}-${index}`, prompt: "Check evidence", subagent_type: "general",
          },
        })), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
      ]
      batches.push(calls(limit + 1, "initial"))
      const env = fixture({ interactive: true, stream: (request, turn) => request.querySource === "agent:builtin:general"
        ? Stream.fromEffect(Deferred.await(gate)).pipe(Stream.flatMap(() => Stream.fromIterable(final(`child-${turn}`, "Evidence checked"))))
        : Stream.fromIterable(request.querySource === "repl_main_thread" ? batches.shift() ?? final(`main-${turn}`, "Waiting for evidence") : final("auxiliary", "Complete")),
      })
      try {
        await env.run((ctx) => Effect.gen(function* () {
          yield* env.launch(ctx)
          const running = (yield* ctx.jobs.list()).filter((job) => job.metadata?.ordinaryTask === true && job.status === "running")
          expect(running).toHaveLength(limit)
          const errors = (yield* ctx.session.context(ctx.parent.id)).flatMap((message) => message.type === "assistant" ? message.content : [])
            .filter((part) => part.type === "tool" && part.state.status === "error")
          expect(errors).toHaveLength(1)
          expect(JSON.stringify(errors)).toContain("Concurrent subagent limit reached")
          expect(JSON.stringify(errors)).toContain("Do not retry")
          expect((yield* ctx.db.select().from(SessionAgentTaskTable).all())).toHaveLength(limit)
          yield* ctx.jobs.cancel(running[0]!.id)
          yield* ctx.execution.wait(ctx.parent.id)
          batches.push(calls(1, "replacement"))
          yield* ctx.session.prompt({ sessionID: ctx.parent.id, prompt: Prompt.make({ text: "Replace the stopped task", execution: { interactive: true } }), resume: false })
          yield* ctx.session.resume(ctx.parent.id)
          expect((yield* ctx.jobs.list()).filter((job) => job.metadata?.ordinaryTask === true && job.status === "running")).toHaveLength(limit)
          expect((yield* ctx.jobs.list()).some((job) => job.title === "replacement-0" && job.status === "running")).toBe(true)
          const other = yield* ctx.session.create({ location: ctx.parent.location, agent: AgentV2.ID.make("build"), title: "Another root", permissions: [{ action: "*", resource: "*", effect: "allow" }] })
          batches.push(calls(1, "another-root"))
          yield* ctx.session.prompt({ sessionID: other.id, prompt: Prompt.make({ text: "Check other evidence", execution: { interactive: true } }), resume: false })
          yield* ctx.session.resume(other.id)
          expect((yield* ctx.jobs.list()).filter((job) => job.metadata?.ordinaryTask === true && job.status === "running")).toHaveLength(limit + 1)
          expect((yield* ctx.jobs.list()).find((job) =>
            job.title === "another-root-0" && job.metadata?.parentSessionId === other.id,
          )?.metadata?.rootSessionID).toBe(other.id)
          yield* Deferred.succeed(gate, undefined)
          yield* Effect.forEach(yield* ctx.jobs.list(), (job) => ctx.jobs.wait({ id: job.id }), { concurrency: "unbounded" })
          yield* ctx.execution.wait(ctx.parent.id)
          yield* ctx.execution.wait(other.id)
        }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined))))
      } finally {
        if (previous === undefined) delete process.env.STODEX_MAX_CONCURRENT_SUBAGENTS
        else process.env.STODEX_MAX_CONCURRENT_SUBAGENTS = previous
      }
    }, 90_000)
  }

  for (const interactive of [true, false]) {
    test(`${interactive ? "interactive parent waits and consolidates" : "headless late child reports to main"}`, () => {
      const leafStarted = Deferred.makeUnsafe<void>()
      const releaseLeaf = Deferred.makeUnsafe<void>()
      const parentReady = Deferred.makeUnsafe<void>()
      const call = (id: string, type: string): LLMEvent[] => [
        LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id, name: "Task", input: {
          subagent_type: type, description: `Review ${type}`, prompt: `Review ${type}`,
          ...(interactive ? {} : { run_in_background: true }),
        } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
      ]
      const env = fixture({ interactive, agents: ["verifier"], stream: (request, turn) => {
        if (request.querySource === "repl_main_thread") return Stream.fromIterable(turn === 1 ? call("launch-parent", "general") : final(`main-${turn}`, "Main summary"))
        if (request.querySource === "agent:builtin:general") return turn === 1
          ? Stream.fromIterable(call("launch-leaf", "verifier"))
          : Stream.fromIterable(final(`parent-${turn}`, turn === 2 ? "Waiting for the verifier" : "Consolidated verified result")).pipe(Stream.ensuring(Deferred.succeed(parentReady, undefined)))
        if (request.querySource === "agent:builtin:verifier") return Stream.fromEffect(Deferred.succeed(leafStarted, undefined)).pipe(
          Stream.flatMap(() => Stream.fromEffect(Deferred.await(releaseLeaf))),
          Stream.flatMap(() => Stream.fromIterable(final("leaf-result", "Leaf verification evidence"))),
        )
        return Stream.fromIterable(final("auxiliary", "Complete"))
      } })
      return env.run((ctx) => Effect.gen(function* () {
        const parent = yield* env.launch(ctx)
        yield* Deferred.await(leafStarted)
        yield* Deferred.await(parentReady)
        const leaf = (yield* ctx.jobs.list()).find((job) => job.metadata?.agent === "verifier")!
        expect(leaf).toBeDefined()
        const mainRequest = env.requests.find((request) => request.querySource === "repl_main_thread")!
        expect(JSON.stringify(mainRequest.tools.find((tool) => tool.name === "Task")!.inputSchema).includes("run_in_background")).toBe(!interactive)
        expect((yield* ctx.store.get(ctx.parent.id))?.metadata?.interactive).toBe(interactive)
        if (interactive) {
          expect((yield* ctx.jobs.get(parent.id))?.status).toBe("running")
          expect(yield* SessionInput.find(ctx.db, SessionMessage.ID.make(`msg_task_notification_${parent.id}`))).toBeUndefined()
        }
        if (!interactive) expect((yield* ctx.jobs.wait({ id: parent.id })).info?.status).toBe("completed")
        yield* Deferred.succeed(releaseLeaf, undefined)
        expect((yield* ctx.jobs.wait({ id: leaf.id })).info?.status).toBe("completed")
        expect((yield* ctx.jobs.wait({ id: parent.id })).info?.status).toBe("completed")
        yield* ctx.execution.wait(ctx.parent.id)
        const report = yield* waitNotification(ctx.db, ctx.events, leaf.id)
        expect(report?.sessionID).toBe(interactive ? SessionSchema.ID.make(String(parent.metadata?.sessionId)) : ctx.parent.id)
        expect(report?.prompt.text).toContain("Leaf verification evidence")
        expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(interactive ? 3 : 2)
        if (interactive) {
          expect((yield* ctx.jobs.get(parent.id))?.output).toBe("Consolidated verified result")
          expect(JSON.stringify(env.requests.findLast((request) => request.querySource === "agent:builtin:general")!.messages)).toContain("Leaf verification evidence")
          // Terminal job status precedes durable notification delivery.
          const rootReport = yield* waitNotification(ctx.db, ctx.events, parent.id)
          expect(rootReport?.prompt.text).toContain("Consolidated verified result")
        }
      }).pipe(Effect.ensuring(Deferred.succeed(releaseLeaf, undefined))))
    }, 30_000)
  }
})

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
  test("reports Claude-compatible latest-input and cumulative-output usage", () => {
    const env = fixture({ background: false, childResponses: [
      [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "usage-tool", name: "Bash", input: { command: "echo first", description: "First turn" } }),
        LLMEvent.stepFinish({
          index: 0,
          reason: "tool-calls",
          usage: {
            inputTokens: 1_000,
            nonCachedInputTokens: 300,
            cacheReadInputTokens: 600,
            cacheWriteInputTokens: 100,
            outputTokens: 100,
            reasoningTokens: 20,
          },
        }),
        LLMEvent.finish({ reason: "tool-calls" }),
      ],
      [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "usage-result" }),
        LLMEvent.textDelta({ id: "usage-result", text: "Usage complete." }),
        LLMEvent.textEnd({ id: "usage-result" }),
        LLMEvent.stepFinish({
          index: 0,
          reason: "stop",
          usage: {
            inputTokens: 1_500,
            nonCachedInputTokens: 400,
            cacheReadInputTokens: 900,
            cacheWriteInputTokens: 200,
            outputTokens: 80,
            reasoningTokens: 10,
          },
        }),
        LLMEvent.finish({ reason: "stop" }),
      ],
    ] })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      const task = yield* SessionAgentTask.get(ctx.db, job.id)
      expect(task?.outcome?.usage).toMatchObject({
        inputTokens: 400,
        outputTokens: 150,
        reasoningTokens: 30,
        cacheReadTokens: 900,
        cacheWriteTokens: 200,
        toolUses: 1,
      })
      const result = (yield* ctx.session.context(ctx.parent.id))
        .flatMap((message) => (message.type === "assistant" ? message.content : []))
        .find((part) => part.type === "tool" && part.id === "lifecycle-task")
      expect(result).toMatchObject({ state: { status: "completed", structured: {
        totalTokens: 1_680,
        usage: {
          input_tokens: 400,
          output_tokens: 180,
          cache_creation_input_tokens: 200,
          cache_read_input_tokens: 900,
        },
      } } })
    }))
  }, 30_000)

  test.each(["running", "closing"] as const)("cold-resumes a persisted %s child through SendMessage in a new runtime", async (state) => {
    await using temp = await tmpdir()
    const snapshotPath = path.join(temp.path, "restart.sqlite")
    const previous = fixture({ child: true, directory: temp.path })
    const saved = await previous.run((ctx) => Effect.gen(function* () {
      const claimed = Deferred.makeUnsafe<void>()
      const isClaimed = Schema.is(SessionEvent.AgentTask.Claimed)
      if (state === "closing") yield* ctx.events.listen((event) => isClaimed(event) && event.data.outcome.status === "completed"
        ? Deferred.succeed(claimed, undefined).pipe(Effect.andThen(Deferred.await(previous.completeGate))) : Effect.void)
      const job = yield* previous.launch(ctx)
      yield* Deferred.await(previous.childStarted)
      yield* ctx.execution.wait(ctx.parent.id)
      // The last renderer can detach after the lead finished dispatching.
      expect(yield* ctx.session.closeRuntime(ctx.parent.id, { force: true, ifIdle: true })).toBe(false)
      if (state === "closing") {
        yield* Deferred.succeed(previous.childGate, undefined)
        yield* Deferred.await(claimed).pipe(Effect.timeout("5 seconds"))
      }
      const task = yield* SessionAgentTask.get(ctx.db, job.id)
      if (!task) return yield* Effect.die("Expected a durable Task before restarting")
      expect(task.state).toBe(state)
      const fork = yield* ctx.store.forkTranscript(task.childID)
      const transcript = yield* ctx.session.context(task.childID)
      expect(transcript.some((message) => message.type === "user" && message.text.includes("Inspect the parser"))).toBe(true)
      // Capture the actual committed database before normal scope cleanup can
      // alter it; the second runtime has no first-runtime services or job markers.
      yield* ctx.db.run(sql`VACUUM INTO ${snapshotPath}`)
      return { task, fork, transcript, parentID: ctx.parent.id }
    }))
    const cold = fixture({ directory: temp.path, databasePath: snapshotPath, initialTask: false })
    cold.parentResponses.push([
      LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "resume-after-restart", name: "SendMessage", input: {
        to: saved.task.childID, message: "Resume your saved parser inspection and return one updated result.", summary: "Resume parser inspection",
      } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
    ])
    await cold.run((ctx) => Effect.gen(function* () {
      expect(yield* ctx.jobs.list()).toEqual([])
      expect((yield* ctx.execution.active).size).toBe(0)
      expect((yield* SessionAgentTask.get(ctx.db, saved.task.taskID))?.state).toBe(state)
      expect(yield* ctx.store.forkTranscript(saved.task.childID)).toEqual(saved.fork)
      expect(yield* ctx.session.context(saved.task.childID)).toEqual(saved.transcript)
      yield* ctx.session.prompt({ sessionID: saved.parentID,
        prompt: Prompt.make({ text: "NEW_PARENT_ONLY_CONTEXT_713: ask the saved child to continue." }), resume: false })
      yield* ctx.session.resume(saved.parentID).pipe(Effect.timeout("10 seconds"))
      const resumed = yield* SessionAgentTask.latest(ctx.db, saved.task.childID)
      if (!resumed || resumed.taskID === saved.task.taskID) return yield* Effect.die("SendMessage did not resume the persisted child")
      expect(resumed.childID).toBe(saved.task.childID)
      expect((yield* ctx.jobs.wait({ id: resumed.taskID }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("completed")
      yield* ctx.jobs.retrySettlement(resumed.taskID)
      const requests = cold.requests.filter((request) => request.querySource === "agent:builtin:general")
      expect(requests).toHaveLength(1)
      const messages = JSON.stringify(requests[0]!.messages)
      expect(messages).toContain("Inspect the parser and report findings.")
      expect(messages).toContain("Resume your saved parser inspection and return one updated result.")
      expect(messages).not.toContain("NEW_PARENT_ONLY_CONTEXT_713")
      expect(yield* ctx.store.forkTranscript(saved.task.childID)).toEqual(saved.fork)
      const old = yield* SessionAgentTask.get(ctx.db, saved.task.taskID)
      expect(old?.state).toBe("settled")
      if (state === "closing") {
        expect(old?.outcome).toEqual(saved.task.outcome)
        expect(messages).toContain("Inspected the parser.")
      }
      if (state === "running") expect(old?.outcome?.reason).toBe("Execution owner exited before the task finished")
      const call = (yield* ctx.session.context(saved.parentID)).flatMap((message) => message.type === "assistant" ? message.content : [])
        .find((part) => part.type === "tool" && part.id === "resume-after-restart")
      expect(call).toMatchObject({ type: "tool", state: { status: "completed", structured: {
        success: true, message: "Agent resumed in the background with your message", agentId: saved.task.childID,
      } } })
    }))
  }, 30_000)

  test.each(["completed", "failed"] as const)("returns a foreground %s result once without a background notification", (status) => {
    const env = fixture({ background: false, childResponses: status === "failed" ? [[
      LLMEvent.stepStart({ index: 0 }), LLMEvent.textStart({ id: "partial" }),
      LLMEvent.textDelta({ id: "partial", text: "The parser accepts invalid delimiters." }), LLMEvent.textEnd({ id: "partial" }),
      LLMEvent.providerError({ message: "Controlled provider failure after partial output" }),
    ]] : undefined })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      const task = yield* SessionAgentTask.get(ctx.db, job.id)
      expect(task?.state).toBe("settled")
      expect(task?.outcome?.status).toBe(status)
      if (status === "failed") expect(task?.outcome?.reason).toBe("Controlled provider failure after partial output")
      const part = (yield* ctx.session.context(ctx.parent.id)).flatMap((message) => message.type === "assistant" ? message.content : [])
        .find((part) => part.type === "tool" && part.id === "lifecycle-task")
      if (part?.type !== "tool") return yield* Effect.die("Task result was not projected")
      expect(part.state.status).toBe(status === "completed" ? "completed" : "error")
      if (part.state.status === "completed") expect(part.state.structured).toMatchObject({ status: "completed", output: "Inspected the parser." })
      if (part.state.status === "error") expect(part.state.error.message).toContain("Partial result:\nThe parser accepts invalid delimiters.")
      yield* ctx.jobs.retrySettlement(job.id)
      expect(yield* SessionInput.find(ctx.db, SessionMessage.ID.make(`msg_task_notification_${job.id}`))).toBeUndefined()
      expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
    }))
  }, 30_000)

  test("a Team lead shutdown request stops its owned ordinary Agent", () => {
    const env = fixture({ child: true })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      yield* Deferred.await(env.childStarted).pipe(Effect.timeout("5 seconds"))
      const childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
      yield* ctx.teams.create({
        name: "ordinary-shutdown",
        leadAgentId: "lead",
        leadSessionID: ctx.parent.id,
        leadAgentType: "build",
        cwd: ctx.parent.location.directory,
      })
      env.parentResponses.push([
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({
          id: "shutdown-ordinary-agent",
          name: "SendMessage",
          input: {
            to: childID,
            message: { type: "shutdown_request", reason: "Review is complete" },
          },
        }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
        LLMEvent.finish({ reason: "tool-calls" }),
      ])
      yield* ctx.session.prompt({
        sessionID: ctx.parent.id,
        prompt: Prompt.make({ text: "Stop the completed duplicate review.", execution: { interactive: true } }),
        resume: false,
      })
      yield* ctx.session.resume(ctx.parent.id).pipe(Effect.timeout("10 seconds"))
      expect((yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("cancelled")
      expect(yield* Deferred.isDone(env.childInterrupted)).toBe(true)
      const call = (yield* ctx.session.context(ctx.parent.id))
        .flatMap((message) => message.type === "assistant" ? message.content : [])
        .find((part) => part.type === "tool" && part.id === "shutdown-ordinary-agent")
      expect(call).toMatchObject({ type: "tool", state: { status: "completed", structured: {
        success: true,
        message: "Agent stopped",
        target: childID,
        taskID: job.id,
        agentId: childID,
      } } })
    }))
  }, 30_000)

  test("promotes a foreground Task without restarting its query and delivers one background result", () => {
    const env = fixture({ background: false, child: true })
    return env.run((ctx) => Effect.gen(function* () {
      const launching = yield* env.launch(ctx).pipe(Effect.forkChild)
      yield* Deferred.await(env.childStarted).pipe(Effect.timeout("5 seconds"))
      const job = (yield* ctx.jobs.list()).find((item) => item.metadata?.ordinaryTask === true)
      if (!job) return yield* Effect.die("Expected a live foreground Task")
      const childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
      expect(job.metadata?.background).toBe(false)
      expect((yield* ctx.execution.active).has(childID)).toBe(true)
      expect((yield* ctx.jobs.promote(job.id))?.metadata?.background).toBe(true)
      expect((yield* ctx.jobs.promote(job.id))?.id).toBe(job.id)
      expect((yield* Fiber.join(launching).pipe(Effect.timeout("5 seconds"))).id).toBe(job.id)
      const taskCall = (yield* ctx.session.context(ctx.parent.id)).flatMap((message) => message.type === "assistant" ? message.content : [])
        .find((part) => part.type === "tool" && part.id === "lifecycle-task")
      expect(taskCall).toMatchObject({ type: "tool", state: { status: "completed", structured: { status: "async_launched", agentId: childID, metadata: { sessionTurnBoundary: true } } } })
      expect((yield* ctx.execution.active).has(childID)).toBe(true)
      const structured = taskCall?.type === "tool" && taskCall.state.status === "completed" ? taskCall.state.structured : undefined
      if (!structured || typeof structured !== "object" || !("outputFile" in structured) || typeof structured.outputFile !== "string")
        return yield* Effect.die("Expected a readable result path")
      const resultFile = Bun.file(structured.outputFile)
      expect(yield* Effect.promise(() => resultFile.text())).toBe("")
      expect(yield* Deferred.isDone(env.childInterrupted)).toBe(false)
      expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
      yield* Deferred.succeed(env.childGate, undefined)
      expect((yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("completed")
      yield* ctx.jobs.retrySettlement(job.id)
      expect(yield* ctx.db.select().from(SessionInputTable)
        .where(eq(SessionInputTable.id, SessionMessage.ID.make(`msg_task_notification_${job.id}`))).all()).toHaveLength(1)
      expect(yield* Effect.promise(() => resultFile.text())).toContain("Inspected the parser.")
      expect(env.preparations).toEqual([childID])
      expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
    }))
  }, 30_000)

  test("delivers child progress while its parent waits for the same Task without deadlocking", () => {
    const progress = "Parser inspection found the cause; regression verification is still running."
    const env = fixture({ child: true, childResponses: [
      [LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "child-progress", name: "SendMessage", input: {
        to: "main", summary: "Parser progress", message: progress,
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
        LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "wait-progress-child", name: "read", input: {
          path: job.metadata?.outputFile,
        } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
      ])
      yield* ctx.session.prompt({ sessionID: ctx.parent.id, prompt: Prompt.make({ text: "Wait for the child's complete inspection report." }), resume: false })
      const parent = yield* ctx.session.resume(ctx.parent.id).pipe(Effect.forkChild)
      yield* Deferred.await(waiting).pipe(Effect.timeout("5 seconds"))
      yield* Deferred.succeed(env.childGate, undefined)
      const completed = yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("10 seconds"))
      expect(completed.info?.status).toBe("completed")
      yield* Fiber.join(parent).pipe(Effect.timeout("10 seconds"))
      yield* ctx.jobs.retrySettlement(job.id)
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

  test("forks parent history without custom assignment or parent-context policies", () => {
    const env = fixture({ contextMode: "fork" })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("5 seconds"))
      const child = env.requests.find((request) => request.querySource === "agent:builtin:build")
      const parent = env.requests.find((request) => request.querySource === "repl_main_thread")
      if (!child || !parent) return yield* Effect.die("Expected both parent and child requests")
      const text = child.messages.flatMap((message) => message.content.flatMap((part) => part.type === "text" ? [part.text] : []))
      expect(text.join("\n")).not.toContain("<parent_context>")
      expect(child.messages.slice(0, parent.messages.length)).toEqual([...parent.messages])
      expect(text.at(-1)).toContain("Inspect the parser and report findings.")
      expect(parent.messages.flatMap((message) => message.content).some((part) => part.type === "text" && part.text.includes("<parent_context>"))).toBe(false)
      expect(child.system.some((part) => part.text.includes("Your final response ends this Task"))).toBe(false)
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
      expect(child.system.some((part) => part.text.includes("Your final response ends this Task"))).toBe(false)
      expect((yield* SessionAgentTask.get(ctx.db, job.id))?.query.contextMode).toBe("fresh")
    }))
  }, 30_000)

  for (const contextMode of ["legacy", "fresh", "fork"] as const)
    test(`replays a settled ${contextMode} Task from its exact source without preparing or running again`, () => {
      const env = fixture({ contextMode: contextMode === "fork" ? "fork" : "fresh" })
      return env.run((ctx) => Effect.gen(function* () {
        const job = yield* env.launch(ctx)
        yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("5 seconds"))
        // Execution completion precedes notification persistence. Compare the
        // durable task only after its original delivery has finished writing it.
        yield* waitNotification(ctx.db, ctx.events, job.id).pipe(Effect.timeout("5 seconds"))
        yield* ctx.execution.wait(ctx.parent.id)
        const saved = yield* SessionAgentTask.get(ctx.db, job.id)
        if (!saved || saved.state !== "settled") return yield* Effect.die("Expected a settled task")
        // A pre-mode ledger has no contextMode property at all.
        const task = contextMode === "legacy" ? { ...saved, query: {
          model: saved.query.model, maxTurns: saved.query.maxTurns, maxOutputTokens: saved.query.maxOutputTokens, name: saved.query.name,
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
          prompt: "Inspect the parser and report findings.", description: task.description, name: task.query.name,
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

  test("resumes a saved child without adding a custom assignment policy", () => {
    const env = fixture()
    return env.run((ctx) => Effect.gen(function* () {
      const initial = yield* env.launch(ctx)
      yield* ctx.jobs.wait({ id: initial.id }).pipe(Effect.timeout("10 seconds"))
      yield* ctx.execution.wait(ctx.parent.id)
      const childID = SessionSchema.ID.make(String(initial.metadata?.sessionId))
      const child = yield* ctx.store.get(childID)
      const fork = yield* ctx.store.forkTranscript(childID)
      if (!child || !fork) return yield* Effect.die("Child fork was not persisted")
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
      expect(requests[1]!.system.filter((part) => part.text.includes("Your final response ends this Task"))).toHaveLength(0)
      expect(requests[1]!.messages.flatMap((message) => message.content).some((part) => part.type === "text" && part.text === "Continue the parser review and return the updated report.")).toBe(true)
      expect(yield* ctx.store.forkTranscript(childID)).toEqual(fork)
    }))
  }, 30_000)

  test("preserves compaction and direct user steering without custom assignment policies", () => {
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
        expect(continuity).toHaveLength(0)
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
      yield* ctx.jobs.retrySettlement(job.id)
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

  test("keeps failed notification delivery observable without hiding completion or repeating provider work", () => {
    const env = fixture({ child: true })
    return env.run((ctx) => Effect.gen(function* () {
      const fault = { enabled: true }
      yield* ctx.events.project(SessionEvent.AgentTask.Settled, (event) => fault.enabled && event.data.notification ? Effect.die("settlement disk unavailable") : Effect.void)
      const job = yield* env.launch(ctx)
      yield* Deferred.await(env.childStarted)
      const childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
      const command = yield* ctx.execution.shell({
        sessionID: childID, messageID: SessionMessage.ID.create(), callID: "settlement-command", command: "echo saved", resume: false,
      }).pipe(Effect.exit, Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(env.childGate, undefined)
      const first = yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.tap(() => Effect.yieldNow),
        Effect.repeat({ until: result => result.settlementError !== undefined }), Effect.timeout("5 seconds"))
      expect(first.settlementError).toContain("settlement disk unavailable")
      expect(first.info?.status).toBe("completed")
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

  test.each(["pending", "failed"] as const)("resumes the same child while its previous notification is %s", (delivery) => {
    const env = fixture({ child: true })
    return env.run((ctx) => Effect.gen(function* () {
      const job = yield* env.launch(ctx)
      yield* Deferred.await(env.childStarted)
      const entered = Deferred.makeUnsafe<void>()
      const release = Deferred.makeUnsafe<void>()
      const fault = { enabled: delivery === "failed" }
      const isSettled = Schema.is(SessionEvent.AgentTask.Settled)
      yield* ctx.events.listen((event) => isSettled(event) && event.data.taskID === job.id && event.data.notification
        ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))) : Effect.void)
      yield* ctx.events.project(SessionEvent.AgentTask.Settled, (event) => event.data.taskID === job.id && event.data.notification && fault.enabled
        ? Effect.die("old notification unavailable") : Effect.void)
      yield* Effect.gen(function* () {
        yield* Deferred.succeed(env.childGate, undefined)
        expect((yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("completed")
        if (delivery === "pending") yield* Deferred.await(entered).pipe(Effect.timeout("5 seconds"))
        if (delivery === "failed") yield* ctx.jobs.wait({ id: job.id }).pipe(Effect.tap(() => Effect.yieldNow),
          Effect.repeat({ until: result => result.settlementError !== undefined }), Effect.timeout("5 seconds"))
        const childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
        expect((yield* SessionAgentTask.get(ctx.db, job.id))?.state).toBe("settled")
        env.parentResponses.push([
          LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "resume-during-delivery", name: "SendMessage", input: {
            to: childID, message: "Continue the same inspection with one follow-up.", summary: "Continue inspection",
          } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
        ])
        yield* ctx.session.prompt({ sessionID: ctx.parent.id, prompt: Prompt.make({ text: "Continue with the same child now." }), resume: false })
        yield* ctx.session.resume(ctx.parent.id).pipe(Effect.timeout("10 seconds"))
        const resumed = yield* SessionAgentTask.latest(ctx.db, childID)
        if (!resumed || resumed.taskID === job.id) return yield* Effect.die("The saved child did not accept its follow-up")
        expect((yield* ctx.jobs.wait({ id: resumed.taskID }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("completed")
        yield* ctx.jobs.retrySettlement(resumed.taskID)
        fault.enabled = false
        yield* Deferred.succeed(release, undefined)
        yield* ctx.jobs.retrySettlement(job.id).pipe(Effect.timeout("5 seconds"))
        expect((yield* SessionAgentTask.latest(ctx.db, childID))?.taskID).toBe(resumed.taskID)
        expect((yield* SessionAgentTask.get(ctx.db, job.id))?.deliveryError).toBeUndefined()
        expect((yield* ctx.jobs.get(resumed.taskID))?.status).toBe("completed")
        expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
        expect(yield* ctx.db.select().from(SessionInputTable)
          .where(eq(SessionInputTable.id, SessionMessage.ID.make(`msg_task_notification_${job.id}`))).all()).toHaveLength(1)
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    }))
  }, 30_000)
})
