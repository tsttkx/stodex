import {
  ContentPart,
  Message,
  ToolCallPart,
  ToolOutput,
  ToolResultValue,
  ToolResultPart,
  type Model,
  type ProviderMetadata,
  type ToolContent,
} from "@stodex-ai/llm"
import { OpenAIResponses } from "@stodex-ai/llm/protocols/openai-responses"
import { Schema } from "effect"
import { quote } from "shell-quote"
import { SessionMessage } from "../message"
import { CompactionPrompt } from "../compaction-prompt"
import type { FileAttachment } from "../prompt"

const decodeCompactionRecentJSON = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)
const isCompactionRecent = Schema.is(
  Schema.Struct({
    type: Schema.Literal("session-memory-recent-v1"),
    messages: Schema.Array(
      Schema.Struct({
        id: Schema.optional(Schema.String),
        role: Schema.Literals(["system", "user", "assistant", "tool"]),
        content: Schema.Array(ContentPart),
        metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
        native: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
      }),
    ),
  }),
)

const compactionRecent = (value: string) => {
  const parsed = decodeCompactionRecentJSON(value)
  if (parsed._tag === "None") return
  if (!isCompactionRecent(parsed.value)) return
  return parsed.value.messages.map(Message.make)
}

const media = (file: FileAttachment): ContentPart => ({
  type: "media",
  mediaType: file.mime,
  data: file.uri,
  filename: file.name,
  metadata: file.description === undefined ? undefined : { description: file.description },
})

const attachmentText = (file: FileAttachment) => {
  if (
    file.mime !== "text/plain" &&
    file.mime !== "application/x-directory" &&
    file.mime !== "application/x-mcp-resource"
  )
    return
  const match = /^data:[^;,]+;base64,([A-Za-z0-9+/]*={0,2})$/s.exec(file.uri)
  if (!match) return
  return Buffer.from(match[1]!, "base64").toString("utf8")
}

const systemReminder = (content: string) => Message.user(`<system-reminder>\n${content}\n</system-reminder>`)

const formatFileSize = (size: number) => {
  const kb = size / 1024
  if (kb < 1) return `${size} bytes`
  if (kb < 1024) return `${kb.toFixed(1).replace(/\.0$/, "")}KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1).replace(/\.0$/, "")}MB`
  return `${(mb / 1024).toFixed(1).replace(/\.0$/, "")}GB`
}

const promptAttachments = (message: SessionMessage.User) => [
  ...(message.files ?? []).flatMap((file) => {
    const content = attachmentText(file)
    if (!file.origin && content === undefined) return []
    if (file.mime === "application/x-pdf-reference" && file.pageCount !== undefined && file.fileSize !== undefined)
      return [
        systemReminder(
          `PDF file: ${file.name ?? file.uri} (${file.pageCount} pages, ${formatFileSize(file.fileSize)}). ` +
            `This PDF is too large to read all at once. You MUST use the read tool with the pages parameter ` +
            `to read specific page ranges (e.g., pages: "1-5"). Do NOT call read without the pages parameter ` +
            `or it will fail. Start by reading the first few pages to understand the structure, then read more as needed. ` +
            `Maximum 20 pages per request.`,
        ),
      ]
    if (file.mime === "application/x-mcp-resource")
      return [
        Message.make({
          role: "user",
          content: (file.blocks ?? (content === undefined ? [] : [content])).map((text) => ({
            type: "text" as const,
            text: `<system-reminder>\n${text}\n</system-reminder>`,
          })),
        }),
      ]
    const name = file.name ?? file.uri
    if (content === undefined) {
      const called = systemReminder(`Called the Read tool with the following input: ${JSON.stringify({ file_path: name })}`)
      if (file.mime !== "application/pdf") return [called, Message.make({ role: "user", content: [media(file)] })]
      return [
        called,
        systemReminder(`Result of calling the Read tool:\nPDF file read: ${name} (${formatFileSize(file.fileSize ?? 0)})`),
        Message.make({ role: "user", content: [media(file)] }),
      ]
    }
    if (file.mime === "application/x-directory")
      return [
        systemReminder(
          `Called the Bash tool with the following input: ${JSON.stringify({
            command: `ls ${quote([name])}`,
            description: `Lists files in ${name}`,
          })}`,
        ),
        systemReminder(`Result of calling the Bash tool:\n${content.trimEnd()}`),
      ]
    return [
      systemReminder(`Called the Read tool with the following input: ${JSON.stringify({ file_path: name })}`),
      systemReminder(`Result of calling the Read tool:\n${content}`),
    ]
  }),
  ...(message.agents ?? []).map((agent) =>
    Message.user(
      `<system-reminder>\nThe user has expressed a desire to invoke the agent "${agent.name}". Please invoke the agent appropriately, passing in the required context to it. \n</system-reminder>`,
    ),
  ),
]

