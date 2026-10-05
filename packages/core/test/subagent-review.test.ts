import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Cause, Deferred, Effect, Exit, Layer, Schema, Stream } from "effect"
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
import { EventTable } from "../src/event/sql"
import { Global } from "../src/global"
import { Location } from "../src/location"
import { LocationServiceMap } from "../src/location-service-map"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionAgentTask } from "../src/session/agent-task"
import { SessionEvent } from "../src/session/event"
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
import { tmpdir } from "./fixture/tmpdir"

const final = (id: string, text: string): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }), LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text }),
  LLMEvent.textEnd({ id }), LLMEvent.stepFinish({ index: 0, reason: "stop" }), LLMEvent.finish({ reason: "stop" }),
]

const delegate = (name: string, background = false): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.toolCall({ id: `spawn-${name}`, name: "Task", input: {
    subagent_type: name, prompt: "Inspect the evidence and return findings", description: "Inspect evidence",
    ...(background ? { run_in_background: true } : {}),
  } }),
  LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
]

describe("ordinary subagent review", () => {
  test.each(["completion", "notification", "error-record", "headless-route", "headless-retry"] as const)("preserves nested results across the %s boundary", (stage) => {
    const requests: LLMRequest[] = []
    const childStarted = Deferred.makeUnsafe<void>()
    const childGate = Deferred.makeUnsafe<void>()
    const launcherGate = Deferred.makeUnsafe<void>()
    const notificationReady = Deferred.makeUnsafe<void>()
    const notificationGate = Deferred.makeUnsafe<void>()
    const routing = { childTaskID: "" }
    const model = Model.make({ id: "subagent-review", provider: "controlled", route })
    return Effect.gen(function* () {
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) => Effect.promise(() => temp[Symbol.asyncDispose]()))
      const location = Location.Ref.make({ directory: AbsolutePath.make(temp.path) })
      const layer = AppNodeBuilder.build(LayerNode.group([
        Database.node, BackgroundJob.node, EventV2.node, SessionProjector.node, SessionStore.node,
        SessionV2.node, SessionExecutionLocal.node, LocationServiceMap.node,
      ]), [
        [LayerNodePlatform.llmClient, Layer.succeed(LLMClient.Service, LLMClient.Service.of({
          prepare: () => Effect.die("The controlled provider does not prepare HTTP requests"),
          stream: (request) => Stream.unwrap(Effect.gen(function* () {
            requests.push(request)
            const turn = requests.filter((item) => item.querySource === request.querySource).length
            if (request.querySource === "repl_main_thread" && turn === 1) return Stream.fromIterable(delegate("general", stage.startsWith("headless")))
            if (request.querySource === "agent:builtin:general" && turn === 1) return Stream.fromIterable(delegate("verifier", stage.startsWith("headless")))
            if (request.querySource === "agent:builtin:general" && stage.startsWith("headless")) yield* Deferred.await(launcherGate)
            if (request.querySource === "agent:builtin:verifier") {
              yield* Deferred.succeed(childStarted, undefined)
              yield* Deferred.await(childGate)
            }
            return Stream.fromIterable(final(`${request.querySource}-${turn}`, "Evidence reviewed"))
          })),
          generate: () => Effect.succeed(LLMResponse.fromEvents(final("title", "Subagent review"))!),
        }))],
        [SessionRunnerModel.node, SessionRunnerModel.layerWith(() => Effect.succeed(model), undefined, () => [])],
        [Snapshot.node, Snapshot.noopLayer], [SystemContextBuiltIns.node, Layer.empty],
        [Global.node, Global.layerWith({ config: path.join(temp.path, "config"), data: path.join(temp.path, "data") })],
        [Config.node, Layer.succeed(Config.Service, Config.Service.of({ entries: () => Effect.succeed([
          new Config.Document({ type: "document", path: path.join(temp.path, "config.json"), info: new Config.Info({
            autoMemoryEnabled: false, autoDreamEnabled: false,
          }) }),
        ]) }))],
        [SessionExecution.node, SessionExecutionLocal.node],
        [EventV2.node, Layer.effect(EventV2.Service, Effect.gen(function* () {
          const events = yield* EventV2.Service
          return EventV2.Service.of({ ...events, publish: (definition, data, options) => Effect.gen(function* () {
            // Hold a real notification before its transaction so the launcher can
            // finish between receiver selection and atomic admission.
            if (stage.startsWith("headless") && definition.type === SessionEvent.AgentTask.Settled.type &&
                Schema.is(SessionEvent.AgentTask.Settled.data)(data) && data.taskID === routing.childTaskID && data.notification) {
              yield* Deferred.succeed(notificationReady, undefined)
              yield* Deferred.await(notificationGate)
            }
            return yield* events.publish(definition, data, options)
          }) })
        })).pipe(Layer.provide(EventV2.layerWith()))],
      ])
      yield* Effect.gen(function* () {
        const session = yield* SessionV2.Service
        const locations = yield* LocationServiceMap.Service
        const agents = yield* AgentV2.Service.pipe(Effect.provide(locations.get(location)))
        const jobs = yield* BackgroundJob.Service
        const events = yield* EventV2.Service
        const database = yield* Database.Service
        yield* agents.transform((draft) => {
          for (const name of ["build", "general", "verifier"]) draft.update(AgentV2.ID.make(name), (agent) => {
            if (name !== "build") agent.mode = "subagent"
            agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
          })
        })
        const parent = yield* session.create({ location, agent: AgentV2.ID.make("build"), title: "Subagent review",
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
        yield* session.prompt({ sessionID: parent.id, prompt: Prompt.make({ text: "Delegate the review", execution: { interactive: !stage.startsWith("headless") } }), resume: false })
        yield* session.resume(parent.id)
        yield* Deferred.await(childStarted).pipe(Effect.timeout("5 seconds"))
        const launched = yield* jobs.list()
        const launcher = launched.find((job) => job.metadata?.agent === "general")!
        const child = launched.find((job) => job.metadata?.agent === "verifier")!
        expect(child, JSON.stringify(launched.map((job) => ({ id: job.id, status: job.status, metadata: job.metadata })))).toBeDefined()
        const launcherID = Schema.decodeUnknownSync(SessionSchema.ID)(launcher.metadata?.sessionId)
        routing.childTaskID = child.id
        if (stage.startsWith("headless")) {
          return yield* Effect.gen(function* () {
            yield* Deferred.succeed(childGate, undefined)
            yield* Deferred.await(notificationReady).pipe(Effect.timeout("5 seconds"))
            expect((yield* SessionAgentTask.get(database.db, launcher.id))?.state).toBe("running")
            if (stage === "headless-retry") {
              yield* Deferred.succeed(notificationGate, undefined)
              yield* jobs.retrySettlement(child.id).pipe(Effect.timeout("5 seconds"))
              expect((yield* SessionAgentTask.get(database.db, child.id))?.notification?.parentSessionID).toBe(launcherID)
            }
            yield* Deferred.succeed(launcherGate, undefined)
            expect((yield* jobs.wait({ id: launcher.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("completed")
            yield* Deferred.succeed(notificationGate, undefined)
            yield* jobs.retrySettlement(child.id).pipe(Effect.timeout("5 seconds"))
            const saved = yield* SessionAgentTask.get(database.db, child.id)
            const receiver = stage === "headless-route" ? parent.id : launcherID
            expect(saved?.notification?.parentSessionID).toBe(receiver)
            expect((yield* SessionAgentTask.settle(database.db, events, { taskID: child.id,
              notification: saved!.notification!,
            })).notification).toEqual(saved?.notification)
            const notificationID = SessionMessage.ID.make(`msg_task_notification_${child.id}`)
            const admitted = yield* SessionInput.find(database.db, notificationID)
            if (!admitted) throw new Error("Nested result notification was not admitted")
            const rows = yield* database.db.select().from(EventTable)
              .where(eq(EventTable.id, EventV2.ID.make(`evt_task_settlement_${child.id}`))).all()
            expect(rows).toHaveLength(1)
            expect(rows[0]?.aggregate_id).toBe(receiver)
            expect(admitted.sessionID).toBe(receiver)
            expect(rows[0]?.seq).toBe(admitted.admittedSeq)
            expect(requests.filter((request) => request.querySource === "agent:builtin:verifier")).toHaveLength(1)
            const rejected = yield* SessionAgentTask.settle(database.db, events, { taskID: child.id,
              notification: { ...saved!.notification!, parentSessionID: SessionSchema.ID.create() },
            }).pipe(Effect.exit)
            expect(Exit.isFailure(rejected) && Cause.pretty(rejected.cause)).toContain("notification-provenance")
          }).pipe(Effect.ensuring(Effect.all([
            Deferred.succeed(launcherGate, undefined), Deferred.succeed(notificationGate, undefined),
          ])))
        }
        const fault = { enabled: true }
        yield* events.project(SessionEvent.AgentTask.Settled, (event) =>
          fault.enabled && event.data.taskID === child.id && (stage === "notification" ? !!event.data.notification : !event.data.notification)
            ? Effect.die(`nested ${stage} write unavailable`) : Effect.void,
        )
        if (stage === "error-record") yield* events.project(SessionEvent.AgentTask.DeliveryFailed, (event) =>
          fault.enabled && event.data.taskID === child.id ? Effect.die("failure record unavailable") : Effect.void,
        )
        yield* Effect.gen(function* () {
          yield* Deferred.succeed(childGate, undefined)
          const failed = yield* jobs.wait({ id: child.id }).pipe(Effect.tap(() => Effect.yieldNow),
            Effect.repeat({ until: (result) => result.settlementError !== undefined }), Effect.timeout("5 seconds"))
          expect(failed.settlementError).toContain(`nested ${stage} write unavailable`)
          const outcome = (yield* SessionAgentTask.get(database.db, child.id))?.outcome
          expect(outcome?.status).toBe("completed")
          const result = yield* jobs.wait({ id: launcher.id, timeout: 1000 })
          expect(result.timedOut).toBe(false)
          expect(result.info?.status).toBe("error")
          expect(result.info?.error).toContain(`nested ${stage} write unavailable`)
          fault.enabled = false
          yield* jobs.retrySettlement(child.id)
          const saved = yield* SessionAgentTask.get(database.db, child.id)
          expect(saved?.outcome).toEqual(outcome)
          expect(saved?.deliveryError).toBeUndefined()
          expect(saved?.notification?.parentSessionID).toBe(launcherID)
          expect(requests.filter((request) => request.querySource === "agent:builtin:verifier")).toHaveLength(1)
        }).pipe(Effect.ensuring(Effect.gen(function* () {
          fault.enabled = false
          yield* jobs.retrySettlement(child.id)
          yield* jobs.wait({ id: launcher.id, timeout: 5000 })
        })))
      }).pipe(Effect.provide(layer), Effect.ensuring(Deferred.succeed(childGate, undefined)))
    }).pipe(Effect.scoped, Effect.runPromise)
  }, 30_000)
})
