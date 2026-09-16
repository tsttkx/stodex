import path from "node:path"
import { expect } from "bun:test"
import { Deferred, Effect, Layer, Stream } from "effect"
import { LLMClient, LLMEvent, LLMResponse, Model, type LLMRequest } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { AgentV2 } from "@opencode-ai/core/agent"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode-ai/core/effect/app-node-platform"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Global } from "@opencode-ai/core/global"
import { Location } from "@opencode-ai/core/location"
import { LocationServiceMap } from "@opencode-ai/core/location-service-map"
import { MCPInstructions } from "@opencode-ai/core/mcp-instructions"
import { MCPTools } from "@opencode-ai/core/mcp-tools"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionExecutionLocal } from "@opencode-ai/core/session/execution/local"
import { Prompt } from "@opencode-ai/core/session/prompt"
import { SessionRunnerModel } from "@opencode-ai/core/session/runner/model"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionStore } from "@opencode-ai/core/session/store"
import { Snapshot } from "@opencode-ai/core/snapshot"
import { SystemContextBuiltIns } from "@opencode-ai/core/system-context/builtins"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { MCP } from "../../src/mcp"
import { MCPInstructionsAdapter } from "../../src/mcp/instructions-adapter"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(MCP.node))
const stdio = path.join(import.meta.dir, "../fixture/mcp-agent-stdio.ts")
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

