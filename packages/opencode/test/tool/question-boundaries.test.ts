import { describe, expect } from "bun:test"
import { Database } from "bun:sqlite"
import path from "path"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Cause, Effect, Exit, Fiber } from "effect"
import { Agent } from "../../src/agent/agent"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Question } from "../../src/question"
import { MessageID } from "../../src/session/schema"
import { Session } from "../../src/session/session"
import { createCoordinatorExecution, getCoordinatorExecution } from "../../src/tool/coordinator-state"
import { AskUserQuestionTool, QuestionTool } from "../../src/tool/question"
import { Truncate } from "../../src/tool/truncate"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Question.node,
      EventV2Bridge.node,
      Truncate.node,
      Agent.node,
      Session.node,
      SessionProjector.node,
    ]),
  ),
)

const questions = [
  {
    question: "Approve the existing blueprint?",
    header: "Blueprint",
    options: [{ label: "Approve", description: "Approve this blueprint" }],
  },
]

const setup = Effect.fn(function* (mode: string) {
  const sessions = yield* Session.Service
  const instance = yield* TestInstance
  const root = yield* sessions.create({ title: "Workflow host" })
  const unrelated = yield* sessions.create({ title: "Unrelated host" })
  const execution = createCoordinatorExecution({
    project_directory: instance.directory,
    session_id: root.id,
    mode: "ensure",
    start_paused: mode === "paused",
  })
  const metadata = {
    role: mode === "wrong-role" ? "intake" : "coordinator",
    ...(mode === "missing-execution-id"
      ? {}
      : {
          executionID:
            mode === "missing-execution" ? "exe_missing" : mode === "invalid-execution-id" ? 42 : execution.id,
        }),
    ...(mode === "missing-host" ? {} : { hostSessionID: mode === "wrong-host" ? unrelated.id : root.id }),
  }
  const child = yield* sessions.create({
    ...(mode === "missing-parent" ? {} : { parentID: mode === "wrong-parent" ? unrelated.id : root.id }),
    title: "Original coordinator",
    agent: mode === "ordinary-agent" ? "general" : "coordinator",
    metadata:
      mode === "missing-metadata"
        ? {}
        : { staticWorkflow: mode === "array-metadata" ? [] : mode === "string-metadata" ? "coordinator" : metadata },
  })
  // Seed persisted lifecycle boundaries directly; these tests exercise the question tool,
  // not the scheduler transitions which lead to each durable status.
  if (["pausing", "cancelling", "cancelled", "completed"].includes(mode)) {
    const database = new Database(path.join(instance.directory, ".stodex", "local", "coordinator.sqlite"))
    database.query("UPDATE coordinator_execution SET status = ? WHERE id = ?").run(mode, execution.id)
    database.close()
    expect(getCoordinatorExecution(instance.directory, execution.id)).toMatchObject({ status: mode })
  }
  return { root, unrelated, child, execution }
})

const dismiss = Effect.fn(function* (mode: string, alias = false) {
  const state = yield* setup(mode)
  const question = yield* Question.Service
  const toolInfo = yield* alias ? AskUserQuestionTool : QuestionTool
  const tool = yield* toolInfo.init()
  const run = yield* tool
    .execute(
      { questions },
      {
        sessionID: state.child.id,
        messageID: MessageID.make("msg_question-boundary"),
        callID: "question-boundary",
        agent: mode === "ordinary-agent" ? "general" : "coordinator",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      },
    )
    .pipe(Effect.exit, Effect.forkScoped)
  const request = yield* pollWithTimeout(
    question.list().pipe(Effect.map((items) => items.find((item) => item.sessionID === state.child.id))),
    "Coordinator question was not published",
  )
  expect(request.questions).toEqual(questions)
  yield* question.reject(request.id)
  const result = yield* Fiber.join(run).pipe(Effect.timeout("5 seconds"))
  expect(yield* question.list()).toEqual([])
  return { state, result }
})

describe("coordinator question continuation boundaries", () => {
  for (const mode of [
    "ordinary-agent",
    "missing-metadata",
    "array-metadata",
    "string-metadata",
    "wrong-role",
    "missing-execution-id",
    "invalid-execution-id",
    "missing-execution",
    "missing-host",
    "wrong-host",
    "missing-parent",
    "wrong-parent",
    "pausing",
    "cancelling",
    "cancelled",
    "completed",
  ]) {
    it.instance(`${mode} preserves question rejection instead of allowing coordinator continuation`, () =>
      Effect.gen(function* () {
        const { result } = yield* dismiss(mode)
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("The user dismissed this question")
      }),
    )
  }

  for (const mode of ["active", "paused"]) {
    for (const alias of [false, true]) {
      it.instance(
        `${alias ? "AskUserQuestion" : "question"} permits the original ${mode} coordinator to request again`,
        () =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const { state, result } = yield* dismiss(mode, alias)
            expect(Exit.isSuccess(result)).toBe(true)
            if (Exit.isSuccess(result)) {
              expect(result.value.metadata).toMatchObject({ answers: [], dismissed: true })
              expect(result.value.output).toContain("No answer or approval was granted")
              expect(result.value.output).toContain("Continue in this coordinator session")
            }
            expect((yield* sessions.children(state.root.id)).map((item) => item.id)).toEqual([state.child.id])
            expect(yield* sessions.children(state.child.id)).toEqual([])
            expect(getCoordinatorExecution(state.execution.project_directory, state.execution.id)).toMatchObject({ status: mode })
          }),
      )
    }
  }
})
