export * as SessionMessageCompat from "./message-compat"

import { Schema } from "effect"
import { SessionMessage } from "@opencode-ai/core/session/message"
import type { SessionV2 } from "@opencode-ai/core/session"
import { SessionV1 } from "@opencode-ai/core/v1/session"

/** Wire compatibility for terminal commands that still return a V1 message envelope. */
export function messages(input: readonly SessionMessage.Message[], session: SessionV2.Info): SessionV1.WithParts[] {
  let parentID = ""
  return input.flatMap((value): SessionV1.WithParts[] => {
    const message = Schema.encodeSync(SessionMessage.Message)(value)
    if (message.type !== "user" && message.type !== "assistant") return []
    const base = { sessionID: session.id, messageID: message.id }
    if (message.type === "user") {
      parentID = message.id
      return [
        Schema.decodeUnknownSync(SessionV1.WithParts)({
          info: {
            id: message.id,
            sessionID: session.id,
            role: "user",
            time: message.time,
            agent: session.agent ?? "general",
            model: { providerID: session.model?.providerID ?? "unknown", modelID: session.model?.id ?? "unknown" },
          },
          parts: [
            { ...base, id: `prt_${message.id}_text`, type: "text", text: message.text },
            ...(message.files ?? []).map((file, index) => ({
              ...base,
              id: `prt_${message.id}_file_${index}`,
              type: "file",
              mime: file.mime,
              filename: file.name,
              url: file.uri,
            })),
          ],
        }) as SessionV1.WithParts,
      ]
    }
    return [
      Schema.decodeUnknownSync(SessionV1.WithParts)({
        info: {
          id: message.id,
          sessionID: session.id,
          role: "assistant",
          parentID,
          time: message.time,
          agent: message.agent,
          mode: message.agent,
          modelID: message.model.id,
          providerID: message.model.providerID,
          variant: message.model.variant,
          path: { cwd: session.location.directory, root: session.location.directory },
          cost: message.cost ?? 0,
          tokens: message.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          finish: message.finish,
          ...(message.error ? { error: { name: "UnknownError", data: { message: message.error.message } } } : {}),
        },
        parts: message.content.map((part) => {
          const item = { ...base, id: `prt_${part.id}`, type: part.type }
          if (part.type === "text") return { ...item, text: part.text }
          if (part.type === "reasoning")
            return {
              ...item,
              text: part.text,
              time: { start: message.time.created, end: message.time.completed },
              metadata: part.providerMetadata,
            }
          const tool = { ...item, tool: part.name, callID: part.id }
          const time = {
            start: part.time.created,
            end: part.time.completed ?? message.time.completed ?? part.time.created,
          }
          if (part.state.status === "pending")
            return { ...tool, state: { status: "pending", input: {}, raw: part.state.input } }
          if (part.state.status === "running")
            return { ...tool, state: { status: "running", input: part.state.input, time: { start: time.start } } }
          if (part.state.status === "error")
            return {
              ...tool,
              state: { status: "error", input: part.state.input, error: part.state.error.message, time },
            }
          return {
            ...tool,
            state: {
              status: "completed",
              input: part.state.input,
              title: part.name,
              time,
              output: part.state.content
                .flatMap((content) => (content.type === "text" ? [content.text] : []))
                .join("\n"),
              metadata: part.state.structured && typeof part.state.structured === "object" ? part.state.structured : {},
              ...(part.state.attachments
                ? {
                    attachments: part.state.attachments.map((file, index) => ({
                      ...base,
                      id: `prt_${part.id}_attachment_${index}`,
                      type: "file",
                      mime: file.mime,
                      filename: file.name,
                      url: file.uri,
                    })),
                  }
                : {}),
            },
          }
        }),
      }) as SessionV1.WithParts,
    ]
  })
}
