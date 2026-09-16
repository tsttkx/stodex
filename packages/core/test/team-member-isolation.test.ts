import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { eq } from "drizzle-orm"
import { Deferred, Effect, Layer, Stream } from "effect"
import { LLMClient, LLMEvent, LLMResponse, Model, type LLMRequest } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { AgentV2 } from "../src/agent"
import { BackgroundJob } from "../src/background-job"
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
import { SessionAgentTask } from "../src/session/agent-task"
import { SessionEvent } from "../src/session/event"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { SessionInput } from "../src/session/input"
import { OrdinaryTask } from "../src/session/ordinary-task"
import { SessionMessage } from "../src/session/message"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionRunnerModel } from "../src/session/runner/model"
import { SessionRunner } from "../src/session/runner"
import { SessionSchema } from "../src/session/schema"
import { SessionTable } from "../src/session/sql"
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
const call = (id: string, name: string, input: unknown): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.toolCall({ id, name, input }),
  LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
  LLMEvent.finish({ reason: "tool-calls" }),
]

test.each([
  "clean",
  "write",
  "definition",
  "live-permission",
  "cancel",
  "cancel-hook",
  "resume-clean",
  "resume-dirty",
  "resume-background",
  "running-message",
  "close-runtime",
] as const)(
  "Team member worktree uses foreground Session execution: %s",
  (scenario) =>
    Effect.gen(function* () {
      const requests: LLMRequest[] = []
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const memberResume = yield* Deferred.make<void>()
      const resumed = yield* Deferred.make<void>()
      const resumeGate = yield* Deferred.make<void>()
      const notifierGate = yield* Deferred.make<void>()
      const delivered = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      const starts: string[] = []
      const stops: string[] = []
      const cleared: string[] = []
      const state: { childID?: SessionSchema.ID; resuming?: boolean; hookFailure: boolean } = {
        hookFailure: scenario === "cancel-hook",
      }
      const environment = {
        STODEX_EXPERIMENTAL_AGENT_TEAMS: "1",
        STODEX_FORK_SUBAGENT: "0",
        STODEX_DISABLE_BACKGROUND_TASKS: "0",
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const saved = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]))
          Object.entries(environment).forEach(([key, value]) => {
            process.env[key] = value
          })
          return saved
        }),
        (saved) =>
          Effect.sync(() =>
            Object.entries(saved).forEach(([key, value]) => {
              if (value === undefined) delete process.env[key]
              else process.env[key] = value
            }),
          ),
      )
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      const source = path.join(temp.path, "source")
      yield* Effect.promise(async () => {
        await mkdir(source)
        await mkdir(path.join(temp.path, "config"))
        await Bun.write(path.join(source, "seed.txt"), "ISOLATED_SEED\n")
        await Bun.write(path.join(source, ".gitignore"), ".stodex/\n")
        for (const args of [
          ["init", "--initial-branch=dev"],
          ["add", "."],
          [
            "-c",
            "user.name=Team Test",
            "-c",
            "user.email=team@example.test",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            "seed",
          ],
        ]) {
          const result = Bun.spawnSync(["git", ...args], { cwd: source, stdout: "pipe", stderr: "pipe" })
          expect({ code: result.exitCode, error: result.stderr.toString() }).toMatchObject({ code: 0 })
        }
        await Bun.write(
          path.join(temp.path, "config", "stodex.json"),
          JSON.stringify({
            autoMemoryEnabled: false,
            autoDreamEnabled: false,
            agents: Object.fromEntries(
              ["build", "general", "notifier"].map((name) => [
                name,
                {
                  ...(name === "build" ? {} : { mode: "subagent" }),
                  permissions: [{ action: "*", resource: "*", effect: "allow" }],
                },
              ]),
            ),
          }),
        )
        await mkdir(path.join(source, ".stodex", "agents"), { recursive: true })
        await Bun.write(
          path.join(source, ".stodex", "agents", "audit.md"),
          [
            "---",
            "mode: subagent",
            "description: A source-only Team audit helper",
            ...(scenario === "definition" ? ["isolation: worktree"] : []),
            "permissions:",
            '  - action: "*"',
            '    resource: "*"',
            "    effect: allow",
            "---",
            "SOURCE_ONLY_TEAM_AUDIT",
          ].join("\n"),
        )
      })
      const location = Location.Ref.make({ directory: AbsolutePath.make(source) })
      const model = Model.make({ id: "team-member-isolation", provider: "controlled", route })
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
                prepare: () => Effect.die("Controlled provider"),
                stream: (request) =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      requests.push(request)
                      const turn = requests.filter((item) => item.querySource === request.querySource).length
                      if (request.querySource === "repl_main_thread" && turn === 1)
                        return Stream.fromIterable(
                          call("launch-member", "Task", {
                            name: "worker",
                            subagent_type: "general",
                            prompt: "Delegate an audit",
                            description: "Team audit",
                          }),
                        )
                      if (request.querySource === "agent:builtin:general" && turn === 1) {
                        const events = call("member-audit", "Task", {
                          name: "audit-helper",
                          subagent_type: "audit",
                          prompt: "AUDIT_INITIAL",
                          description: "Inspect isolated checkout",
                          ...(scenario === "definition" ? {} : { isolation: "worktree" }),
                        })
                        return Stream.fromIterable(
                          scenario === "running-message"
                            ? [
                                events[0]!,
                                events[1]!,
                                LLMEvent.toolCall({
                                  id: "member-notifier",
                                  name: "Task",
                                  input: {
                                    name: "notifier",
                                    subagent_type: "notifier",
                                    isolation: "worktree",
                                    prompt: "Send audit evidence",
                                    description: "Notify audit",
                                  },
                                }),
                                ...events.slice(2),
                              ]
                            : events,
                        )
                      }
                      if (
                        request.querySource === "agent:builtin:general" &&
                        turn === 2 &&
                        scenario.startsWith("resume-")
                      ) {
                        yield* Deferred.await(memberResume)
                        return Stream.fromIterable(
                          call("resume-audit", "SendMessage", {
                            to: "audit-helper",
                            summary: "Continue audit",
                            message: "RESUME_AUDIT",
                          }),
                        )
                      }
                      if (request.querySource === "agent:builtin:notifier" && turn === 1) {
                        yield* Deferred.await(notifierGate)
                        return Stream.fromIterable(
                          call("notify-audit", "SendMessage", {
                            to: "audit-helper",
                            summary: "Current evidence",
                            message: "RUNNING_AUDIT_EVIDENCE",
                          }),
                        )
                      }
                      if (request.querySource === "agent:builtin:audit" && turn === 1) {
                        yield* Deferred.succeed(started, undefined)
                        yield* Deferred.await(gate).pipe(
                          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                        )
                        return Stream.fromIterable(
                          ["write", "resume-dirty", "live-permission"].includes(scenario)
                            ? call("audit-write", "write", { path: "result.txt", content: "ISOLATED_TEAM_RESULT" })
                            : call("audit-read", "read", { path: "seed.txt" }),
                        )
                      }
                      if (
                        request.querySource === "agent:builtin:audit" &&
                        JSON.stringify(request.messages).includes("RESUME_AUDIT") &&
                        !state.resuming
                      ) {
                        state.resuming = true
                        yield* Deferred.succeed(resumed, undefined)
                        yield* Deferred.await(resumeGate)
                      }
                      return Stream.fromIterable(final(`${request.querySource}-${turn}`, "TEAM_AUDIT_COMPLETE"))
                    }),
                  ),
                generate: () => Effect.succeed(LLMResponse.fromEvents(final("title", "Team isolation"))!),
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
          [SessionExecution.node, SessionExecutionLocal.node],
          [
            Hook.node,
            {
              ...Hook.node,
              implementation: Layer.effect(
                Hook.Service,
                Effect.gen(function* () {
                  const hooks = yield* Hook.Service
                  return {
                    ...hooks,
                    subagentStart: (input) =>
                      Effect.sync(() => {
                        starts.push(input.sessionID)
                      }).pipe(Effect.andThen(hooks.subagentStart!(input))),
                    subagentStop: (input) =>
                      Effect.sync(() => {
                        stops.push(input.sessionID)
                      }).pipe(Effect.andThen(hooks.subagentStop!(input))),
                    clearSession: (sessionID) =>
                      Effect.suspend(() => {
                        if (sessionID === state.childID && state.hookFailure)
                          return Effect.die("member isolation cleanup failed")
                        cleared.push(sessionID)
                        return hooks.clearSession(sessionID)
                      }),
                  } satisfies Hook.Interface
                }),
              ).pipe(Layer.provide(Hook.locationLayer)),
            },
          ],
        ],
      )
      yield* Effect.gen(function* () {
        const sessions = yield* SessionV2.Service
        const jobs = yield* BackgroundJob.Service
        const execution = yield* SessionExecution.Service
        const database = yield* Database.Service
        const store = yield* SessionStore.Service
        const teams = yield* TeamStore.Service
        const events = yield* EventV2.Service
        const locations = yield* LocationServiceMap.Service
        const agents = yield* AgentV2.Service.pipe(Effect.provide(locations.get(location)))
        const lead = yield* sessions.create({
          location,
          agent: AgentV2.ID.make("build"),
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
        yield* sessions.prompt({
          sessionID: lead.id,
          prompt: Prompt.make({ text: "Coordinate", execution: { interactive: true } }),
          resume: false,
        })
        yield* sessions.resume(lead.id)
        yield* Deferred.await(started).pipe(Effect.timeout("12 seconds"))
        const job = (yield* jobs.list()).find((item) => item.metadata?.name === "audit-helper")!
        expect(job).toBeDefined()
        state.childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
        const child = (yield* store.get(state.childID))!
        const memberID = child.parentID!
        const member = (yield* store.get(memberID))!
        const runner = yield* SessionRunner.Service.pipe(Effect.provide(locations.get(location)))
        const cacheSafeParams = yield* runner.cacheSafeParams(memberID)
        const memberJob = (yield* jobs.list()).find((item) => item.metadata?.sessionId === memberID)!
        const directory = child.location.directory
        expect(directory).not.toBe(source)
        expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".git")).text())).toContain("gitdir:")
        expect(
          yield* Effect.promise(() => Bun.file(path.join(directory, ".stodex", "agents", "audit.md")).exists()),
        ).toBe(false)
        expect(
          JSON.stringify(requests.find((request) => request.querySource === "agent:builtin:audit")?.system),
        ).toContain("SOURCE_ONLY_TEAM_AUDIT")
        expect((yield* teams.findBySession(lead.id))?.members).toHaveLength(2)
        expect(yield* teams.findBySession(child.id)).toBeUndefined()
        expect((yield* jobs.get(memberJob.id))?.status).toBe("running")
        expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
        expect(job.metadata).toMatchObject({ background: false, foregroundOnly: true })
        expect(yield* jobs.promote(job.id)).toBeUndefined()
        expect((yield* jobs.get(job.id))?.metadata?.background).toBe(false)
        if (scenario === "live-permission")
          yield* agents.transform((draft) =>
            draft.update(AgentV2.ID.make("audit"), (agent) => {
              agent.permissions.push({ action: "edit", resource: "*", effect: "deny" })
            }),
          )
        if (scenario === "running-message") {
          const unsubscribe = yield* events.listen((event) =>
            event.type === SessionEvent.PromptAdmitted.type &&
            typeof event.data === "object" &&
            event.data !== null &&
            "sessionID" in event.data &&
            event.data.sessionID === child.id
              ? Deferred.succeed(delivered, undefined).pipe(Effect.asVoid)
              : Effect.void,
          )
          yield* Deferred.succeed(notifierGate, undefined)
          yield* Deferred.await(delivered).pipe(Effect.timeout("10 seconds"))
          yield* unsubscribe
          expect((yield* jobs.list()).filter((item) => item.metadata?.sessionId === child.id)).toHaveLength(1)
          expect(yield* SessionAgentTask.inputs(database.db, job.id)).toHaveLength(2)
          expect((yield* jobs.get(job.id))?.metadata?.background).toBe(false)
        }
        if (scenario === "cancel" || scenario === "cancel-hook") {
          yield* execution.interrupt(memberID)
          yield* Deferred.await(interrupted).pipe(Effect.timeout("5 seconds"))
        } else if (scenario === "close-runtime") {
          expect(yield* sessions.closeRuntime(lead.id)).toBe(true)
          yield* Deferred.await(interrupted).pipe(Effect.timeout("5 seconds"))
          expect(yield* SessionAgentTask.ordinaryRoot(database.db, child.id)).toBe(memberID)
          const ordinary = yield* OrdinaryTask.make(runner).pipe(Effect.provide(locations.get(location)))
          const rejected = yield* ordinary
            .start({
              parent: member,
              cacheSafeParams,
              execution,
              spawn: {
                prompt: "Do not revive a closed teammate",
                description: "Closed member",
                followupTo: child.id,
                runInBackground: true,
              },
            })
            .pipe(Effect.result)
          expect(rejected._tag).toBe("Failure")
          expect(JSON.stringify(rejected)).toContain("runtime is no longer active")
        } else yield* Deferred.succeed(gate, undefined)
        const done = yield* jobs.wait({ id: job.id }).pipe(Effect.timeout("12 seconds"))
        if (scenario === "cancel-hook") {
          expect(done.settlementError).toContain("member isolation cleanup failed")
          state.hookFailure = false
          yield* jobs.retrySettlement(job.id)
        }
        const task = (yield* SessionAgentTask.get(database.db, job.id))!
        expect(task.state).toBe("settled")
        expect(task.query).toMatchObject({ isolation: "worktree", contextMode: "fresh", background: false })
        expect(task.outcome?.status).toBe(
          scenario.startsWith("cancel") || scenario === "close-runtime" ? "cancelled" : "completed",
        )
        const retained = scenario === "write" || scenario === "resume-dirty"
        expect(task.outcome?.worktree).toMatchObject({ directory, retained })
        expect(yield* Effect.promise(() => Bun.file(path.join(source, "result.txt")).exists())).toBe(false)
        expect(
          yield* SessionInput.find(database.db, SessionMessage.ID.make(`msg_task_notification_${job.id}`)),
        ).toBeUndefined()
        expect(starts.filter((id) => id === child.id)).toHaveLength(1)
        expect(cleared.filter((id) => id === child.id)).toHaveLength(1)
        expect(stops.filter((id) => id === child.id)).toHaveLength(task.outcome?.status === "completed" ? 1 : 0)
        if (scenario === "live-permission")
          expect(
            (yield* sessions.context(child.id))
              .flatMap((message) => (message.type === "assistant" ? message.content : []))
              .find((part) => part.type === "tool" && part.id === "audit-write"),
          ).toMatchObject({ state: { status: "error" } })
        if (retained)
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "result.txt")).text())).toBe(
            "ISOLATED_TEAM_RESULT",
          )
        else expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".git")).exists())).toBe(false)
        if (scenario === "resume-background") {
          yield* agents.transform((draft) =>
            draft.update(AgentV2.ID.make("audit"), (agent) => {
              agent.background = true
            }),
          )
          yield* Deferred.succeed(memberResume, undefined)
          yield* jobs.wait({ id: memberJob.id }).pipe(Effect.timeout("12 seconds"))
          expect(
            (yield* sessions.context(memberID))
              .flatMap((message) => (message.type === "assistant" ? message.content : []))
              .find((part) => part.type === "tool" && part.id === "resume-audit"),
          ).toMatchObject({ state: { status: "error" } })
          expect((yield* jobs.list()).filter((item) => item.metadata?.sessionId === child.id)).toHaveLength(1)
          expect(requests.filter((request) => request.querySource === "agent:builtin:audit")).toHaveLength(2)
        }
        if (scenario === "resume-clean" || scenario === "resume-dirty") {
          yield* Deferred.succeed(memberResume, undefined)
          yield* Deferred.await(resumed).pipe(Effect.timeout("12 seconds"))
          const resumedJob = (yield* jobs.list())
            .filter((item) => item.metadata?.sessionId === child.id)
            .find((item) => item.id !== job.id)!
          expect(resumedJob).toBeDefined()
          expect(resumedJob.metadata).toMatchObject({ background: false, foregroundOnly: true })
          expect((yield* store.get(child.id))?.parentID).toBe(memberID)
          expect((yield* sessions.list()).filter((session) => session.parentID === memberID)).toHaveLength(1)
          expect((yield* jobs.get(memberJob.id))?.status).toBe("running")
          if (retained) expect((yield* store.get(child.id))?.location.directory).toBe(directory)
          yield* Deferred.succeed(resumeGate, undefined)
          expect((yield* jobs.wait({ id: resumedJob.id })).info?.status).toBe("completed")
          expect(starts.filter((id) => id === child.id)).toHaveLength(2)
        }
        yield* jobs.wait({ id: memberJob.id }).pipe(Effect.timeout("12 seconds"))
        yield* execution.wait(lead.id).pipe(Effect.timeout("12 seconds"))
        if (scenario === "clean") {
          expect(yield* SessionAgentTask.ordinaryRoot(database.db, child.id)).toBe(memberID)
          const current = (yield* store.get(lead.id))!
          yield* database.db
            .update(SessionTable)
            .set({
              metadata: {
                ...current.metadata,
                teamTaskBinding: { ...TeamStore.taskBinding(current.metadata)!, listID: "different-list" },
              },
            })
            .where(eq(SessionTable.id, lead.id))
            .run()
          const invalid = yield* SessionAgentTask.ordinaryRoot(database.db, child.id).pipe(Effect.result)
          expect(invalid._tag).toBe("Failure")
          expect(JSON.stringify(invalid)).toContain("original owner")
        }
        if (scenario === "running-message")
          expect(JSON.stringify(requests.filter((request) => request.querySource === "agent:builtin:audit"))).toContain(
            "RUNNING_AUDIT_EVIDENCE",
          )
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.runPromise),
  40_000,
)
