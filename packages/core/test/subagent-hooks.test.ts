import { expect, test } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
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
import { SessionStore } from "../src/session/store"
import { SessionSchema } from "../src/session/schema"
import { Snapshot } from "../src/snapshot"
import { SystemContextBuiltIns } from "../src/system-context/builtins"
import { TeamStore } from "../src/team-store"
import { tmpdir } from "./fixture/tmpdir"

const finish = (id: string, text: string): LLMEvent[] => [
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
const HookRecord = Schema.Struct({
  session_id: SessionSchema.ID,
  hook_event_name: Schema.String,
  agent_id: Schema.String.pipe(Schema.optional),
  agent_transcript_path: Schema.String.pipe(Schema.optional),
  last_assistant_message: Schema.String.pipe(Schema.optional),
  stop_hook_active: Schema.Boolean.pipe(Schema.optional),
  tool_name: Schema.String.pipe(Schema.optional),
})
const decodeHookRecord = (text: string) =>
  Schema.decodeUnknownSync(HookRecord)(Schema.decodeUnknownSync(Schema.UnknownFromJsonString)(text))

test.each([
  "definition-stop",
  "global-stop",
  "pre-tool",
  "pre-tool-native",
  "team-stop",
  "cancel-stop",
  "prompt-stop",
  "agent-stop",
  "agent-worktree",
] as const)(
  "real subagent hooks preserve execution boundaries: %s",
  (scenario) =>
    Effect.gen(function* () {
      const preTool = scenario.startsWith("pre-tool")
      const evaluated = scenario === "prompt-stop" || scenario === "agent-stop" || scenario === "agent-worktree"
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      const environment = {
        STODEX_EXPERIMENTAL_AGENT_TEAMS: scenario === "team-stop" ? "1" : "0",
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
      if (scenario === "agent-worktree")
        yield* Effect.promise(async () => {
          await Bun.write(path.join(temp.path, "README.md"), "Hook worktree fixture")
          for (const args of [
            ["init", "--quiet"],
            ["add", "README.md"],
            [
              "-c",
              "user.name=Hook test",
              "-c",
              "user.email=hook@example.test",
              "-c",
              "core.hooksPath=.git/no-hooks",
              "commit",
              "--quiet",
              "-m",
              "Initial fixture",
            ],
          ]) {
            const process = Bun.spawn(["git", ...args], { cwd: temp.path, stdout: "ignore", stderr: "pipe" })
            const error = await new Response(process.stderr).text()
            if ((await process.exited) !== 0) throw new Error(error)
          }
        })
      const hookLog = path.join(temp.path, "hook-log.jsonl")
      const script = path.join(temp.path, "gate.ts")
      const hookEntered = yield* Deferred.make<typeof HookRecord.Type>()
      const hookGate = yield* Deferred.make<void>()
      const server =
        scenario === "cancel-stop"
          ? yield* Effect.acquireRelease(
              Effect.sync(() =>
                Bun.serve({
                  hostname: "127.0.0.1",
                  port: 0,
                  fetch: async (request) => {
                    await Effect.runPromise(Deferred.succeed(hookEntered, decodeHookRecord(await request.text())))
                    await Effect.runPromise(Deferred.await(hookGate))
                    return Response.json({ decision: "block", reason: "LATE_HOOK_MUST_NOT_RESUME" })
                  },
                }),
              ),
              (server) =>
                Deferred.succeed(hookGate, undefined).pipe(Effect.andThen(Effect.sync(() => server.stop(true)))),
            )
          : undefined
      const hook = evaluated
        ? {
            type: scenario === "prompt-stop" ? ("prompt" as const) : ("agent" as const),
            prompt: "Verify the completed review. $ARGUMENTS",
          }
        : server
          ? { type: "http" as const, url: `http://127.0.0.1:${server.port}/stop` }
          : {
              type: "command" as const,
              command: `bun "${script.replaceAll("\\", "/")}" "${hookLog.replaceAll("\\", "/")}"`,
            }
      yield* Effect.promise(async () => {
        await Bun.write(
          script,
          `import { appendFileSync } from "node:fs";
const input = JSON.parse(await Bun.stdin.text());
appendFileSync(process.argv[2], JSON.stringify(input) + "\\n");
if (input.hook_event_name === "PreToolUse" || (input.last_assistant_message === "NEEDS_FIX" && !input.stop_hook_active)) {
  console.error("QUALITY_GATE_REQUIRES_FIX");
  process.exit(2);
}
`,
        )
        await Bun.write(
          path.join(temp.path, "config", "stodex.json"),
          JSON.stringify({
            autoMemoryEnabled: false,
            autoDreamEnabled: false,
            agents: { build: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } },
            ...(scenario === "global-stop" && hook.type === "command"
              ? {
                  hooks: {
                    SubagentStop: [
                      { matcher: "reviewer", hooks: [hook] },
                      { matcher: "unrelated-agent", hooks: [{ ...hook, command: `${hook.command} unmatched-agent` }] },
                    ],
                  },
                }
              : {}),
          }),
        )
        await Bun.write(
          path.join(temp.path, ".stodex", "agents", "reviewer.md"),
          `---\n${JSON.stringify(
            {
              name: "reviewer",
              mode: "subagent",
              description: "Check hook boundaries",
              permissions: [{ action: "*", resource: "*", effect: "allow" }],
              ...(scenario !== "global-stop"
                ? {
                    hooks: {
                      [preTool ? "PreToolUse" : "Stop"]: [
                        {
                          matcher: preTool ? (scenario === "pre-tool-native" ? "write" : "^(Write|Edit)$") : undefined,
                          hooks: [hook],
                        },
                      ],
                    },
                  }
                : {}),
            },
            null,
            2,
          )}\n---\nVerify the requested work.`,
        )
      })
      const requests: LLMRequest[] = []
      const evaluations: LLMRequest[] = []
      const repaired = yield* Deferred.make<void>()
      const model = Model.make({ id: "hook-test", provider: "controlled", route })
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
                prepare: () => Effect.die("Unexpected network preparation"),
                stream: (request) =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      requests.push(request)
                      if (request.querySource === "hook_agent") {
                        evaluations.push(request)
                        expect(request.tools.some((tool) => tool.name === "Task")).toBe(false)
                        expect(request.tools.some((tool) => tool.name === "StructuredOutput")).toBe(true)
                        return Stream.fromIterable(
                          call(
                            `hook-result-${evaluations.length}`,
                            "StructuredOutput",
                            evaluations.length === 1
                              ? { ok: false, reason: "QUALITY_GATE_REQUIRES_FIX" }
                              : { ok: true },
                          ),
                        )
                      }
                      const turn = requests.filter((item) => item.querySource === request.querySource).length
                      if (request.querySource === "repl_main_thread")
                        return Stream.fromIterable(
                          turn === 1
                            ? call("launch-review", "Task", {
                                name: "reviewer",
                                subagent_type: "reviewer",
                                description: "Verify hook gates",
                                prompt: "REVIEW_ASSIGNMENT",
                                ...(scenario === "agent-worktree" ? { isolation: "worktree" } : {}),
                              })
                            : preTool && turn === 2
                              ? call("parent-write", "write", {
                                  path: path.join(temp.path, "parent.txt"),
                                  content: "PARENT_WRITE_ALLOWED",
                                })
                              : finish(`main-${turn}`, "MAIN_ACCEPTED"),
                        )
                      if (request.querySource === "agent:builtin:reviewer") {
                        if (preTool)
                          return Stream.fromIterable(
                            turn === 1
                              ? call("child-write", "write", {
                                  path: path.join(temp.path, "child.txt"),
                                  content: "CHILD_WRITE_MUST_BE_BLOCKED",
                                })
                              : finish(`child-${turn}`, "CHILD_BLOCK_OBSERVED"),
                          )
                        if (turn > 1) {
                          expect(JSON.stringify(request.messages)).toContain("QUALITY_GATE_REQUIRES_FIX")
                          yield* Deferred.succeed(repaired, undefined)
                        }
                        return Stream.fromIterable(finish(`child-${turn}`, turn === 1 ? "NEEDS_FIX" : "FIXED_RESULT"))
                      }
                      return Stream.fromIterable(finish("unused", "Unused helper"))
                    }),
                  ),
                generate: (request) =>
                  Effect.sync(() => {
                    if (request.querySource !== "hook_prompt")
                      return LLMResponse.fromEvents(finish("title", "Hook verification"))!
                    evaluations.push(request)
                    expect(request.responseFormat).toMatchObject({ type: "json" })
                    return LLMResponse.fromEvents(
                      finish(
                        `prompt-hook-${evaluations.length}`,
                        JSON.stringify(
                          evaluations.length === 1 ? { ok: false, reason: "QUALITY_GATE_REQUIRES_FIX" } : { ok: true },
                        ),
                      ),
                    )!
                  }),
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
        const sessions = yield* SessionV2.Service
        const jobs = yield* BackgroundJob.Service
        const database = yield* Database.Service
        const execution = yield* SessionExecution.Service
        const parent = yield* sessions.create({
          location: Location.Ref.make({ directory: AbsolutePath.make(temp.path) }),
          agent: AgentV2.ID.make("build"),
          title: "Hook test",
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
        yield* sessions.prompt({
          sessionID: parent.id,
          prompt: Prompt.make({ text: "Delegate review", execution: { interactive: scenario === "team-stop" } }),
          resume: false,
        })
        if (scenario === "cancel-stop") {
          const running = yield* sessions.resume(parent.id).pipe(Effect.forkChild)
          const entered = yield* Deferred.await(hookEntered)
          const before = (yield* jobs.list()).find((job) => job.metadata?.ordinaryTask === true)
          expect(before?.status).toBe("running")
          if (!before) return yield* Effect.die("Expected a running ordinary task")
          expect((yield* SessionAgentTask.get(database.db, before.id))?.outcome).toBeUndefined()
          yield* execution.interrupt(entered.session_id)
          yield* Deferred.succeed(hookGate, undefined)
          yield* Fiber.join(running)
          expect((yield* jobs.get(before.id))?.status).toBe("cancelled")
          expect((yield* SessionAgentTask.get(database.db, before.id))?.outcome?.status).toBe("cancelled")
          expect((yield* execution.active).has(entered.session_id)).toBe(false)
          expect(requests.filter((request) => request.querySource === "agent:builtin:reviewer")).toHaveLength(1)
          return
        }
        yield* sessions.resume(parent.id)
        const childJob = (yield* jobs.list()).find(
          (job) => job.metadata?.ordinaryTask === true || job.metadata?.teamTask === true,
        )
        expect(childJob).toBeDefined()
        if (!childJob) return yield* Effect.die("Expected a real delegated job")
        if (scenario === "team-stop") {
          yield* Deferred.await(repaired)
          yield* jobs.wait({ id: childJob.id })
        }
        const settled = yield* jobs.get(childJob.id)
        expect(settled?.status).toBe("completed")
        if (evaluated) {
          expect(evaluations).toHaveLength(2)
          expect(JSON.stringify(evaluations[0].messages)).toContain("NEEDS_FIX")
          expect(JSON.stringify(evaluations[1].messages)).toContain("FIXED_RESULT")
          expect(settled?.output).toContain("FIXED_RESULT")
          expect(requests.filter((request) => request.querySource === "agent:builtin:reviewer")).toHaveLength(2)
          expect((yield* SessionAgentTask.get(database.db, childJob.id))?.outcome?.text).toBe("FIXED_RESULT")
          expect((yield* execution.active).has(SessionSchema.ID.make(String(childJob.metadata?.sessionId)))).toBe(false)
          return
        }
        const inputs = (yield* Effect.promise(() => Bun.file(hookLog).text())).trim().split("\n").map(decodeHookRecord)
        expect(inputs).toHaveLength(preTool ? 1 : 2)
        const childID = inputs[0].session_id
        expect(childID).not.toBe(parent.id)
        expect((yield* execution.active).has(childID)).toBe(false)
        if (preTool) {
          const parentWrite = (yield* sessions.context(parent.id))
            .flatMap((message) => (message.type === "assistant" ? message.content : []))
            .find((part) => part.type === "tool" && part.id === "parent-write")
          expect(parentWrite).toMatchObject({ type: "tool", state: { status: "completed" } })
          expect(
            JSON.stringify(requests.filter((request) => request.querySource === "agent:builtin:reviewer")[1]?.messages),
          ).toContain("QUALITY_GATE_REQUIRES_FIX")
          expect(yield* Effect.promise(() => Bun.file(path.join(temp.path, "child.txt")).exists())).toBe(false)
          expect(yield* Effect.promise(() => Bun.file(path.join(temp.path, "parent.txt")).text())).toBe(
            "PARENT_WRITE_ALLOWED",
          )
          expect(inputs[0].hook_event_name).toBe("PreToolUse")
          expect(inputs[0].tool_name).toBe("write")
          return
        }
        expect(inputs.map((input) => input.hook_event_name)).toEqual(["SubagentStop", "SubagentStop"])
        expect(inputs.map((input) => input.stop_hook_active)).toEqual([false, true])
        expect(inputs.map((input) => input.last_assistant_message)).toEqual(["NEEDS_FIX", "FIXED_RESULT"])
        expect(inputs[0].agent_id).toBeDefined()
        expect(yield* Effect.promise(() => Bun.file(inputs[0].agent_transcript_path!).exists())).toBe(true)
        expect(settled?.output).toContain("FIXED_RESULT")
        expect(requests.filter((request) => request.querySource === "agent:builtin:reviewer")).toHaveLength(2)
        if (scenario !== "team-stop") {
          const task = yield* SessionAgentTask.get(database.db, childJob.id)
          expect(task?.outcome?.text).toBe("FIXED_RESULT")
          expect(task?.state).toBe("settled")
        }
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.timeout("40 seconds"), Effect.runPromise),
  45_000,
)
