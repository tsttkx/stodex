import { expect, test } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer, Stream, type Scope } from "effect"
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
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.textStart({ id }),
  LLMEvent.textDelta({ id, text }),
  LLMEvent.textEnd({ id }),
  LLMEvent.stepFinish({ index: 0, reason: "stop" }),
  LLMEvent.finish({ reason: "stop" }),
]

const services = Effect.gen(function* () {
  const session = yield* SessionV2.Service
  const execution = yield* SessionExecution.Service
  const locations = yield* LocationServiceMap.Service
  const jobs = yield* BackgroundJob.Service
  const database = yield* Database.Service
  const teams = yield* TeamStore.Service
  const events = yield* EventV2.Service
  return { session, execution, locations, jobs, database, teams, events }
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
  const preparationBlocked = Deferred.makeUnsafe<void>()
  const preparationGate = Deferred.makeUnsafe<void>()
  const preparationInterrupted = Deferred.makeUnsafe<void>()
  const resumedGate = Deferred.makeUnsafe<void>()
  const settlementEntered = Deferred.makeUnsafe<void>()
  const settlementGate = Deferred.makeUnsafe<void>()
  const launchEntered = Deferred.makeUnsafe<void>()
  const launchGate = Deferred.makeUnsafe<void>()
  const deliveryEntered = Deferred.makeUnsafe<void>()
  const deliveryGate = Deferred.makeUnsafe<void>()
  const children = new Set<SessionSchema.ID>()
  const fault = {
    enabled: scenario === "prepare" || scenario === "cleanup",
    blockPreparation: false,
    blockProvider: false,
    failProvider: false,
    blockSettlement: false,
    blockLaunch: false,
    blockRegistration: false,
    blockDelivery: false,
  }
  const model = Model.make({ id: "team-recovery", provider: "controlled", route })
  // Preserve the real Hook service and change only the selected lifecycle boundary.
  const hooks = Layer.effect(
    Hook.Service,
    Effect.gen(function* () {
      const actual = yield* Hook.Service
      return Hook.Service.of({
        ...actual,
        subagentStart: (input) =>
          Effect.gen(function* () {
            if (fault.blockPreparation && children.has(input.sessionID)) {
              yield* Effect.gen(function* () {
                yield* Deferred.succeed(preparationBlocked, undefined)
                yield* Deferred.await(preparationGate)
              }).pipe(Effect.onInterrupt(() => Deferred.succeed(preparationInterrupted, undefined)))
            }
            children.add(input.sessionID)
            yield* Deferred.succeed(prepared, input.sessionID)
            if ((scenario === "prepare" || scenario === "resume-prepare") && fault.enabled)
              return yield* Effect.die("Injected Team preparation failure")
            return yield* actual.subagentStart!(input)
          }),
        teammateIdle: (input) =>
          Effect.gen(function* () {
            if (scenario === "idle") {
              yield* Deferred.succeed(idleEntered, undefined)
              yield* Deferred.await(idleGate)
            }
            return yield* actual.teammateIdle!(input)
          }).pipe(Effect.onInterrupt(() => Deferred.succeed(idleInterrupted, undefined))),
        clearSession: (sessionID) =>
          Effect.gen(function* () {
            if (scenario === "cleanup" && fault.enabled && children.has(sessionID)) {
              yield* Deferred.succeed(cleanupFailed, undefined)
              return yield* Effect.die("Injected Team cleanup failure")
            }
            yield* actual.clearSession(sessionID)
          }),
      })
    }),
  ).pipe(Layer.provide(Hook.locationLayer))
  // Gate the real persisted member update, after lease release in the broken
  // implementation but before TeamTask removes its sealed entry.
  const teams = Layer.effect(
    TeamStore.Service,
    Effect.gen(function* () {
      const actual = yield* TeamStore.Service
      return TeamStore.Service.of({
        ...actual,
        setMemberStatus: (input) =>
          actual
            .setMemberStatus(input)
            .pipe(
              Effect.tap(() =>
                input.status === "stopped" && fault.blockSettlement
                  ? Deferred.succeed(settlementEntered, undefined).pipe(Effect.andThen(Deferred.await(settlementGate)))
                  : Effect.void,
              ),
            ),
      })
    }),
  ).pipe(Layer.provide([TeamStore.node.implementation!]))
  // Delay only the real job's registration/execution boundary. The actual job,
  // Session coordinator, provider, and settlement handlers remain in use.
  const jobs = Layer.effect(BackgroundJob.Service, Effect.gen(function* () {
    const actual = yield* BackgroundJob.Service
    return BackgroundJob.Service.of({
      ...actual,
      start: (input) => {
        if (!input.metadata?.teamTask) return actual.start(input)
        const gate = Deferred.succeed(launchEntered, undefined).pipe(Effect.andThen(Deferred.await(launchGate)))
        const settlement = input.settlement
        const guarded = settlement && fault.blockDelivery ? {
          ...input,
          settlement: {
            ...settlement,
            persist: (chosen: Readonly<BackgroundJob.Info>) => Deferred.succeed(deliveryEntered, undefined).pipe(
              Effect.andThen(Deferred.await(deliveryGate)), Effect.andThen(settlement.persist(chosen)),
            ),
          },
        } : input
        return fault.blockRegistration
          ? gate.pipe(Effect.andThen(actual.start(guarded)))
          : actual.start({ ...guarded, run: fault.blockLaunch ? gate.pipe(Effect.andThen(input.run)) : input.run })
      },
    })
  })).pipe(Layer.provide([BackgroundJob.node.implementation!]))
  const run = <A>(
    body: (
      ctx: Effect.Success<typeof services> & {
        parent: SessionSchema.Info
        child: BackgroundJob.Info
        childID: SessionSchema.ID
        send: (
          id: string,
          message: string,
        ) => Effect.Effect<SessionMessage.Assistant["content"][number] | undefined, unknown>
        assertReleased: () => Effect.Effect<void, unknown>
      },
    ) => Effect.Effect<A, unknown, Scope.Scope>,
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
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      const location = Location.Ref.make({ directory: AbsolutePath.make(temp.path) })
      const layer = AppNodeBuilder.build(
        LayerNode.group([
          Database.node,
          BackgroundJob.node,
          EventV2.node,
          SessionProjector.node,
          SessionStore.node,
          SessionV2.node,
          SessionExecutionLocal.node,
          LocationServiceMap.node,
          TeamStore.node,
        ]),
        [
          [
            LayerNodePlatform.llmClient,
            Layer.succeed(
              LLMClient.Service,
              LLMClient.Service.of({
                prepare: () => Effect.die("Controlled recovery provider does not prepare HTTP"),
                stream: (request) =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      requests.push(request)
                      const turn = requests.filter((item) => item.querySource === request.querySource).length
                      if (request.querySource === "repl_main_thread" && turn === 1)
                        return Stream.fromIterable([
                          LLMEvent.stepStart({ index: 0 }),
                          LLMEvent.toolCall({
                            id: "launch-recovery-worker",
                            name: "Task",
                            input: {
                              name: "recovery-worker",
                              subagent_type: "general",
                              prompt: "INITIAL_TEAM_ASSIGNMENT",
                              description: "Review recovery evidence",
                              run_in_background: true,
                            },
                          }),
                          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
                          LLMEvent.finish({ reason: "tool-calls" }),
                        ])
                      if (request.querySource === "agent:builtin:general") {
                        yield* Deferred.succeed(turn === 1 ? childStarted : childResumed, undefined)
                        if (turn === 1) yield* Deferred.await(childGate)
                        if (turn === 1 && fault.failProvider) return yield* Effect.die("Injected Team provider failure")
                        if (turn > 1 && fault.blockProvider) yield* Deferred.await(resumedGate)
                      }
                      if (request.querySource === "repl_main_thread" && batches.length)
                        return Stream.fromIterable(batches.shift()!)
                      return Stream.fromIterable(
                        final(`${request.querySource}-${turn}`, `Recovery evidence complete ${turn}`),
                      )
                    }),
                  ),
                generate: () => Effect.succeed(LLMResponse.fromEvents(final("title", "Team recovery"))!),
              }),
            ),
          ],
          [
            SessionRunnerModel.node,
            SessionRunnerModel.layerWith(
              () => Effect.succeed(model),
              undefined,
              () => [],
            ),
          ],
          [Snapshot.node, Snapshot.noopLayer],
          [SystemContextBuiltIns.node, Layer.empty],
          [Hook.node, { ...Hook.node, implementation: hooks }],
          [TeamStore.node, { ...TeamStore.node, implementation: teams }],
          [BackgroundJob.node, { ...BackgroundJob.node, implementation: jobs }],
          [
            Global.node,
            Global.layerWith({ config: path.join(temp.path, "config"), data: path.join(temp.path, "data") }),
          ],
          [
            Config.node,
            Layer.succeed(
              Config.Service,
              Config.Service.of({
                entries: () =>
                  Effect.succeed([
                    new Config.Document({
                      type: "document",
                      path: path.join(temp.path, "config.json"),
                      info: new Config.Info({ autoMemoryEnabled: false, autoDreamEnabled: false }),
                    }),
                  ]),
              }),
            ),
          ],
          [SessionExecution.node, SessionExecutionLocal.node],
        ],
      )
      return yield* Effect.gen(function* () {
        const ctx = yield* services
        const agents = yield* AgentV2.Service.pipe(Effect.provide(ctx.locations.get(location)))
        yield* agents.transform((draft) => {
          for (const name of ["build", "general"])
            draft.update(AgentV2.ID.make(name), (agent) => {
              if (name !== "build") agent.mode = "subagent"
              agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
            })
        })
        const parent = yield* ctx.session.create({
          location,
          agent: AgentV2.ID.make("build"),
          title: "Team lifecycle recovery",
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
        yield* ctx.teams.create({
          name: "recovery-team",
          leadAgentId: "team-lead@recovery-team",
          leadSessionID: parent.id,
          leadAgentType: "build",
          cwd: temp.path,
        })
        yield* ctx.session.prompt({
          sessionID: parent.id,
          prompt: Prompt.make({ text: "Delegate recovery test", execution: { interactive: true } }),
          resume: false,
        })
        yield* ctx.session.resume(parent.id)
        const childID = yield* Deferred.await(prepared).pipe(Effect.timeout("5 seconds"))
        const child = (yield* ctx.jobs.list()).find(
          (job) => job.metadata?.teamTask === true && job.metadata?.sessionId === childID,
        )
        if (!child) return yield* Effect.die("The real Team task was not registered")
        const send = (id: string, message: string) =>
          Effect.gen(function* () {
            batches.push([
              LLMEvent.stepStart({ index: 0 }),
              LLMEvent.toolCall({ id, name: "SendMessage", input: { to: childID, summary: id, message } }),
              LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
              LLMEvent.finish({ reason: "tool-calls" }),
            ])
            yield* ctx.session.prompt({
              sessionID: parent.id,
              prompt: Prompt.make({ text: `Send ${id}`, execution: { interactive: true } }),
              resume: false,
            })
            yield* ctx.session.resume(parent.id)
            return (yield* ctx.session.context(parent.id))
              .flatMap((message) => (message.type === "assistant" ? message.content : []))
              .find((part) => part.type === "tool" && part.id === id)
          })
        const assertReleased = () =>
          Effect.gen(function* () {
            expect((yield* ctx.execution.active).has(childID)).toBe(false)
            if (!ctx.execution.prepareTask) return yield* Effect.die("The real execution owner is unavailable")
            yield* Effect.acquireUseRelease(
              ctx.execution.prepareTask({ sessionID: childID, taskID: `owner_probe_${SessionMessage.ID.create()}` }),
              () => Effect.void,
              (observation) => observation.release,
            ).pipe(Effect.timeout("5 seconds"))
          })
        return yield* body({ ...ctx, parent, child, childID, send, assertReleased })
      }).pipe(
        Effect.ensuring(
          Effect.all([
            Deferred.succeed(childGate, undefined),
            Deferred.succeed(idleGate, undefined),
            Deferred.succeed(settlementGate, undefined),
            Deferred.succeed(resumedGate, undefined),
            Deferred.succeed(launchGate, undefined),
            Deferred.succeed(deliveryGate, undefined),
          ]),
        ),
        Effect.provide(layer),
      )
    }).pipe(Effect.scoped, Effect.runPromise)
  return {
    run,
    requests,
    fault,
    childStarted,
    childResumed,
    childGate,
    idleEntered,
    idleGate,
    idleInterrupted,
    cleanupFailed,
    preparationBlocked,
    preparationGate,
    preparationInterrupted,
    resumedGate,
    settlementEntered,
    settlementGate,
    launchEntered,
    launchGate,
    deliveryEntered,
    deliveryGate,
  }
}

