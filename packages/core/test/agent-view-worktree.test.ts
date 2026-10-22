import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Deferred, Effect, Fiber, Layer, Stream } from "effect"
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
import { Git } from "../src/git"
import { AppProcess } from "../src/process"
import { ProjectDirectories } from "../src/project/directories"
import { FSUtil } from "../src/fs-util"
import { AgentViewWorktree } from "../src/session/agent-view-worktree"
import { Location } from "../src/location"
import { LocationServiceMap } from "../src/location-service-map"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionRunnerModel } from "../src/session/runner/model"
import { SessionStore } from "../src/session/store"
import { Snapshot } from "../src/snapshot"
import { Shell } from "../src/shell"
import { SystemContextBuiltIns } from "../src/system-context/builtins"
import { TeamStore } from "../src/team-store"
import { tmpdir } from "./fixture/tmpdir"

const final = (text: string): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.textStart({ id: "text" }),
  LLMEvent.textDelta({ id: "text", text }),
  LLMEvent.textEnd({ id: "text" }),
  LLMEvent.stepFinish({ index: 0, reason: "stop" }),
  LLMEvent.finish({ reason: "stop" }),
]
const calls = (...input: Array<{ id: string; name: string; input: unknown }>): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  ...input.map(LLMEvent.toolCall),
  LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
  LLMEvent.finish({ reason: "tool-calls" }),
]
async function git(directory: string, args: string[]) {
  const child = Bun.spawn(["git", "-C", directory, ...args], { stdout: "pipe", stderr: "pipe" })
  const output = await new Response(child.stdout).text()
  const error = await new Response(child.stderr).text()
  if (await child.exited) throw new Error(error)
  return output.trim()
}

