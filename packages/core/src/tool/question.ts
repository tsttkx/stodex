export * as QuestionTool from "./question"

import { ToolFailure } from "@opencode-ai/llm"
import { Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { Image } from "../image"
import { PermissionV2 } from "../permission"
import { QuestionV2 } from "../question"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "question"
export const claudeName = "AskUserQuestion"

export const description = `Use this tool when you need to ask the user questions during execution. This allows you to:
1. Gather user preferences or requirements
2. Clarify ambiguous instructions
3. Get decisions on implementation choices as you work
4. Offer choices to the user about what direction to take.

Usage notes:
- Users will always be able to select "Other" to provide custom text input
- Use \`multiple: true\` to allow multiple answers to be selected for a question
- If you recommend a specific option, make that the first option in the list and add "(Recommended)" at the end of the label

Preview feature:
Use the optional \`preview\` field on options when presenting concrete artifacts that users need to visually compare:
- ASCII mockups of UI layouts or components
- Code snippets showing different implementations
- Diagram variations
- Configuration examples

Preview content is rendered as markdown in a monospace box. Multi-line text with newlines is supported. When any option has a preview, the UI switches to a side-by-side layout with a vertical option list on the left and preview on the right. Do not use previews for simple preference questions where labels and descriptions suffice. Note: previews are only supported for single-select questions.`

export const Input = Schema.Struct({
  questions: Schema.Array(QuestionV2.Prompt).annotate({ description: "Questions to ask" }),
})

export const Output = QuestionV2.Reply
export type Output = typeof Output.Type

export const toModelOutput = (
  questions: ReadonlyArray<QuestionV2.Prompt>,
  output: Output,
) => {
  if (output.feedback) return output.feedback
  const formatted = questions
    .map(
      (question, index) => {
        const answer = output.answers[index]
        const annotation = output.annotations?.[question.question]
        return [
          `"${question.question}"="${answer?.length ? answer.join(", ") : "Unanswered"}"`,
          annotation?.preview ? `selected preview:\n${annotation.preview}` : undefined,
          annotation?.notes ? `user notes: ${annotation.notes}` : undefined,
        ].filter((part): part is string => part !== undefined).join(" ")
      },
    )
    .join(", ")
  return `User has answered your questions: ${formatted}. You can now continue with the user's answers in mind.`
}

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const question = yield* QuestionV2.Service
    const permission = yield* PermissionV2.Service
    const image = yield* Image.Service

    const tool = Tool.make({
          description,
          searchHint: "prompt the user with a multiple-choice question",
          input: Input,
          output: Output,
          toModelOutput: ({ input, output }) => [
            { type: "text", text: toModelOutput(input.questions, output) },
            ...(output.attachments ?? []).map((attachment) => ({
              type: "file" as const,
              data: attachment.data,
              mime: attachment.mediaType,
              name: attachment.filename,
            })),
          ],
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "question",
                resources: ["*"],
                sessionID: context.sessionID,
                agent: context.agent,
                source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
              }).pipe(Effect.mapError(() => new ToolFailure({ message: "Permission denied: question" })))
              const response = yield* question.askDetailed({
                sessionID: context.sessionID,
                questions: input.questions,
                tool: { messageID: context.assistantMessageID, callID: context.toolCallID },
              }).pipe(Effect.orDie)
              const attachments = yield* Effect.forEach(response.attachments ?? [], (attachment) =>
                image.normalize(attachment.filename ?? "Pasted image", {
                  uri: `data:${attachment.mediaType};base64,${attachment.data}`,
                  name: attachment.filename,
                  content: attachment.data,
                  encoding: "base64",
                  mime: attachment.mediaType,
                }).pipe(
                  Effect.catchTag("Image.ResizerUnavailableError", () =>
                    Effect.succeed({
                      uri: `data:${attachment.mediaType};base64,${attachment.data}`,
                      name: attachment.filename,
                      content: attachment.data,
                      encoding: "base64" as const,
                      mime: attachment.mediaType,
                    }),
                  ),
                  Effect.mapError((error) => new ToolFailure({ message: error.message })),
                  Effect.map((content) => ({
                    ...attachment,
                    data: content.content,
                    mediaType: content.mime,
                  })),
                ),
              )
              return { ...response, attachments: attachments.length ? attachments : undefined }
            }),
        })
    const claudeTool = Tool.withPermission(tool, name)
    yield* tools
      .register({
        [name]: tool,
        [claudeName]: claudeTool,
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/question",
  layer,
  deps: [ToolRegistry.node, PermissionV2.node, QuestionV2.node, Image.node],
})
