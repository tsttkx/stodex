import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Deferred, Effect, Layer, Schema, Stream } from "effect"
import { LLMClient, LLMEvent, LLMResponse, Model, type LLMRequest } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { AgentV2 } from "../src/agent"
import { BackgroundJob } from "../src/background-job"
import { Config } from "../src/config"
import { ConfigAgent } from "../src/config/agent"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNodePlatform } from "../src/effect/app-node-platform"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { FSUtil } from "../src/fs-util"
import { Git } from "../src/git"
import { Global } from "../src/global"
import { Hook } from "../src/hook"
import { Location } from "../src/location"
import { LocationServiceMap } from "../src/location-service-map"
import { AppProcess } from "../src/process"
import { ProjectDirectories } from "../src/project/directories"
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
import { TaskIsolation } from "../src/session/task-isolation"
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

async function git(directory: string, args: string[]) {
  const command = Bun.spawn(["git", "-C", directory, ...args], { stdout: "pipe", stderr: "pipe" })
  const result = await new Response(command.stdout).text()
  const error = await new Response(command.stderr).text()
  if (await command.exited) throw new Error(error)
  return result.trim()
}

test.each([
  "clean",
  "write",
  "subdirectory",
  "empty",
  "ignored",
  "commit",
  "cancel",
  "resume-clean",
  "resume-dirty",
  "running-message",
  "notification-retry",
  "source-deny",
  "late-write",
  "cancel-late-write",
  "cancel-hook-late-write",
] as const)(
  "ordinary worktree uses real Location execution: %s",
  async (scenario) => {
    const requests: LLMRequest[] = []
    const batches: LLMEvent[][] = []
    const started = Deferred.makeUnsafe<void>()
    const gate = Deferred.makeUnsafe<void>()
    const resumed = Deferred.makeUnsafe<void>()
    const resumeGate = Deferred.makeUnsafe<void>()
    const interrupted = Deferred.makeUnsafe<void>()
    const hookFailure = { enabled: scenario === "cancel-hook-late-write" }
    const model = Model.make({ id: "isolation-test", provider: "controlled", route })
    await Effect.gen(function* () {
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      const source = path.join(temp.path, "source")
      yield* Effect.promise(async () => {
        await mkdir(source)
        await Bun.write(path.join(source, "seed.txt"), "original\n")
        await mkdir(path.join(source, "nested"))
        await Bun.write(path.join(source, "nested", "seed.txt"), "nested original\n")
        await Bun.write(path.join(source, ".gitignore"), "ignored.txt\n")
        await git(source, ["init"])
        await git(source, ["config", "user.name", "Isolation Test"])
        await git(source, ["config", "user.email", "isolation@example.test"])
        await git(source, ["add", "."])
        await git(source, ["commit", "-m", "initial"])
      })
      const location = Location.Ref.make({
        directory: AbsolutePath.make(scenario === "subdirectory" ? path.join(source, "nested") : source),
      })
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
                      if (request.querySource === "repl_main_thread") {
                        if (turn === 1)
                          return Stream.fromIterable(
                            call("spawn-isolation", "Task", {
                              name: "isolated",
                              subagent_type: "general",
                              prompt: "ISOLATED_INITIAL",
                              description: "Inspect a checkout",
                              isolation: "worktree",
                            }),
                          )
                        return Stream.fromIterable(batches.shift() ?? final(`parent-${turn}`, "Acknowledged"))
                      }
                      if (request.querySource === "agent:builtin:general" && turn === 1) {
                        yield* Deferred.succeed(started, undefined)
                        yield* Deferred.await(gate).pipe(
                          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                        )
                        if (scenario.endsWith("late-write"))
                          return Stream.fromIterable(
                            call("background-shell", "bash", {
                              command: `node -e "const fs=require('node:fs');fs.writeFileSync('${temp.path.replaceAll("\\", "/")}/command-ready','ready');console.log(process.cwd());const timer=setInterval(()=>{if(fs.existsSync('${temp.path.replaceAll("\\", "/")}/release-command')){fs.writeFileSync('late.txt','LATE_RESULT');clearInterval(timer)}},25)"`,
                              description: "Write only after the test releases the command",
                              run_in_background: true,
                            }),
                          )
                        if (["write", "subdirectory", "resume-dirty", "source-deny"].includes(scenario))
                          return Stream.fromIterable(
                            call("isolated-write", "write", { path: "result.txt", content: "ISOLATED_RESULT" }),
                          )
                      }
                      const restartTurn = scenario === "resume-dirty" ? 3 : 2
                      if (
                        (scenario.startsWith("resume-") ||
                          (scenario.startsWith("cancel-") && scenario.endsWith("late-write"))) &&
                        request.querySource === "agent:builtin:general" &&
                        turn === restartTurn
                      ) {
                        yield* Effect.gen(function* () {
                          yield* Deferred.succeed(resumed, undefined)
                          yield* Deferred.await(resumeGate)
                        }).pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)))
                      }
                      return Stream.fromIterable(final(`child-${turn}`, "ISOLATED_COMPLETE"))
                    }),
                  ),
                generate: () => Effect.succeed(LLMResponse.fromEvents(final("title", "Isolation"))!),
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
            Layer.effect(
              Config.Service,
              Effect.gen(function* () {
                const current = yield* Location.Service
                return Config.Service.of({
                  entries: () =>
                    Effect.succeed([
                      new Config.Document({
                        type: "document",
                        path: path.join(temp.path, "config.json"),
                        info: new Config.Info({
                          autoMemoryEnabled: false,
                          autoDreamEnabled: false,
                          agents: {
                            build: new ConfigAgent.Info({
                              permissions: [{ action: "*", resource: "*", effect: "allow" }],
                            }),
                            general: new ConfigAgent.Info({
                              mode: "subagent",
                              permissions: [
                                { action: "*", resource: "*", effect: "allow" },
                                ...(scenario === "source-deny" && current.directory === source
                                  ? [{ action: "edit", resource: "*", effect: "deny" as const }]
                                  : []),
                              ],
                            }),
                          },
                        }),
                      }),
                    ]),
                })
              }),
            ),
          ],
          [SessionExecution.node, SessionExecutionLocal.node],
          ...(scenario === "cancel-hook-late-write"
            ? [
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
                          clearSession: (sessionID: SessionSchema.ID) =>
                            hookFailure.enabled
                              ? Effect.die("isolated child hook cleanup failed")
                              : hooks.clearSession(sessionID),
                        }
                      }),
                    ).pipe(Layer.provide(Hook.locationLayer)),
                  },
                ] as const,
              ]
            : []),
        ],
      )
      yield* Effect.gen(function* () {
        const sessions = yield* SessionV2.Service
        const execution = yield* SessionExecution.Service
        const jobs = yield* BackgroundJob.Service
        const store = yield* SessionStore.Service
        const database = yield* Database.Service
        const events = yield* EventV2.Service
        const teams = yield* TeamStore.Service
        const parent = yield* sessions.create({
          location,
          agent: AgentV2.ID.make("build"),
          title: "Isolation",
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
        yield* sessions.prompt({
          sessionID: parent.id,
          prompt: Prompt.make({ text: "Delegate", execution: { interactive: true } }),
          resume: false,
        })
        yield* sessions.resume(parent.id)
        yield* Deferred.await(started).pipe(
          Effect.timeout("12 seconds"),
          Effect.catchCause(() =>
            Effect.gen(function* () {
              return yield* Effect.die({ jobs: yield* jobs.list(), context: yield* sessions.context(parent.id) })
            }),
          ),
        )
        const job = (yield* jobs.list()).find((item) => item.metadata?.ordinaryTask === true)!
        const childID = SessionSchema.ID.make(String(job.metadata?.sessionId))
        const child = (yield* store.get(childID))!
        expect(child.parentID).toBe(parent.id)
        expect(child.location.directory).not.toBe(source)
        const directory = AbsolutePath.make(
          scenario === "subdirectory" ? path.dirname(child.location.directory) : child.location.directory,
        )
        expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".git")).text())).toContain("gitdir:")
        expect(yield* teams.findBySession(childID)).toBeUndefined()
        expect((yield* store.get(parent.id))?.location).toEqual(parent.location)
        if (scenario === "empty" || scenario === "ignored")
          yield* Effect.promise(() =>
            Bun.write(path.join(directory, scenario === "empty" ? "empty.txt" : "ignored.txt"), ""),
          )
        if (scenario === "commit")
          yield* Effect.promise(async () => {
            await Bun.write(path.join(directory, "commit.txt"), "committed work")
            await git(directory, ["add", "commit.txt"])
            await git(directory, ["commit", "-m", "agent result"])
          })
        const send = (id: string) =>
          Effect.gen(function* () {
            batches.push(call(id, "SendMessage", { to: childID, summary: id, message: `FOLLOWUP_${id}` }))
            yield* sessions.prompt({
              sessionID: parent.id,
              prompt: Prompt.make({ text: `Send ${id}`, execution: { interactive: true } }),
              resume: false,
            })
            yield* sessions.resume(parent.id)
            return (yield* sessions.context(parent.id))
              .flatMap((message) => (message.type === "assistant" ? message.content : []))
              .filter((part) => part.type === "tool")
              .find((part) => part.id === id)
          })
        if (scenario === "running-message") expect((yield* send("running"))?.state.status).toBe("completed")
        const fail = { enabled: scenario === "notification-retry" }
        yield* events.project(SessionEvent.AgentTask.Settled, (event) =>
          event.data.taskID === job.id && event.data.notification && fail.enabled
            ? Effect.die("isolation notification write failure")
            : Effect.void,
        )
        if (scenario.startsWith("cancel-") && scenario.endsWith("late-write")) {
          yield* Deferred.succeed(gate, undefined)
          yield* Deferred.await(resumed).pipe(Effect.timeout("10 seconds"))
          yield* Effect.promise(() => Bun.file(path.join(temp.path, "command-ready")).exists()).pipe(
            Effect.repeat({ until: (ready) => ready }),
            Effect.timeout("10 seconds"),
          )
        }
        if (scenario.startsWith("cancel")) {
          yield* execution.interrupt(childID)
          yield* Deferred.await(interrupted).pipe(Effect.timeout("5 seconds"))
        } else yield* Deferred.succeed(gate, undefined)
        const done = yield* jobs.wait({ id: job.id }).pipe(Effect.timeout("15 seconds"))
        if (scenario === "cancel-hook-late-write") {
          const failed = done.settlementError
            ? done
            : yield* jobs
                .wait({ id: job.id })
                .pipe(
                  Effect.repeat({ until: (result) => result.settlementError !== undefined }),
                  Effect.timeout("5 seconds"),
                )
          expect(failed.settlementError).toContain("isolated child hook cleanup failed")
          const shell = (yield* jobs.list()).find(
            (item) => item.type === "bash" && item.metadata?.sessionID === childID,
          )!
          expect(shell.status).toBe("cancelled")
          expect((yield* SessionAgentTask.get(database.db, job.id))?.outcome?.status).toBe("cancelled")
          yield* Effect.promise(() => Bun.write(path.join(temp.path, "release-command"), "release"))
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "late.txt")).exists())).toBe(false)
          hookFailure.enabled = false
          yield* jobs.retrySettlement(job.id)
          expect((yield* jobs.wait({ id: job.id })).settlementError).toBeUndefined()
          expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(2)
        }
        if (scenario === "notification-retry") {
          const failed = done.settlementError
            ? done
            : yield* jobs
                .wait({ id: job.id })
                .pipe(
                  Effect.repeat({ until: (result) => result.settlementError !== undefined }),
                  Effect.timeout("5 seconds"),
                )
          expect(failed.settlementError).toContain("isolation notification write failure")
          const count = requests.filter((request) => request.querySource === "agent:builtin:general").length
          fail.enabled = false
          yield* jobs.retrySettlement(job.id)
          expect((yield* jobs.wait({ id: job.id })).settlementError).toBeUndefined()
          expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(count)
        }
        expect((yield* jobs.get(job.id))?.status).toBe(scenario.startsWith("cancel") ? "cancelled" : "completed")
        const task = (yield* SessionAgentTask.get(database.db, job.id))!
        expect(task.query.isolation).toBe("worktree")
        const retained = ["write", "subdirectory", "resume-dirty", "empty", "ignored", "commit", "late-write"].includes(
          scenario,
        )
        expect(task.outcome?.worktree).toMatchObject({ directory, retained })
        expect(yield* Effect.promise(() => Bun.file(path.join(source, "result.txt")).exists())).toBe(false)
        expect(yield* Effect.promise(() => git(source, ["status", "--porcelain"]))).toBe("")
        if (retained) {
          expect((yield* store.get(childID))?.location.directory).toBe(child.location.directory)
          const notification = yield* SessionInput.find(
            database.db,
            SessionMessage.ID.make(`msg_task_notification_${job.id}`),
          )
          expect(notification?.prompt.text).toContain(directory)
          if (scenario === "subdirectory") {
            expect(yield* Effect.promise(() => Bun.file(path.join(directory, "nested", "result.txt")).text())).toBe(
              "ISOLATED_RESULT",
            )
            expect(yield* Effect.promise(() => Bun.file(path.join(source, "nested", "result.txt")).exists())).toBe(
              false,
            )
          }
        } else {
          expect((yield* store.get(childID))?.location).toEqual(parent.location)
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".git")).exists())).toBe(false)
        }
        if (scenario === "source-deny") {
          const part = (yield* sessions.context(childID))
            .flatMap((message) => (message.type === "assistant" ? message.content : []))
            .filter((part) => part.type === "tool")
            .find((part) => part.id === "isolated-write")
          expect(part?.state.status).toBe("error")
        }
        if (scenario.endsWith("late-write")) {
          const shell = (yield* jobs.list()).find(
            (item) => item.type === "bash" && item.metadata?.sessionID === childID,
          )!
          expect(shell).toBeDefined()
          expect(shell.status).toBe(scenario === "late-write" ? "running" : "cancelled")
          if (scenario === "late-write") {
            expect(task.outcome?.worktree?.backgroundTaskIDs).toEqual([shell.id])
            const notification = yield* SessionInput.find(
              database.db,
              SessionMessage.ID.make(`msg_task_notification_${job.id}`),
            )
            expect(notification?.prompt.text).toContain("Background tasks still running")
          }
          if (scenario === "late-write")
            expect(yield* Effect.promise(() => git(directory, ["status", "--porcelain"]))).toBe("")
          yield* Effect.promise(() => Bun.write(path.join(temp.path, "release-command"), "release"))
          if (scenario === "late-write") {
            expect(
              (yield* jobs.wait({ id: shell.id, timeout: 10000 }).pipe(Effect.timeout("12 seconds"))).info?.status,
            ).toBe("completed")
            expect(yield* Effect.promise(() => Bun.file(path.join(directory, "late.txt")).text())).toBe("LATE_RESULT")
          } else expect(yield* Effect.promise(() => Bun.file(path.join(directory, "late.txt")).exists())).toBe(false)
          expect(yield* Effect.promise(() => Bun.file(path.join(source, "late.txt")).exists())).toBe(false)
        }
        if (scenario === "running-message") {
          expect(requests.filter((item) => item.querySource === "agent:builtin:general")).toHaveLength(2)
          expect(
            JSON.stringify(requests.filter((item) => item.querySource === "agent:builtin:general")[1]?.messages),
          ).toContain("FOLLOWUP_running")
        }
        if (scenario.startsWith("resume-")) {
          expect((yield* send("resume"))?.state.status).toBe("completed")
          yield* Deferred.await(resumed).pipe(
            Effect.timeout("12 seconds"),
            Effect.catchCause(() =>
              Effect.gen(function* () {
                return yield* Effect.die({
                  phase: "resumed-provider",
                  jobs: yield* jobs.list(),
                  child: yield* store.get(childID),
                  context: yield* sessions.context(parent.id),
                })
              }),
            ),
          )
          expect((yield* store.get(childID))?.location.directory).toBe(directory)
          if (scenario === "resume-dirty")
            expect(yield* Effect.promise(() => Bun.file(path.join(directory, "result.txt")).text())).toBe(
              "ISOLATED_RESULT",
            )
          const successor = (yield* jobs.list()).find(
            (item) => item.id !== job.id && item.metadata?.ordinaryTask === true,
          )!
          expect(successor).toBeDefined()
          expect((yield* execution.active).has(childID)).toBe(true)
          expect(JSON.stringify(requests.at(-1)?.messages)).toContain("FOLLOWUP_resume")
          yield* execution.interrupt(childID)
          yield* Deferred.await(interrupted).pipe(
            Effect.timeout("5 seconds"),
            Effect.catchTag("TimeoutError", () => Effect.gen(function* () {
              return yield* Effect.die({
                phase: "interrupt-resumed-provider",
                active: Array.from(yield* execution.active),
                jobs: yield* jobs.list(),
                requests: requests.map((request) => ({ source: request.querySource })),
                child: yield* store.get(childID),
              })
            })),
          )
          expect((yield* jobs.wait({ id: successor.id }).pipe(Effect.timeout("15 seconds"))).info?.status).toBe(
            "cancelled",
          )
          expect((yield* jobs.get(job.id))?.status).toBe("completed")
        }
      }).pipe(
        Effect.ensuring(Effect.all([Deferred.succeed(gate, undefined), Deferred.succeed(resumeGate, undefined)])),
        Effect.provide(layer),
      )
    }).pipe(Effect.scoped, Effect.runPromise)
  },
  60000,
)

