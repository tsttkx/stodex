import type { Event, Message, Part, Session } from "@stodex-ai/sdk/v2/client"
import { webCompactionTimestamp } from "../utils/web-compaction"
import {
  adaptSessionMessages,
  adaptSessionToolResult,
  adaptV2PermissionRequest,
  adaptV2QuestionRequest,
  isInterruptedMessage,
} from "./session-v2-messages"

type Change = { type: string; properties?: unknown }

export function createSessionV2Events(input: {
  session: (id: string) => Session | undefined
  messages: (id: string) => readonly Message[]
  parts: (id: string) => readonly Part[]
  apply: (event: Change) => void
  refresh: (sessionID: string) => void
  observe?: (sessionID: string, messageID: string, decided?: boolean) => void
}) {
  const seen = new Set<string>()
  // The sync store is sorted by ID. Background task notification IDs can sort
  // after later human prompts. Match the chronological ownership used by history.
  const promptAt = (sessionID: string, timestamp: number) => input.messages(sessionID)
    .reduce<Extract<Message, { role: "user" }> | undefined>((latest, candidate) => {
      if (candidate.role !== "user" || candidate.time.created > timestamp) return latest
      if (!latest || candidate.time.created > latest.time.created ||
        (candidate.time.created === latest.time.created && candidate.id.localeCompare(latest.id) > 0)) return candidate
      return latest
    }, undefined)?.id ?? ""
  const message = (sessionID: string, id: string, timestamp: number) => {
    const current = input.messages(sessionID).find((item) => item.id === id)
    if (current?.role === "assistant") return current
    const session = input.session(sessionID)
    const info: Extract<Message, { role: "assistant" }> = {
      id,
      sessionID,
      role: "assistant",
      time: { created: timestamp },
      parentID: promptAt(sessionID, timestamp),
      agent: session?.agent ?? "general",
      mode: "",
      modelID: session?.model?.id ?? "unknown",
      providerID: session?.model?.providerID ?? "unknown",
      path: { cwd: session?.directory ?? "", root: session?.directory ?? "" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    input.apply({ type: "message.updated", properties: { info, provisional: true } })
    return info
  }
  const updatePart = (part: Part) => input.apply({ type: "message.part.updated", properties: { part } })

  return (raw: Change & { id?: string }) => {
    if (
      !raw.type.startsWith("session.next.") &&
      !raw.type.startsWith("permission.v2.") &&
      !raw.type.startsWith("question.v2.")
    )
      return false
    if (raw.id && seen.has(raw.id)) return true
    if (raw.id) {
      seen.add(raw.id)
      if (seen.size > 4096) seen.delete(seen.values().next().value!)
    }
    const properties = raw.properties
    const event = (properties && typeof properties === "object" && "timestamp" in properties && typeof properties.timestamp === "string"
      ? { ...raw, properties: { ...properties, timestamp: webCompactionTimestamp(properties.timestamp) } }
      : raw) as Event
    if (event.type === "permission.v2.asked") {
      input.apply({ type: "permission.asked", properties: adaptV2PermissionRequest(event.properties) })
      return true
    }
    if (event.type === "question.v2.asked") {
      input.apply({ type: "question.asked", properties: adaptV2QuestionRequest(event.properties) })
      return true
    }
    if (
      event.type === "permission.v2.replied" ||
      event.type === "question.v2.replied" ||
      event.type === "question.v2.rejected"
    ) {
      input.apply({ type: event.type.replace(".v2.", "."), properties: event.properties })
      return true
    }
    if (
      event.type === "session.next.agent.switched" ||
      event.type === "session.next.model.switched" ||
      event.type === "session.next.title.updated"
    ) {
      const session = input.session(event.properties.sessionID)
      if (!session) {
        input.refresh(event.properties.sessionID)
        return true
      }
      if (event.type === "session.next.title.updated" && session.title !== event.properties.previousTitle) return true
      const change =
        event.type === "session.next.agent.switched"
          ? { agent: event.properties.agent }
          : event.type === "session.next.model.switched"
            ? { model: event.properties.model }
            : { title: event.properties.title }
      input.apply({ type: "session.updated", properties: { info: { ...session, ...change } } })
      return true
    }
    if (event.type === "session.next.prompt.admitted" || event.type === "session.next.prompt.decided") {
      input.observe?.(
        event.properties.sessionID,
        event.properties.messageID,
        event.type === "session.next.prompt.decided",
      )
      return true
    }
    if (event.type === "session.next.prompted") {
      const props = event.properties
      input.observe?.(props.sessionID, props.messageID, true)
      const session = input.session(props.sessionID)
      if (!session) {
        input.refresh(props.sessionID)
        return true
      }
      const bundles = adaptSessionMessages(
        [
          {
            id: props.messageID,
            type: "user",
            text: props.prompt.text,
            system: props.prompt.system,
            time: { created: props.timestamp },
            files: props.prompt.files,
            metadata: props.metadata,
          },
        ],
        session,
      )
      bundles.forEach((bundle) => {
        input.apply({ type: "message.updated", properties: { info: bundle.info } })
        bundle.parts.forEach(updatePart)
      })
      input.refresh(props.sessionID)
      return true
    }
    if (event.type === "session.next.message.removed") {
      input.apply({ type: "message.removed", properties: event.properties })
      return true
    }
    if (
      event.type === "session.next.compaction.started" || event.type === "session.next.compaction.delta" ||
      event.type === "session.next.compaction.ended" || event.type === "session.next.compaction.failed"
    ) {
      input.apply({ type: "session.compaction", properties: event })
      if (event.type === "session.next.compaction.delta") return true
      if (event.type === "session.next.compaction.ended") {
        const props = event.properties
        const session = input.session(props.sessionID)
        if (session) {
          const bundle = adaptSessionMessages([{
            id: props.messageID, type: "compaction", reason: props.reason,
            summary: props.text, recent: props.recent, tokenEstimate: props.tokenEstimate,
            time: { created: webCompactionTimestamp(props.timestamp) },
          }], session)[0]!
          if (bundle.info.role === "assistant")
            bundle.info.parentID = promptAt(props.sessionID, bundle.info.time.created)
          input.apply({ type: "message.updated", properties: { info: bundle.info } })
          bundle.parts.forEach(updatePart)
        }
      }
      input.refresh(event.properties.sessionID)
      return true
    }
    if (event.type === "session.next.step.started") {
      const props = event.properties
      input.apply({ type: "session.status", properties: { sessionID: props.sessionID, status: { type: "busy" } } })
      const info = message(props.sessionID, props.assistantMessageID, props.timestamp)
      input.apply({
        type: "message.updated",
        properties: {
          info: { ...info, agent: props.agent, modelID: props.model.id, providerID: props.model.providerID },
        },
      })
      return true
    }
    if (event.type === "session.next.step.ended" || event.type === "session.next.step.failed") {
      const props = event.properties
      const info = message(props.sessionID, props.assistantMessageID, props.timestamp)
      const change =
        event.type === "session.next.step.ended"
          ? {
              finish: event.properties.finish,
              cost: event.properties.cost,
              tokens: event.properties.tokens,
              usageKnown: event.properties.usageKnown,
              costKnown: event.properties.costKnown,
            }
          : {
              error: isInterruptedMessage(event.properties.error.message)
                ? {
                    name: "MessageAbortedError" as const,
                    data: { message: event.properties.error.message },
                  }
                : {
                    name: "APIError" as const,
                    data: { message: event.properties.error.message, isRetryable: false },
                  },
            }
      input.apply({
        type: "message.updated",
        properties: { info: { ...info, ...change, time: { ...info.time, completed: props.timestamp } } },
      })
      input.refresh(props.sessionID)
      return true
    }
    if (
      event.type === "session.next.text.started" ||
      event.type === "session.next.text.delta" ||
      event.type === "session.next.text.ended" ||
      event.type === "session.next.reasoning.started" ||
      event.type === "session.next.reasoning.delta" ||
      event.type === "session.next.reasoning.ended"
    ) {
      const props = event.properties
      const info = message(props.sessionID, props.assistantMessageID, props.timestamp)
      const id = "textID" in props ? props.textID : props.reasoningID
      const type = "textID" in props ? "text" : "reasoning"
      const current = input.parts(info.id).find((part) => part.id === id)
      if (!current)
        updatePart({
          id,
          sessionID: props.sessionID,
          messageID: info.id,
          type,
          text: "",
          time: { start: props.timestamp },
        })
      if ("delta" in props) {
        input.apply({
          type: "message.part.delta",
          properties: {
            sessionID: props.sessionID,
            messageID: info.id,
            partID: id,
            field: "text",
            delta: props.delta,
            ...("offset" in props && typeof props.offset === "number" ? { offset: props.offset } : {}),
          },
        })
        return true
      }
      if ("text" in props)
        updatePart({
          id,
          sessionID: props.sessionID,
          messageID: info.id,
          type,
          text: props.text,
          time: {
            start:
              current && "time" in current && current.time && "start" in current.time
                ? current.time.start
                : info.time.created,
            end: props.timestamp,
          },
          ...("providerMetadata" in props && props.providerMetadata
            ? { metadata: { providerMetadata: props.providerMetadata } }
            : {}),
        })
      return true
    }
    if (
      event.type === "session.next.tool.input.started" ||
      event.type === "session.next.tool.input.delta" ||
      event.type === "session.next.tool.input.ended" ||
      event.type === "session.next.tool.called" ||
      event.type === "session.next.tool.progress" ||
      event.type === "session.next.tool.success" ||
      event.type === "session.next.tool.failed"
    ) {
      const props = event.properties
      const info = message(props.sessionID, props.assistantMessageID, props.timestamp)
      const current = input
        .parts(info.id)
        .find((part): part is Extract<Part, { type: "tool" }> => part.id === props.callID && part.type === "tool")
      const part: Extract<Part, { type: "tool" }> = current ?? {
        id: props.callID,
        sessionID: props.sessionID,
        messageID: info.id,
        type: "tool",
        callID: props.callID,
        tool: "name" in props ? props.name : "tool" in props ? props.tool : "tool",
        state: { status: "pending", input: {}, raw: "" },
      }
      if (event.type === "session.next.tool.input.started") {
        updatePart(part)
        return true
      }
      if (event.type === "session.next.tool.input.delta" || event.type === "session.next.tool.input.ended") {
        if (part.state.status === "pending")
          updatePart({
            ...part,
            state: {
              ...part.state,
              raw: "delta" in props ? part.state.raw + props.delta : "text" in props ? props.text : part.state.raw,
            },
          })
        return true
      }
      if (event.type === "session.next.tool.called") {
        updatePart({
          ...part,
          tool: event.properties.tool,
          state: {
            status: "running",
            input: event.properties.input,
            title: event.properties.tool,
            metadata: {},
            time: { start: props.timestamp },
          },
        })
        return true
      }
      const start = "time" in part.state ? part.state.time.start : info.time.created
      if (event.type === "session.next.tool.failed")
        updatePart({
          ...part,
          state: {
            status: "error",
            input: part.state.input,
            error: event.properties.error.message,
            metadata: isInterruptedMessage(event.properties.error.message) ? { interrupted: true } : undefined,
            time: { start, end: props.timestamp },
          },
        })
      if (event.type === "session.next.tool.progress" || event.type === "session.next.tool.success") {
        const props = event.properties
        const result = adaptSessionToolResult(part.tool, props)
        updatePart({
          ...part,
          state:
            event.type === "session.next.tool.progress"
              ? {
                  status: "running",
                  input: part.state.input,
                  title: part.tool,
                  metadata: { ...result.metadata, output: result.output },
                  time: { start },
                }
              : {
                  status: "completed",
                  input: part.state.input,
                  title: part.tool,
                  metadata: result.metadata,
                  output: result.output,
                  time: { start, end: props.timestamp },
                },
        })
      }
      if (event.type === "session.next.tool.success" || event.type === "session.next.tool.failed")
        input.refresh(props.sessionID)
      return true
    }
    if (event.type === "session.next.retried" && !event.properties.compactionMessageID) {
      input.apply({
        type: "session.status",
        properties: {
          sessionID: event.properties.sessionID,
          status: {
            type: "retry",
            attempt: event.properties.attempt,
            message: event.properties.error.message,
            next: event.properties.timestamp + event.properties.delayMs,
          },
        },
      })
      return true
    }
    if (
      "properties" in event &&
      "sessionID" in event.properties &&
      typeof event.properties.sessionID === "string" &&
      !event.type.endsWith(".delta") &&
      !event.type.endsWith(".progress") &&
      !event.type.startsWith("session.next.hook.")
    )
      input.refresh(event.properties.sessionID)
    return true
  }
}