test.each(["completed", "failed", "cancelled"])("Team completion reports preserve the original job timestamp: %s", outcome => {
  const env = fixture("resume-prepare")
  return env.run(ctx => Effect.gen(function* () {
    yield* Deferred.await(env.childStarted)
    env.fault.failProvider = outcome === "failed"
    if (outcome === "cancelled") yield* ctx.execution.interrupt(ctx.childID)
    if (outcome !== "cancelled") yield* Deferred.succeed(env.childGate, undefined)
    const settled = yield* ctx.jobs.wait({ id: ctx.child.id })
    yield* ctx.jobs.retrySettlement(ctx.child.id)
    yield* ctx.session.resume(ctx.parent.id)
    const report = (yield* ctx.session.context(ctx.parent.id)).find(message => message.id === `msg_team_result_${ctx.child.id}`)
    expect(settled.info?.completed_at).toBeNumber()
    expect(report?.metadata?.teamTask).toMatchObject({
      childSessionID: ctx.childID, taskID: ctx.child.id, completedAt: settled.info!.completed_at,
    })
  }))
}, 30_000)

test("Team retries preparation while the failed task notification is still being saved", () => {
  const env = fixture("resume-prepare")
  return env.run((ctx) => Effect.gen(function* () {
    yield* Deferred.await(env.childStarted)
    yield* Deferred.succeed(env.childGate, undefined)
    yield* ctx.jobs.wait({ id: ctx.child.id })
    yield* ctx.jobs.retrySettlement(ctx.child.id)
    env.fault.enabled = true
    env.fault.blockDelivery = true
    yield* ctx.session.prompt({ sessionID: ctx.childID, prompt: { text: "USER_PREPARATION_FAILURE" } })
    yield* Deferred.await(env.deliveryEntered).pipe(Effect.timeout("8 seconds"))
    const failed = (yield* ctx.jobs.list()).find((job) => job.id !== ctx.child.id && job.metadata?.sessionId === ctx.childID)!
    expect(failed.status).toBe("error")
    expect(failed.settlement?.state).toBe("pending")
    yield* ctx.assertReleased()
    env.fault.enabled = false
    env.fault.blockDelivery = false
    yield* ctx.session.prompt({ sessionID: ctx.childID, prompt: { text: "USER_EXPLICIT_RETRY" } })
    yield* ctx.execution.wait(ctx.childID).pipe(Effect.timeout("8 seconds"))
    const retry = (yield* ctx.jobs.list()).find((job) => job.id !== failed.id && job.id !== ctx.child.id && job.metadata?.sessionId === ctx.childID)
    expect(retry).toBeDefined()
    if (!retry) return yield* Effect.die("The explicit retry did not start")
    expect((yield* ctx.jobs.wait({ id: retry.id })).info?.status).toBe("completed")
    expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
    const history = (yield* ctx.session.context(ctx.childID)).filter((message) => message.type === "user").map((message) => message.text)
    expect(history).toContain("USER_PREPARATION_FAILURE")
    expect(history).toContain("USER_EXPLICIT_RETRY")
    yield* Deferred.succeed(env.deliveryGate, undefined)
    expect((yield* ctx.jobs.retrySettlement(failed.id))?.status).toBe("error")
    yield* ctx.assertReleased()
  }))
}, 30_000)

