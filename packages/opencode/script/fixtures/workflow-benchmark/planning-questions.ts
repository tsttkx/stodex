import assert from "node:assert/strict"
import { Schema } from "effect"
import { Question } from "@opencode-ai/schema/question"

type Request = (route: string, body?: unknown) => Promise<unknown>

export async function listPlanningQuestions(request: Request) {
  const [modern, legacy] = await Promise.all([request("/api/question/request"), request("/question")])
  const current = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Array(Question.Request) }))(modern).data
  const previous = Schema.decodeUnknownSync(Schema.Array(Question.Request))(legacy)
  for (const question of previous) {
    const mirrored = current.find((item) => item.id === question.id)
    if (mirrored) assert.deepEqual(mirrored, question, "Conflicting question projections")
  }
  return [
    ...current.map((question) => ({ protocol: "v2" as const, question })),
    ...previous
      .filter((question) => !current.some((item) => item.id === question.id))
      .map((question) => ({ protocol: "legacy" as const, question })),
  ]
}

export async function replyPlanningQuestion(
  request: Request,
  entry: Awaited<ReturnType<typeof listPlanningQuestions>>[number],
  reply: Question.Reply,
) {
  if (entry.protocol === "legacy") {
    const result = await request(`/question/${entry.question.id}/reply`, { answers: reply.answers })
    assert.equal(result, true, "Legacy broker did not acknowledge the reply")
    return
  }
  await request(`/api/session/${entry.question.sessionID}/question/${entry.question.id}/reply`, reply)
}
