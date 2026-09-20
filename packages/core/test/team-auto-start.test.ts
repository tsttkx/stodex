import { expect, test } from "bun:test"
import path from "node:path"
import { eq } from "drizzle-orm"
import { Deferred, Effect, Fiber, Layer, Stream } from "effect"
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
import { SessionAgentTask } from "../src/session/agent-task"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionRunnerModel } from "../src/session/runner/model"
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

type Case = {
  label: string
  interactive: boolean
  enabled?: boolean
  name?: string
  fork?: boolean
  prelude?: boolean
  workflow?: "staticWorkflow" | "dynamicWorkflow"
  count?: number
  member?: "foreground" | "definition-background" | "explicit-background"
  isolation?: "worktree"
  definitionIsolation?: boolean
  repository?: boolean
  isolationError?: boolean
  teammate: boolean
}

const cases: Case[] = [
  {
    label: "interactive named call creates a teammate",
    interactive: true,
    enabled: true,
    name: "worker",
    teammate: true,
  },
  {
    label: "same-name calls retain one lead and two distinct teammates",
    interactive: true,
    enabled: true,
    name: "worker",
    count: 2,
    teammate: true,
  },
  {
    label: "interactive unnamed call keeps an ordinary task under the initialized lead",
    interactive: true,
    enabled: true,
    teammate: false,
  },
  {
    label: "disabled feature keeps a named call ordinary",
    interactive: true,
    enabled: false,
    name: "worker",
    teammate: false,
  },
  { label: "the feature is disabled when its flag is absent", interactive: true, name: "worker", teammate: false },
  {
    label: "headless named call stays ordinary with the feature enabled",
    interactive: false,
    enabled: true,
    name: "worker",
    teammate: false,
  },
  {
    label: "named fork stays ordinary and inherits parent history",
    interactive: true,
    enabled: true,
    name: "fork-review",
    fork: true,
    teammate: false,
  },
  {
    label: "an existing lead can create an unnamed ordinary task",
    interactive: true,
    enabled: true,
    prelude: true,
    teammate: false,
  },
  {
    label: "an existing lead can create an ordinary fork",
    interactive: true,
    enabled: true,
    name: "fork-review",
    fork: true,
    prelude: true,
    teammate: false,
  },
  {
    label: "an initialized lead keeps a later headless named call ordinary",
    interactive: false,
    enabled: true,
    name: "headless-worker",
    prelude: true,
    teammate: false,
  },
  {
    label: "call isolation runs an ordinary child in a real Git worktree",
    interactive: true,
    enabled: true,
    name: "isolated-worker",
    isolation: "worktree",
    repository: true,
    teammate: false,
  },
  {
    label: "an existing lead can run an ordinary isolated child",
    interactive: true,
    enabled: true,
    name: "isolated-worker",
    isolation: "worktree",
    repository: true,
    prelude: true,
    teammate: false,
  },
  {
    label: "call isolation fails explicitly outside Git without creating a teammate",
    interactive: true,
    enabled: true,
    name: "isolated-worker",
    isolation: "worktree",
    isolationError: true,
    teammate: false,
  },
  {
    label: "definition isolation does not turn a named teammate into a worktree subagent",
    interactive: true,
    enabled: true,
    name: "definition-worker",
    definitionIsolation: true,
    repository: true,
    teammate: true,
  },
  ...(["foreground", "definition-background", "explicit-background"] as const).map((member) => ({
    label: `teammate ordinary child: ${member}`,
    interactive: true,
    enabled: true,
    name: "worker",
    member,
    teammate: true,
  })),
  ...(["staticWorkflow", "dynamicWorkflow"] as const).flatMap((workflow) => [
    {
      label: `${workflow} preserves its named task route`,
      interactive: true,
      enabled: true,
      name: "workflow-worker",
      workflow,
      teammate: false,
    },
    {
      label: `${workflow} ignores an existing lead membership`,
      interactive: true,
      enabled: true,
      name: "workflow-worker",
      workflow,
      prelude: true,
      teammate: false,
    },
  ]),
]