test.each([
  "read",
  "write",
  "absolute",
  "child",
  "two-children",
  "workflow",
  "edit",
  "team",
  "bash",
  "cancel",
  "resume",
  "shutdown",
  "late-child",
  "session-enter",
  ...(process.platform === "win32" ? ["powershell-read" as const] : []),
] as const)(
  "Agent View first write uses the existing execution owner: %s",
  async (scenario) => {
    const requests: LLMRequest[] = []
    const locks: string[] = []
    const stoppedDirectories: string[] = []
    const blocked = Deferred.makeUnsafe<void>()
    const released = Deferred.makeUnsafe<void>()
    const resolved: Array<{ directory: string; configured: boolean }> = []
    await Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const previous = {
            STODEX_FORK_SUBAGENT: process.env.STODEX_FORK_SUBAGENT,
            STODEX_EXPERIMENTAL_AGENT_TEAMS: process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS,
          }
          process.env.STODEX_FORK_SUBAGENT = "0"
          process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = scenario === "team" ? "1" : "0"
          return previous
        }),
        (previous) =>
          Effect.sync(() =>
            Object.entries(previous).forEach(([key, value]) =>
              value === undefined ? delete process.env[key] : (process.env[key] = value),
            ),
          ),
      )
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      const source = path.join(temp.path, "source")
      yield* Effect.promise(async () => {
        await mkdir(source)
        await Bun.write(path.join(source, "seed.txt"), "original\n")
        await git(source, ["init"])
        await git(source, ["config", "user.name", "Worktree Test"])
        await git(source, ["config", "user.email", "worktree@example.test"])
        await git(source, ["add", "."])
        await git(source, ["commit", "-m", "initial"])
        // This local provider/agent configuration is deliberately absent from Git.
        await Bun.write(
          path.join(source, "stodex.json"),
          JSON.stringify({
            autoMemoryEnabled: false,
            autoDreamEnabled: false,
            model: "controlled/worktree",
            ...(scenario === "powershell-read" ? { shell: Shell.acceptable("pwsh") } : {}),
            agents: {
              build: { permissions: [{ action: "*", resource: "*", effect: "allow" }] },
              general: { mode: "subagent", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
            },
          }),
        )
      })
      const location = Location.Ref.make({ directory: AbsolutePath.make(source) })
      const model = Model.make({ id: "worktree", provider: "controlled", route })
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
          Git.node,
          AppProcess.node,
          ProjectDirectories.node,
          FSUtil.node,
          Global.node,
        ]),
        [
          [
            LayerNodePlatform.llmClient,
            Layer.succeed(
              LLMClient.Service,
              LLMClient.Service.of({
                prepare: () => Effect.die("Controlled provider"),
                generate: () => Effect.succeed(LLMResponse.fromEvents(final("Worktree"))!),
                stream: (request) =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      requests.push(request)
                      const turn = requests.filter((item) => item.querySource === request.querySource).length
                      if (scenario === "session-enter" && request.querySource === "repl_main_thread") {
                        if (turn === 1)
                          return Stream.fromIterable(
                            calls({ id: "enter", name: "EnterWorktree", input: { name: "session-proof" } }),
                          )
                        if (turn === 2)
                          return Stream.fromIterable(
                            calls({
                              id: "isolated-write",
                              name: "write",
                              input: { path: "session-result.txt", content: "same provider owner" },
                            }),
                          )
                        if (turn === 3)
                          return Stream.fromIterable(calls({ id: "exit", name: "ExitWorktree", input: { keep: true } }))
                        if (turn === 4)
                          return Stream.fromIterable(
                            calls({
                              id: "source-write",
                              name: "write",
                              input: { path: "after-exit.txt", content: "original cwd" },
                            }),
                          )
                        return Stream.fromIterable(final("Session worktree complete"))
                      }
                      if (request.querySource === "repl_main_thread" && turn > 1)
                        locks.push(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"])))
                      if (request.querySource === "repl_main_thread" && turn === 2 && scenario === "late-child") {
                        yield* Deferred.succeed(blocked, undefined)
                        yield* Deferred.await(released)
                      }
                      if (
                        request.querySource === "repl_main_thread" &&
                        turn === 2 &&
                        (scenario === "cancel" || scenario === "shutdown")
                      ) {
                        yield* Deferred.succeed(blocked, undefined)
                        yield* Effect.never
                      }
                      if (request.querySource === "repl_main_thread" && turn === 3 && scenario === "resume")
                        return Stream.fromIterable(
                          calls({
                            id: "resume-write",
                            name: "write",
                            input: { path: "resumed.txt", content: "same identity" },
                          }),
                        )
                      if (request.querySource === "repl_main_thread" && turn === 2 && scenario === "edit")
                        return Stream.fromIterable(
                          calls({
                            id: "edit",
                            name: "edit",
                            input: { path: "seed.txt", oldString: "original", newString: "isolated" },
                          }),
                        )
                      if (request.querySource === "repl_main_thread" && turn === 1) {
                        if (scenario === "powershell-read")
                          return Stream.fromIterable(
                            calls(
                              ...[1, 2].map((index) => ({
                                id: `read-report-${index}`,
                                name: "bash",
                                input: {
                                  command: `Get-Content -Raw -LiteralPath '${path.join(source, "seed.txt").replaceAll("'", "''")}'`,
                                  description: `Read existing report ${index}`,
                                },
                              })),
                            ),
                          )
                        if (scenario === "read" || scenario === "edit")
                          return Stream.fromIterable(calls({ id: "read", name: "read", input: { path: "seed.txt" } }))
                        if (scenario === "child" || scenario === "two-children" || scenario === "team")
                          return Stream.fromIterable(
                            calls(
                              ...Array.from({ length: scenario === "two-children" ? 2 : 1 }, (_, index) => ({
                                id: `spawn-${index}`,
                                name: "Task",
                                input: {
                                  name: `writer${index}`,
                                  subagent_type: "general",
                                  prompt: `WRITE_${index}`,
                                  description: "Write one result",
                                  ...(scenario === "team" ? {} : { run_in_background: false }),
                                },
                              })),
                            ),
                          )
                        if (scenario === "bash")
                          return Stream.fromIterable(
                            calls({
                              id: "bash-write",
                              name: "bash",
                              input: {
                                command: `node -e "require('node:fs').writeFileSync('result.txt','isolated');console.log(process.cwd())"`,
                                description: "Write inside the isolated cwd",
                                run_in_background: true,
                              },
                            }),
                          )
                        return Stream.fromIterable(
                          calls(
                            {
                              id: "write",
                              name: "write",
                              input: {
                                path: scenario === "absolute" ? path.join(source, "result.txt") : "result.txt",
                                content: "isolated",
                              },
                            },
                            ...(scenario === "write"
                              ? [
                                  {
                                    id: "write-again",
                                    name: "write",
                                    input: { path: "second.txt", content: "same provider" },
                                  },
                                ]
                              : []),
                          ),
                        )
                      }
                      if (
                        request.querySource === "agent:builtin:general" &&
                        (turn === 1 || (scenario === "two-children" && turn === 2))
                      )
                        return Stream.fromIterable(
                          calls({
                            id: `child-write-${turn}`,
                            name: "write",
                            input: { path: `child-${turn}.txt`, content: "isolated child" },
                          }),
                        )
                      if (request.querySource === "repl_main_thread" && turn === 2 && scenario === "write")
                        return Stream.fromIterable(
                          calls({
                            id: "cwd",
                            name: "bash",
                            input: { command: "pwd", description: "Inspect actual cwd" },
                          }),
                        )
                      return Stream.fromIterable(final("Complete"))
                    }),
                  ),
              }),
            ),
          ],
          [
            SessionRunnerModel.node,
            Layer.unwrap(
              Effect.gen(function* () {
                const current = yield* Location.Service
                const config = yield* Config.Service
                const configured = (yield* config.entries()).some(
                  (entry) => entry.type === "document" && entry.info.model === "controlled/worktree",
                )
                return SessionRunnerModel.layerWith(
                  () =>
                    Effect.sync(() => {
                      resolved.push({ directory: current.directory, configured })
                      if (!configured) throw new Error("The source model configuration was lost")
                      return model
                    }),
                  undefined,
                  () => [],
                )
              }),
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
        const sessions = yield* SessionV2.Service
        const execution = yield* SessionExecution.Service
        const store = yield* SessionStore.Service
        const jobs = yield* BackgroundJob.Service
        const root = yield* sessions.create({
          location,
          title: "Worktree",
          agent: AgentV2.ID.make("build"),
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
          metadata: {
            ...(scenario !== "session-enter"
              ? { agentView: { background: true, sourceDirectory: source, createdAt: 12, pinned: false } }
              : {}),
            ...(scenario === "workflow" ? { staticWorkflow: {} } : {}),
          },
        })
        yield* sessions.prompt({
          sessionID: root.id,
          prompt: Prompt.make({ text: "Run requested work", execution: { interactive: true } }),
          resume: false,
        })
        if (scenario === "shutdown") {
          yield* execution.wake(root.id)
          yield* Deferred.await(blocked).pipe(Effect.timeout("20 seconds"))
          stoppedDirectories.push((yield* store.get(root.id))!.location.directory)
          return
        }
        if (scenario === "late-child") {
          const running = yield* sessions.resume(root.id).pipe(Effect.forkScoped)
          yield* Deferred.await(blocked).pipe(Effect.timeout("20 seconds"))
          const child = yield* sessions.create({ parentID: root.id, location: root.location })
          const locations = yield* LocationServiceMap.Service
          yield* Effect.gen(function* () {
            const gate = yield* AgentViewWorktree.make
            yield* gate.run(
              { sessionID: child.id, callID: "late-child", name: "write", args: { path: "late-child.txt" } },
              (current) =>
                Effect.promise(() => Bun.write(path.join(current.location.directory, "late-child.txt"), "late child")),
            )
          }).pipe(Effect.provide(locations.get(root.location).pipe(Layer.orDie)))
          expect((yield* store.get(child.id))?.location).toEqual((yield* store.get(root.id))?.location)
          expect(yield* Effect.promise(() => Bun.file(path.join(source, "late-child.txt")).exists())).toBe(false)
          yield* Deferred.succeed(released, undefined)
          yield* Fiber.join(running)
        } else if (scenario === "cancel") {
          const running = yield* sessions.resume(root.id).pipe(Effect.forkScoped)
          yield* Deferred.await(blocked).pipe(Effect.timeout("20 seconds"))
          yield* execution.interrupt(root.id)
          yield* Fiber.await(running)
        } else yield* sessions.resume(root.id).pipe(Effect.timeout("35 seconds"))
        for (const job of (yield* jobs.list()).filter(
          (job) => job.metadata?.parentSessionId === root.id || job.metadata?.sessionID === root.id,
        ))
          yield* jobs.wait({ id: job.id }).pipe(Effect.timeout("15 seconds"))
        yield* execution.wait(root.id)
        const before = (yield* store.get(root.id))!
        if (scenario === "resume") {
          yield* sessions.prompt({
            sessionID: root.id,
            prompt: Prompt.make({ text: "Write again", execution: { interactive: true } }),
            resume: false,
          })
          yield* sessions.resume(root.id)
          expect((yield* store.get(root.id))?.location).toEqual(before.location)
        }
        const current = (yield* store.get(root.id))!
        const context = yield* sessions.context(root.id)
        const tools = context
          .flatMap((message) => (message.type === "assistant" ? message.content : []))
          .filter((part) => part.type === "tool")
        expect(requests.length).toBeGreaterThan(0)
        expect(resolved.every((item) => item.configured)).toBe(true)
        if (scenario === "session-enter") {
          expect(String(current.location.directory)).toBe(source)
          expect(
            yield* Effect.promise(() =>
              Bun.file(path.join(source, ".claude", "worktrees", "session-proof", "session-result.txt")).text(),
            ),
          ).toBe("same provider owner")
          expect(yield* Effect.promise(() => Bun.file(path.join(source, "session-result.txt")).exists())).toBe(false)
          expect(yield* Effect.promise(() => Bun.file(path.join(source, "after-exit.txt")).text())).toBe("original cwd")
          expect(requests.filter((item) => item.querySource === "repl_main_thread")).toHaveLength(5)
          expect(JSON.stringify(tools)).not.toContain('"status":"error"')
          return
        }
        if (["read", "absolute", "workflow", "powershell-read"].includes(scenario)) {
          expect(String(current.location.directory)).toBe(source)
          if (scenario === "powershell-read") {
            expect(tools).toHaveLength(2)
            for (const tool of tools) {
              expect(tool.state.status).toBe("completed")
              expect(JSON.stringify(tool)).toContain("original")
            }
            expect(requests.filter((item) => item.querySource === "repl_main_thread")).toHaveLength(2)
            expect(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).not.toContain(
              ".claude/worktrees",
            )
          }
          if (scenario === "absolute")
            expect(JSON.stringify(tools)).toContain("original checkout is not a write destination")
          if (scenario === "workflow")
            expect(yield* Effect.promise(() => Bun.file(path.join(source, "result.txt")).text())).toBe("isolated")
          return
        }
        expect(current.location.directory).not.toBe(source)
        expect(resolved.some((item) => item.directory === current.location.directory)).toBe(true)
        expect(yield* Effect.promise(() => Bun.file(path.join(source, "result.txt")).exists())).toBe(false)
        expect(
          yield* Effect.promise(() => Bun.file(path.join(current.location.directory, "stodex.json")).exists()),
        ).toBe(false)
        if (scenario === "write") {
          expect(
            yield* Effect.promise(() => Bun.file(path.join(current.location.directory, "result.txt")).text()),
          ).toBe("isolated")
          expect(
            yield* Effect.promise(() => Bun.file(path.join(current.location.directory, "second.txt")).text()),
          ).toBe("same provider")
          expect(JSON.stringify(tools).replaceAll("\\\\", "/")).toContain(
            current.location.directory.replaceAll("\\", "/"),
          )
          expect(requests.filter((request) => request.querySource === "repl_main_thread")).toHaveLength(3)
        }
        if (scenario === "write" || scenario === "cancel" || scenario === "resume") {
          expect(locks.some((value) => value.includes(`locked stodex:${root.id}:`))).toBe(true)
          expect(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).not.toContain(
            "locked stodex:",
          )
        }
        if (scenario === "resume") {
          expect(tools.find((part) => part.id === "resume-write")).toMatchObject({ state: { status: "completed" } })
          expect(
            yield* Effect.promise(() => Bun.file(path.join(current.location.directory, "resumed.txt")).text()),
          ).toBe("same identity")
        }
        if (scenario === "bash" || scenario === "cancel")
          expect(
            yield* Effect.promise(() => Bun.file(path.join(current.location.directory, "result.txt")).text()),
          ).toBe("isolated")
        if (scenario === "edit") {
          expect(yield* Effect.promise(() => Bun.file(path.join(source, "seed.txt")).text())).toBe("original\n")
          expect(
            (yield* Effect.promise(() =>
              Bun.file(path.join(current.location.directory, "seed.txt")).text(),
            )).replaceAll("\r\n", "\n"),
          ).toBe("isolated\n")
        }
        const children = (yield* jobs.list()).filter((job) => job.metadata?.parentSessionId === root.id)
        for (const child of children) {
          const member = yield* store.get(String(child.metadata?.sessionId) as typeof root.id)
          expect(member?.location).toEqual(current.location)
          expect(child.status).toBe("completed")
        }
        expect(
          (yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).match(/worktree /g),
        ).toHaveLength(2)
      }).pipe(Effect.provide(layer))
      if (scenario === "shutdown") {
        expect(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).not.toContain(
          "locked stodex:",
        )
        expect(yield* Effect.promise(() => Bun.file(path.join(stoppedDirectories[0]!, "result.txt")).text())).toBe(
          "isolated",
        )
      }
    }).pipe(Effect.scoped, Effect.runPromise)
  },
  60_000,
)
