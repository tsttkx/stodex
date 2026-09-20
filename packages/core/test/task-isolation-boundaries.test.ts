import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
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
const call = (id: string, name: string, input: unknown): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.toolCall({ id, name, input }),
  LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
  LLMEvent.finish({ reason: "tool-calls" }),
]

test.each([
  "source-definition",
  "source-tightened",
  "sibling-message",
  "member-isolation",
  "member-definition-isolation",
] as const)(
  "isolated task preserves Core boundaries: %s",
  (scenario) =>
    Effect.gen(function* () {
      const requests: LLMRequest[] = []
      const started = Deferred.makeUnsafe<void>()
      const gate = Deferred.makeUnsafe<void>()
      const peerResumed = Deferred.makeUnsafe<void>()
      const peerGate = Deferred.makeUnsafe<void>()
      const callerFinishing = Deferred.makeUnsafe<void>()
      const member = scenario === "member-isolation" || scenario === "member-definition-isolation"
      const selectedAgent = scenario === "source-definition" ? "source-only" : "general"
      const observedSource = `agent:builtin:${member ? "explore" : selectedAgent}`
      const environment = {
        STODEX_EXPERIMENTAL_AGENT_TEAMS: member ? "1" : "0",
        CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: member ? "1" : "0",
        STODEX_FORK_SUBAGENT: "1",
        STODEX_DISABLE_BACKGROUND_TASKS: "0",
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]))
          for (const [key, value] of Object.entries(environment)) process.env[key] = value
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
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      const source = path.join(temp.path, "source")
      yield* Effect.promise(async () => {
        await mkdir(source)
        await mkdir(path.join(temp.path, "config"))
        await Bun.write(path.join(source, "seed.txt"), "READ_FROM_THE_ISOLATED_CHECKOUT\n")
        await Bun.write(path.join(source, ".gitignore"), ".stodex/\n")
        await Bun.write(
          path.join(temp.path, "config", "stodex.json"),
          JSON.stringify({
            autoMemoryEnabled: false,
            autoDreamEnabled: false,
            agents: Object.fromEntries(
              ["build", "general", "explore", "peer"].map((name) => [
                name,
                {
                  ...(name === "build" ? {} : { mode: "subagent" }),
                  ...(name === "explore" && scenario === "member-definition-isolation"
                    ? { isolation: "worktree" }
                    : {}),
                  permissions: [{ action: "*", resource: "*", effect: "allow" }],
                },
              ]),
            ),
          }),
        )
        for (const args of [
          ["init", "--initial-branch=dev"],
          ["config", "core.autocrlf", "false"],
          ["add", "seed.txt", ".gitignore"],
          [
            "-c",
            "user.name=Isolation boundary",
            "-c",
            "user.email=boundary@example.test",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            "test fixture",
          ],
        ]) {
          const result = Bun.spawnSync(["git", ...args], { cwd: source, stdout: "pipe", stderr: "pipe" })
          expect({ code: result.exitCode, error: result.stderr.toString() }).toMatchObject({ code: 0 })
        }
        if (scenario === "source-definition") {
          await mkdir(path.join(source, ".stodex", "agents"), { recursive: true })
          await Bun.write(
            path.join(source, ".stodex", "agents", "source-only.md"),
            [
              "---",
              "mode: subagent",
              "description: A source-local audit agent",
              "permissions:",
              '  - action: "*"',
              '    resource: "*"',
              "    effect: allow",
              "---",
              "SOURCE_ONLY_AGENT_INSTRUCTIONS",
            ].join("\n"),
          )
        }
      })
      const location = Location.Ref.make({ directory: AbsolutePath.make(source) })
      const model = Model.make({ id: "isolation-boundary", provider: "controlled", route })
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
                prepare: () => Effect.die("The boundary fixture controls provider events directly"),
                stream: (request) =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      requests.push(request)
                      const turn = requests.filter((item) => item.querySource === request.querySource).length
                      if (request.querySource === "repl_main_thread" && turn === 1)
                        return Stream.fromIterable([
                          LLMEvent.stepStart({ index: 0 }),
                          ...(scenario === "sibling-message"
                            ? [
                                LLMEvent.toolCall({
                                  id: "spawn-peer",
                                  name: "Task",
                                  input: {
                                    name: "peer",
                                    subagent_type: "peer",
                                    prompt: "PEER_INITIAL_ASSIGNMENT",
                                    description: "Prepare peer evidence",
                                  },
                                }),
                              ]
                            : []),
                          LLMEvent.toolCall({
                            id: "spawn-boundary",
                            name: "Task",
                            input: {
                              name: "boundary-worker",
                              subagent_type: selectedAgent,
                              prompt: "BOUNDARY_INITIAL_ASSIGNMENT",
                              description: "Inspect isolation boundaries",
                              ...(member ? {} : { isolation: "worktree" }),
                            },
                          }),
                          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
                          LLMEvent.finish({ reason: "tool-calls" }),
                        ])
                      if (member && request.querySource === "agent:builtin:general" && turn === 1)
                        return Stream.fromIterable(
                          call("member-isolated-child", "Task", {
                            name: "isolated-helper",
                            subagent_type: "explore",
                            prompt: "MEMBER_ISOLATED_ASSIGNMENT",
                            description: "Inspect one isolated file",
                            ...(scenario === "member-isolation" ? { isolation: "worktree" } : {}),
                          }),
                        )
                      if (scenario === "source-tightened" && request.querySource === observedSource && turn === 1)
                        return Stream.fromIterable(
                          call("write-before-tighten", "write", {
                            path: "boundary-result.txt",
                            content: "BEFORE_TIGHTEN",
                          }),
                        )
                      if (
                        scenario === "sibling-message" &&
                        request.querySource === "agent:builtin:peer" &&
                        turn === 2
                      ) {
                        yield* Deferred.succeed(peerResumed, undefined)
                        yield* Deferred.await(peerGate)
                      }
                      if (scenario === "sibling-message" && request.querySource === observedSource && turn === 2)
                        return Stream.fromIterable(final("caller-waiting", "REQUESTED_PEER_RESULT")).pipe(
                          Stream.ensuring(Deferred.succeed(callerFinishing, undefined)),
                        )
                      if (
                        !member &&
                        request.querySource === observedSource &&
                        turn === (scenario === "source-tightened" ? 2 : 1)
                      ) {
                        yield* Deferred.succeed(started, undefined)
                        yield* Deferred.await(gate)
                        if (scenario === "source-definition")
                          return Stream.fromIterable(call("boundary-read", "read", { path: "seed.txt" }))
                        if (scenario === "sibling-message")
                          return Stream.fromIterable(
                            call("cross-location-message", "SendMessage", {
                              to: "peer",
                              summary: "Recheck peer evidence",
                              message: "CROSS_LOCATION_FOLLOWUP",
                            }),
                          )
                        return Stream.fromIterable(
                          call("boundary-write", "write", {
                            path: "boundary-result.txt",
                            content: "WRITTEN_ONLY_IN_WORKTREE",
                          }),
                        )
                      }
                      return Stream.fromIterable(
                        final(
                          `${request.querySource}-${turn}`,
                          request.querySource === "agent:builtin:peer"
                            ? turn === 1
                              ? "PEER_INITIAL_RESULT"
                              : "PEER_RESUMED_RESULT"
                            : "BOUNDARY_COMPLETE",
                        ),
                      )
                    }),
                  ),
                generate: () => Effect.succeed(LLMResponse.fromEvents(final("title", "Isolation boundaries"))!),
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
        ],
      )
      yield* Effect.gen(function* () {
        const session = yield* SessionV2.Service
        const execution = yield* SessionExecution.Service
        const store = yield* SessionStore.Service
        const jobs = yield* BackgroundJob.Service
        const database = yield* Database.Service
        const teams = yield* TeamStore.Service
        const locations = yield* LocationServiceMap.Service
        const sourceAgents = yield* AgentV2.Service.pipe(Effect.provide(locations.get(location)))
        if (scenario === "source-definition")
          expect(yield* sourceAgents.get(AgentV2.ID.make("source-only"))).toMatchObject({
            system: "SOURCE_ONLY_AGENT_INSTRUCTIONS",
          })
        const parent = yield* session.create({
          location,
          agent: AgentV2.ID.make("build"),
          title: "Isolation boundaries",
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
        yield* session.prompt({
          sessionID: parent.id,
          prompt: Prompt.make({ text: "Delegate the boundary review", execution: { interactive: true } }),
          resume: false,
        })
        yield* session.resume(parent.id)
        if (member) {
          const job = (yield* jobs.list()).find((item) => item.metadata?.name === "boundary-worker")
          expect(job).toBeDefined()
          if (!job) return yield* Effect.die("The real teammate has no background job")
          expect((yield* jobs.wait({ id: job.id }).pipe(Effect.timeout("15 seconds"))).info?.status).toBe("completed")
          yield* jobs.retrySettlement(job.id)
          const memberID = SessionSchema.ID.make(String(job.metadata?.sessionId))
          const completed = (yield* session.context(memberID))
            .flatMap((message) => (message.type === "assistant" ? message.content : []))
            .find((part) => part.type === "tool" && part.id === "member-isolated-child")
          expect(completed).toMatchObject({ state: { status: "completed" } })
          expect((yield* session.list()).filter((child) => child.parentID === memberID)).toHaveLength(1)
          expect(requests.filter((request) => request.querySource === "agent:builtin:explore")).toHaveLength(1)
          const isolated = (yield* jobs.list()).filter((item) => item.metadata?.ordinaryTask === true)
          expect(isolated).toHaveLength(1)
          expect(isolated[0]).toMatchObject({
            status: "completed",
            metadata: { background: false, foregroundOnly: true },
          })
          expect((yield* SessionAgentTask.get(database.db, isolated[0]!.id))?.outcome?.worktree?.retained).toBe(false)
          expect((yield* teams.findBySession(parent.id))?.members).toHaveLength(2)
          expect(yield* Effect.promise(() => Bun.file(path.join(source, "boundary-result.txt")).exists())).toBe(false)
          return
        }
        yield* Deferred.await(started).pipe(
          Effect.timeout("15 seconds"),
          Effect.catchCause(() =>
            Effect.gen(function* () {
              return yield* Effect.die({
                reason: "The expected boundary child never reached the actual provider",
                jobs: yield* jobs.list(),
                messages: yield* session.context(parent.id),
              })
            }),
          ),
        )
        const job = (yield* jobs.list()).find((item) => item.metadata?.name === "boundary-worker")
        expect(job).toBeDefined()
        if (!job) return yield* Effect.die("The real boundary task has no background job")
        const memberID = SessionSchema.ID.make(String(job.metadata?.sessionId))
        const child = yield* store.get(memberID)
        expect(child).toBeDefined()
        if (!child) return yield* Effect.die("The provider's child Session is unavailable")
        const directory = child.location.directory
        expect(directory).not.toBe(source)
        expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".git")).text())).toStartWith("gitdir: ")
        const first = requests.find((request) => request.querySource === observedSource)!
        if (scenario === "source-definition") {
          expect(JSON.stringify(first.system)).toContain("SOURCE_ONLY_AGENT_INSTRUCTIONS")
          expect(
            yield* Effect.promise(() => Bun.file(path.join(directory, ".stodex", "agents", "source-only.md")).exists()),
          ).toBe(false)
        }
        if (scenario === "source-tightened") {
          expect(first.tools?.some((tool) => tool.name === "write")).toBe(true)
          expect(
            (yield* session.context(child.id))
              .flatMap((message) => (message.type === "assistant" ? message.content : []))
              .find((part) => part.type === "tool" && part.id === "write-before-tighten"),
          ).toMatchObject({ state: { status: "completed" } })
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "boundary-result.txt")).text())).toBe(
            "BEFORE_TIGHTEN",
          )
          yield* sourceAgents.transform((draft) =>
            draft.update(AgentV2.ID.make("general"), (agent) => {
              agent.permissions.push({ action: "edit", resource: "*", effect: "deny" })
            }),
          )
        }
        if (scenario === "sibling-message") {
          const peer = (yield* jobs.list()).find((item) => item.metadata?.name === "peer")
          expect(peer).toBeDefined()
          if (!peer) return yield* Effect.die("The peer was not launched through Task")
          expect((yield* jobs.wait({ id: peer.id }).pipe(Effect.timeout("10 seconds"))).info?.status).toBe("completed")
          yield* jobs.retrySettlement(peer.id)
          expect((yield* store.get(SessionSchema.ID.make(String(peer.metadata?.sessionId))))?.location.directory).toBe(
            AbsolutePath.make(source),
          )
        }
        yield* Deferred.succeed(gate, undefined)
        if (scenario === "sibling-message") {
          yield* Deferred.await(peerResumed).pipe(Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.gen(function* () {
              return yield* Effect.die({
                reason: "The peer did not resume after the cross-worktree message",
                jobs: yield* jobs.list(),
                messages: yield* session.context(child.id),
              })
            }),
          }))
          yield* Deferred.await(callerFinishing).pipe(Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.die("The isolated sender did not finish its post-message provider turn"),
          }))
          expect((yield* jobs.get(job.id))?.status).toBe("running")
          expect((yield* execution.active).has(child.id)).toBe(true)
          const resumedPeer = (yield* jobs.list()).filter((item) => item.metadata?.name === "peer").at(-1)
          expect(resumedPeer).toBeDefined()
          if (!resumedPeer) return yield* Effect.die("The peer has no resumed background job")
          expect(yield* SessionAgentTask.get(database.db, resumedPeer.id)).toMatchObject({
            reportTo: { sessionID: child.id, taskID: job.id },
          })
          yield* Deferred.succeed(peerGate, undefined)
        }
        expect((yield* jobs.wait({ id: job.id }).pipe(Effect.timeout("20 seconds"))).info?.status).toBe("completed")
        yield* jobs.retrySettlement(job.id)
        yield* execution.wait(parent.id).pipe(Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () => Effect.die("The parent did not settle after isolated Task completion"),
        }))
        expect(yield* SessionAgentTask.latest(database.db, child.id)).toMatchObject({
          state: "settled",
          query: { isolation: "worktree" },
        })
        const content = (yield* session.context(child.id)).flatMap((message) =>
          message.type === "assistant" ? message.content : [],
        )
        const childRequests = requests.filter((request) => request.querySource === observedSource)
        expect(childRequests).toHaveLength(scenario === "source-definition" ? 2 : 3)
        expect(yield* Effect.promise(() => Bun.file(path.join(source, "boundary-result.txt")).exists())).toBe(false)
        if (scenario === "source-definition") {
          expect(content.find((part) => part.type === "tool" && part.id === "boundary-read")).toMatchObject({
            state: { status: "completed" },
          })
          expect(JSON.stringify(childRequests[1]!.messages)).toContain("READ_FROM_THE_ISOLATED_CHECKOUT")
        }
        if (scenario === "source-tightened") {
          const write = content.find((part) => part.type === "tool" && part.id === "boundary-write")
          expect(write).toMatchObject({ state: { status: "error" } })
          // Permission checks reject the call before WriteTool can mutate the checkout.
          expect(JSON.stringify(write)).toContain("Permission to use write has been denied")
          expect(JSON.stringify(write)).not.toContain("Invalid tool input")
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "boundary-result.txt")).text())).toBe(
            "BEFORE_TIGHTEN",
          )
        }
        if (scenario === "sibling-message") {
          expect(content.find((part) => part.type === "tool" && part.id === "cross-location-message")).toMatchObject({
            state: { status: "completed" },
          })
          const peerRequests = requests.filter((request) => request.querySource === "agent:builtin:peer")
          expect(peerRequests).toHaveLength(2)
          expect(JSON.stringify(peerRequests[1]!.messages)).toContain("CROSS_LOCATION_FOLLOWUP")
          expect(JSON.stringify(childRequests[1]!.messages)).not.toContain("PEER_RESUMED_RESULT")
          expect(JSON.stringify(childRequests[2]!.messages)).toContain("PEER_RESUMED_RESULT")
          expect((yield* jobs.list()).filter((item) => item.metadata?.name === "peer")).toHaveLength(2)
        }
        expect((yield* execution.active).has(child.id)).toBe(false)
      }).pipe(
        Effect.ensuring(Deferred.succeed(gate, undefined)),
        Effect.ensuring(Deferred.succeed(peerGate, undefined)),
        Effect.provide(layer),
      )
    }).pipe(Effect.scoped, Effect.runPromise),
  60_000,
)
