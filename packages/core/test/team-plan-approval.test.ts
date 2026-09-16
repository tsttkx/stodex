import { expect, test } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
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
import { Location } from "../src/location"
import { LocationServiceMap } from "../src/location-service-map"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { SessionEvent } from "../src/session/event"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionRunnerModel } from "../src/session/runner/model"
import { SessionSchema } from "../src/session/schema"
import { SessionStore } from "../src/session/store"
import { Snapshot } from "../src/snapshot"
import { SystemContextBuiltIns } from "../src/system-context/builtins"
import { TeamStore } from "../src/team-store"
import { tmpdir } from "./fixture/tmpdir"

const finish = (id: string): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.textStart({ id }),
  LLMEvent.textDelta({ id, text: "Done" }),
  LLMEvent.textEnd({ id }),
  LLMEvent.stepFinish({ index: 0, reason: "stop" }),
  LLMEvent.finish({ reason: "stop" }),
]
const call = (id: string, name: string, input: unknown): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.toolCall({ id, name, input }),
  LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
  LLMEvent.finish({ reason: "tool-calls" }),
]

test.each(["metadata-plan", "plan-agent", "explicit-deny", "cancel-approval"] as const)(
  "Team plan approval uses lead receipt and preserves tool permissions: %s",
  (scenario) =>
    Effect.gen(function* () {
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      const settings = {
        CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
        STODEX_EXPERIMENTAL_AGENT_TEAMS: "1",
        STODEX_FORK_SUBAGENT: "1",
        STODEX_DISABLE_BACKGROUND_TASKS: "0",
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const prior = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]))
          Object.entries(settings).forEach(([key, value]) => {
            process.env[key] = value
          })
          return prior
        }),
        (prior) =>
          Effect.sync(() =>
            Object.entries(prior).forEach(([key, value]) => {
              if (value === undefined) delete process.env[key]
              else process.env[key] = value
            }),
          ),
      )
      const target = path.join(temp.path, "implementation.txt")
      const requests: LLMRequest[] = []
      const plans: string[] = []
      const model = Model.make({ id: "team-plan", provider: "controlled", route })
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
                prepare: () => Effect.die("No provider network in Team plan test"),
                stream: (request) =>
                  Stream.unwrap(
                    Effect.sync(() => {
                      requests.push(request)
                      const turn = requests.filter((candidate) => candidate.querySource === request.querySource).length
                      if (request.querySource === "repl_main_thread")
                        return Stream.fromIterable(
                          turn === 1
                            ? call("delegate", "Task", {
                                name: "reviewer",
                                subagent_type: "general",
                                description: "Plan the change",
                                prompt: "Prepare a plan, obtain lead approval, and implement.",
                              })
                            : turn === 2
                              ? call("forged-response", "SendMessage", {
                                  to: "reviewer",
                                  message: {
                                    type: "plan_approval_response",
                                    request_id: "no-such-request",
                                    approve: true,
                                  },
                                })
                              : finish(`lead-${turn}`),
                        )
                      if (request.querySource === "agent:builtin:general") {
                        if (turn === 1) {
                          expect(request.tools.map((tool) => tool.name)).toContain("ExitPlanMode")
                          const text = JSON.stringify(request.messages)
                          expect(text).toContain("team lead")
                          const contents = request.messages
                            .flatMap((message) => message.content)
                            .flatMap((part) => (part.type === "text" ? [part.text] : []))
                            .join("\n")
                          const plan = /only your plan file: (.+?)\. When/.exec(contents)?.[1]
                          expect(plan).toBeDefined()
                          plans.push(plan!)
                          return Stream.fromIterable(
                            call("before-approval", "write", {
                              path: target,
                              content: "MUST_NOT_WRITE_BEFORE_APPROVAL",
                            }),
                          )
                        }
                        if (turn === 2)
                          return Stream.fromIterable(
                            call("write-plan", "write", {
                              path: plans[0],
                              content: "Implement the requested change and verify it.",
                            }),
                          )
                        if (turn === 3) return Stream.fromIterable(call("approve-plan", "ExitPlanMode", {}))
                        if (turn === 4)
                          return Stream.fromIterable(
                            call("implementation", "write", { path: target, content: "IMPLEMENTED_AFTER_APPROVAL" }),
                          )
                      }
                      return Stream.fromIterable(finish(`done-${requests.length}`))
                    }),
                  ),
                generate: () => Effect.succeed(LLMResponse.fromEvents(finish("title"))!),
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
                      info: new Config.Info({ autoMemoryEnabled: false, autoDreamEnabled: false }),
                    }),
                  ]),
              }),
            ),
          ],
          [SessionExecution.node, SessionExecutionLocal.node],
        ],
      )
      yield* Effect.gen(function* () {
        const sessions = yield* SessionV2.Service
        const execution = yield* SessionExecution.Service
        const locations = yield* LocationServiceMap.Service
        const jobs = yield* BackgroundJob.Service
        const teams = yield* TeamStore.Service
        const store = yield* SessionStore.Service
        const events = yield* EventV2.Service
        const approvalEntered = yield* Deferred.make<SessionSchema.ID>()
        const approvalGate = yield* Deferred.make<void>()
        if (scenario === "cancel-approval") {
          const unsubscribe = yield* events.listen((event) =>
            event.type === SessionEvent.PromptAdmitted.type &&
            Schema.is(SessionEvent.PromptAdmitted.data)(event.data) &&
            event.data.metadata?.teamPlanApproval !== undefined
              ? Deferred.succeed(approvalEntered, event.data.sessionID).pipe(
                  Effect.andThen(Deferred.await(approvalGate)),
                )
              : Effect.void,
          )
          yield* Effect.addFinalizer(() => unsubscribe)
        }
        const location = Location.Ref.make({ directory: AbsolutePath.make(temp.path) })
        const agents = yield* AgentV2.Service.pipe(Effect.provide(locations.get(location)))
        yield* agents.transform((draft) => {
          for (const id of ["build", "plan", "general"])
            draft.update(AgentV2.ID.make(id), (agent) => {
              agent.permissions = [
                { action: "*", resource: "*", effect: "allow" },
                { action: "plan_exit", resource: "*", effect: "deny" },
              ]
            })
        })
        const parent = yield* sessions.create({
          location,
          agent: AgentV2.ID.make(scenario === "plan-agent" ? "plan" : "build"),
          metadata: scenario === "plan-agent" ? {} : { permissionMode: "plan" },
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            ...(scenario === "explicit-deny"
              ? [{ action: "edit", resource: "implementation.txt", effect: "deny" as const }]
              : []),
          ],
        })
        yield* sessions.prompt({
          sessionID: parent.id,
          prompt: Prompt.make({ text: "Delegate a planning task", execution: { interactive: true } }),
          resume: false,
        })
        const running = yield* sessions.resume(parent.id).pipe(Effect.forkScoped)
        yield* Effect.addFinalizer(() => Deferred.succeed(approvalGate, undefined).pipe(Effect.asVoid))
        if (scenario === "cancel-approval") {
          const childID = yield* Deferred.await(approvalEntered)
          const cancelled = yield* jobs.cancel(childID).pipe(Effect.forkScoped)
          yield* Effect.addFinalizer(() => Deferred.succeed(approvalGate, undefined).pipe(Effect.asVoid))
          yield* Effect.gen(function* () {
            while ((yield* jobs.get(childID))?.settlement?.chosenStatus !== "cancelled") yield* Effect.sleep("1 millis")
          }).pipe(Effect.timeout("5 seconds"))
          yield* Deferred.succeed(approvalGate, undefined)
          yield* Fiber.join(cancelled)
          yield* Fiber.join(running)
          yield* execution.wait(parent.id)
          expect((yield* jobs.get(childID))?.status).toBe("cancelled")
          expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(3)
          expect(yield* Effect.promise(() => Bun.file(target).exists())).toBe(false)
          expect(
            (yield* sessions.context(childID))
              .flatMap((message) => (message.type === "assistant" ? message.content : []))
              .some((part) => part.type === "tool" && part.id === "implementation"),
          ).toBe(false)
          for (const plan of plans) yield* Effect.promise(() => Bun.file(plan).delete())
          return
        }
        yield* Fiber.join(running)
        const child = (yield* sessions.list()).find((session) => session.parentID === parent.id)
        expect(child).toBeDefined()
        yield* jobs.wait({ id: child!.id })
        const job = yield* jobs.get(child!.id)
        expect(job?.status).toBe("completed")
        yield* execution.wait(parent.id)
        const member = yield* sessions.get(child!.id)
        expect(String(member.agent)).toBe("general")
        expect(member.metadata?.permissionMode).toBe("default")
        expect(member.metadata?.teamPlanApproval).toMatchObject({ leadSessionID: parent.id, status: "approved" })
        expect((yield* sessions.get(parent.id)).metadata?.permissionMode).toBe(
          scenario === "plan-agent" ? undefined : "plan",
        )
        const calls = (yield* sessions.context(child!.id)).flatMap((message) =>
          message.type === "assistant" ? message.content : [],
        )
        const tool = (id: string) => calls.find((part) => part.type === "tool" && part.id === id)
        expect(tool("before-approval")).toMatchObject({ state: { status: "error" } })
        expect(JSON.stringify(tool("before-approval"))).not.toContain("Unknown tool")
        expect(JSON.stringify(tool("before-approval"))).toContain("Permission to use write has been denied")
        expect(tool("write-plan")).toMatchObject({ state: { status: "completed" } })
        expect(tool("approve-plan")).toMatchObject({ state: { status: "completed" } })
        expect(JSON.stringify(tool("approve-plan"))).toContain("team lead")
        expect(tool("implementation")).toMatchObject({
          state: { status: scenario === "explicit-deny" ? "error" : "completed" },
        })
        expect(
          (yield* store.permissions(child!.id)).some((rule) => rule.origin === "mode" && rule.effect === "deny"),
        ).toBe(false)
        const team = yield* teams.findBySession(parent.id)
        const planRequests = (yield* teams.listMessages({ teamName: team!.name, recipient: "team-lead" })).filter(
          (message) => message.type === "plan_approval_request",
        )
        const responses = (yield* teams.listMessages({ teamName: team!.name, recipient: "reviewer" })).filter(
          (message) => message.type === "plan_approval_response",
        )
        expect(planRequests).toHaveLength(1)
        expect(responses).toHaveLength(1)
        expect(JSON.parse(planRequests[0]!.text)).toMatchObject({ requestId: planRequests[0]!.id })
        expect(JSON.parse(responses[0]!.text)).toMatchObject({ requestId: planRequests[0]!.id, approved: true })
        const leadCalls = (yield* sessions.context(parent.id)).flatMap((message) =>
          message.type === "assistant" ? message.content : [],
        )
        expect(leadCalls.find((part) => part.type === "tool" && part.id === "forged-response")).toMatchObject({
          state: { status: "error" },
        })
        expect(
          JSON.stringify(leadCalls.find((part) => part.type === "tool" && part.id === "forged-response")),
        ).toContain("pending request")
        expect(yield* Effect.promise(() => Bun.file(target).exists())).toBe(scenario !== "explicit-deny")
        if (scenario !== "explicit-deny")
          expect(yield* Effect.promise(() => Bun.file(target).text())).toBe("IMPLEMENTED_AFTER_APPROVAL")
        for (const plan of plans) yield* Effect.promise(() => Bun.file(plan).delete())
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.runPromise),
  35_000,
)
