import { expect } from "bun:test"
import type { ServerWebSocket } from "bun"
import { Context, Effect, Fiber, Stream } from "effect"
import { tool } from "ai"
import z from "zod"
import { GitLabWorkflowLanguageModel } from "gitlab-ai-provider"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Env } from "@/env"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceRef } from "@/effect/instance-ref"
import { Provider } from "@/provider/provider"
import { Plugin } from "@/plugin"
import { LLM } from "@/session/llm"
import { LLMRequestPrep } from "@/session/llm/request"
import { MessageID, SessionID } from "@/session/schema"
import { awaitWithTimeout, testEffect } from "../lib/effect"
import { provideInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([LLM.node, Provider.node, Env.node, Plugin.node, RuntimeFlags.node, CrossSpawnSpawner.node]),
    [[RuntimeFlags.node, RuntimeFlags.layer({ experimentalNativeLlm: false })]],
  ),
)

const startRequest = z.object({
  workflowID: z.string(),
  workflowDefinition: z.string(),
  goal: z.string(),
  additional_context: z.array(z.object({ category: z.string(), content: z.string(), metadata: z.string() })),
  mcpTools: z.array(z.object({ name: z.string(), inputSchema: z.string() })),
  flowConfig: z.unknown().optional(),
  flowConfigSchemaVersion: z.string().optional(),
})

function transport() {
  const starts: { request: z.infer<typeof startRequest>; socket: ServerWebSocket }[] = []
  const responses: { requestID: string; plainTextResponse: { response: string; error: string | null } }[] = []
  const requests: { path: string; body: Record<string, unknown> }[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      const path = new URL(request.url).pathname
      if (path.endsWith("/ws")) {
        return server.upgrade(request) ? undefined : new Response("Upgrade required", { status: 400 })
      }
      requests.push({ path, body: z.record(z.string(), z.unknown()).parse(await request.json()) })
      if (path.endsWith("/direct_access")) {
        return Response.json({
          gitlab_rails: { base_url: server.url.origin, token: "fixture", token_expires_at: "2100-01-01" },
          duo_workflow_service: {
            base_url: server.url.origin,
            token: "fixture",
            secure: false,
            token_expires_at: 4102444800,
            headers: {},
          },
          duo_workflow_executor: { executor_binary_url: "", version: "fixture" },
        })
      }
      if (path.endsWith("/workflows")) return Response.json({ id: requests.length })
      return new Response("Unexpected fixture request", { status: 404 })
    },
    websocket: {
      message(socket, message) {
        const payload = z
          .object({
            startRequest: startRequest.optional(),
            actionResponse: z
              .object({
                requestID: z.string(),
                plainTextResponse: z.object({ response: z.string(), error: z.string().nullable() }),
              })
              .optional(),
          })
          .parse(JSON.parse(message.toString()))
        if (payload.startRequest) {
          starts.push({ request: payload.startRequest, socket })
          // Both real provider calls must reach the wire before either tool can finish.
          if (starts.length !== 2) return
          starts.forEach((entry, index) =>
            entry.socket.send(
              JSON.stringify({
                requestID: `tool-${index}`,
                runMCPTool: { name: "probe", args: JSON.stringify({ value: entry.request.goal }) },
              }),
            ),
          )
          return
        }
        if (!payload.actionResponse) return
        responses.push(payload.actionResponse)
        socket.send(JSON.stringify({ newCheckpoint: { status: "COMPLETED", content: "{}" } }))
      },
    },
  })
  return { server, starts, responses, requests }
}