test.each(["steer", "queue"] as const)(
  "Team idle message preparation shares one owner with user %s",
  (delivery) => {
    const env = fixture("resume-prepare")
    return env.run((ctx) =>
      Effect.gen(function* () {
        yield* Deferred.await(env.childStarted)
        yield* Deferred.succeed(env.childGate, undefined)
        yield* ctx.jobs.wait({ id: ctx.child.id })
        yield* ctx.assertReleased()
        yield* ctx.execution.wait(ctx.parent.id)
        env.fault.blockLaunch = true
        env.fault.blockProvider = true
        expect(yield* ctx.send("message-before-user", "MESSAGE_BEFORE_USER")).toMatchObject({
          state: { status: "completed" },
        })
        yield* Deferred.await(env.launchEntered).pipe(Effect.timeout("5 seconds"))
        const admitted = yield* ctx.session.prompt({
          sessionID: ctx.childID,
          delivery,
          prompt: { text: "USER_DURING_MESSAGE_PREPARATION" },
        })
        yield* ctx.execution.wait(ctx.childID).pipe(Effect.timeout("3 seconds"))
        expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
        expect((yield* SessionInput.find(ctx.database.db, admitted.id))?.promotedSeq).toBeUndefined()
        yield* Deferred.succeed(env.launchGate, undefined)
        yield* Deferred.await(env.childResumed).pipe(Effect.timeout("5 seconds"))
        const jobs = (yield* ctx.jobs.list()).filter((job) => job.metadata?.sessionId === ctx.childID)
        expect(jobs).toHaveLength(2)
        expect(jobs.filter((job) => job.status === "running")).toHaveLength(1)
        const next = jobs.find((job) => job.id !== ctx.child.id)!
        yield* Deferred.succeed(env.resumedGate, undefined)
        expect((yield* ctx.jobs.wait({ id: next.id }).pipe(Effect.timeout("8 seconds"))).info?.status).toBe("completed")
        yield* ctx.assertReleased()
        const history = (yield* ctx.session.context(ctx.childID)).filter((message) => message.type === "user")
        expect(history.filter((message) => message.text === "USER_DURING_MESSAGE_PREPARATION")).toHaveLength(1)
        expect(history.filter((message) => message.text.includes("MESSAGE_BEFORE_USER"))).toHaveLength(1)
        expect(yield* SessionInput.hasPending(ctx.database.db, ctx.childID, "steer")).toBe(false)
        expect(yield* SessionInput.hasPending(ctx.database.db, ctx.childID, "queue")).toBe(false)
        yield* ctx.jobs.retrySettlement(next.id)
        expect(
          yield* SessionInput.find(ctx.database.db, SessionMessage.ID.make(`msg_team_result_${next.id}`)),
        ).toBeDefined()
      }),
    )
  },
  30000,
)

