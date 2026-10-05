import { beforeAll, expect } from "bun:test"
import { simulateReadableStream } from "ai"
import { MockLanguageModelV3 } from "ai/test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Effect, Fiber, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Global } from "@opencode-ai/core/global"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Session } from "../../src/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionSummary } from "../../src/session/summary"
import { Provider } from "../../src/provider/provider"
import { Question } from "../../src/question"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { createCoordinatorExecution, cancelCoordinatorExecution } from "../../src/tool/coordinator-state"
import { ProviderTest } from "../fake/provider"
import { TestInstance } from "../fixture/fixture"
import { markPluginDependenciesReady } from "../fixture/plugin"
import { pollWithTimeout, testEffect } from "../lib/effect"

beforeAll(() => markPluginDependenciesReady(Global.Path.config))

const questions = [
  {
    question: "Confirm the exam requirements?",
    header: "Requirements",
    options: [{ label: "Confirmed", description: "Use the existing plan" }],
  },
]
const finish = (reason: "tool-calls" | "stop"): LanguageModelV3StreamPart => ({
  type: "finish",
  finishReason: { unified: reason, raw: undefined },
  usage: {
    inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 1, text: 1, reasoning: undefined },
  },
})

function fixture(rejections: number) {
  const language: MockLanguageModelV3 = new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream<LanguageModelV3StreamPart>({
        initialDelayInMs: null,
        chunkDelayInMs: null,
        chunks:
          language.doStreamCalls.length <= rejections + 1
            ? [
                {
                  type: "tool-call",
                  toolCallId: `question-${language.doStreamCalls.length}`,
                  toolName: "question",
                  input: JSON.stringify({ questions }),
                },
                finish("tool-calls"),
              ]
            : [
                { type: "text-start", id: "answer" },
                { type: "text-delta", id: "answer", delta: "Confirmed; continue the original plan." },
                { type: "text-end", id: "answer" },
                finish("stop"),
              ],
      }),
    }),
  })
  const provider = ProviderTest.fake({ getLanguage: () => Effect.succeed(language) })
  const it = testEffect(
    AppNodeBuilder.build(LayerNode.group([SessionPrompt.node, Session.node, Question.node, SessionProjector.node]), [
      [Provider.node, provider.layer],
      [
        RuntimeFlags.node,
        RuntimeFlags.layer({
          experimentalEventSystem: true,
          experimentalNativeLlm: false,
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
    ]),
  )
  return { it, language, model: { providerID: provider.model.providerID, modelID: provider.model.id } }
}

const setup = Effect.fn(function* (agent = "coordinator", paused = true) {
  const sessions = yield* Session.Service
  const test = yield* TestInstance
  const root = yield* sessions.create({ title: "Original workflow" })
  const execution = createCoordinatorExecution({
    project_directory: test.directory,
    session_id: root.id,
    mode: "ensure",
    start_paused: paused,
  })
  const child = yield* sessions.create({
    parentID: root.id,
    title: "Original coordinator",
    agent,
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
    metadata: {
      staticWorkflow: { role: "coordinator", executionID: execution.id, hostSessionID: root.id, status: "running" },
    },
  })
  const intake = yield* sessions.create({ parentID: child.id, title: "Existing intake", agent: "intake" })
  return { root, child, intake, execution }
})

const pending = Effect.fn(function* () {
  const question = yield* Question.Service
  return yield* pollWithTimeout(
    question.list().pipe(Effect.map((items) => (items.length === 1 ? items[0] : undefined))),
    "Question was not requested",
    "10 seconds",
  )
})

for (const count of [1, 2]) {
  const test = fixture(count)
  test.it.instance(
    `original coordinator requests another question after ${count} dismissals without replacing children`,
    () =>
      Effect.gen(function* () {
        const state = yield* setup("coordinator", count === 2)
        const prompt = yield* SessionPrompt.Service
        const question = yield* Question.Service
        const sessions = yield* Session.Service
        const run = yield* prompt
          .prompt({
            sessionID: state.child.id,
            agent: "coordinator",
            model: test.model,
            parts: [{ type: "text", text: "Confirm the existing requirements before continuing." }],
          })
          .pipe(Effect.forkScoped)
        const ids: string[] = []
        for (let index = 0; index < count; index++) {
          const request = yield* pending()
          expect(request.sessionID).toBe(state.child.id)
          expect(request.questions).toEqual(questions)
          ids.push(request.id)
          yield* question.reject(request.id)
        }
        const request = yield* pending()
        expect(ids).not.toContain(request.id)
        expect(request.sessionID).toBe(state.child.id)
        expect(test.language.doStreamCalls).toHaveLength(count + 1)
        expect(JSON.stringify(test.language.doStreamCalls[count]!.prompt)).toContain(
          "No answer or approval was granted",
        )
        yield* question.reply({ requestID: request.id, answers: [["Confirmed"]] })
        yield* Fiber.join(run).pipe(Effect.timeout("10 seconds"))
        expect(test.language.doStreamCalls).toHaveLength(count + 2)
        expect((yield* sessions.children(state.root.id)).map((child) => child.id)).toEqual([state.child.id])
        expect((yield* sessions.children(state.child.id)).map((child) => child.id)).toEqual([state.intake.id])
        const messages = yield* sessions.messages({ sessionID: state.child.id })
        expect(messages.filter((message) => message.info.role === "user")).toHaveLength(1)
        const dismissed = messages
          .flatMap((message) => message.parts)
          .filter(
            (part) =>
              part.type === "tool" && part.state.status === "completed" && part.state.metadata.dismissed === true,
          )
        expect(dismissed).toHaveLength(count)
        for (const part of dismissed)
          if (part.type === "tool" && part.state.status === "completed") expect(part.state.metadata.answers).toEqual([])
      }),
    30_000,
  )
}

{
  const test = fixture(1)
  test.it.instance(
    "stopping the original coordinator while its second question waits prevents further provider turns",
    () =>
      Effect.gen(function* () {
        const state = yield* setup()
        const prompt = yield* SessionPrompt.Service
        const question = yield* Question.Service
        const run = yield* prompt
          .prompt({
            sessionID: state.child.id,
            agent: "coordinator",
            model: test.model,
            parts: [{ type: "text", text: "Confirm the existing plan." }],
          })
          .pipe(Effect.forkScoped)
        const first = yield* pending()
        yield* question.reject(first.id)
        yield* pending()
        cancelCoordinatorExecution(state.execution, "Stopped by user")
        yield* prompt.cancel(state.child.id)
        yield* Fiber.await(run).pipe(Effect.timeout("10 seconds"))
        yield* pollWithTimeout(
          question.list().pipe(Effect.map((items) => (items.length === 0 ? true : undefined))),
          "Stopped question remained pending",
        )
        expect(test.language.doStreamCalls).toHaveLength(2)
      }),
    30_000,
  )
}

for (const mode of ["ordinary", "stopped"] as const) {
  const test = fixture(1)
  test.it.instance(
    `${mode} agent does not continue after dismissing a question`,
    () =>
      Effect.gen(function* () {
        const agent = mode === "ordinary" ? "general" : "coordinator"
        const state = yield* setup(agent)
        const prompt = yield* SessionPrompt.Service
        const question = yield* Question.Service
        const run = yield* prompt
          .prompt({
            sessionID: state.child.id,
            agent,
            model: test.model,
            parts: [{ type: "text", text: "Ask for confirmation." }],
          })
          .pipe(Effect.forkScoped)
        const request = yield* pending()
        if (mode === "stopped") cancelCoordinatorExecution(state.execution, "Stopped by user")
        yield* question.reject(request.id)
        yield* Fiber.await(run).pipe(Effect.timeout("10 seconds"))
        expect(test.language.doStreamCalls).toHaveLength(1)
        expect(yield* question.list()).toEqual([])
      }),
    30_000,
  )
}