const LOCAL_COMMAND_CAVEAT =
  "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands. DO NOT respond to these messages or otherwise consider them in your response unless the user explicitly asks you to.</local-command-caveat>"
const escapeXml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

type ContentResult = Extract<ToolResultValue, { readonly type: "content" }>
const decodeToolResult = Schema.decodeUnknownOption(ToolResultValue)

const compactFileResult = (
  metadata: Readonly<Record<string, unknown>> | undefined,
): ContentResult | undefined => {
  const attachment = metadata?.compactionAttachment
  if (typeof attachment !== "object" || attachment === null) return
  if (!("type" in attachment) || attachment.type !== "file") return
  if (!("result" in attachment)) return
  const result = decodeToolResult(attachment.result).valueOrUndefined
  if (!result || result.type !== "content") return
  if (!result.value.some((item: ToolContent) => item.type === "file")) return
  return result
}

const compactFileContent = (result: ContentResult): ContentPart[] =>
  result.value.map((item: ToolContent) =>
    item.type === "file"
      ? {
          type: "media" as const,
          mediaType: item.mime,
          data: item.uri,
          filename: item.name,
        }
      : {
          type: "text" as const,
          text: `<system-reminder>\n${
            item.type === "text" ? item.text : `[Deferred tool loaded: ${item.name}]`
          }\n</system-reminder>`,
        },
  )

const toolInput = (tool: SessionMessage.AssistantTool) => {
  if (tool.state.status !== "pending") return tool.state.input
  try {
    return JSON.parse(tool.state.input) as unknown
  } catch {
    return tool.state.input
  }
}

const toolCall = (tool: SessionMessage.AssistantTool, providerMetadata: ProviderMetadata | undefined): ContentPart =>
  ToolCallPart.make({
    id: tool.id,
    name: tool.name,
    input: toolInput(tool),
    providerExecuted: tool.provider?.executed,
    providerMetadata,
  })

const toolResult = (tool: SessionMessage.AssistantTool, providerMetadata: ProviderMetadata | undefined) => {
  if (tool.state.status === "completed") {
    // TODO: Materialize remote and managed URIs before provider-history lowering.
    // ToolOutput.toResultValue rejects unresolved URIs rather than treating them as media bytes.
    const result =
      tool.provider?.executed === true && tool.state.result !== undefined
        ? tool.state.result
        : ToolOutput.toResultValue({ structured: tool.state.structured, content: tool.state.content })
    return ToolResultPart.make({
      id: tool.id,
      name: tool.name,
      result,
      providerExecuted: tool.provider?.executed,
      providerMetadata,
    })
  }
  if (tool.state.status === "error") {
    return ToolResultPart.make({
      id: tool.id,
      name: tool.name,
      result:
        tool.provider?.executed === true && tool.state.result !== undefined
          ? tool.state.result
          : { error: tool.state.error, content: tool.state.content, structured: tool.state.structured },
      resultType: "error",
      providerExecuted: tool.provider?.executed,
      providerMetadata,
    })
  }
}

const assistant = (message: SessionMessage.Assistant, model?: Model) => {
  const sameModel =
    model !== undefined &&
    String(message.model.providerID) === String(model.provider) &&
    String(message.model.id) === String(model.id)
  const reuseProviderMetadata = sameModel && message.error === undefined
  const content = message.content.flatMap((item): ContentPart[] => {
    if (item.type === "text") return [{ type: "text", text: item.text }]
    if (item.type === "reasoning")
      return sameModel || (model !== undefined && OpenAIResponses.usesReasoningText(model))
        ? [
            {
              type: "reasoning",
              text: item.text,
              providerMetadata: reuseProviderMetadata ? item.providerMetadata : undefined,
            },
          ]
        : item.text.length > 0
          ? [{ type: "text", text: item.text }]
          : []
    const call = toolCall(item, reuseProviderMetadata ? item.provider?.metadata : undefined)
    if (item.provider?.executed !== true) return [call]
    const result = toolResult(
      item,
      reuseProviderMetadata ? (item.provider.resultMetadata ?? item.provider.metadata) : undefined,
    )
    return result ? [call, result] : [call]
  })
  const meaningful = content.filter((part) => {
    if (part.type === "text") return part.text !== ""
    if (part.type !== "reasoning") return true
    return part.text !== "" || (part.providerMetadata !== undefined && Object.keys(part.providerMetadata).length > 0)
  })
  const results = message.content
    .filter((item): item is SessionMessage.AssistantTool => item.type === "tool" && item.provider?.executed !== true)
    .map((item) =>
      toolResult(item, reuseProviderMetadata ? (item.provider?.resultMetadata ?? item.provider?.metadata) : undefined),
    )
    .filter((message) => message !== undefined)
    .map(Message.tool)
  if (meaningful.length === 0) return results
  return [
    Message.make({ id: message.id, role: "assistant", content: meaningful, metadata: message.metadata }),
    ...results,
  ]
}