test.each(cases)(
  "automatic Team routing: $label",
  (scenario) =>
    Effect.gen(function* () {
      const requests: LLMRequest[] = []
      const helperStarted = Deferred.makeUnsafe<void>()
      const helperGate = Deferred.makeUnsafe<void>()
      const isolationStarted = Deferred.makeUnsafe<void>()
      const isolationGate = Deferred.makeUnsafe<void>()
      const count = scenario.count ?? 1
      const batches = [
        ...(scenario.prelude ? [final("initialized-lead", "Ready to coordinate")] : []),
        [
          LLMEvent.stepStart({ index: 0 }),
          ...Array.from({ length: count }, (_, index) =>
            LLMEvent.toolCall({
              id: `launch-${index}`,
              name: "Task",
              input: {
                prompt: `CHILD_ASSIGNMENT_${index}`,
                description: "Review launch routing",
                subagent_type: scenario.fork ? "fork" : "general",
                ...(scenario.name ? { name: scenario.name } : {}),
                ...(scenario.isolation ? { isolation: scenario.isolation } : {}),
              },
            }),
          ),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
      ]
      const settings = {
        STODEX_EXPERIMENTAL_AGENT_TEAMS: undefined,
        CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: scenario.enabled === undefined ? undefined : scenario.enabled ? "1" : "0",
        STODEX_FORK_SUBAGENT: scenario.interactive && scenario.member !== "explicit-background" ? "1" : "0",
        STODEX_DISABLE_BACKGROUND_TASKS: "0",
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]))
          for (const [key, value] of Object.entries(settings)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
          }
          return previous
        }),
        (previous) =>
          Effect.sync(() => {
            for (const [key, value] of Object.entries(previous)) {
              if (value === undefined) delete process.env[key]
              else process.env[key] = value
            }
          }),
      )
      yield* Effect.addFinalizer(() => Deferred.succeed(helperGate, undefined))
      yield* Effect.addFinalizer(() => Deferred.succeed(isolationGate, undefined))
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      if (scenario.repository) {
        yield* Effect.promise(() => Bun.write(path.join(temp.path, "team-routing.txt"), "COMMITTED_ROUTING_SEED\n"))
        yield* Effect.sync(() => {
          for (const args of [
            ["init", "--initial-branch=dev"],
            ["config", "core.autocrlf", "false"],
            ["add", "team-routing.txt"],
            [
              "-c",
              "user.name=Team routing test",
              "-c",
              "user.email=team-routing@example.test",
              "-c",
              "commit.gpgsign=false",
              "commit",
              "-m",
              "test fixture",
            ],
          ]) {
            const result = Bun.spawnSync(["git", ...args], { cwd: temp.path, stdout: "pipe", stderr: "pipe" })
            expect({ code: result.exitCode, error: result.stderr.toString() }).toMatchObject({ code: 0 })
          }
        })
      }
      const location = Location.Ref.make({ directory: AbsolutePath.make(temp.path) })
      const model = Model.make({ id: "automatic-team", provider: "controlled", route })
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
                prepare: () => Effect.die("The controlled Team routing provider does not prepare HTTP"),
                stream: (request) =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      requests.push(request)
                      const turn = requests.filter((item) => item.querySource === request.querySource).length
                      if (
                        scenario.isolation &&
                        !scenario.isolationError &&
                        request.querySource === "agent:builtin:general"
                      ) {
                        yield* Deferred.succeed(isolationStarted, undefined)
                        yield* Deferred.await(isolationGate)
                      }
                      if (scenario.member && request.querySource === "agent:builtin:general" && turn === 1)
                        return Stream.fromIterable([
                          LLMEvent.stepStart({ index: 0 }),
                          LLMEvent.toolCall({
                            id: "member-helper",
                            name: "Task",
                            input: {
                              name: "helper",
                              subagent_type: "explore",
                              prompt: "MEMBER_HELPER_ASSIGNMENT",
                              description: "Inspect one detail",
                              ...(scenario.member === "explicit-background" ? { run_in_background: true } : {}),
                            },
                          }),
                          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
                          LLMEvent.finish({ reason: "tool-calls" }),
                        ])
                      if (scenario.member === "foreground" && request.querySource === "agent:builtin:explore") {
                        yield* Deferred.succeed(helperStarted, undefined)
                        yield* Deferred.await(helperGate)
                      }
                      return Stream.fromIterable(
                        request.querySource === "repl_main_thread" && batches.length
                          ? batches.shift()!
                          : final(`${request.querySource}-${requests.length}`, "ROUTING_RESULT"),
                      )
                    }),
                  ),
                generate: () => Effect.succeed(LLMResponse.fromEvents(final("title", "Automatic Team routing"))!),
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
                      path: path.join(temp.path, "config.json"),
                      info: new Config.Info({
                        autoMemoryEnabled: false,
                        autoDreamEnabled: false,
                      }),
                    }),
                  ]),
              }),
            ),
          ],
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
        const teams = yield* TeamStore.Service
        const store = yield* SessionStore.Service
        yield* agents.transform((draft) => {
          for (const name of ["build", "general", "explore"])
            draft.update(AgentV2.ID.make(name), (agent) => {
              if (name !== "build") agent.mode = "subagent"
              agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
              if (name === "explore" && scenario.member === "definition-background") agent.background = true
              if (name === "general" && scenario.definitionIsolation) agent.isolation = "worktree"
            })
        })
        const parent = yield* session.create({
          location,
          agent: AgentV2.ID.make("build"),
          title: "Automatic Team routing",
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
          ...(scenario.workflow && !scenario.prelude
            ? { metadata: { [scenario.workflow]: { runID: "unchanged-workflow" } } }
            : {}),
        })
        expect(yield* teams.findBySession(parent.id)).toBeUndefined()
        if (scenario.prelude) {
          yield* session.prompt({
            sessionID: parent.id,
            prompt: Prompt.make({ text: "PARENT_PRIVATE_HISTORY", execution: { interactive: true } }),
            resume: false,
          })
          yield* session.resume(parent.id)
          const initialized = yield* teams.findBySession(parent.id)
          expect(initialized?.leadSessionID).toBe(parent.id)
          expect(initialized?.members).toHaveLength(1)
          if (scenario.workflow)
            yield* database.db
              .update(SessionTable)
              .set({
                metadata: {
                  ...(yield* session.get(parent.id)).metadata,
                  [scenario.workflow]: { runID: "unchanged-workflow" },
                },
              })
              .where(eq(SessionTable.id, parent.id))
              .run()
              .pipe(Effect.orDie)
        }
        yield* session.prompt({
          sessionID: parent.id,
          prompt: Prompt.make({
            text: "PARENT_PRIVATE_HISTORY Delegate the launch audit",
            execution: { interactive: scenario.interactive },
          }),
          resume: false,
        })
        if (scenario.member === "foreground") {
          const draining = yield* session.resume(parent.id).pipe(Effect.forkChild)
          yield* Deferred.await(helperStarted).pipe(Effect.timeout("10 seconds"))
          expect(requests.filter((request) => request.querySource === "agent:builtin:general")).toHaveLength(1)
          expect((yield* teams.findBySession(parent.id))?.members).toHaveLength(2)
          yield* Deferred.succeed(helperGate, undefined)
          yield* Fiber.join(draining)
        } else if (scenario.isolation && !scenario.isolationError) {
          const draining = yield* session.resume(parent.id).pipe(Effect.forkChild)
          yield* Deferred.await(isolationStarted).pipe(Effect.timeout("10 seconds"))
          const isolated = (yield* session.list()).find((child) => child.parentID === parent.id)
          expect(isolated).toBeDefined()
          if (!isolated) return yield* Effect.die("The isolated provider has no durable child Session")
          expect(isolated.location.directory).not.toBe(parent.location.directory)
          expect(
            yield* Effect.promise(() => Bun.file(path.join(isolated.location.directory, "team-routing.txt")).text()),
          ).toBe("COMMITTED_ROUTING_SEED\n")
          expect(
            yield* Effect.promise(() => Bun.file(path.join(isolated.location.directory, ".git")).text()),
          ).toStartWith("gitdir: ")
          expect(yield* teams.findBySession(isolated.id)).toBeUndefined()
          expect(yield* SessionAgentTask.latest(database.db, isolated.id)).toBeDefined()
          yield* Deferred.succeed(isolationGate, undefined)
          yield* Fiber.join(draining)
        } else yield* session.resume(parent.id)
        const launches = (yield* session.context(parent.id))
          .flatMap((message) => (message.type === "assistant" ? message.content : []))
          .filter((part) => part.type === "tool" && part.id.startsWith("launch-"))
        expect(launches).toHaveLength(count)
        if (scenario.isolationError) {
          expect(launches[0]).toMatchObject({ state: { status: "completed" } })
          const failed = (yield* jobs.list()).find(
            (job) => job.metadata?.parentSessionId === parent.id && job.metadata?.ordinaryTask === true,
          )
          expect(failed).toBeDefined()
          if (!failed) return yield* Effect.die("The failed isolated task has no ordinary background job")
          const outcome = yield* jobs.wait({ id: failed.id }).pipe(Effect.timeout("10 seconds"))
          expect(outcome.info?.status).toBe("error")
          expect(outcome.info?.error).toContain("isolation: worktree requires a Git repository")
          yield* jobs.retrySettlement(failed.id)
          const task = yield* SessionAgentTask.get(database.db, failed.id)
          expect(task).toMatchObject({ state: "settled", outcome: { status: "failed" } })
          expect(task?.notification?.prompt.text).toContain("<status>failed</status>")
          expect(requests.filter((request) => request.querySource?.startsWith("agent:"))).toHaveLength(0)
          expect((yield* teams.findBySession(parent.id))?.members).toHaveLength(1)
          expect((yield* jobs.list()).filter((job) => job.metadata?.teamTask === true)).toHaveLength(0)
          return
        }
        for (const launch of launches) expect(launch).toMatchObject({ state: { status: "completed" } })
        const launchedJobs = (yield* jobs.list()).filter(
          (job) => job.type === "task" && job.metadata?.parentSessionId === parent.id,
        )
        for (const job of launchedJobs) {
          expect((yield* jobs.wait({ id: job.id }).pipe(Effect.timeout("10 seconds"))).info).toMatchObject({ status: "completed" })
          yield* jobs.retrySettlement(job.id)
        }
        yield* execution.wait(parent.id).pipe(Effect.timeout("10 seconds"))
        const children = (yield* session.list()).filter((child) => child.parentID === parent.id)
        expect(children).toHaveLength(count)
        const childRequests = requests.filter(
          (request) => request.querySource === `agent:builtin:${scenario.fork ? "build" : "general"}`,
        )
        expect(childRequests).toHaveLength(scenario.member ? 2 : count)
        for (const request of childRequests) {
          expect(JSON.stringify(request.messages)).toContain("CHILD_ASSIGNMENT_")
          if (!scenario.workflow)
            expect(JSON.stringify(request.messages).includes("PARENT_PRIVATE_HISTORY")).toBe(scenario.fork === true)
        }
        const team = yield* teams.findBySession(parent.id)
        if (scenario.enabled && (scenario.prelude || (scenario.interactive && !scenario.workflow))) {
          expect(team?.leadSessionID).toBe(parent.id)
          expect(team?.members).toHaveLength(1 + (scenario.teammate ? count : 0))
          if (scenario.count) expect(new Set(team?.members.map((member) => member.name)).size).toBe(count + 1)
        } else {
          expect(team).toBeUndefined()
        }
        for (const child of children) {
          const membership = yield* teams.findBySession(child.id)
          const ledger = yield* SessionAgentTask.latest(database.db, child.id)
          const transcript = yield* store.forkTranscript(child.id)
          if (scenario.teammate) {
            expect(child.location.directory).toBe(parent.location.directory)
            expect(membership?.name).toBe(team?.name)
            expect(membership?.members.find((member) => member.sessionID === child.id)?.status).toBe("idle")
            expect(ledger).toBeUndefined()
            expect(transcript?.contextMode).toBe("fresh")
          } else {
            expect(membership).toBeUndefined()
            if (scenario.workflow) expect(ledger).toBeUndefined()
            else {
              expect(ledger).toMatchObject({ childID: child.id, state: "settled" })
              expect(transcript?.contextMode).toBe(scenario.fork ? "fork" : "fresh")
            }
          }
          expect((yield* execution.active).has(child.id)).toBe(false)
          if (scenario.member) {
            const call = (yield* session.context(child.id))
              .flatMap((message) => (message.type === "assistant" ? message.content : []))
              .find((part) => part.type === "tool" && part.id === "member-helper")
            const nested = (yield* session.list()).filter((candidate) => candidate.parentID === child.id)
            const helperRequests = requests.filter((request) => request.querySource === "agent:builtin:explore")
            if (scenario.member === "foreground") {
              expect(call).toMatchObject({ state: { status: "completed" } })
              expect(nested).toHaveLength(1)
              expect(helperRequests).toHaveLength(1)
              expect(JSON.stringify(helperRequests[0]!.messages)).toContain("MEMBER_HELPER_ASSIGNMENT")
              expect(JSON.stringify(helperRequests[0]!.messages)).not.toContain("PARENT_PRIVATE_HISTORY")
              expect(yield* teams.findBySession(nested[0]!.id)).toBeUndefined()
              expect(yield* SessionAgentTask.latest(database.db, nested[0]!.id)).toBeUndefined()
              expect((yield* store.forkTranscript(nested[0]!.id))?.contextMode).toBe("fresh")
              expect((yield* execution.active).has(nested[0]!.id)).toBe(false)
            } else {
              expect(call).toMatchObject({ state: { status: "error" } })
              expect(JSON.stringify(call)).toContain("Teammate subagents cannot run in the background")
              expect(JSON.stringify(call)).not.toContain("Invalid tool input")
              expect(nested).toHaveLength(0)
              expect(helperRequests).toHaveLength(0)
            }
          }
        }
        expect(launchedJobs.filter((job) => job.metadata?.teamTask === true)).toHaveLength(
          scenario.teammate ? count : 0,
        )
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.runPromise),
  30_000,
)
