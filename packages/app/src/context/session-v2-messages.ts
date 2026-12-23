import { formatWorkflowNotification } from "@stodex-ai/schema/workflow-notification-format"
import { libraryMessageFiles } from "../utils/library-message"
import type { WebCompactionMessage } from "../utils/web-compaction"
import type {
  Message,
  Part,
  Session,
  SessionMessage,
  PermissionV2Request,
  PermissionRequest,
  QuestionV2Request,
  QuestionRequest,
} from "@stodex-ai/sdk/v2/client"

type MessageBundle = {
  info: Message
  parts: Part[]
  contextSummary?: string
  contextRecent?: string
  contextTokenEstimate?: { before: number; after: number }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

export function isInterruptedMessage(text: string) {
  return (
    text === "Provider turn interrupted" ||
    text === "Tool execution interrupted" ||
    text === "[Tool use interrupted]" ||
    text.startsWith("[Request interrupted by user")
  )
}

function adaptToolMetadata(tool: string, structured: Record<string, unknown>) {
  if (tool.toLowerCase() === "apply_patch" && Array.isArray(structured.files)) {
    const applied = Array.isArray(structured.applied) ? structured.applied.filter(isRecord) : []
    const original = structured.files
    const files = original.map((file: unknown) => {
      if (!isRecord(file) || typeof file.file !== "string" || !file.file || "filePath" in file) return file
      const type =
        file.status === "added"
          ? "add"
          : file.status === "deleted"
            ? "delete"
            : file.status === "modified"
              ? "update"
              : undefined
      if (!type) return file
      const operation = applied.find((item) => item.resource === file.file)
      // Native FileDiff records already contain the durable patch. Adapt their
      // display fields to the existing file accordion without rereading disk.
      return {
        ...file,
        filePath: typeof operation?.target === "string" && operation.target ? operation.target : file.file,
        relativePath: file.file,
        type,
      }
    })
    return files.every((file, index) => file === original[index]) ? structured : { ...structured, files }
  }
  if (tool.toLowerCase() === "task") {
    // Static Task bridges return the legacy result envelope. The child ID is
    // already authoritative inside metadata, including when resuming a child.
    const metadata =
      typeof structured.title === "string" && typeof structured.output === "string" && isRecord(structured.metadata)
        ? { ...structured.metadata, ...structured }
        : structured
    // Native Task results identify the child session as agentId; legacy cards
    // consume sessionId. Preserve explicit legacy metadata when restoring it.
    return {
      ...metadata,
      ...(typeof metadata.sessionId === "string" && metadata.sessionId
        ? {}
        : typeof metadata.agentId === "string" && metadata.agentId
          ? { sessionId: metadata.agentId }
          : {}),
      ...(metadata.status === "async_launched" && metadata.background === undefined ? { background: true } : {}),
    }
  }
  if (tool.toLowerCase() !== "read" || structured.encoding !== "base64") return structured
  const base64 = structured.content
  const mime = structured.mime
  if (
    typeof base64 !== "string" ||
    (mime !== "image/jpeg" && mime !== "image/png" && mime !== "image/gif" && mime !== "image/webp")
  ) {
    return structured
  }
  return {
    type: "image",
    file: {
      base64,
      type: mime,
      originalSize: Math.floor((base64.length * 3) / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0),
    },
  }
}

/** Snapshot and live events must expose the same durable tool result. */
export function adaptSessionToolResult(
  tool: string,
  state: {
    structured: Record<string, unknown>
    content: ReadonlyArray<{ type: string; text?: string; mime?: string; uri?: string; name?: string }>
    result?: unknown
  },
) {
  const files = state.content.flatMap((item) =>
    item.type === "file" && typeof item.mime === "string" && typeof item.uri === "string"
      ? [{ mime: item.mime, url: item.uri, filename: item.name }]
      : [],
  )
  const metadata = files.length
    ? { ...adaptToolMetadata(tool, state.structured), contentFiles: files }
    : adaptToolMetadata(tool, state.structured)
  const content = state.content
    .flatMap((item) => (item.type === "text" && typeof item.text === "string" ? [item.text] : []))
    .join("\n")
  if (metadata.type === "image") return { metadata, output: content || "Image read successfully" }
  if (typeof state.result === "string") return { metadata, output: state.result }
  if (content) return { metadata, output: content }
  if (state.result !== undefined && state.result !== null)
    return { metadata, output: JSON.stringify(state.result, null, 2) }
  if (
    tool.toLowerCase() === "read" &&
    (metadata.type === "text-page" || metadata.encoding === "utf8") &&
    typeof metadata.content === "string"
  )
    return { metadata, output: metadata.content }
  const structured = { ...state.structured }
  if (files.length && Array.isArray(structured.content)) {
    // MCP keeps the original image blocks in structured output as well as file
    // content. Render those bytes as attachments, without duplicating them in text.
    const displayedImage = (data: unknown, mime: unknown) =>
      typeof data === "string" &&
      typeof mime === "string" &&
      /^image\/(png|jpeg|gif|webp)$/.test(mime) &&
      files.some((file) => file.mime === mime && file.url === `data:${mime};base64,${data}`)
    const remaining = structured.content.flatMap((item) => {
      if (!isRecord(item)) return [item]
      if (item.type === "image" && displayedImage(item.data, item.mimeType)) return []
      if (
        item.type !== "resource" ||
        !isRecord(item.resource) ||
        !displayedImage(item.resource.blob, item.resource.mimeType)
      )
        return [item]
      const resource = { ...item.resource }
      delete resource.blob
      return [{ ...item, resource }]
    })
    if (!remaining.length && structured.content.length) delete structured.content
    if (remaining.length) structured.content = remaining
  }
  return {
    metadata,
    output: Object.keys(structured).length
      ? JSON.stringify(structured, null, 2)
      : state.content.some((item) => item.type !== "file")
        ? JSON.stringify(
            state.content.filter((item) => item.type !== "file"),
            null,
            2,
          )
        : "",
  }
}

export function isHiddenWorkflowInput(message: SessionMessage) {
  return (
    message.type === "user" &&
    message.id.startsWith("msg_workflow_notification_") &&
    message.metadata?.workflowNotification === true &&
    message.metadata.taskNotification === true &&
    message.metadata.workflowInteractionNotification === true &&
    isRecord(message.metadata.origin) &&
    message.metadata.origin.kind === "task-notification"
  )
}

// Keep the CLI transcript semantics at the Web data boundary.
export function adaptSessionMessages(messages: SessionMessage[], session: Session | undefined): MessageBundle[] {
  // Old selections omitted the type. Recover it once per batch from completed
  // reads of the same ID, never by matching titles or parsing assistant prose.
  let experiences: Set<string> | undefined
  const historicalExperiences = () => {
    if (experiences) return experiences
    experiences = new Set<string>()
    for (const message of messages) {
      if (message.type !== "assistant") continue
      for (const part of message.content) {
        if (part.type !== "tool" || part.provider?.executed || part.name !== "workspace_read" || part.state.status !== "completed") continue
        const item = part.state.structured
        if (typeof item.id !== "string" || item.id !== part.state.input.id) continue
        if (isRecord(item.data) && item.data.kind === "experience") experiences.add(item.id)
      }
    }
    return experiences
  }
  const fallbackModel = session?.model
    ? { providerID: session.model.providerID, modelID: session.model.id, variant: session.model.variant }
    : { providerID: "unknown", modelID: "unknown" }
  return messages.flatMap((message): MessageBundle[] => {
    // V2 system messages are model-only ContextUpdated instructions, including
    // auto-memory. Match Claude's hidden meta messages at this display boundary;
    // durable history and the provider's system messages remain intact.
    if (message.type === "system") return []
    // Agent and model switches are durable control events, not conversation
    // messages, including when restoring history.
    if (message.type === "agent-switched" || message.type === "model-switched") return []
    // The interaction already has a durable visible record. Its queued model
    // input contains reporting instructions and must not become a second user bubble.
    if (isHiddenWorkflowInput(message)) return []
    if (message.type === "user" || (message.type === "synthetic" && message.metadata?.displayRole === "user")) {
      const info: Message = {
        id: message.id,
        sessionID: session?.id ?? (message.type === "synthetic" ? message.sessionID : ""),
        role: "user",
        time: message.time,
        agent: session?.agent ?? "general",
        model: fallbackModel,
      }
      const files = message.type === "user" ? message.files ?? [] : []
      // The server may expand an existing @ attachment into a second, line-numbered model input.
      const attached = new Set(files.flatMap(file => {
        if (file.origin === "at-mention" || !file.source?.text.startsWith("@")) return []
        const path = file.source.text.slice(1).replaceAll("\\", "/")
        if (!session?.directory || /^(?:[A-Za-z]:\/|\/)/.test(path)) return [path]
        return [session.directory.replaceAll("\\", "/").replace(/\/$/, "") + "/" + path]
      }))
      const parts: Part[] = [
        {
          id: `${message.id}:text`,
          sessionID: info.sessionID,
          messageID: info.id,
          type: "text",
          text: message.text,
          synthetic:
            message.type === "synthetic" &&
            message.metadata?.memoryCommandOutput !== true &&
            message.metadata?.taskNotification !== true,
          metadata: message.metadata,
        },
        ...libraryMessageFiles(message.type === "user" ? message.system : undefined, historicalExperiences).map((file, index) => ({
          ...file, id: `${message.id}:library:${index}`, sessionID: info.sessionID, messageID: info.id,
        })),
        ...files.filter(file => file.origin !== "at-mention" || !file.name ||
          !attached.has(file.name.replaceAll("\\", "/"))).map((file, index) => ({
          id: `${message.id}:file:${index}`,
          sessionID: info.sessionID,
          messageID: info.id,
          type: "file" as const,
          mime: file.mime,
          filename: file.name,
          url: file.uri,
        })),
      ]
      return [{ info, parts }]
    }
    if (message.type === "synthetic") {
      if (!message.text && message.metadata?.checklistPlacement !== undefined) return []
      const turns = message.metadata?.maxTurnsReached
      const budget = message.metadata?.maxBudgetUsd
      const limit = isRecord(turns) && typeof turns.maxTurns === "number"
        ? `已达到本次任务的 ${turns.maxTurns} 轮模型调用上限，执行已停止。请核对最后一步的结果后再继续。`
        : typeof budget === "number"
          ? `已达到本次任务的费用上限（${budget} 美元），执行已停止。请核对最后一步的结果和预算。`
          : undefined
      const text = message.text || limit || ""
      const visible = message.metadata?.memoryCommandOutput === true || limit !== undefined
      const failure = message.metadata?.compactionFailure
      const compactionFailed = typeof failure === "object" && failure !== null && "reason" in failure &&
        (failure.reason === "auto" || failure.reason === "manual")
      const info: Message = {
        id: message.id,
        sessionID: session?.id ?? (message.type === "synthetic" ? message.sessionID : ""),
        role: "assistant",
        time:
          visible || compactionFailed
            ? { ...message.time, completed: message.time.created }
            : message.time,
        parentID: typeof message.metadata?.parentID === "string" ? message.metadata.parentID : "",
        modelID: fallbackModel.modelID,
        providerID: fallbackModel.providerID,
        mode: "",
        agent: session?.agent ?? "general",
        path: { cwd: session?.directory ?? "", root: session?.directory ?? "" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      }
      return [
        {
          info,
          parts: [
            {
              id: `${message.id}:text`,
              sessionID: info.sessionID,
              messageID: info.id,
              type: "text",
              text: message.metadata?.workflowInteraction ? formatWorkflowNotification(text) : text,
              synthetic: !visible,
              metadata: {
                ...message.metadata,
                ...(visible
                  ? {}
                  : { claudeType: message.type === "synthetic" ? "synthetic" : "system" }),
              },
            },
          ],
        },
      ]
    }
    if (message.type === "shell") {
      const info: Message = {
        id: message.id,
        sessionID: session?.id ?? "",
        role: "user",
        time: { created: message.time.created },
        agent: session?.agent ?? "general",
        model: fallbackModel,
      }
      const parts: Part[] = [
        {
          id: `${message.id}:command`,
          sessionID: info.sessionID,
          messageID: info.id,
          type: "text",
          text: message.command,
          metadata: { ...message.metadata, claudeType: "bash-input" },
        },
      ]
      if (message.output || message.stderr) {
        parts.push({
          id: `${message.id}:output`,
          sessionID: info.sessionID,
          messageID: info.id,
          type: "text",
          text: [message.output, message.stderr].filter(Boolean).join("\n"),
          metadata: {
            ...message.metadata,
            claudeType: "bash-output",
            exitCode: message.exitCode,
            interrupted: message.interrupted,
          },
        })
      }
      return [{ info, parts }]
    }
    if (message.type === "compaction") {
      const info: WebCompactionMessage = {
        id: message.id,
        sessionID: session?.id ?? "",
        role: "assistant",
        time: message.time,
        parentID: "",
        modelID: fallbackModel.modelID,
        providerID: fallbackModel.providerID,
        mode: "",
        agent: session?.agent ?? "general",
        path: { cwd: session?.directory ?? "", root: session?.directory ?? "" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        usageKnown: false,
        webCompaction: {
          reason: message.reason,
          summary: message.summary,
          recent: message.recent ?? "",
          tokenEstimate: message.tokenEstimate,
        },
      }
      return [
        {
          info,
          contextSummary: message.summary,
          ...(message.recent ? { contextRecent: message.recent } : {}),
          ...(message.tokenEstimate ? { contextTokenEstimate: message.tokenEstimate } : {}),
          parts: [
            {
              id: `${message.id}:compaction`,
              sessionID: info.sessionID,
              messageID: info.id,
              type: "compaction",
              auto: message.reason === "auto",
            },
          ],
        },
      ]
    }
    if (message.type !== "assistant") return []
    const info: Message = {
      id: message.id,
      sessionID: session?.id ?? "",
      role: "assistant",
      time: message.time,
      parentID: "",
      modelID: message.model.id,
      providerID: message.model.providerID,
      mode: "",
      agent: message.agent,
      path: { cwd: session?.directory ?? "", root: session?.directory ?? "" },
      cost: message.cost ?? 0,
      tokens: message.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      ...(message.usageKnown === undefined ? {} : { usageKnown: message.usageKnown }),
      ...(message.costKnown === undefined ? {} : { costKnown: message.costKnown }),
      ...(message.error
        ? {
            error: isInterruptedMessage(message.error.message)
              ? { name: "MessageAbortedError" as const, data: { message: message.error.message } }
              : message.error.type === "unknown"
                ? { name: "APIError" as const, data: { message: message.error.message, isRetryable: false } }
                : { name: "UnknownError" as const, data: { message: message.error.message } },
          }
        : {}),
      ...(message.finish ? { finish: message.finish } : {}),
    }
    const parts = message.content.flatMap((part): Part[] => {
      if (part.type === "text" || part.type === "reasoning") {
        if (part.type === "text")
          return [{ id: part.id, sessionID: info.sessionID, messageID: info.id, type: "text", text: part.text }]
        return [
          {
            id: part.id,
            sessionID: info.sessionID,
            messageID: info.id,
            type: "reasoning",
            text: part.text,
            time: {
              start: part.time?.created ?? message.time.created,
              ...((part.time?.completed ?? message.time.completed)
                ? { end: part.time?.completed ?? message.time.completed }
                : {}),
            },
            ...(part.providerMetadata ? { metadata: { providerMetadata: part.providerMetadata } } : {}),
          },
        ]
      }
      if (part.type === "tool") {
        const started = part.time.created
        if (part.state.status === "pending")
          return [
            {
              id: part.id,
              sessionID: info.sessionID,
              messageID: info.id,
              type: "tool",
              callID: part.id,
              tool: part.name,
              state: { status: "pending", input: {}, raw: part.state.input },
            },
          ]
        if (part.state.status === "running") {
          const result = adaptSessionToolResult(part.name, part.state)
          return [
            {
              id: part.id,
              sessionID: info.sessionID,
              messageID: info.id,
              type: "tool",
              callID: part.id,
              tool: part.name,
              state: {
                status: "running",
                input: part.state.input,
                title: part.name,
                metadata: { ...result.metadata, output: result.output },
                time: { start: started },
              },
            },
          ]
        }
        if (part.state.status === "completed") {
          const result = adaptSessionToolResult(part.name, part.state)
          return [
            {
              id: part.id,
              sessionID: info.sessionID,
              messageID: info.id,
              type: "tool",
              callID: part.id,
              tool: part.name,
              state: {
                status: "completed",
                input: part.state.input,
                output: result.output,
                title: part.name,
                metadata: result.metadata,
                time: { start: started, end: part.time.completed ?? Date.now() },
                ...(part.state.attachments
                  ? {
                      attachments: part.state.attachments.map((file, index) => ({
                        id: `${part.id}:attachment:${index}`,
                        sessionID: info.sessionID,
                        messageID: info.id,
                        type: "file" as const,
                        mime: file.mime,
                        filename: file.name,
                        url: file.uri,
                      })),
                    }
                  : {}),
              },
            },
          ]
        }
        return [
          {
            id: part.id,
            sessionID: info.sessionID,
            messageID: info.id,
            type: "tool",
            callID: part.id,
            tool: part.name,
            state: {
              status: "error",
              input: part.state.input,
              error: part.state.error.message,
              metadata: isInterruptedMessage(part.state.error.message) ? { interrupted: true } : undefined,
              time: { start: started, end: part.time.completed ?? Date.now() },
            },
          },
        ]
      }
      return []
    })
    return [{ info, parts }]
  })
}

export function adaptV2PermissionRequest(request: PermissionV2Request): PermissionRequest {
  return {
    id: request.id,
    sessionID: request.sessionID,
    permission: request.action,
    patterns: request.resources,
    metadata: request.metadata ?? {},
    always: request.save ?? [],
    ...(request.source?.type === "tool"
      ? { tool: { messageID: request.source.messageID, callID: request.source.callID } }
      : {}),
  }
}

export function adaptV2QuestionRequest(request: QuestionV2Request): QuestionRequest {
  return {
    id: request.id,
    sessionID: request.sessionID,
    questions: request.questions,
    ...(request.tool ? { tool: request.tool } : {}),
  }
}
