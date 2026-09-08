import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { Question } from "../question"
import DESCRIPTION from "./question.txt"

export const Parameters = Schema.Struct({
  questions: Schema.mutable(Schema.Array(Question.Prompt)).annotate({ description: "Questions to ask" }),
})

type Metadata = {
  answers: ReadonlyArray<Question.Answer>
  annotations?: Readonly<Record<string, Question.Annotation>>
  attachments?: ReadonlyArray<Question.Attachment>
  feedback?: string
}

const init = Effect.gen(function* () {
    const question = yield* Question.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          const response = yield* question.askDetailed({
            sessionID: ctx.sessionID,
            questions: params.questions,
            tool: ctx.callID ? { messageID: ctx.messageID, callID: ctx.callID } : undefined,
          })

          const formatted = params.questions
            .map((q, i) => {
              const answer = response.answers[i]
              const annotation = response.annotations?.[q.question]
              return [
                `"${q.question}"="${answer?.length ? answer.join(", ") : "Unanswered"}"`,
                annotation?.preview ? `selected preview:\n${annotation.preview}` : undefined,
                annotation?.notes ? `user notes: ${annotation.notes}` : undefined,
              ].filter((part): part is string => part !== undefined).join(" ")
            })
            .join(", ")

          return {
            title: `Asked ${params.questions.length} question${params.questions.length > 1 ? "s" : ""}`,
            output: response.feedback ?? `User has answered your questions: ${formatted}. You can now continue with the user's answers in mind.`,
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
        }).pipe(Effect.orDie),
    }
  })

export const QuestionTool = Tool.define<typeof Parameters, Metadata, Question.Service>("question", init)
export const AskUserQuestionTool = Tool.define<typeof Parameters, Metadata, Question.Service>("AskUserQuestion", init)
