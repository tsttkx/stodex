import { expect, test } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Layer, Stream, type Scope } from "effect"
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
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { SessionInput } from "../src/session/input"
import { SessionMessage } from "../src/session/message"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionRunnerModel } from "../src/session/runner/model"
import { SessionSchema } from "../src/session/schema"
import { SessionStore } from "../src/session/store"
import { Snapshot } from "../src/snapshot"
import { SystemContextBuiltIns } from "../src/system-context/builtins"
import { TeamStore } from "../src/team-store"
import { tmpdir } from "./fixture/tmpdir"

const final = (id: string, text: string): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }), LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text }),
  LLMEvent.textEnd({ id }), LLMEvent.stepFinish({ index: 0, reason: "stop" }), LLMEvent.finish({ reason: "stop" }),
]

const services = Effect.gen(function* () {
  const session = yield* SessionV2.Service
  const execution = yield* SessionExecution.Service
  const locations = yield* LocationServiceMap.Service
  const jobs = yield* BackgroundJob.Service
  const database = yield* Database.Service
  const teams = yield* TeamStore.Service
  return { session, execution, locations, jobs, database, teams }
})

function fixture(scenario: "idle" | "prepare" | "cleanup" | "resume-prepare") {
  const requests: LLMRequest[] = []
  const batches: LLMEvent[][] = []
  const prepared = Deferred.makeUnsafe<SessionSchema.ID>()
  const childStarted = Deferred.makeUnsafe<void>()
  const childResumed = Deferred.makeUnsafe<void>()
  const childGate = Deferred.makeUnsafe<void>()
  const idleEntered = Deferred.makeUnsafe<void>()
  const idleGate = Deferred.makeUnsafe<void>()
  const idleInterrupted = Deferred.makeUnsafe<void>()
  const cleanupFailed = Deferred.makeUnsafe<void>()
  const children = new Set<SessionSchema.ID>()
  const fault = { enabled: scenario === "prepare" || scenario === "cleanup" }
  const model = Model.make({ id: "team-recovery", provider: "controlled", route })
  // Preserve the real Hook service and change only the selected lifecycle boundary.
  const hooks = Layer.effect(Hook.Service, Effect.gen(function* () {
    const actual = yield* Hook.Service
    return Hook.Service.of({
      ...actual,
      subagentStart: (input) => Effect.gen(function* () {
        children.add(input.sessionID)
        yield* Deferred.succeed(prepared, input.sessionID)
        if ((scenario === "prepare" || scenario === "resume-prepare") && fault.enabled)
          return yield* Effect.die("Injected Team preparation failure")
        return yield* actual.subagentStart!(input)
      }),
      teammateIdle: (input) => Effect.gen(function* () {
        if (scenario === "idle") {
          yield* Deferred.succeed(idleEntered, undefined)
          yield* Deferred.await(idleGate)
        }
        return yield* actual.teammateIdle!(input)
      }).pipe(Effect.onInterrupt(() => Deferred.succeed(idleInterrupted, undefined))),
      clearSession: (sessionID) => Effect.gen(function* () {
        if (scenario === "cleanup" && fault.enabled && children.has(sessionID)) {
          yield* Deferred.succeed(cleanupFailed, undefined)
          return yield* Effect.die("Injected Team cleanup failure")
        }
        yield* actual.clearSession(sessionID)
      }),
    })
  })).pipe(Layer.provide(Hook.locationLayer))
  const run = <A>(
    body: (ctx: Effect.Success<typeof services> & {
    parent: SessionSchema.Info
    child: BackgroundJob.Info
    childID: SessionSchema.ID
    send: (id: string, message: string) => Effect.Effect<SessionMessage.Assistant["content"][number] | undefined, unknown>
    assertReleased: () => Effect.Effect<void, unknown>
  }) => Effect.Effect<A, unknown, Scope.Scope>,
  ) =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const previous = process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS
          process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = "1"
          return previous
        }),
        (previous) =>
          Effect.sync(() => {
            if (previous === undefined) delete process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS
            else process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = previous
          }),
      )
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) => Effect.promise(() => temp[Symbol.asyncDispose]()))
    const location = Location.Ref.make({ directory: AbsolutePath.make(temp.path) })
      const layer = AppNodeBuilder.build(LayerNode.group([
      Database.node, BackgroundJob.node, EventV2.node, SessionProjector.node, SessionStore.node,
      SessionV2.node, SessionExecutionLocal.node, LocationServiceMap.node, TeamStore.node,
    ]), [
      [LayerNodePlatform.llmClient, Layer.succeed(LLMClient.Service, LLMClient.Service.of({
        prepare: () => Effect.die("Controlled recovery provider does not prepare HTTP"),
        stream: (request) => Stream.unwrap(Effect.gen(function* () {
          requests.push(request)
          const turn = requests.filter((item) => item.querySource === request.querySource).length
          if (request.querySource === "repl_main_thread" && turn === 1) return Stream.fromIterable([
            LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "launch-recovery-worker", name: "Task", input: {
              name: "recovery-worker", subagent_type: "general", prompt: "INITIAL_TEAM_ASSIGNMENT", description: "Review recovery evidence", run_in_background: true,
            } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
          ])
          if (request.querySource === "agent:builtin:general") {
            yield* Deferred.succeed(turn === 1 ? childStarted : childResumed, undefined)
            if (turn === 1) yield* Deferred.await(childGate)
          }
          if (request.querySource === "repl_main_thread" && batches.length) return Stream.fromIterable(batches.shift()!)
          return Stream.fromIterable(final(`${request.querySource}-${turn}`, `Recovery evidence complete ${turn}`))
        })),
        generate: () => Effect.succeed(LLMResponse.fromEvents(final("title", "Team recovery"))!),
      }))],
      [SessionRunnerModel.node, SessionRunnerModel.layerWith(() => Effect.succeed(model), undefined, () => [])],
      [Snapshot.node, Snapshot.noopLayer], [SystemContextBuiltIns.node, Layer.empty], [Hook.node, { ...Hook.node, implementation: hooks }],
      [Global.node, Global.layerWith({ config: path.join(temp.path, "config"), data: path.join(temp.path, "data") })],
      [Config.node, Layer.succeed(Config.Service, Config.Service.of({ entries: () => Effect.succeed([
        new Config.Document({ type: "document", path: path.join(temp.path, "config.json"), info: new Config.Info({ autoMemoryEnabled: false, autoDreamEnabled: false }) }),
      ]) }))],
      [SessionExecution.node, SessionExecutionLocal.node],
    ])
      return yield* Effect.gen(function* () {
      const ctx = yield* services
      const agents = yield* AgentV2.Service.pipe(Effect.provide(ctx.locations.get(location)))
      yield* agents.transform((draft) => {
        for (const name of ["build", "general"]) draft.update(AgentV2.ID.make(name), (agent) => {
          if (name !== "build") agent.mode = "subagent"
          agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
        })
      })
      const parent = yield* ctx.session.create({ location, agent: AgentV2.ID.make("build"), title: "Team lifecycle recovery",
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      })
      yield* ctx.teams.create({ name: "recovery-team", leadAgentId: "team-lead@recovery-team", leadSessionID: parent.id,
        leadAgentType: "build", cwd: temp.path,
      })
      yield* ctx.session.prompt({ sessionID: parent.id, prompt: Prompt.make({ text: "Delegate recovery test", execution: { interactive: true } }), resume: false })
      yield* ctx.session.resume(parent.id)
      const childID = yield* Deferred.await(prepared).pipe(Effect.timeout("5 seconds"))
      const child = (yield* ctx.jobs.list()).find((job) => job.metadata?.teamTask === true && job.metadata?.sessionId === childID)
      if (!child) return yield* Effect.die("The real Team task was not registered")
      const send = (id: string, message: string) => Effect.gen(function* () {
        batches.push([LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id, name: "SendMessage", input: { to: childID, summary: id, message } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })])
        yield* ctx.session.prompt({ sessionID: parent.id, prompt: Prompt.make({ text: `Send ${id}`, execution: { interactive: true } }), resume: false })
        yield* ctx.session.resume(parent.id)
        return (yield* ctx.session.context(parent.id)).flatMap((message) => message.type === "assistant" ? message.content : [])
          .find((part) => part.type === "tool" && part.id === id)
      })
      const assertReleased = () => Effect.gen(function* () {
        expect((yield* ctx.execution.active).has(childID)).toBe(false)
        if (!ctx.execution.prepareTask) return yield* Effect.die("The real execution owner is unavailable")
        yield* Effect.acquireUseRelease(
          ctx.execution.prepareTask({ sessionID: childID, taskID: `owner_probe_${SessionMessage.ID.create()}` }),
          () => Effect.void,
          (observation) => observation.release,
        ).pipe(Effect.timeout("5 seconds"))
      })
      return yield* body({ ...ctx, parent, child, childID, send, assertReleased })
    }).pipe(Effect.ensuring(Effect.all([Deferred.succeed(childGate, undefined), Deferred.succeed(idleGate, undefined)])), Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.runPromise)
  return { run, requests, fault, childStarted, childResumed, childGate, idleEntered, idleGate, idleInterrupted, cleanupFailed }
}