test("worktree cleanup retains a checkout used by a running monitor", async () => {
  await Effect.gen(function* () {
    const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
      Effect.promise(() => temp[Symbol.asyncDispose]()),
    )
    const source = path.join(temp.path, "source")
    yield* Effect.promise(async () => {
      await mkdir(source)
      await Bun.write(path.join(source, "seed.txt"), "original\n")
      await git(source, ["init"])
      await git(source, ["config", "user.name", "Isolation Test"])
      await git(source, ["config", "user.email", "isolation@example.test"])
      await git(source, ["add", "."])
      await git(source, ["commit", "-m", "initial"])
    })
    const layer = AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        EventV2.node,
        SessionProjector.node,
        SessionStore.node,
        Git.node,
        AppProcess.node,
        FSUtil.node,
        ProjectDirectories.node,
        Global.node,
        BackgroundJob.node,
        SessionV2.node,
        LocationServiceMap.node,
      ]),
      [
        [Snapshot.node, Snapshot.noopLayer],
        [SystemContextBuiltIns.node, Layer.empty],
        [Global.node, Global.layerWith({ config: path.join(temp.path, "config"), data: path.join(temp.path, "data") })],
        [SessionExecution.node, SessionExecutionLocal.node],
      ],
    )
    yield* Effect.gen(function* () {
      const sessions = yield* SessionV2.Service
      const locations = yield* LocationServiceMap.Service
      const jobs = yield* BackgroundJob.Service
      const parent = yield* sessions.create({
        title: "Monitor isolation",
        location: Location.Ref.make({ directory: AbsolutePath.make(source) }),
      })
      yield* Effect.gen(function* () {
        const isolation = yield* TaskIsolation.make
        const tree = yield* isolation.prepare({ parent, childID: parent.id })
        yield* Effect.addFinalizer(() => tree.release.pipe(Effect.orDie))
        const gate = yield* Deferred.make<void>()
        const monitor = yield* jobs.start({
          type: "monitor",
          metadata: { sessionID: parent.id },
          run: Deferred.await(gate).pipe(Effect.as("completed")),
        })
        const result = yield* tree.finish
        expect(result).toEqual({ directory: tree.state.directory, retained: true, backgroundTaskIDs: [monitor.id] })
        expect(yield* Effect.promise(() => Bun.file(path.join(tree.state.directory, ".git")).exists())).toBe(true)
        yield* Deferred.succeed(gate, undefined)
        expect((yield* jobs.wait({ id: monitor.id })).info?.status).toBe("completed")
      }).pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
    }).pipe(Effect.provide(layer))
  }).pipe(Effect.scoped, Effect.runPromise)
}, 30_000)
