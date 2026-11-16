import { Schema } from "effect"

const origin = Schema.Struct({ kind: Schema.Literal("agent-message"), sessionID: Schema.String, taskID: Schema.String })
const envelope = Schema.fromJsonString(Schema.Struct({
  from: Schema.Struct({ agentId: Schema.String, taskID: Schema.String, name: Schema.String }),
  message: Schema.String,
  summary: Schema.optional(Schema.String),
}))
const decode = Schema.decodeUnknownOption(envelope)

export function ordinaryAgentMessage(part: { text: string; metadata?: Record<string, unknown> }) {
  const sender = part.metadata?.origin
  if (part.metadata?.ordinaryTaskProgress !== true || !Schema.is(origin)(sender) || !sender.sessionID || !sender.taskID) return
  const content = part.text.trim().match(/^<agent-message>\s*([\s\S]*)\s*<\/agent-message>$/)?.[1]
  if (!content) return
  const result = decode(content)
  if (result._tag === "None") return
  const value = result.value
  if (value.from.agentId !== sender.sessionID || value.from.taskID !== sender.taskID ||
    !value.from.name.trim() || !value.message.trim()) return
  return {
    id: sender.taskID, childID: sender.sessionID, name: value.from.name, message: value.message,
    ...(value.summary !== undefined ? { summary: value.summary } : {}),
  }
}