test("Team interruption during TeammateIdle preserves cancellation after the provider has completed", () => {
  const env = fixture("idle")
  return env.run((ctx) => Effect.gen(function* () {
    yield* Deferred.await(env.childStarted).pipe(Effect.timeout("5 seconds"))
    yield* Deferred.succeed(env.childGate, undefined)
    yield* Deferred.await(env.idleEntered).pipe(Effect.timeout("5 seconds"))
    expect((yield* ctx.jobs.get(ctx.child.id))?.status).toBe("running")
    expect((yield* ctx.execution.active).has(ctx.childID)).toBe(true)
    yield* ctx.execution.interrupt(ctx.childID).pipe(Effect.timeout("5 seconds"),
      Effect.catchTag("TimeoutError", () => Effect.die("Team execution.interrupt did not finish during TeammateIdle")))
    yield* Deferred.await(env.idleInterrupted).pipe(Effect.timeout("5 seconds"),
      Effect.catchTag("TimeoutError", () => Effect.die("TeammateIdle hook was not interrupted")))
    expect((yield* ctx.jobs.wait({ id: ctx.child.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("cancelled")
    yield* ctx.jobs.retrySettlement(ctx.child.id)
    expect((yield* ctx.teams.get("recovery-team"))?.members.find((member) => member.sessionID === ctx.childID)?.status).toBe("stopped")
    yield* ctx.assertReleased()
    const notification = yield* SessionInput.find(ctx.database.db, SessionMessage.ID.make(`msg_team_result_${ctx.child.id}`))
    expect(notification?.prompt.text).toContain("<status>killed</status>")
    expect(notification?.prompt.text).not.toContain("<status>completed</status>")
    yield* ctx.execution.wait(ctx.parent.id)
    const refused = yield* ctx.send("after-user-interrupt", "DO_NOT_RESURRECT")
    expect(refused).toMatchObject({ state: { status: "error" } })
    expect(JSON.stringify(refused)).toContain("stopped by the user")
    expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
  }))
}, 30_000)

test("Team preparation failure releases the owner and a later message resumes the saved member exactly once", () => {
  const env = fixture("prepare")
  return env.run((ctx) => Effect.gen(function* () {
    const failed = yield* ctx.jobs.wait({ id: ctx.child.id }).pipe(Effect.timeout("5 seconds"))
    expect(failed.info?.status).toBe("error")
    expect(failed.info?.error).toContain("Injected Team preparation failure")
    yield* ctx.jobs.retrySettlement(ctx.child.id)
    expect((yield* ctx.teams.get("recovery-team"))?.members.find((member) => member.sessionID === ctx.childID)?.status).toBe("stopped")
    expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(0)
    yield* ctx.assertReleased()
    env.fault.enabled = false
    yield* Deferred.succeed(env.childGate, undefined)
    yield* ctx.execution.wait(ctx.parent.id)
    expect(yield* ctx.send("retry-prepared-member", "RECOVER_PREPARATION_ONCE")).toMatchObject({ state: { status: "completed" } })
    yield* Deferred.await(env.childStarted).pipe(Effect.timeout("5 seconds"))
    const next = (yield* ctx.jobs.list()).find((job) => job.id !== ctx.child.id && job.metadata?.sessionId === ctx.childID)
    expect(next).toBeDefined()
    if (!next) return yield* Effect.die("Recovery failed to register a new task")
    expect((yield* ctx.jobs.wait({ id: next.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("completed")
    yield* ctx.jobs.retrySettlement(next.id)
    expect((yield* ctx.jobs.get(ctx.child.id))?.status).toBe("error")
    expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
    expect(JSON.stringify(env.requests.find((request) => request.querySource === "agent:builtin:general")?.messages)).toContain("RECOVER_PREPARATION_ONCE")
    expect((yield* ctx.teams.get("recovery-team"))?.members.find((member) => member.sessionID === ctx.childID)?.status).toBe("idle")
    yield* ctx.assertReleased()
  }))
}, 30_000)

test("Team cleanup failure releases the owner and settlement retry drains retained messages without replaying old work", () => {
  const env = fixture("cleanup")
  return env.run((ctx) => Effect.gen(function* () {
    yield* Deferred.await(env.childStarted).pipe(Effect.timeout("5 seconds"))
    yield* Deferred.succeed(env.childGate, undefined)
    yield* Deferred.await(env.cleanupFailed).pipe(Effect.timeout("5 seconds"))
    const failed = yield* ctx.jobs.wait({ id: ctx.child.id }).pipe(Effect.tap(() => Effect.yieldNow),
      Effect.repeat({ until: (result) => result.settlementError !== undefined }), Effect.timeout("5 seconds"))
    expect(failed.info?.status).toBe("running")
    expect(failed.info?.settlement?.chosenStatus).toBe("completed")
    expect(failed.settlementError).toContain("Injected Team cleanup failure")
    yield* ctx.assertReleased()
    const blocked = yield* ctx.send("message-during-cleanup", "RETAINED_DURING_CLEANUP")
    expect(blocked).toMatchObject({ state: { status: "error" } })
    expect(JSON.stringify(blocked)).toContain("still settling")
    expect(yield* SessionInput.hasPending(ctx.database.db, ctx.childID, "steer")).toBe(true)
    expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
    env.fault.enabled = false
    yield* ctx.jobs.retrySettlement(ctx.child.id)
    yield* Deferred.await(env.childResumed).pipe(Effect.timeout("5 seconds"))
    const next = (yield* ctx.jobs.list()).find((job) => job.id !== ctx.child.id && job.metadata?.sessionId === ctx.childID)
    expect(next).toBeDefined()
    if (!next) return yield* Effect.die("Retained message failed to resume after cleanup")
    expect((yield* ctx.jobs.wait({ id: next.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("completed")
    yield* ctx.jobs.retrySettlement(next.id)
    expect((yield* ctx.jobs.wait({ id: ctx.child.id })).settlementError).toBeUndefined()
    expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
    expect(JSON.stringify(env.requests.findLast((request) => request.querySource === "agent:builtin:general")?.messages)).toContain("RETAINED_DURING_CLEANUP")
    expect(yield* SessionInput.hasPending(ctx.database.db, ctx.childID, "steer")).toBe(false)
    expect((yield* ctx.teams.get("recovery-team"))?.members.find((member) => member.sessionID === ctx.childID)?.status).toBe("idle")
    yield* ctx.assertReleased()
  }))
}, 30_000)

test("an idle teammate's preparation failure retains its admitted message for one explicit recovery", () => {
  const env = fixture("resume-prepare")
  return env.run((ctx) => Effect.gen(function* () {
    yield* Deferred.await(env.childStarted).pipe(Effect.timeout("5 seconds"))
    yield* Deferred.succeed(env.childGate, undefined)
    expect((yield* ctx.jobs.wait({ id: ctx.child.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("completed")
    yield* ctx.jobs.retrySettlement(ctx.child.id)
    yield* ctx.execution.wait(ctx.parent.id)
    env.fault.enabled = true
    expect(yield* ctx.send("failed-idle-prepare", "KEEP_FAILED_PREPARATION_MESSAGE")).toMatchObject({ state: { status: "completed" } })
    const failed = (yield* ctx.jobs.list()).find((job) => job.id !== ctx.child.id && job.metadata?.sessionId === ctx.childID)
    expect(failed).toBeDefined()
    if (!failed) return yield* Effect.die("The idle teammate did not attempt preparation")
    const failure = yield* ctx.jobs.wait({ id: failed.id }).pipe(Effect.timeout("5 seconds"))
    expect(failure.info?.status).toBe("error")
    expect(failure.info?.error).toContain("Injected Team preparation failure")
    yield* ctx.jobs.retrySettlement(failed.id)
    expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
    const pending = yield* SessionInput.nextPending(ctx.database.db, ctx.childID, "steer")
    expect(pending?.prompt.text).toContain("KEEP_FAILED_PREPARATION_MESSAGE")
    if (!pending) return yield* Effect.die("Failed preparation lost its admitted message")
    expect(pending.promotedSeq).toBeUndefined()
    yield* ctx.assertReleased()
    env.fault.enabled = false
    yield* ctx.execution.wait(ctx.parent.id)
    expect(yield* ctx.send("retry-idle-prepare", "EXPLICIT_PREPARATION_RETRY")).toMatchObject({ state: { status: "completed" } })
    yield* Deferred.await(env.childResumed).pipe(Effect.timeout("5 seconds"))
    const next = (yield* ctx.jobs.list()).find((job) => job.id !== ctx.child.id && job.id !== failed.id && job.metadata?.sessionId === ctx.childID)
    expect(next).toBeDefined()
    if (!next) return yield* Effect.die("The explicit recovery reused a failed background job")
    expect((yield* ctx.jobs.wait({ id: next.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("completed")
    yield* ctx.jobs.retrySettlement(next.id)
    expect((yield* ctx.jobs.get(failed.id))?.status).toBe("error")
    expect((yield* SessionInput.find(ctx.database.db, pending.id))?.promotedSeq).toBeDefined()
    expect(yield* SessionInput.hasPending(ctx.database.db, ctx.childID, "steer")).toBe(false)
    expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
    const history = JSON.stringify(env.requests.findLast((request) => request.querySource === "agent:builtin:general")?.messages)
    expect(history.split("KEEP_FAILED_PREPARATION_MESSAGE")).toHaveLength(2)
    expect(history.split("EXPLICIT_PREPARATION_RETRY")).toHaveLength(2)
    yield* ctx.assertReleased()
  }))
}, 30_000)
