import { expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Effect, Exit, Fiber, Queue, Schema } from "effect"
import { Agent } from "../../src/agent/agent"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Question } from "../../src/question"
import { MessageID, SessionID } from "../../src/session/schema"
import { Session } from "../../src/session/session"
import { QuestionTool } from "../../src/tool/question"
import { Truncate } from "../../src/tool/truncate"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Question.node, EventV2Bridge.node, Truncate.node, Agent.node, Session.node])),
)
const questions = [{ question: "Continue?", header: "Confirm", options: [{ label: "Yes", description: "Continue" }] }]
const context = (abort: AbortSignal, sessionID = SessionID.make("ses_question_race")) => ({
  sessionID,
  messageID: MessageID.make("msg_question_race"),
  callID: "question-race",
  agent: "general",
  abort,
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
})

const observe = Effect.fn(function* () {
  const events = yield* EventV2Bridge.Service
  const asked = yield* Queue.unbounded<Question.Request>()
  const settled: { id: string; type: string }[] = []
  const off = yield* events.listen((event) => {
    if (Schema.is(Question.Event.Asked)(event)) Queue.offerUnsafe(asked, event.data)
    if (Schema.is(Question.Event.Replied)(event) || Schema.is(Question.Event.Rejected)(event))
      settled.push({ id: event.data.requestID, type: event.type })
    return Effect.void
  })
  yield* Effect.addFinalizer(() => off)
  return { next: Queue.take(asked).pipe(Effect.timeout("5 seconds")), settled }
})

it.instance("aborting a waiting tool removes its question exactly once and rejects stale replies", () =>
  Effect.gen(function* () {
    const question = yield* Question.Service
    const definition = yield* QuestionTool
    const tool = yield* definition.init()
    const events = yield* observe()
    const controller = new AbortController()
    const run = yield* tool.execute({ questions }, context(controller.signal)).pipe(Effect.forkScoped)
    const request = yield* events.next
    controller.abort()
    controller.abort()
    const exit = yield* Fiber.await(run).pipe(Effect.timeout("5 seconds"))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    expect(yield* question.list()).toEqual([])
    expect(events.settled).toEqual([{ id: request.id, type: Question.Event.Rejected.type }])
    for (const operation of [
      question.reply({ requestID: request.id, answers: [["Yes"]] }),
      question.reject(request.id),
    ]) {
      const stale = yield* operation.pipe(Effect.exit)
      expect(Exit.isFailure(stale)).toBe(true)
      if (Exit.isFailure(stale)) expect(Cause.squash(stale.cause)).toMatchObject({ _tag: "Question.NotFoundError" })
    }
    expect(events.settled).toHaveLength(1)
  }),
)

for (const action of ["reply", "reject"] as const) {
  it.instance(`${action} followed by abort does not emit a second settlement`, () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const definition = yield* QuestionTool
      const tool = yield* definition.init()
      const events = yield* observe()
      const controller = new AbortController()
      const run = yield* tool.execute({ questions }, context(controller.signal)).pipe(Effect.forkScoped)
      const request = yield* events.next
      yield* action === "reply"
        ? question.reply({ requestID: request.id, answers: [["Yes"]] })
        : question.reject(request.id)
      const exit = yield* Fiber.await(run).pipe(Effect.timeout("5 seconds"))
      expect(Exit.isSuccess(exit)).toBe(action === "reply")
      if (Exit.isSuccess(exit)) expect(exit.value.metadata.answers).toEqual([["Yes"]])
      controller.abort()
      expect(yield* question.list()).toEqual([])
      expect(events.settled).toEqual([
        { id: request.id, type: action === "reply" ? Question.Event.Replied.type : Question.Event.Rejected.type },
      ])
    }),
  )
}

it.instance("aborting one session leaves another session's question answerable", () =>
  Effect.gen(function* () {
    const question = yield* Question.Service
    const definition = yield* QuestionTool
    const tool = yield* definition.init()
    const events = yield* observe()
    const first = new AbortController()
    const second = new AbortController()
    const one = yield* tool
      .execute({ questions }, context(first.signal, SessionID.make("ses_one")))
      .pipe(Effect.forkScoped)
    const requestOne = yield* events.next
    const two = yield* tool
      .execute({ questions }, context(second.signal, SessionID.make("ses_two")))
      .pipe(Effect.forkScoped)
    const requestTwo = yield* events.next
    first.abort()
    yield* Fiber.await(one).pipe(Effect.timeout("5 seconds"))
    expect((yield* question.list()).map((request) => request.id)).toEqual([requestTwo.id])
    yield* question.reply({ requestID: requestTwo.id, answers: [["Yes"]] })
    expect((yield* Fiber.join(two)).metadata.answers).toEqual([["Yes"]])
    expect(events.settled).toEqual([
      { id: requestOne.id, type: Question.Event.Rejected.type },
      { id: requestTwo.id, type: Question.Event.Replied.type },
    ])
  }),
)

for (const action of ["reply", "reject"] as const) {
  it.instance(`concurrent ${action} and abort settle each request once across both launch orders`, () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const definition = yield* QuestionTool
      const tool = yield* definition.init()
      const events = yield* observe()
      for (let attempt = 0; attempt < 20; attempt++) {
        const controller = new AbortController()
        const run = yield* tool.execute({ questions }, context(controller.signal)).pipe(Effect.forkScoped)
        const request = yield* events.next
        const response = (
          action === "reply"
            ? question.reply({ requestID: request.id, answers: [["Yes"]] })
            : question.reject(request.id)
        ).pipe(Effect.exit)
        const abort = Effect.sync(() => controller.abort())
        yield* Effect.all(attempt % 2 === 0 ? [response, abort] : [abort, response], { concurrency: "unbounded" })
        const exit = yield* Fiber.await(run).pipe(Effect.timeout("5 seconds"))
        if (Exit.isSuccess(exit)) {
          expect(action).toBe("reply")
          expect(exit.value.metadata.answers).toEqual([["Yes"]])
        }
        if (Exit.isFailure(exit)) {
          if (action === "reply") expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
          if (action === "reject")
            expect(
              Cause.hasInterruptsOnly(exit.cause) || Cause.squash(exit.cause) instanceof Question.RejectedError,
            ).toBe(true)
        }
        expect(yield* question.list()).toEqual([])
        expect(events.settled.filter((event) => event.id === request.id)).toHaveLength(1)
      }
      expect(events.settled).toHaveLength(20)
    }),
  )
}