for (const custom of [false, true]) {
  it.live(
    `GitLab host preserves system context and concurrent tools with ${custom ? "explicit" : "default"} flow`,
    () =>
      Effect.gen(function* () {
        const wire = yield* Effect.acquireRelease(Effect.sync(transport), (value) =>
          Effect.promise(() => value.server.stop(true)),
        )
        const directory = yield* tmpdirScoped({
          config: {
            enabled_providers: ["gitlab"],
            provider: {
              gitlab: {
                npm: "gitlab-ai-provider",
                models: { "duo-workflow-test": { name: "Fixture", limit: { context: 100_000, output: 1_000 } } },
                options: { apiKey: "fixture", instanceUrl: wire.server.url.origin, coordinatorConcurrency: 4 },
              },
            },
          },
        })
        yield* Effect.gen(function* () {
          const env = yield* Env.Service
          yield* env.set("GITLAB_TOKEN", "")
          const provider = yield* Provider.Service
          const llm = yield* LLM.Service
          const model = yield* provider.getModel(ProviderV2.ID.make("gitlab"), ModelV2.ID.make("duo-workflow-test"))
          const executed: { name: string; value: string; directory: string | undefined }[] = []
          const flowConfig = {
            version: "v1",
            environment: "chat-partial",
            components: [
              { name: "fixture", type: "AgentComponent", prompt_id: "fixture", inputs: ["context:goal"], toolset: [] },
            ],
            prompts: [
              {
                prompt_id: "fixture",
                name: "Fixture",
                unit_primitives: [],
                prompt_template: {
                  system: "Explicit remote prompt",
                  user: "{{goal}}",
                  placeholder: "history",
                },
              },
            ],
            routers: [],
            flow: { entry_point: "fixture" },
          }
          const run = (name: string) => {
            const sessionID = SessionID.make(`session-gitlab-system-${name}`)
            return llm
              .stream({
                sessionID,
                user: {
                  id: MessageID.make(`msg-gitlab-system-${name}`),
                  sessionID,
                  role: "user",
                  time: { created: Date.now() },
                  agent: name,
                  model: { providerID: model.providerID, modelID: model.id },
                  system: `user-system-${name}`,
                },
                model,
                agent: {
                  name,
                  mode: "primary",
                  prompt: `agent-system-${name}`,
                  options: custom
                    ? { workflowDefinition: "fixture/v1", flowConfig, flowConfigSchemaVersion: "v1" }
                    : {},
                  permission: [{ permission: "*", pattern: "*", action: "allow" }],
                },
                system: [`project-system-${name}: 中文\n{{literal}} "quoted"`],
                messages: [
                  { role: "assistant", content: `history-${name}` },
                  { role: "user", content: `goal-${name}: 中文\n"quoted"` },
                ],
                tools: {
                  probe: tool({
                    description: "Return the request owner",
                    inputSchema: z.object({ value: z.string() }),
                    execute: async (input) => {
                      const fiber = Fiber.getCurrent()
                      executed.push({
                        name,
                        value: input.value,
                        directory: fiber
                          ? Context.getReferenceUnsafe(fiber.context, InstanceRef)?.directory
                          : undefined,
                      })
                      return { output: `result-${name}: ${input.value}` }
                    },
                  }),
                },
                retries: 0,
              })
              .pipe(Stream.runDrain)
          }
          yield* awaitWithTimeout(
            Effect.all([run("first"), run("second")], { concurrency: "unbounded" }),
            "GitLab loopback streams did not finish",
            "15 seconds",
          )
          expect(wire.starts).toHaveLength(2)
          expect(wire.responses).toHaveLength(2)
          for (const name of ["first", "second"]) {
            const goal = `goal-${name}: 中文\n"quoted"`
            const index = wire.starts.findIndex((entry) => entry.request.goal === goal)
            const request = wire.starts[index]?.request
            expect(request).toBeDefined()
            if (!request) throw new Error("Missing StartRequest")
            const systems = request.additional_context.filter((entry) => entry.category === "system_prompt")
            expect(systems).toHaveLength(1)
            expect(systems[0]?.content).toContain(`agent-system-${name}`)
            expect(systems[0]?.content).toContain(`project-system-${name}: 中文\n{{literal}} "quoted"`)
            expect(systems[0]?.content).toContain(`user-system-${name}`)
            expect(systems[0]?.content).not.toContain(`system-${name === "first" ? "second" : "first"}`)
            expect(systems[0]?.metadata).toBe(JSON.stringify({ role: "system" }))
            expect(request.additional_context.filter((entry) => entry.category === "conversation")).toEqual([
              { category: "conversation", content: `history-${name}`, metadata: JSON.stringify({ role: "assistant" }) },
            ])
            expect(request.workflowDefinition).toBe(custom ? "fixture/v1" : "chat")
            expect(request.flowConfig).toEqual(custom ? flowConfig : undefined)
            expect(request.flowConfigSchemaVersion).toBe(custom ? "v1" : undefined)
            expect(request.mcpTools.map((entry) => entry.name)).toEqual(["probe"])
            expect(executed.find((entry) => entry.name === name)).toEqual({ name, value: goal, directory })
            expect(wire.responses.find((entry) => entry.requestID === `tool-${index}`)?.plainTextResponse).toEqual({
              response: `result-${name}: ${goal}`,
              error: null,
            })
          }
          expect(
            wire.requests
              .filter((entry) => entry.path.endsWith("/workflows"))
              .map((entry) => entry.body.workflow_definition),
          ).toEqual([custom ? "fixture/v1" : "chat", custom ? "fixture/v1" : "chat"])
          const cached = yield* provider.getLanguage(model)
          expect(cached).toBeInstanceOf(GitLabWorkflowLanguageModel)
          if (!(cached instanceof GitLabWorkflowLanguageModel)) throw new Error("Expected workflow model")
          expect(cached.systemPrompt).toBeNull()
          expect(cached.sessionID).toBe("")
        }).pipe(provideInstance(directory), Effect.provide(testInstanceStoreLayer))
      }),
  )
}

it.instance(
  "OpenAI OAuth keeps prepared instructions outside ordinary system messages",
  () =>
    Effect.gen(function* () {
      const provider = yield* Provider.Service
      const plugin = yield* Plugin.Service
      const flags = yield* RuntimeFlags.Service
      const model = yield* provider.getModel(ProviderV2.ID.openai, ModelV2.ID.make("gpt-5.2"))
      const info = yield* provider.getProvider(model.providerID)
      const sessionID = SessionID.make("session-oauth-system-boundary")
      const prepared = yield* LLMRequestPrep.prepare({
        sessionID,
        user: {
          id: MessageID.make("msg-oauth-system-boundary"),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: "fixture",
          model: { providerID: model.providerID, modelID: model.id },
        },
        model,
        provider: info,
        plugin,
        flags,
        auth: { type: "oauth", access: "fixture", refresh: "fixture", expires: 4102444800000 },
        agent: { name: "fixture", mode: "primary", prompt: "oauth-agent", options: {}, permission: [] },
        system: ["oauth-system"],
        messages: [{ role: "user", content: "oauth-goal" }],
        tools: {},
        isWorkflow: false,
      })
      expect(prepared.messages).toEqual([{ role: "user", content: "oauth-goal" }])
      expect(prepared.params.options.instructions).toBe(prepared.system.join("\n"))
      expect(prepared.params.options.instructions).toContain("oauth-agent")
      expect(prepared.params.options.instructions).toContain("oauth-system")
    }),
  {
    config: {
      enabled_providers: ["openai"],
      provider: { openai: { options: { apiKey: "fixture", baseURL: "http://127.0.0.1:1" } } },
    },
  },
)
