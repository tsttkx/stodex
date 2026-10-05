import { Effect, Schema } from "effect"
import { Tool } from "./tool"
import { Question } from "../question"
import { Session } from "@/session/session"
import DESCRIPTION from "./question.txt"

export const Parameters = Schema.Struct({
  questions: Schema.mutable(Schema.Array(Question.Prompt)).annotate({ description: "Questions to ask" }),
})

type Metadata = {
  answers: ReadonlyArray<Question.Answer>
  annotations?: Readonly<Record<string, Question.Annotation>>
  attachments?: ReadonlyArray<Question.Attachment>
  feedback?: string
  dismissed?: boolean
}

const init = Effect.gen(function* () {
  const question = yield* Question.Service
  const sessions = yield* Session.Service

  return {
    description: DESCRIPTION,
    parameters: Parameters,
    execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
      Effect.gen(function* () {
        if (ctx.abort.aborted) return yield* Effect.interrupt
        // Tool callbacks cross a Promise boundary, so bind the waiting question
        // to the provider's cancellation signal as well as its Effect lifetime.
        const stopped = Effect.callback<never>((resume) => {
          const abort = () => resume(Effect.interrupt)
          if (ctx.abort.aborted) abort()
          if (!ctx.abort.aborted) ctx.abort.addEventListener("abort", abort, { once: true })
          return Effect.sync(() => ctx.abort.removeEventListener("abort", abort))
        })
        return yield* question
          .askDetailed({
            sessionID: ctx.sessionID,
            questions: params.questions,
            tool: ctx.callID ? { messageID: ctx.messageID, callID: ctx.callID } : undefined,
          })
          .pipe(
            Effect.raceFirst(stopped),
            Effect.map((response) => formatQuestionReply(params.questions, response)),
            Effect.catchTag("QuestionRejectedError", (error) =>
              Effect.gen(function* () {
                if (ctx.agent !== "coordinator" || ctx.abort.aborted) return yield* error
                const session = yield* sessions.get(ctx.sessionID)
                const workflow = session.metadata?.staticWorkflow
                if (
                  !workflow ||
                  typeof workflow !== "object" ||
                  Array.isArray(workflow) ||
                  !("role" in workflow) ||
                  workflow.role !== "coordinator" ||
                  !("executionID" in workflow) ||
                  typeof workflow.executionID !== "string"
                )
                  return yield* error
                const { getCoordinatorExecution, coordinatorSessionCanControl } = yield* Effect.promise(
                  () => import("./coordinator-state"),
                )
                const execution = getCoordinatorExecution(session.directory, workflow.executionID)
                if (
                  !execution ||
                  !["active", "paused"].includes(execution.status) ||
                  ctx.abort.aborted ||
                  !("hostSessionID" in workflow) ||
                  workflow.hostSessionID !== execution.root_session_id ||
                  !session.parentID ||
                  !coordinatorSessionCanControl(execution, session.parentID)
                )
                  return yield* error
                // A dismissed question is not an answer or approval. Let the original
                // coordinator request the missing answer through its normal next turn.
                return {
                  title: "Question dismissed; answer still required",
                  output:
                    "The user dismissed the question without answering. No answer or approval was granted. Continue in this coordinator session and call the question tool again for the missing answer or confirmation. Preserve the existing plan and child tasks; do not dispatch replacement agents or advance an approval gate.",
                  metadata: { answers: [], dismissed: true },
                }
              }),
            ),
          )
      }).pipe(Effect.orDie),
  }
})

export const QuestionTool = Tool.define<typeof Parameters, Metadata, Question.Service | Session.Service>(
  "question",
  init,
)
export const AskUserQuestionTool = Tool.define<typeof Parameters, Metadata, Question.Service | Session.Service>(
  "AskUserQuestion",
  init,
)

function formatQuestionReply(questions: ReadonlyArray<Question.Info>, response: Question.Reply) {
  const formatted = questions
    .map((q, i) => {
      const answer = response.answers[i]
      const annotation = response.annotations?.[q.question]
      return [
        `"${q.question}"="${answer?.length ? answer.join(", ") : "Unanswered"}"`,
        annotation?.preview ? `selected preview:\n${annotation.preview}` : undefined,
        annotation?.notes ? `user notes: ${annotation.notes}` : undefined,
      ]
        .filter((part): part is string => part !== undefined)
        .join(" ")
    })
    .join(", ")

  return {
    title: `Asked ${questions.length} question${questions.length > 1 ? "s" : ""}`,
    output:
      response.feedback ??
      `User has answered your questions: ${formatted}. You can now continue with the user's answers in mind.`,
    metadata: {
      answers: response.answers,
      annotations: response.annotations,
      attachments: response.attachments,
      feedback: response.feedback,
    },
    attachments: response.attachments?.map((attachment) => ({
      type: "file" as const,
      mime: attachment.mediaType,
      filename: attachment.filename,
      url: `data:${attachment.mediaType};base64,${attachment.data}`,
    })),
  }
}