function toLLMMessage(message: SessionMessage.Message, model?: Model): Message[] {
  switch (message.type) {
    case "agent-switched":
    case "model-switched":
      return []
    case "user":
      const text =
        message.metadata?.workflowNotification === true
          ? `A background workflow reported an event:\n${message.text}`
          : message.text.trimStart().startsWith("<task-notification>")
          ? message.text.includes('<summary>Monitor ')
            ? `A background monitor sent a notification. This is not a reply from the user:\n${message.text}`
            : `A background agent completed a task:\n${message.text}`
          : message.text
      return [
        Message.make({
          id: message.id,
          role: "user",
          content: [
            { type: "text", text },
            ...(message.files ?? [])
              .filter((file) => file.origin === undefined && attachmentText(file) === undefined)
              .map(media),
          ],
          metadata: {
            ...message.metadata,
            ...(message.agents?.length ? { agents: message.agents } : {}),
          },
        }),
        ...promptAttachments(message),
      ]
    case "synthetic":
      // Older Workflow producers hid the actual answer together with UI-only
      // requests. Recover those durable answers at read time without rewriting
      // history or making unrelated hidden synthetic records model-visible.
      const interaction = message.metadata?.workflowInteraction
      const resolvedInteraction = message.id.startsWith("msg_workflow_interaction_") &&
        typeof interaction === "object" && interaction !== null &&
        "event" in interaction && ["answered", "rejected", "cancelled", "published"].includes(String(interaction.event)) &&
        "kind" in interaction && ["question", "permission", "blueprint"].includes(String(interaction.kind))
      if (message.metadata?.modelVisible === false && !resolvedInteraction) return []
      const fileResult = compactFileResult(message.metadata)
      if (fileResult)
        return [Message.make({ id: message.id, role: "user", content: compactFileContent(fileResult), metadata: message.metadata })]
      return [Message.make({ id: message.id, role: "user", content: message.text, metadata: message.metadata })]
    case "system":
      return [Message.system(message.text)]
    case "shell":
      return [
        Message.make({
          id: message.id,
          role: "user",
          content: [
            { type: "text", text: LOCAL_COMMAND_CAVEAT },
            { type: "text", text: `<bash-input>${message.command}</bash-input>` },
            {
              type: "text",
              text: message.interrupted
                ? "[Request interrupted by user]"
                : `<bash-stdout>${message.persisted ? message.output : escapeXml(message.output)}</bash-stdout>` +
                  `<bash-stderr>${escapeXml(message.stderr ?? "")}</bash-stderr>`,
            },
          ],
          metadata: message.metadata,
        }),
      ]
    case "assistant":
      return assistant(message, model)
    case "compaction": {
      const compaction = message.metadata?.compaction
      const transcriptPath =
        typeof compaction === "object" &&
        compaction !== null &&
        "transcriptPath" in compaction &&
        typeof compaction.transcriptPath === "string"
          ? compaction.transcriptPath
          : undefined
      const recent = compactionRecent(message.recent)
      return [
        Message.make({
          id: message.id,
          role: "user",
          content: CompactionPrompt.getCompactUserSummaryMessage({
            summary: message.summary,
            suppressFollowUpQuestions: message.reason === "auto",
            transcriptPath,
            recentMessagesPreserved: recent !== undefined,
          }),
          metadata: message.metadata,
        }),
        ...(recent ?? []),
      ]
    }
  }
}

/** Translate projected history; omit model when persisting a provider-neutral conversation copy. */
export const toLLMMessages = (messages: readonly SessionMessage.Message[], model?: Model) =>
  messages.flatMap((message) => toLLMMessage(message, model))
