export * as CompactionRecent from "./compaction-recent"

import { ContentPart, Message } from "@stodex-ai/llm/schema"
import { Schema } from "effect"

const decode = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)
const valid = Schema.is(Schema.Struct({
  type: Schema.Literal("session-memory-recent-v1"),
  messages: Schema.Array(Schema.Struct({
    id: Schema.optional(Schema.String),
    role: Schema.Literals(["system", "user", "assistant", "tool"]),
    content: Schema.Array(ContentPart),
    metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    native: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  })),
}))

// Rendering and provider history must agree about which saved messages survive.
export function parse(value: string) {
  const parsed = decode(value)
  if (parsed._tag === "None" || !valid(parsed.value)) return
  return parsed.value.messages.map(Message.make)
}

export function hasConversationMessages(messages: readonly Message[] | undefined) {
  return messages?.some((message) => message.role !== "system" &&
    !message.metadata?.compactionAttachment && !message.metadata?.compactionAttachmentPart) ?? false
}
