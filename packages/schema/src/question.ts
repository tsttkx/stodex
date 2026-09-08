export * as Question from "./question"

import { Schema } from "effect"
import { optional } from "./schema"
import { define, inventory } from "./event"
import { ascending } from "./identifier"
import { SessionID } from "./session-id"
import { statics } from "./schema"

export const ID = Schema.String.check(Schema.isStartsWith("que")).pipe(
  Schema.brand("QuestionV2.ID"),
  statics((schema) => {
    const create = () => schema.make("que_" + ascending())
    return {
      create,
      ascending: (id?: string) => (id === undefined ? create() : schema.make(id)),
    }
  }),
)
export type ID = typeof ID.Type

export const Option = Schema.Struct({
  label: Schema.String.annotate({ description: "Display text (1-5 words, concise)" }),
  description: Schema.String.annotate({ description: "Explanation of choice" }),
  preview: Schema.String.pipe(optional).annotate({
    description: "Optional markdown preview rendered while this option is focused",
  }),
}).annotate({ identifier: "QuestionV2.Option" })
export interface Option extends Schema.Schema.Type<typeof Option> {}

const base = {
  question: Schema.String.annotate({ description: "Complete question" }),
  header: Schema.String.annotate({ description: "Very short label (max 30 chars)" }),
  options: Schema.Array(Option).annotate({ description: "Available choices" }),
  multiple: Schema.Boolean.pipe(optional).annotate({ description: "Allow selecting multiple choices" }),
}

export const Info = Schema.Struct({
  ...base,
  custom: Schema.Boolean.pipe(optional).annotate({
    description: "Allow typing a custom answer (default: true)",
  }),
}).annotate({ identifier: "QuestionV2.Info" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

export const Prompt = Schema.Struct(base).annotate({ identifier: "QuestionV2.Prompt" })
export interface Prompt extends Schema.Schema.Type<typeof Prompt> {}

export const Tool = Schema.Struct({
  messageID: Schema.String,
  callID: Schema.String,
}).annotate({ identifier: "QuestionV2.Tool" })
export interface Tool extends Schema.Schema.Type<typeof Tool> {}

export const Request = Schema.Struct({
  id: ID,
  sessionID: SessionID,
  questions: Schema.Array(Info).annotate({ description: "Questions to ask" }),
  tool: Tool.pipe(optional),
}).annotate({ identifier: "QuestionV2.Request" })
export interface Request extends Schema.Schema.Type<typeof Request> {}

export const Answer = Schema.Array(Schema.String).annotate({ identifier: "QuestionV2.Answer" })
export type Answer = typeof Answer.Type

export const Annotation = Schema.Struct({
  preview: Schema.String.pipe(optional),
  notes: Schema.String.pipe(optional),
}).annotate({ identifier: "QuestionV2.Annotation" })
export interface Annotation extends Schema.Schema.Type<typeof Annotation> {}

export const ImageDimensions = Schema.Struct({
  originalWidth: Schema.Number.pipe(optional),
  originalHeight: Schema.Number.pipe(optional),
  displayWidth: Schema.Number.pipe(optional),
  displayHeight: Schema.Number.pipe(optional),
}).annotate({ identifier: "QuestionV2.ImageDimensions" })
export interface ImageDimensions extends Schema.Schema.Type<typeof ImageDimensions> {}

export const Attachment = Schema.Struct({
  type: Schema.Literal("image"),
  data: Schema.String,
  mediaType: Schema.String,
  filename: Schema.String.pipe(optional),
  dimensions: ImageDimensions.pipe(optional),
}).annotate({ identifier: "QuestionV2.Attachment" })
export interface Attachment extends Schema.Schema.Type<typeof Attachment> {}

export const Reply = Schema.Struct({
  answers: Schema.Array(Answer).annotate({
    description: "User answers in order of questions (each answer is an array of selected labels)",
  }),
  annotations: Schema.Record(Schema.String, Annotation).pipe(optional).annotate({
    description: "Optional per-question selected preview and user notes",
  }),
  attachments: Schema.Array(Attachment).pipe(optional).annotate({
    description: "Optional images attached while answering",
  }),
  feedback: Schema.String.pipe(optional).annotate({
    description: "Claude-compatible clarification or plan-interview feedback instead of a final answer",
  }),
}).annotate({ identifier: "QuestionV2.Reply" })
export interface Reply extends Schema.Schema.Type<typeof Reply> {}

const Asked = define({ type: "question.v2.asked", schema: Request.fields })
const Replied = define({
  type: "question.v2.replied",
  schema: {
    sessionID: SessionID,
    requestID: ID,
    answers: Schema.Array(Answer),
    annotations: Schema.Record(Schema.String, Annotation).pipe(optional),
    attachments: Schema.Array(Attachment).pipe(optional),
    feedback: Schema.String.pipe(optional),
  },
})
const Rejected = define({
  type: "question.v2.rejected",
  schema: {
    sessionID: SessionID,
    requestID: ID,
  },
})
export const Event = { Asked, Replied, Rejected, Definitions: inventory(Asked, Replied, Rejected) }
