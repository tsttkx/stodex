import { expect, spyOn } from "bun:test"
import { Context, Effect, Fiber, Stream } from "effect"
import { tool } from "ai"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import z from "zod"
import { GitLabWorkflowLanguageModel } from "gitlab-ai-provider"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Env } from "@/env"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceRef } from "@/effect/instance-ref"
import { Provider } from "@/provider/provider"
import { LLM } from "@/session/llm"
import { MessageID, SessionID } from "@/session/schema"
import { awaitWithTimeout, testEffect } from "../lib/effect"
import { TestInstance } from "../fixture/fixture"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([LLM.node, Provider.node, Env.node]), [
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalNativeLlm: false })],
  ]),
)

for (const sameSession of [false, true]) {
  it.instance(
    `GitLab concurrent host contexts stay isolated ${sameSession ? "within one session" : "across sessions"}`,
    () =>
      Effect.gen(function* () {
        const env = yield* Env.Service
        yield* env.set("GITLAB_TOKEN", "")
        const provider = yield* Provider.Service
        const llm = yield* LLM.Service
        const instance = yield* TestInstance
        const model = yield* provider.getModel(ProviderV2.ID.make("gitlab"), ModelV2.ID.make("duo-workflow-test"))
        const first = Promise.withResolvers<void>()
        const second = Promise.withResolvers<void>()
        const finish = Promise.withResolvers<void>()
        const observed: { session: string; system: string | null; result: string }[] = []
        const directories: (string | undefined)[] = []
        const preapproved: string[][] = []
        const available: string[][] = []
        let calls = 0
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(GitLabWorkflowLanguageModel.prototype, "doStream").mockImplementation(async function (
              this: GitLabWorkflowLanguageModel,
              _options,
              context,
            ) {
              const invocation = calls++
              if (invocation === 0) first.resolve()
              if (invocation === 1) second.resolve()
              await finish.promise
              preapproved[invocation] = [...(context?.sessionPreapprovedTools ?? this.sessionPreapprovedTools)]
              available[invocation] = (_options.tools ?? []).map((entry) => entry.name)
              const result = await (context?.toolExecutor ?? this.toolExecutor)?.("probe", "{}", `call-${invocation}`)
              // This observes host context isolation, not whether the SDK serializes a system prompt.
              observed[invocation] = {
                session: context?.sessionID ?? this.sessionID,
                system: context?.systemPrompt ?? this.systemPrompt,
                result: result?.result ?? "missing executor",
              }
              return {
                stream: new ReadableStream<LanguageModelV3StreamPart>({
                  start(controller) {
                    controller.enqueue({ type: "text-start", id: "text" })
                    controller.enqueue({ type: "text-delta", id: "text", delta: "done" })
                    controller.enqueue({ type: "text-end", id: "text" })
                    controller.enqueue({
                      type: "finish",
                      finishReason: { unified: "stop", raw: undefined },
                      usage: {
                        inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
                        outputTokens: { total: 1, text: 1, reasoning: undefined },
                      },
                    })
                    controller.close()
                  },
                }),
              }
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        )
        yield* Effect.addFinalizer(() => Effect.sync(() => finish.resolve()))
        const run = (name: string) => {
          const sessionID = SessionID.make(`session-gitlab-${sameSession ? "shared" : name}`)
          return llm
            .stream({
              sessionID,
              user: {
                id: MessageID.make(`msg-gitlab-${name}`),
                sessionID,
                role: "user",
                time: { created: Date.now() },
                agent: "test",
                model: { providerID: model.providerID, modelID: model.id },
              },
              model,
              agent: {
                name: "test",
                mode: "primary",
                options: {},
                permission: [
                  { permission: "*", pattern: "*", action: "allow" },
                  { permission: "askOnly", pattern: "*", action: "ask" },
                  { permission: "denied", pattern: "*", action: "deny" },
                ],
              },
              system: [`system-${name}`],
              messages: [{ role: "user", content: name }],
              retries: 0,
              tools: {
                probe: tool({
                  description: "Return the request owner",
                  inputSchema: z.object({}),
                  execute: async () => {
                    const fiber = Fiber.getCurrent()
                    directories.push(
                      fiber ? Context.getReferenceUnsafe(fiber.context, InstanceRef)?.directory : undefined,
                    )
                    return { output: name }
                  },
                }),
                askOnly: tool({
                  description: "Requires approval",
                  inputSchema: z.object({}),
                  execute: async () => "ask",
                }),
                denied: tool({
                  description: "Unavailable tool",
                  inputSchema: z.object({}),
                  execute: async () => "deny",
                }),
              },
            })
            .pipe(Stream.runDrain)
        }
        const firstRun = yield* run("first").pipe(Effect.forkScoped)
        yield* awaitWithTimeout(
          Effect.promise(() => first.promise),
          "first provider stream never started",
        )
        const secondRun = yield* run("second").pipe(Effect.forkScoped)
        yield* awaitWithTimeout(
          Effect.promise(() => second.promise),
          "second provider stream never started",
        )
        finish.resolve()
        yield* awaitWithTimeout(
          Effect.all([Fiber.join(firstRun), Fiber.join(secondRun)]),
          "provider streams did not finish",
        )
        expect(observed.map((item) => item.session)).toEqual(
          sameSession
            ? ["session-gitlab-shared", "session-gitlab-shared"]
            : ["session-gitlab-first", "session-gitlab-second"],
        )
        expect(observed.map((item) => item.result)).toEqual(["first", "second"])
        expect(directories).toEqual([instance.directory, instance.directory])
        expect(preapproved).toEqual([["probe"], ["probe"]])
        expect(available).toEqual([
          ["askOnly", "probe"],
          ["askOnly", "probe"],
        ])
        expect(observed[0]?.system).toContain("system-first")
        expect(observed[0]?.system).not.toContain("system-second")
        expect(observed[1]?.system).toContain("system-second")
        expect(observed[1]?.system).not.toContain("system-first")
        const cached = yield* provider.getLanguage(model)
        expect(cached).toBeInstanceOf(GitLabWorkflowLanguageModel)
        if (!(cached instanceof GitLabWorkflowLanguageModel)) throw new Error("Expected GitLab workflow model")
        expect(cached.sessionID).toBe("")
        expect(cached.toolExecutor).toBeNull()
        expect(cached.systemPrompt).toBeNull()
      }),
    {
      config: {
        enabled_providers: ["gitlab"],
        provider: {
          gitlab: {
            npm: "gitlab-ai-provider",
            models: {
              "duo-workflow-test": {
                name: "Workflow Test",
                limit: { context: 100_000, output: 1_000 },
                tool_call: true,
              },
            },
            options: {
              apiKey: "fixture-only",
              instanceUrl: "http://127.0.0.1:1",
              coordinatorCapacityKey: "gitlab-isolation-test",
            },
          },
        },
      },
    },
  )
}
