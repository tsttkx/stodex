export * as SessionMessageCompat from "./message-compat"

import { Schema } from "effect"
import { SessionMessage } from "@stodex-ai/core/session/message"
import type { SessionV2 } from "@stodex-ai/core/session"
import { SessionV1 } from "@stodex-ai/core/v1/session"

export type DisplayMessage = SessionV1.WithParts & {
  contextSummary?: string
  contextRecent?: string
  contextTokenEstimate?: SessionMessage.Compaction["tokenEstimate"]
}

/** Wire compatibility for terminal commands that still return a V1 message envelope. */
export function messages(
  input: readonly SessionMessage.Message[],
  session: SessionV2.Info,
  options?: { display?: boolean },
): DisplayMessage[] {
  // A context epoch can begin at a compaction boundary with its original user
  // message outside the slice. Anchor the legacy envelope to that boundary
  // until a user message appears; never emit an invalid empty Message ID.
  let parentID = String(input[0]?.id ?? "")
  return input.flatMap((value): DisplayMessage[] => {
    const message = Schema.encodeSync(SessionMessage.Message)(value)
    if (
      options?.display &&
      message.type === "user" &&
      message.id.startsWith("msg_workflow_notification_") &&
      message.metadata?.workflowNotification === true &&
      message.metadata.taskNotification === true &&
      message.metadata.workflowInteractionNotification === true &&
      typeof message.metadata.origin === "object" &&
      message.metadata.origin !== null &&
      "kind" in message.metadata.origin &&
      message.metadata.origin.kind === "task-notification"
    )
      return []
    if (
      message.type !== "user" &&
      message.type !== "assistant" &&
      (!options?.display || (message.type !== "synthetic" && message.type !== "shell" && message.type !== "compaction"))
    )
      return []
    const base = { sessionID: session.id, messageID: message.id }
    if (
      message.type === "user" ||
      (message.type === "synthetic" && message.metadata?.displayRole === "user") ||
      message.type === "shell"
    ) {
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
            {
              ...base,
              id: `prt_${message.id}_text`,
              type: "text",
              text: message.type === "shell" ? message.command : message.text,
              ...(options?.display
                ? {
                    metadata: {
                      ...message.metadata,
                      ...(message.type === "shell" ? { claudeType: "bash-input" } : {}),
                    },
                    synthetic:
                      message.type === "synthetic" &&
                      message.metadata?.memoryCommandOutput !== true &&
                      message.metadata?.taskNotification !== true,
                  }
                : {}),
            },
            ...(message.type === "shell" && (message.output || message.stderr)
              ? [
                  {
                    ...base,
                    id: `prt_${message.id}_output`,
                    type: "text",
                    text: [message.output, message.stderr].filter(Boolean).join("\n"),
                    metadata: {
                      ...message.metadata,
                      claudeType: "bash-output",
                      exitCode: message.exitCode,
                      interrupted: message.interrupted,
                    },
                  },
                ]
              : []),
            ...(message.type === "user" ? (message.files ?? []) : []).map((file, index) => ({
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
    if (message.type === "synthetic" || message.type === "compaction") {
      const result = Schema.decodeUnknownSync(SessionV1.WithParts)({
        info: {
          id: message.id,
          sessionID: session.id,
          role: "assistant",
          parentID: typeof message.metadata?.parentID === "string" ? message.metadata.parentID : parentID,
          time:
            message.type === "synthetic" && message.metadata?.memoryCommandOutput === true
              ? { ...message.time, completed: message.time.created }
              : message.time,
          agent: session.agent ?? "general",
          mode: session.agent ?? "general",
          modelID: session.model?.id ?? "unknown",
          providerID: session.model?.providerID ?? "unknown",
          path: { cwd: session.location.directory, root: session.location.directory },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts:
          message.type === "compaction"
            ? [{ ...base, id: `prt_${message.id}_compaction`, type: "compaction", auto: message.reason === "auto" }]
            : [
                {
                  ...base,
                  id: `prt_${message.id}_text`,
                  type: "text",
                  text: message.text,
                  synthetic: message.metadata?.memoryCommandOutput !== true,
                  metadata: {
                    ...message.metadata,
                    ...(message.metadata?.memoryCommandOutput === true ? {} : { claudeType: "synthetic" }),
                  },
                },
              ],
      }) as SessionV1.WithParts
      return [
        {
          ...result,
          ...(message.type === "compaction"
            ? {
                contextSummary: message.summary,
                ...(message.recent ? { contextRecent: message.recent } : {}),
                ...(message.tokenEstimate ? { contextTokenEstimate: message.tokenEstimate } : {}),
              }
            : {}),
        },
      ]
    }
    if (message.type !== "assistant") return []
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
