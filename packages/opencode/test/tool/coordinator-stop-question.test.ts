import { beforeAll, expect } from "bun:test"
import { simulateReadableStream } from "ai"
import { MockLanguageModelV3 } from "ai/test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Global } from "@opencode-ai/core/global"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Database } from "@opencode-ai/core/database/database"
import { Agent } from "../../src/agent/agent"
import { BackgroundJob } from "../../src/background/job"
import { Config } from "../../src/config/config"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { Provider } from "../../src/provider/provider"
import { Question } from "../../src/question"
import { MessageID, SessionID } from "../../src/session/schema"
import { Session } from "../../src/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionSummary } from "../../src/session/summary"
import { SessionStatus } from "../../src/session/status"
import { stopCoordinatorExecution } from "../../src/tool/coordinator-cancel"
import { createCoordinatorExecution, getCoordinatorExecution } from "../../src/tool/coordinator-state"
import { TaskTool } from "../../src/tool/task"
import { Truncate } from "../../src/tool/truncate"
import { ProviderTest } from "../fake/provider"
import { TestInstance } from "../fixture/fixture"
import { markPluginDependenciesReady } from "../fixture/plugin"
import { pollWithTimeout, testEffect } from "../lib/effect"

beforeAll(() => markPluginDependenciesReady(Global.Path.config))

for (const dismissals of [0, 1]) {
  const language: MockLanguageModelV3 = new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream<LanguageModelV3StreamPart>({
        initialDelayInMs: null,
        chunkDelayInMs: null,
        chunks: [
          {
            type: "tool-call",
            toolCallId: `confirm-${language.doStreamCalls.length}`,
            toolName: "question",
            input: JSON.stringify({
              questions: [
                {
                  question: "Confirm the original requirements?",
                  header: "Requirements",
                  options: [{ label: "Confirmed", description: "Use the original plan" }],
                },
              ],
            }),
          },
          {
            type: "finish",
            finishReason: { unified: "tool-calls", raw: undefined },
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
              outputTokens: { total: 1, text: 1, reasoning: undefined },
            },
          },
        ],
      }),
    }),
  })
  const provider = ProviderTest.fake({ getLanguage: () => Effect.succeed(language) })
  const it = testEffect(
    AppNodeBuilder.build(
      LayerNode.group([
        SessionPrompt.node,
        Session.node,
        Question.node,
        BackgroundJob.node,
        SessionProjector.node,
        Agent.node,
        Config.node,
        RuntimeFlags.node,
        Database.node,
        SessionStatus.node,
        Truncate.node,
      ]),
      [
        [Provider.node, provider.layer],
        [
          RuntimeFlags.node,
          RuntimeFlags.layer({
            experimentalEventSystem: true,
            experimentalNativeLlm: false,
            experimentalBackgroundSubagents: true,
            disableDefaultPlugins: true,
          }),
        ],
        [
          SessionSummary.node,
          Layer.succeed(
            SessionSummary.Service,
            SessionSummary.Service.of({
              summarize: () => Effect.void,
              diff: () => Effect.succeed([]),
              computeDiff: () => Effect.succeed([]),
            }),
          ),
        ],
      ],
    ),
  )

  it.instance(
    `workflow stop interrupts a TaskTool coordinator waiting on question ${dismissals + 1} without replacing children`,
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const question = yield* Question.Service
        const background = yield* BackgroundJob.Service
        const status = yield* SessionStatus.Service
        const instance = yield* TestInstance
        const root = yield* sessions.create({ title: "Original workflow", agent: "general" })
        const user = yield* sessions.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          sessionID: root.id,
          agent: "general",
          model: { providerID: provider.model.providerID, modelID: provider.model.id },
          time: { created: Date.now() },
        })
        const assistant = yield* sessions.updateMessage({
          id: MessageID.ascending(),
          role: "assistant",
          parentID: user.id,
          sessionID: root.id,
          mode: "general",
          agent: "general",
          cost: 0,
          path: { cwd: instance.directory, root: instance.directory },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: provider.model.id,
          providerID: provider.model.providerID,
          time: { created: Date.now() },
        })
        const execution = createCoordinatorExecution({
          project_directory: instance.directory,
          session_id: root.id,
          mode: "ensure",
          start_paused: true,
        })
        const tool = yield* TaskTool
        const definition = yield* tool.init()
        const task = yield* definition.execute(
          {
            description: "Confirm original requirements",
            prompt: "Ask for confirmation before proceeding with the existing plan.",
            subagent_type: "coordinator",
            execution_id: execution.id,
          },
          {
            sessionID: root.id,
            messageID: assistant.id,
            agent: "general",
            abort: new AbortController().signal,
            extra: { promptOps: prompt },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        const coordinator = SessionID.make(task.metadata.sessionId)
        const intake = yield* sessions.create({
          parentID: coordinator,
          title: "Completed original intake",
          agent: "intake",
          metadata: { staticWorkflow: { executionID: execution.id, role: "intake", status: "completed" } },
        })
        yield* background.start({
          id: intake.id,
          type: "task",
          metadata: { coordinator_execution: execution.id, sessionId: intake.id },
          run: Effect.succeed("Original requirements are ready"),
        })
        yield* background.wait({ id: intake.id })
        const pending = question
          .list()
          .pipe(Effect.map((items) => items.find((item) => item.sessionID === coordinator)))
        const first = yield* pollWithTimeout(pending, "Coordinator did not ask its first question", "10 seconds")
        if (dismissals > 0) {
          yield* question.reject(first.id)
          const second = yield* pollWithTimeout(pending, "Original coordinator did not ask again", "10 seconds")
          expect(second.id).not.toBe(first.id)
        }
        expect(language.doStreamCalls).toHaveLength(dismissals + 1)
        expect((yield* background.get(coordinator))?.status).toBe("running")
        expect(
          (yield* stopCoordinatorExecution(execution, background, "Stopped by user").pipe(Effect.timeout("10 seconds")))
            .ok,
        ).toBe(true)
        expect(yield* question.list()).toEqual([])
        expect((yield* background.wait({ id: coordinator, timeout: 1_000 })).info?.status).toBe("cancelled")
        expect((yield* background.get(coordinator))?.cancellationSource).toBe("user")
        expect(getCoordinatorExecution(instance.directory, execution.id)?.status).toBe("cancelled")
        expect(language.doStreamCalls).toHaveLength(dismissals + 1)
        expect(yield* status.get(coordinator)).toEqual({ type: "idle" })
        const transcript = yield* sessions.messages({ sessionID: coordinator })
        expect(transcript.filter((message) => message.info.role === "user")).toHaveLength(1)
        expect(
          transcript
            .flatMap((message) => message.parts)
            .filter(
              (part) => part.type === "tool" && (part.state.status === "running" || part.state.status === "pending"),
            ),
        ).toEqual([])
        expect((yield* sessions.get(coordinator)).metadata?.staticWorkflow).toMatchObject({
          status: "cancelled",
          finishedAt: expect.any(Number),
        })
        expect((yield* sessions.children(root.id)).map((child) => child.id)).toEqual([coordinator])
        expect((yield* sessions.children(coordinator)).map((child) => child.id)).toEqual([intake.id])
        expect((yield* sessions.get(intake.id)).metadata).toEqual(intake.metadata)
        expect((yield* background.get(intake.id))?.status).toBe("completed")
        expect(yield* sessions.messages({ sessionID: root.id })).toHaveLength(2)
      }),
    30_000,
  )
}
