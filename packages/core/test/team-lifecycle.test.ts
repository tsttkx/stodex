import { expect, test } from "bun:test"
import path from "node:path"
import { unlink } from "node:fs/promises"
import { Deferred, Effect, Layer, Schema, Stream } from "effect"
import { LLMClient, LLMEvent, LLMResponse, Model, type LLMRequest } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { AgentV2 } from "../src/agent.ts"
import { BackgroundJob } from "../src/background-job.ts"
import { Config } from "../src/config.ts"
import { Database } from "../src/database/database.ts"
import { AppNodeBuilder } from "../src/effect/app-node-builder.ts"
import { LayerNodePlatform } from "../src/effect/app-node-platform.ts"
import { LayerNode } from "../src/effect/layer-node.ts"
import { EventV2 } from "../src/event.ts"
import { SessionEvent } from "../src/session/event.ts"
import { Global } from "../src/global.ts"
import { Location } from "../src/location.ts"
import { LocationServiceMap } from "../src/location-service-map.ts"
import { AbsolutePath } from "../src/schema.ts"
import { SessionV2 } from "../src/session.ts"
import { SessionExecution } from "../src/session/execution.ts"
import { SessionExecutionLocal } from "../src/session/execution/local.ts"
import { SessionInput } from "../src/session/input.ts"
import { SessionMessage } from "../src/session/message.ts"
import { Prompt } from "../src/session/prompt.ts"
import { SessionProjector } from "../src/session/projector.ts"
import { SessionRunnerModel } from "../src/session/runner/model.ts"
import { SessionSchema } from "../src/session/schema.ts"
import { SessionStore } from "../src/session/store.ts"
import { Snapshot } from "../src/snapshot.ts"
import { SystemContextBuiltIns } from "../src/system-context/builtins.ts"
import { TeamStore } from "../src/team-store.ts"
import { TaskStore } from "../src/task-store.ts"
import { Tool } from "../src/tool/tool.ts"
import { Tools } from "../src/tool/tools.ts"
import { tmpdir } from "./fixture/tmpdir"

const final = (id: string, text: string): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }), LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text }),
  LLMEvent.textEnd({ id }), LLMEvent.stepFinish({ index: 0, reason: "stop" }), LLMEvent.finish({ reason: "stop" }),
]