for (const scenario of ["fresh", "worktree", "cancel", "parent-deny"] as const)
  it.instance(
    `real Agent runner owns definition MCP through ${scenario}`,
    () =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service
        const instance = yield* TestInstance
        const starts = path.join(instance.directory, "agent-starts")
        const calls = path.join(instance.directory, "agent-calls")
        yield* Effect.promise(async () => {
          await Bun.write(
            path.join(instance.directory, "config", "stodex.json"),
            JSON.stringify({
              autoMemoryEnabled: false,
              autoDreamEnabled: false,
              providers: { controlled: { models: { probe: {} } } },
              agents: { build: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } },
            }),
          )
          await Bun.write(
            path.join(instance.directory, "config", "agents", "probe.md"),
            `---\n${JSON.stringify({
              name: "probe",
              mode: "subagent",
              description: "Probe scoped MCP",
              tools: ["mcp__scoped"],
              permissions: [{ action: "*", resource: "*", effect: "allow" }],
              mcpServers: [
                {
                  scoped: {
                    command: process.execPath,
                    args: [stdio],
                    env: { MCP_AGENT_STARTS: starts, MCP_AGENT_CALLS: calls },
                  },
                },
              ],
            })}\n---\nCall the scoped MCP probe.`,
          )
        })
        const env = {
          STODEX_EXPERIMENTAL_AGENT_TEAMS: "0",
          STODEX_FORK_SUBAGENT: "0",
          STODEX_DISABLE_BACKGROUND_TASKS: "0",
          STODEX_SUBAGENT_MODEL: "",
          STODEX_SUBAGENT_MODEL_FORCE: "0",
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const prior = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]))
            Object.entries(env).forEach(([name, value]) => {
              process.env[name] = value
            })
            return prior
          }),
          (prior) =>
            Effect.sync(() =>
              Object.entries(prior).forEach(([name, value]) => {
                if (value === undefined) delete process.env[name]
                else process.env[name] = value
              }),
            ),
        )
        const entered = yield* Deferred.make<void>()
        const requests: LLMRequest[] = []
        const layer = AppNodeBuilder.build(
          LayerNode.group([
            SessionV2.node,
            SessionExecutionLocal.node,
            LocationServiceMap.node,
            BackgroundJob.node,
            SessionStore.node,
          ]),
          [
            [EffectFlock.node, EffectFlock.node],
            [SessionStore.node, SessionStore.node],
            [MCPTools.node, MCPInstructionsAdapter.toolsNode({ mcp })],
            [MCPInstructions.node, MCPInstructionsAdapter.node({ mcp })],
            [
              LayerNodePlatform.llmClient,
              Layer.succeed(
                LLMClient.Service,
                LLMClient.Service.of({
                  prepare: () => Effect.die("Unexpected provider network preparation"),
                  generate: () => Effect.succeed(LLMResponse.fromEvents(finish("title", "MCP runtime verification"))!),
                  stream: (request) => {
                    requests.push(request)
                    const turn = requests.filter((previous) => previous.querySource === request.querySource).length
                    if (request.querySource === "repl_main_thread")
                      return Stream.fromIterable(
                        turn === 1
                          ? call("launch", "Task", {
                              name: "probe",
                              subagent_type: "probe",
                              description: "Probe MCP",
                              prompt: "CALL_MCP",
                              ...(scenario === "worktree" ? { isolation: "worktree" } : {}),
                              run_in_background: scenario === "cancel",
                            })
                          : finish("main-done", "Main finished"),
                      )
                    if (request.querySource?.startsWith("agent:")) {
                      if (scenario === "cancel")
                        return Stream.fromEffect(Deferred.succeed(entered, undefined)).pipe(
                          Stream.flatMap(() => Stream.never),
                        )
                      return Stream.fromIterable(
                        turn === 1 ? call("probe-mcp", "scoped_probe", {}) : finish("child-done", "MCP complete"),
                      )
                    }
                    return Stream.fromIterable(finish("other", "Other"))
                  },
                }),
              ),
            ],
            [
              SessionRunnerModel.node,
              SessionRunnerModel.layerWith(() =>
                Effect.succeed(Model.make({ id: "probe", provider: "controlled", route })),
              ),
            ],
            [Snapshot.node, Snapshot.noopLayer],
            [SystemContextBuiltIns.node, Layer.empty],
            [
              Global.node,
              Global.layerWith({
                config: path.join(instance.directory, "config"),
                data: path.join(instance.directory, "data"),
              }),
            ],
            [SessionExecution.node, SessionExecutionLocal.node],
          ],
        )
        yield* Effect.gen(function* () {
          const sessions = yield* SessionV2.Service
          const jobs = yield* BackgroundJob.Service
          const execution = yield* SessionExecution.Service
          const store = yield* SessionStore.Service
          const parent = yield* sessions.create({
            location: Location.Ref.make({ directory: AbsolutePath.make(instance.directory) }),
            agent: AgentV2.ID.make("build"),
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              ...(scenario === "parent-deny"
                ? [{ action: "mcp__scoped", resource: "*", effect: "deny" as const }]
                : []),
            ],
          })
          yield* sessions.prompt({
            sessionID: parent.id,
            prompt: Prompt.make({ text: "Delegate MCP verification" }),
            resume: false,
          })
          yield* sessions.resume(parent.id)
          const job = (yield* jobs.list()).find((job) => job.metadata?.ordinaryTask === true)
          expect(job).toBeDefined()
          const childID = SessionSchema.ID.make(String(job!.metadata?.sessionId))
          if (scenario === "cancel") {
            yield* Deferred.await(entered).pipe(Effect.timeout("10 seconds"))
            expect(Object.keys(yield* mcp.tools(childID))).toContain("scoped_probe")
            yield* execution.interrupt(childID)
            expect((yield* jobs.wait({ id: job!.id, timeout: 10_000 })).info?.status).toBe("cancelled")
          }
          const childRequests = requests.filter((request) => request.querySource?.startsWith("agent:"))
          expect(childRequests[0].tools.map((tool) => tool.name)).toContain("scoped_probe")
          expect(
            requests
              .filter((request) => request.querySource === "repl_main_thread")
              .every((request) => !request.tools.some((tool) => tool.name === "scoped_probe")),
          ).toBe(true)
          expect((yield* Effect.promise(() => Bun.file(starts).text())).trim().split("\n")).toHaveLength(1)
          if (scenario !== "cancel") {
            const tool = (yield* store.context(childID))
              .flatMap((message) => (message.type === "assistant" ? message.content : []))
              .find((part) => part.type === "tool" && part.id === "probe-mcp")
            expect(tool).toMatchObject({
              type: "tool",
              state: { status: scenario === "parent-deny" ? "error" : "completed" },
            })
            expect(yield* Effect.promise(() => Bun.file(calls).exists())).toBe(scenario !== "parent-deny")
            if (scenario !== "parent-deny") expect(JSON.stringify(tool)).toContain("pid")
            if (scenario === "worktree") expect(JSON.stringify(tool)).toContain("worktree")
          }
          expect(Object.keys(yield* mcp.tools(childID))).not.toContain("scoped_probe")
        }).pipe(Effect.provide(layer))
      }),
    { git: true },
    45_000,
  )