test.each(["registered", "registering"] as const)(
  "Team cancellation owns its %s message preparation",
  (phase) => {
    const env = fixture("resume-prepare")
    return env.run((ctx) =>
      Effect.gen(function* () {
        yield* Deferred.await(env.childStarted)
        yield* Deferred.succeed(env.childGate, undefined)
        yield* ctx.jobs.wait({ id: ctx.child.id })
        yield* ctx.assertReleased()
        yield* ctx.execution.wait(ctx.parent.id)
        env.fault.blockLaunch = phase === "registered"
        env.fault.blockRegistration = phase === "registering"
        const sending = yield* ctx
          .send("cancel-message-preparation", "MESSAGE_PENDING_CANCELLATION")
          .pipe(Effect.forkScoped)
        yield* Deferred.await(env.launchEntered).pipe(Effect.timeout("5 seconds"))
        const admitted = yield* ctx.session.prompt({
          sessionID: ctx.childID,
          prompt: { text: "USER_BEFORE_CANCELLATION" },
        })
        yield* ctx.execution.interrupt(ctx.childID).pipe(Effect.timeout("5 seconds"))
        env.fault.blockLaunch = false
        env.fault.blockRegistration = false
        yield* Deferred.succeed(env.launchGate, undefined)
        yield* Fiber.join(sending).pipe(Effect.timeout("5 seconds"))
        const cancelled = (yield* ctx.jobs.list()).find(
          (job) => job.id !== ctx.child.id && job.metadata?.sessionId === ctx.childID,
        )!
        expect(cancelled).toBeDefined()
        expect((yield* ctx.jobs.wait({ id: cancelled.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe(
          "cancelled",
        )
        yield* ctx.assertReleased()
        expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
        expect((yield* SessionInput.find(ctx.database.db, admitted.id))?.promotedSeq).toBeUndefined()
        env.fault.blockProvider = true
        yield* ctx.session.prompt({ sessionID: ctx.childID, prompt: { text: "USER_EXPLICITLY_RESUMES" } })
        yield* Deferred.await(env.childResumed).pipe(Effect.timeout("5 seconds"))
        yield* ctx.jobs.cancel(cancelled.id)
        expect((yield* ctx.execution.active).has(ctx.childID)).toBe(true)
        const next = (yield* ctx.jobs.list()).find(
          (job) => job.id !== ctx.child.id && job.id !== cancelled.id && job.metadata?.sessionId === ctx.childID,
        )!
        expect(next?.status).toBe("running")
        yield* Deferred.succeed(env.resumedGate, undefined)
        expect((yield* ctx.jobs.wait({ id: next.id }).pipe(Effect.timeout("8 seconds"))).info?.status).toBe("completed")
        yield* ctx.assertReleased()
        expect((yield* ctx.jobs.list()).filter((job) => job.metadata?.sessionId === ctx.childID)).toHaveLength(3)
      }),
    )
  },
  30000,
)

for (const outcome of ["cancelled", "failed", "notification"] as const)
  test(
    "Team cleanup handoff preserves explicit user input only: " + outcome,
    () => {
      const env = fixture("resume-prepare")
      return env.run((ctx) =>
        Effect.gen(function* () {
          yield* Deferred.await(env.childStarted)
          env.fault.blockSettlement = true
          env.fault.failProvider = outcome === "failed"
          const closing = yield* (
            outcome === "failed"
              ? Deferred.succeed(env.childGate, undefined).pipe(
                  Effect.andThen(ctx.jobs.wait({ id: ctx.child.id })),
                  Effect.asVoid,
                )
              : ctx.execution.interrupt(ctx.childID)
          ).pipe(Effect.forkScoped)
          yield* Deferred.await(env.settlementEntered).pipe(Effect.timeout("8 seconds"))
          expect((yield* ctx.jobs.get(ctx.child.id))?.settlement?.chosenStatus).toBe(
            outcome === "failed" ? "error" : "cancelled",
          )
          const delivery = outcome === "failed" ? ("queue" as const) : ("steer" as const)
          const prompt = Prompt.make({
            text: outcome === "notification" ? "TASK_NOTIFICATION_MUST_NOT_RESUME" : "USER_DURING_CLEANUP",
          })
          const admitted =
            outcome === "notification"
              ? yield* SessionInput.admit(ctx.database.db, ctx.events, {
                  id: SessionMessage.ID.create(),
                  sessionID: ctx.childID,
                  delivery,
                  prompt,
                  metadata: { taskNotification: true },
                  provenance: { origin: { kind: "task-notification" } },
                })
              : yield* ctx.session.prompt({ sessionID: ctx.childID, delivery, prompt })
          yield* ctx.execution.wait(ctx.childID).pipe(Effect.timeout("5 seconds"))
          expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
          expect((yield* SessionInput.find(ctx.database.db, admitted.id))?.promotedSeq).toBeUndefined()
          env.fault.blockProvider = outcome !== "notification"
          yield* Deferred.succeed(env.settlementGate, undefined)
          yield* Fiber.join(closing).pipe(Effect.timeout("8 seconds"))
          if (outcome === "failed") {
            const notification = yield* SessionInput.find(
              ctx.database.db,
              SessionMessage.ID.make(`msg_team_result_${ctx.child.id}`),
            )
            expect(notification?.prompt.text).toContain(
              "Teammate \"recovery-worker\" failed: Injected Team provider failure",
            )
          }
          if (outcome === "notification") {
            yield* SessionInput.admit(ctx.database.db, ctx.events, {
              id: SessionMessage.ID.create(),
              sessionID: ctx.childID,
              delivery: "steer",
              prompt: Prompt.make({ text: "LATE_TASK_NOTIFICATION_MUST_NOT_RESUME" }),
              metadata: { taskNotification: true },
            })
            yield* ctx.execution.wait(ctx.childID).pipe(Effect.timeout("5 seconds"))
            expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
            expect((yield* ctx.jobs.list()).filter((job) => job.metadata?.sessionId === ctx.childID)).toHaveLength(1)
            expect((yield* SessionInput.find(ctx.database.db, admitted.id))?.promotedSeq).toBeUndefined()
            yield* ctx.assertReleased()
            return
          }
          yield* Deferred.await(env.childResumed).pipe(Effect.timeout("5 seconds"))
          const jobs = (yield* ctx.jobs.list()).filter((job) => job.metadata?.sessionId === ctx.childID)
          expect(jobs).toHaveLength(2)
          expect(jobs.filter((job) => job.status === "running")).toHaveLength(1)
          expect((yield* ctx.jobs.get(ctx.child.id))?.status).toBe(outcome === "failed" ? "error" : "cancelled")
          expect((yield* ctx.execution.active).has(ctx.childID)).toBe(true)
          expect(
            JSON.stringify(
              env.requests.filter((request) => request.querySource === "agent:builtin:general").at(-1)?.messages,
            ),
          ).toContain("USER_DURING_CLEANUP")
          yield* Deferred.succeed(env.resumedGate, undefined)
          const next = jobs.find((job) => job.id !== ctx.child.id)!
          expect((yield* ctx.jobs.wait({ id: next.id }).pipe(Effect.timeout("8 seconds"))).info?.status).toBe(
            "completed",
          )
          yield* ctx.assertReleased()
          expect(
            (yield* ctx.session.context(ctx.childID)).filter(
              (message) => message.type === "user" && message.text === "USER_DURING_CLEANUP",
            ),
          ).toHaveLength(1)
          yield* ctx.session.prompt({ id: admitted.id, sessionID: ctx.childID, delivery, prompt })
          yield* ctx.execution.wait(ctx.childID).pipe(Effect.timeout("5 seconds"))
          expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
          expect((yield* ctx.jobs.list()).filter((job) => job.metadata?.sessionId === ctx.childID)).toHaveLength(2)
        }),
      )
    },
    30_000,
  )

test("Team user preparation cancellation releases its adopted drain and cannot interrupt the next owner", () => {
  const env = fixture("resume-prepare")
  return env.run((ctx) =>
    Effect.gen(function* () {
      yield* Deferred.await(env.childStarted)
      yield* Deferred.succeed(env.childGate, undefined)
      yield* ctx.jobs.wait({ id: ctx.child.id })
      yield* ctx.assertReleased()
      env.fault.blockPreparation = true
      yield* ctx.session.prompt({ sessionID: ctx.childID, prompt: { text: "CANCEL_PREPARATION" } })
      yield* Deferred.await(env.preparationBlocked).pipe(Effect.timeout("5 seconds"))
      const preparing = (yield* ctx.jobs.list()).find(
        (job) => job.id !== ctx.child.id && job.metadata?.sessionId === ctx.childID,
      )!
      expect(preparing.status).toBe("running")
      yield* ctx.execution.interrupt(ctx.childID).pipe(Effect.timeout("5 seconds"))
      yield* Deferred.await(env.preparationInterrupted).pipe(Effect.timeout("5 seconds"))
      expect((yield* ctx.jobs.wait({ id: preparing.id })).info?.status).toBe("cancelled")
      yield* ctx.jobs.retrySettlement(preparing.id)
      yield* ctx.assertReleased()
      expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
      env.fault.blockPreparation = false
      env.fault.blockProvider = true
      yield* ctx.session.prompt({ sessionID: ctx.childID, prompt: { text: "EXPLICIT_NEXT_OWNER" } })
      yield* Deferred.await(env.childResumed).pipe(Effect.timeout("5 seconds"))
      yield* Deferred.succeed(env.preparationGate, undefined)
      yield* ctx.jobs.cancel(preparing.id)
      expect((yield* ctx.execution.active).has(ctx.childID)).toBe(true)
      expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
      yield* Deferred.succeed(env.resumedGate, undefined)
      yield* ctx.execution.wait(ctx.childID)
      const next = (yield* ctx.jobs.list()).find(
        (job) => job.id !== ctx.child.id && job.id !== preparing.id && job.metadata?.sessionId === ctx.childID,
      )!
      expect((yield* ctx.jobs.wait({ id: next.id })).info?.status).toBe("completed")
      yield* ctx.assertReleased()
    }),
  )
}, 30000)

for (const scenario of ["running", "idle", "cancelled", "prepare"] as const)
  test(
    "Team user input owns its real lifecycle: " + scenario,
    () => {
      const env = fixture("resume-prepare")
      return env.run((ctx) =>
        Effect.gen(function* () {
          yield* Deferred.await(env.childStarted)
          if (scenario === "running") {
            yield* ctx.session.prompt({ sessionID: ctx.childID, prompt: { text: "USER_STEER_REAL" } })
            yield* ctx.session.prompt({
              sessionID: ctx.childID,
              delivery: "queue",
              prompt: { text: "USER_QUEUE_REAL" },
            })
            expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
            expect((yield* ctx.jobs.list()).filter((job) => job.metadata?.teamTask)).toHaveLength(1)
            yield* Deferred.succeed(env.childGate, undefined)
            yield* ctx.jobs.wait({ id: ctx.child.id }).pipe(Effect.timeout("8 seconds"))
            yield* ctx.assertReleased()
            const user = (yield* ctx.session.context(ctx.childID)).filter((message) => message.type === "user")
            expect(user.map((message) => message.text)).toContain("USER_STEER_REAL")
            expect(user.map((message) => message.text)).toContain("USER_QUEUE_REAL")
            expect(user.filter((message) => message.text === "USER_STEER_REAL")[0]?.metadata?.source).toBeUndefined()
            return
          }
          if (scenario === "cancelled") yield* ctx.execution.interrupt(ctx.childID)
          yield* Deferred.succeed(env.childGate, undefined)
          yield* ctx.jobs.wait({ id: ctx.child.id }).pipe(Effect.timeout("8 seconds"))
          yield* ctx.assertReleased()
          env.fault.enabled = scenario === "prepare"
          const admitted = yield* ctx.session.prompt({
            sessionID: ctx.childID,
            delivery: scenario === "idle" ? "queue" : "steer",
            prompt: { text: "USER_CONTINUE_REAL" },
          })
          yield* ctx.execution.wait(ctx.childID).pipe(Effect.timeout("8 seconds"))
          const next = (yield* ctx.jobs.list()).find(
            (job) => job.id !== ctx.child.id && job.metadata?.sessionId === ctx.childID,
          )
          expect(next).toBeDefined()
          if (!next) return yield* Effect.die("No owned continuation task")
          yield* ctx.jobs.wait({ id: next.id }).pipe(Effect.timeout("8 seconds"))
          if (scenario === "prepare") {
            expect((yield* ctx.jobs.get(next.id))?.status).toBe("error")
            expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
            yield* ctx.assertReleased()
            env.fault.enabled = false
            yield* ctx.session.prompt({ sessionID: ctx.childID, prompt: { text: "USER_RETRY_REAL" } })
            yield* ctx.execution.wait(ctx.childID).pipe(Effect.timeout("8 seconds"))
            const retry = (yield* ctx.jobs.list()).find(
              (job) => job.id !== next.id && job.id !== ctx.child.id && job.metadata?.sessionId === ctx.childID,
            )!
            expect(retry).toBeDefined()
            expect((yield* ctx.jobs.wait({ id: retry.id }).pipe(Effect.timeout("8 seconds"))).info?.status).toBe(
              "completed",
            )
          } else expect((yield* ctx.jobs.get(next.id))?.status).toBe("completed")
          yield* ctx.assertReleased()
          expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
          const last = env.requests.filter((request) => request.querySource === "agent:builtin:general").at(-1)!
          expect(JSON.stringify(last.messages)).toContain("USER_CONTINUE_REAL")
          if (scenario === "prepare") expect(JSON.stringify(last.messages)).toContain("USER_RETRY_REAL")
          expect(
            (yield* ctx.teams.get("recovery-team"))?.members.find((member) => member.sessionID === ctx.childID)?.status,
          ).toBe("idle")
          yield* ctx.session.prompt({
            id: admitted.id,
            sessionID: ctx.childID,
            delivery: scenario === "idle" ? "queue" : "steer",
            prompt: { text: "USER_CONTINUE_REAL" },
          })
          yield* ctx.execution.wait(ctx.childID).pipe(Effect.timeout("5 seconds"))
          expect(env.requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
        }),
      )
    },
    30000,
  )