test.each(["messaging", "notification-retry", "recipients", "mailbox-failure", "member-subagent", "member-subagent-cancel", "member-tasks"] as const)(
  "real Team lifecycle: %s",
  async (scenario) => {
    const requests: LLMRequest[] = []
    const batches: LLMEvent[][] = []
    const childStarted = Deferred.makeUnsafe<void>()
    const childGate = Deferred.makeUnsafe<void>()
    const resumeGate = Deferred.makeUnsafe<void>()
    const resumed = Deferred.makeUnsafe<void>()
    const interrupted = Deferred.makeUnsafe<void>()
    const delivery: { send?: Tool.Context["sendTeamMessage"] } = {}
    const model = Model.make({ id: "team-review", provider: "controlled", route })
    await Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const previous = {
            teams: process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS,
            fork: process.env.STODEX_FORK_SUBAGENT,
          }
          process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = "1"
          process.env.STODEX_FORK_SUBAGENT = "0"
          return previous
        }),
        (previous) =>
          Effect.sync(() => {
            if (previous.teams === undefined) delete process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS
            else process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = previous.teams
            if (previous.fork === undefined) delete process.env.STODEX_FORK_SUBAGENT
            else process.env.STODEX_FORK_SUBAGENT = previous.fork
          }),
      )
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) => Effect.promise(() => temp[Symbol.asyncDispose]()))
      const location = Location.Ref.make({ directory: AbsolutePath.make(temp.path) })
      const layer = AppNodeBuilder.build(
        LayerNode.group([
      Database.node, BackgroundJob.node, EventV2.node, SessionProjector.node, SessionStore.node,
      SessionV2.node, SessionExecutionLocal.node, LocationServiceMap.node, TeamStore.node, TaskStore.node,
    ]),
        [
          [
            LayerNodePlatform.llmClient,
            Layer.succeed(
              LLMClient.Service,
              LLMClient.Service.of({
                prepare: () => Effect.die("Controlled provider"),
                stream: (request) =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      requests.push(request)
                      const turn = requests.filter((item) => item.querySource === request.querySource).length
                      if (request.querySource === "repl_main_thread" && turn === 1) return Stream.fromIterable([
            LLMEvent.stepStart({ index: 0 }),
            ...(scenario === "mailbox-failure" ? [LLMEvent.toolCall({ id: "capture-delivery", name: "TeamDeliveryProbe", input: {} })] : []),
            LLMEvent.toolCall({ id: "start-team-worker", name: "Task", input: {
              name: "worker", subagent_type: "general", prompt: "Review evidence", description: "Review evidence", run_in_background: true,
            } }),
            LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
          ])
                      if (request.querySource === "agent:builtin:general" && turn === 1) {
                        yield* Deferred.succeed(childStarted, undefined)
                        yield* Deferred.await(childGate)
                        if (scenario === "member-tasks") return Stream.fromIterable([
              LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id: "member-create", name: "TaskCreate", input: {
                subject: "Team shared evidence", description: "Record member evidence",
              } }), LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
            ])
                        if (scenario.startsWith("member-subagent"))
                          return Stream.fromIterable([
                            LLMEvent.stepStart({ index: 0 }),
                            LLMEvent.toolCall({
                              id: "member-subagent",
                              name: "Task",
                              input: {
                                name: "helper",
                                subagent_type: "explore",
                                prompt: "NESTED_SUBAGENT_ASSIGNMENT",
                                description: "Inspect one detail",
                              },
                            }),
                            LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
                            LLMEvent.finish({ reason: "tool-calls" }),
                          ])
                      }
                      if (request.querySource === "agent:builtin:explore") {
            yield* Deferred.succeed(resumed, undefined)
            yield* Deferred.await(resumeGate).pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)))
            return Stream.fromIterable(final("nested-result", "NESTED_SUBAGENT_RESULT"))
          }
                      if (request.querySource === "agent:builtin:general" && turn === 2 && scenario === "member-tasks") {
            const taskId = /Task #(\S+) created successfully: Team shared evidence/.exec(JSON.stringify(request.messages))?.[1]
            return Stream.fromIterable([LLMEvent.stepStart({ index: 0 }),
              LLMEvent.toolCall({ id: "member-get", name: "TaskGet", input: { taskId } }),
              LLMEvent.toolCall({ id: "member-list", name: "TaskList", input: {} }),
              LLMEvent.toolCall({ id: "member-claim", name: "TaskUpdate", input: { taskId, status: "in_progress", owner: "worker" } }),
              LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" }),
            ])
          }
                      if (request.querySource === "agent:builtin:general" && turn === 3 && scenario === "messaging") {
            // Install cancellation observation before waking the caller that can interrupt us.
            yield* Deferred.succeed(resumed, undefined).pipe(
              Effect.andThen(Deferred.await(resumeGate)),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            )
          }
                      if (request.querySource === "repl_main_thread" && batches.length) return Stream.fromIterable(batches.shift()!)
                      return Stream.fromIterable(final(`${request.querySource}-${turn}`, "Review complete"))
                    }),
                  ),
                generate: () => Effect.succeed(LLMResponse.fromEvents(final("title", "Team review"))!),
              }),
            ),
          ],
          [SessionRunnerModel.node, SessionRunnerModel.layerWith(() => Effect.succeed(model), undefined, () => [])],
          [Snapshot.node, Snapshot.noopLayer],
          [SystemContextBuiltIns.node, Layer.empty],
          [Global.node, Global.layerWith({ config: path.join(temp.path, "config"), data: path.join(temp.path, "data") })],
          [Config.node, Layer.succeed(Config.Service, Config.Service.of({ entries: () => Effect.succeed([
        new Config.Document({ type: "document", path: path.join(temp.path, "config.json"), info: new Config.Info({
          autoMemoryEnabled: false, autoDreamEnabled: false,
        }) }),
      ]) }))],
          [SessionExecution.node, SessionExecutionLocal.node],
        ],
      )
      yield* Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const execution = yield* SessionExecution.Service
      const locations = yield* LocationServiceMap.Service
      const agents = yield* AgentV2.Service.pipe(Effect.provide(locations.get(location)))
      const jobs = yield* BackgroundJob.Service
      const database = yield* Database.Service
      const events = yield* EventV2.Service
      const teams = yield* TeamStore.Service
      if (scenario === "mailbox-failure") {
        const tools = yield* Tools.Service.pipe(Effect.provide(locations.get(location)))
        yield* tools.register({ TeamDeliveryProbe: Tool.make({ description: "Capture the real Team delivery callback for exact retry tests",
          input: Schema.Struct({}), output: Schema.Struct({ success: Schema.Boolean }),
          execute: (_input, context) => Effect.sync(() => { delivery.send = context.sendTeamMessage; return { success: true } }),
        }) })
      }
      yield* agents.transform((draft) => {
        for (const name of ["build", "general", "explore"]) draft.update(AgentV2.ID.make(name), (agent) => {
          if (name !== "build") agent.mode = "subagent"
          agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
        })
      })
      const parent = yield* session.create({ location, agent: AgentV2.ID.make("build"), title: "Team review",
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      })
      yield* teams.create({ name: "review-team", leadAgentId: "team-lead@review-team", leadSessionID: parent.id,
        leadAgentType: "build", cwd: temp.path,
      })
      yield* session.prompt({ sessionID: parent.id, prompt: Prompt.make({ text: "Delegate review", execution: { interactive: true } }), resume: false })
      yield* session.resume(parent.id)
      yield* Deferred.await(childStarted).pipe(Effect.timeout("5 seconds"))
      const child = (yield* jobs.list()).find((job) => job.metadata?.agent === "general")!
      const childID = SessionSchema.ID.make(String(child.metadata?.sessionId))
      expect((yield* execution.active).has(childID)).toBe(true)
      expect((yield* teams.get("review-team"))?.members.find((member) => member.sessionID === childID)?.status).toBe("active")
      const send = (id: string, to: string, message: string) => Effect.gen(function* () {
        batches.push([LLMEvent.stepStart({ index: 0 }), LLMEvent.toolCall({ id, name: "SendMessage", input: { to, summary: id, message } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }), LLMEvent.finish({ reason: "tool-calls" })])
        yield* session.prompt({ sessionID: parent.id, prompt: Prompt.make({ text: `Send ${id}`, execution: { interactive: true } }), resume: false })
        yield* session.resume(parent.id)
        return (yield* session.context(parent.id)).flatMap((message) => message.type === "assistant" ? message.content : [])
          .find((part) => part.type === "tool" && part.id === id)
      })
      if (scenario.startsWith("member-subagent")) {
        yield* Deferred.succeed(childGate, undefined)
        yield* Deferred.await(resumed).pipe(Effect.timeout("5 seconds"))
        expect((yield* teams.get("review-team"))?.members).toHaveLength(2)
        expect((yield* jobs.list()).filter((job) => job.metadata?.teamTask)).toHaveLength(1)
        const nested = (yield* session.list()).find((candidate) => candidate.parentID === childID)!
        expect(nested).toBeDefined()
        expect(yield* teams.findBySession(nested.id)).toBeUndefined()
        expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
        const nestedRequest = requests.find((request) => request.querySource === "agent:builtin:explore")!
        expect(JSON.stringify(nestedRequest.messages)).toContain("NESTED_SUBAGENT_ASSIGNMENT")
        expect(JSON.stringify(nestedRequest.messages)).not.toContain("Delegate review")
        if (scenario === "member-subagent-cancel") {
          yield* execution.interrupt(childID)
          yield* Deferred.await(interrupted).pipe(Effect.timeout("5 seconds"))
          expect((yield* jobs.wait({ id: child.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("cancelled")
          expect((yield* execution.active).has(childID)).toBe(false)
          return
        }
        yield* Deferred.succeed(resumeGate, undefined)
        expect((yield* jobs.wait({ id: child.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("completed")
        expect(JSON.stringify(requests.filter((request) => request.querySource === "agent:builtin:general")[1]?.messages)).toContain("NESTED_SUBAGENT_RESULT")
        expect((yield* teams.get("review-team"))?.members).toHaveLength(2)
        return
      }
      if (scenario === "member-tasks") {
        yield* Deferred.succeed(childGate, undefined)
        expect((yield* jobs.wait({ id: child.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("completed")
        const parts = (yield* session.context(childID)).flatMap((message) => message.type === "assistant" ? message.content : [])
          .filter((part) => part.type === "tool")
        expect(parts.map((part) => part.name).sort()).toEqual(["TaskCreate", "TaskGet", "TaskList", "TaskUpdate"])
        expect(parts.every((part) => part.state.status === "completed")).toBe(true)
        const tasks = yield* TaskStore.Service
        const shared = yield* tasks.forSession(parent.id)
        expect(yield* tasks.list(shared.listID)).toMatchObject([{ subject: "Team shared evidence", status: "in_progress", owner: "worker" }])
        expect(JSON.stringify(requests.filter((request) => request.querySource === "agent:builtin:general")[2]?.messages)).toContain("Team shared evidence")
        return
      }
      if (scenario === "mailbox-failure") {
        const mailbox = path.join(temp.path, "data", "teams", "review-team", "inbox")
        expect((yield* session.context(parent.id)).flatMap((message) => message.type === "assistant" ? message.content : [])
          .find((part) => part.type === "tool" && part.id === "capture-delivery")).toMatchObject({ state: { status: "completed" } })
        yield* Effect.promise(() => Bun.write(mailbox, "block mailbox creation"))
        expect(yield* send("mailbox-retry", "worker", "MAILBOX_RETRY_MARKER")).toMatchObject({ state: { status: "error" } })
        expect(yield* SessionInput.hasPending(database.db, childID, "steer")).toBe(false)
        expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
        const source = (yield* session.context(parent.id)).find((message) => message.type === "assistant" &&
          message.content.some((part) => part.type === "tool" && part.id === "mailbox-retry"))!
        const input = { targetSessionID: childID, message: "MAILBOX_RETRY_MARKER", summary: "mailbox-retry",
          sender: { sessionID: parent.id, assistantMessageID: source.id, toolCallID: "mailbox-retry", agent: AgentV2.ID.make("build") } }
        yield* Effect.promise(() => unlink(mailbox))
        const first = yield* delivery.send!(input).pipe(Effect.timeout("5 seconds"))
        expect(yield* delivery.send!(input)).toEqual(first)
        expect(yield* teams.listMessages({ teamName: "review-team", recipient: "worker" })).toHaveLength(1)
        const admitted = yield* SessionInput.find(database.db, SessionMessage.ID.make(first.inputID))
        expect(admitted?.sessionID).toBe(childID)
        expect(admitted?.prompt.text).toContain('from="team-lead"')
        expect((yield* delivery.send!({ ...input, message: "CONFLICT" }).pipe(Effect.exit))).toMatchObject({ _tag: "Failure" })
        expect((yield* delivery.send!({ ...input, sender: { ...input.sender, sessionID: childID } }).pipe(Effect.exit))).toMatchObject({ _tag: "Failure" })
        yield* Deferred.succeed(childGate, undefined)
        yield* jobs.wait({ id: child.id }).pipe(Effect.timeout("5 seconds"))
        yield* jobs.retrySettlement(child.id)
        expect(JSON.stringify(requests.filter((request) => request.querySource === "agent:builtin:general")[1]?.messages)).toContain("MAILBOX_RETRY_MARKER")
        expect((yield* session.context(childID)).find((message) => message.id === first.inputID)?.metadata).toMatchObject({
          origin: { kind: "team-message", sessionID: parent.id, assistantMessageID: source.id, toolCallID: "mailbox-retry" },
          teamMessage: { from: "team-lead" },
        })
        yield* delivery.send!(input)
        expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
        expect(yield* SessionInput.hasPending(database.db, childID, "steer")).toBe(false)
        return
      }
      if (scenario === "recipients") {
        expect(yield* send("unknown-recipient", "missing-member", "Do not deliver")).toMatchObject({ state: { status: "error" } })
        expect(yield* teams.listMessages({ teamName: "review-team", recipient: "missing-member" })).toEqual([])
        expect(yield* send("by-agent-id", "worker@review-team", "IDENTITY_MARKER")).toMatchObject({ state: { status: "completed" } })
        expect(yield* send("by-session-id", childID, "SESSION_MARKER")).toMatchObject({ state: { status: "completed" } })
        yield* Deferred.succeed(childGate, undefined)
        yield* jobs.wait({ id: child.id }).pipe(Effect.timeout("5 seconds"))
        const received = requests.filter((request) => request.querySource === "agent:builtin:general").at(-1)
        expect(JSON.stringify(received?.messages)).toContain("IDENTITY_MARKER")
        expect(JSON.stringify(received?.messages)).toContain("SESSION_MARKER")
        return
      }
      if (scenario === "notification-retry") {
        const fault = { enabled: true }
        yield* events.project(SessionEvent.PromptAdmitted, (event) => fault.enabled && event.data.messageID === `msg_team_result_${child.id}`
          ? Effect.die("Team result disk unavailable") : Effect.void)
        yield* Effect.gen(function* () {
          yield* Deferred.succeed(childGate, undefined)
          const failed = yield* jobs.wait({ id: child.id }).pipe(Effect.tap(() => Effect.yieldNow),
            Effect.repeat({ until: (result) => result.settlementError !== undefined }), Effect.timeout("5 seconds"))
          expect(failed.info?.status).toBe("completed")
          expect(failed.settlementError).toContain("Team result disk unavailable")
          expect(yield* SessionInput.find(database.db, SessionMessage.ID.make(`msg_team_result_${child.id}`))).toBeUndefined()
          fault.enabled = false
          yield* jobs.retrySettlement(child.id)
          expect((yield* SessionInput.find(database.db, SessionMessage.ID.make(`msg_team_result_${child.id}`)))?.sessionID).toBe(parent.id)
          expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
          yield* execution.wait(parent.id).pipe(Effect.timeout("5 seconds"))
          expect(JSON.stringify(requests.filter((request) => request.querySource === "repl_main_thread").at(-1)?.messages)).toContain("Teammate")
          expect((yield* session.context(parent.id)).find((message) => message.id === `msg_team_result_${child.id}`)?.metadata).toMatchObject({
            origin: { kind: "task-notification", sessionID: childID, taskID: child.id },
            teamTask: { childSessionID: childID, inputIDs: expect.arrayContaining([expect.stringContaining("msg_team_initial_")]) },
          })
        }).pipe(Effect.ensuring(Effect.sync(() => { fault.enabled = false })))
        return
      }
      expect(yield* send("running-followup", "worker", "RUNNING_TEAM_MARKER")).toMatchObject({ state: { status: "completed" } })
      expect(yield* SessionInput.hasPending(database.db, childID, "steer")).toBe(true)
      yield* Deferred.succeed(childGate, undefined)
      yield* jobs.wait({ id: child.id }).pipe(Effect.timeout("5 seconds"))
      yield* jobs.retrySettlement(child.id)
      yield* execution.wait(parent.id).pipe(Effect.timeout("5 seconds"))
      expect(JSON.stringify(requests.filter((request) => request.querySource === "agent:builtin:general")[1]?.messages)).toContain("RUNNING_TEAM_MARKER")
      expect((yield* teams.get("review-team"))?.members.find((member) => member.sessionID === childID)?.status).toBe("idle")
      expect(yield* send("idle-followup", "worker", "IDLE_TEAM_MARKER")).toMatchObject({ state: { status: "completed" } })
      yield* Deferred.await(resumed).pipe(Effect.timeout("5 seconds"))
      expect(JSON.stringify(requests.filter((request) => request.querySource === "agent:builtin:general")[2]?.messages)).toContain("IDLE_TEAM_MARKER")
      expect((yield* execution.active).has(childID)).toBe(true)
      const resumedJob = (yield* jobs.list()).find((job) => job.id !== child.id && job.metadata?.sessionId === childID)!
      expect(resumedJob.status).toBe("running")
      yield* execution.interrupt(childID).pipe(Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: () => Effect.fail(new Error("Team interrupt did not return")),
      }))
      yield* Deferred.await(interrupted).pipe(Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: () => Effect.fail(new Error("Team provider stream was not interrupted")),
      }))
      expect((yield* jobs.wait({ id: resumedJob.id }).pipe(Effect.timeout("5 seconds"))).info?.status).toBe("cancelled")
      expect((yield* teams.get("review-team"))?.members.find((member) => member.sessionID === childID)?.status).toBe("stopped")
      expect(yield* send("cancelled-followup", "worker", "DO_NOT_RESURRECT")).toMatchObject({ state: { status: "error" } })
      expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(3)
    }).pipe(Effect.ensuring(Effect.all([Deferred.succeed(childGate, undefined), Deferred.succeed(resumeGate, undefined)])), Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.runPromise)
  },
  30_000,
)
