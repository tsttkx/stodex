export * as SessionContext from "./session-context"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "./schema"

export const TextPart = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
}).annotate({ identifier: "SessionContext.TextPart" })
export type TextPart = typeof TextPart.Type

export const ReasoningPart = Schema.Struct({
  type: Schema.Literal("reasoning"),
  text: Schema.String,
}).annotate({ identifier: "SessionContext.ReasoningPart" })
export type ReasoningPart = typeof ReasoningPart.Type

export const MediaPart = Schema.Struct({
  type: Schema.Literal("media"),
  mediaType: Schema.String,
  dataLength: NonNegativeInt,
  filename: Schema.String.pipe(optional),
}).annotate({ identifier: "SessionContext.MediaPart" })
export type MediaPart = typeof MediaPart.Type

export const ToolCallPart = Schema.Struct({
  type: Schema.Literal("tool-call"),
  id: Schema.String,
  name: Schema.String,
  input: Schema.Unknown,
}).annotate({ identifier: "SessionContext.ToolCallPart" })
export type ToolCallPart = typeof ToolCallPart.Type

export const ToolResultPart = Schema.Struct({
  type: Schema.Literal("tool-result"),
  id: Schema.String,
  name: Schema.String,
  resultType: Schema.Literals(["json", "text", "error", "content"]),
  result: Schema.Unknown,
}).annotate({ identifier: "SessionContext.ToolResultPart" })
export type ToolResultPart = typeof ToolResultPart.Type

export const ContentPart = Schema.Union([TextPart, ReasoningPart, MediaPart, ToolCallPart, ToolResultPart])
  .pipe(Schema.toTaggedUnion("type"))
  .annotate({ identifier: "SessionContext.ContentPart" })
export type ContentPart = typeof ContentPart.Type

export const Message = Schema.Struct({
  role: Schema.Literals(["user", "assistant", "system", "tool"]),
  content: Schema.Array(ContentPart),
}).annotate({ identifier: "SessionContext.Message" })
export type Message = typeof Message.Type

export const Tool = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  inputSchema: Schema.Unknown,
  outputSchema: Schema.Unknown.pipe(optional),
  deferLoading: Schema.Boolean.pipe(optional),
  isMcp: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "SessionContext.Tool" })
export type Tool = typeof Tool.Type

export const Request = Schema.Struct({
  model: Schema.Struct({
    providerID: Schema.String,
    modelID: Schema.String,
    context: NonNegativeInt,
    output: NonNegativeInt,
    input: NonNegativeInt.pipe(optional),
    autoCompactTokens: NonNegativeInt.pipe(optional),
  }),
  system: Schema.Array(Schema.String),
  messages: Schema.Array(Message),
  tools: Schema.Array(Tool),
  availableTools: Schema.Array(Tool),
}).annotate({ identifier: "SessionContext.Request" })
export type Request = typeof Request.Type
