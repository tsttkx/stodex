import type { Message, Part } from "@opencode-ai/sdk/v2"
import type { MessageBundle } from "../state"

/**
 * Claude normalizes every API content block to one renderable message. V2
 * already persists one Part per content block, so this boundary is deliberately
 * identity-preserving: splitting a MessageBundle would lose the durable
 * message id used by local output insertion and event reconciliation.
 */
export function normalizeMessageBundles(messages: MessageBundle[]) {
  return messages
}

/**
 * V2 tool results are stored on their tool Part (rather than as a separate
 * user tool_result message). This is the same visual ordering Claude's
 * reorderMessagesInUI produces, so no rearrangement is required at this
 * boundary. Keeping the named transform makes the source pipeline explicit.
 */
export function reorderMessageBundles(messages: MessageBundle[]) {
  return messages
}

/**
 * Claude groups same-response tool calls. A V2 assistant message already owns
 * all Parts emitted by that response, so grouping is represented by the
 * existing MessageBundle and is intentionally a stable identity transform.
 */
export function groupToolUseBundles(messages: MessageBundle[], verbose: boolean) {
  return verbose ? messages : messages
}

export function collapseReadSearchBundles(messages: MessageBundle[], verbose: boolean) {
  if (verbose) return messages
  const result: MessageBundle[] = []
  let group: MessageBundle[] = []

  const flush = () => {
    if (group.length === 0) return
    const first = group[0]!
    const tools = group.flatMap((item) => item.parts.filter((part): part is Extract<Part, { type: "tool" }> => part.type === "tool"))
    const names = tools.map((part) => part.tool)
    const searchCount = names.filter(isSearchTool).length
    const listCount = names.filter(isListTool).length
    const readCount = names.length - searchCount - listCount
    const startedAt = tools.flatMap((part) => toolStart(part)).filter((value): value is number => value !== undefined).sort((a, b) => a - b)[0] ?? first.info.time?.created ?? 0
    const completedAt = tools.flatMap((part) => toolEnd(part)).filter((value): value is number => value !== undefined).sort((a, b) => b - a)[0]
    const active = tools.some((part) => part.state.status === "pending" || part.state.status === "running")
    const hint = tools.toReversed().flatMap((part) => toolHint(part)).find(Boolean)
    const summaries = [
      searchCount ? `Searched ${searchCount} ${searchCount === 1 ? "pattern" : "patterns"}` : "",
      readCount ? `Read ${readCount} ${readCount === 1 ? "file" : "files"}` : "",
      listCount ? `Listed ${listCount} ${listCount === 1 ? "directory" : "directories"}` : "",
    ].filter(Boolean)
    const text = summaries.join(", ")
    const info: Message = { ...first.info, id: `${first.info.id}:collapsed-read-search` }
    const part = {
      id: `${info.id}:text`,
      sessionID: info.sessionID,
      messageID: info.id,
      type: "text" as const,
      text,
      synthetic: true,
      metadata: {
        claudeType: "collapsed-read-search",
        sourceMessageIDs: group.map((item) => item.info.id),
        searchCount,
        readCount,
        listCount,
        active,
        startedAt,
        ...(completedAt !== undefined ? { completedAt } : {}),
        ...(hint ? { hint } : {}),
      },
    } as Part
    result.push({ info, parts: [part] })
    group = []
  }

  for (const message of messages) {
    if (isReadSearchBundle(message)) {
      group.push(message)
      continue
    }
    flush()
    result.push(message)
  }
  flush()
  return result
}

/** Claude collapses adjacent hook summaries with the same hook label. */
export function collapseHookSummaryBundles(messages: MessageBundle[]) {
  return collapseAdjacentByMetadata(messages, "hook-summary", (parts) => ({
    ...parts[0]!,
    text: parts.map((part) => part.text).filter(Boolean).join("\n"),
    metadata: { ...parts[0]!.metadata, hookCount: parts.length },
  }))
}

/** Claude collapses adjacent successful background-bash notifications. */
export function collapseBackgroundBashBundles(messages: MessageBundle[], verbose: boolean) {
  if (verbose) return messages
  return collapseAdjacentByMetadata(messages, "background-bash-completed", (parts) => ({
    ...parts[0]!,
    text: `${parts.length} background commands completed`,
    metadata: { ...parts[0]!.metadata, count: parts.length },
  }))
}

/** Claude collapses adjacent in-process teammate shutdown notices. */
export function collapseTeammateShutdownBundles(messages: MessageBundle[]) {
  return collapseAdjacentByMetadata(messages, "teammate-shutdown", (parts) => ({
    ...parts[0]!,
    text: `${parts.length} teammates completed`,
    metadata: { ...parts[0]!.metadata, count: parts.length },
  }))
}

export function prepareTranscriptMessages(messages: MessageBundle[], verbose: boolean) {
  const normalized = normalizeMessageBundles(messages)
  const reordered = reorderMessageBundles(normalized)
  const grouped = groupToolUseBundles(reordered, verbose)
  const readSearch = collapseReadSearchBundles(grouped, verbose)
  const teammates = collapseTeammateShutdownBundles(readSearch)
  const hooks = collapseHookSummaryBundles(teammates)
  return collapseBackgroundBashBundles(hooks, verbose)
}

function isSearchTool(name: string) {
  const normalized = name.toLowerCase().replaceAll("_", "").replaceAll("-", "")
  return normalized === "grep" || normalized === "glob" || normalized === "search" || normalized.includes("find")
}

function isListTool(name: string) {
  const normalized = name.toLowerCase().replaceAll("_", "").replaceAll("-", "")
  return normalized === "list" || normalized === "ls"
}

function toolStart(part: Extract<Part, { type: "tool" }>) {
  return "time" in part.state ? part.state.time.start : undefined
}

function toolEnd(part: Extract<Part, { type: "tool" }>) {
  return "time" in part.state && "end" in part.state.time ? part.state.time.end : undefined
}

function toolHint(part: Extract<Part, { type: "tool" }>) {
  const input = part.state.input
  for (const key of ["file_path", "filePath", "path", "pattern", "command"]) {
    if (typeof input[key] === "string" && input[key]) return input[key] as string
  }
  return undefined
}

function isReadSearchBundle(message: MessageBundle) {
  if (message.info.role !== "assistant") return false
  const tools = message.parts.filter((part): part is Extract<Part, { type: "tool" }> => part.type === "tool")
  return tools.length > 0 && tools.every((part) => {
    const normalized = part.tool.toLowerCase().replaceAll("_", "").replaceAll("-", "")
    return isSearchTool(part.tool) || normalized === "read" || normalized === "bash"
  })
}

function collapseAdjacentByMetadata(
  messages: MessageBundle[],
  claudeType: string,
  merge: (parts: Extract<Part, { type: "text" }>[]) => Extract<Part, { type: "text" }>,
) {
  const result: MessageBundle[] = []
  let group: MessageBundle[] = []
  const flush = () => {
    if (group.length === 0) return
    if (group.length === 1) result.push(group[0]!)
    else {
      const first = group[0]!
      const parts = group.flatMap((item) => item.parts).filter((part): part is Extract<Part, { type: "text" }> => part.type === "text")
      const info: Message = { ...first.info, id: `${first.info.id}:collapsed:${claudeType}` }
      result.push({ info, parts: [{ ...merge(parts), id: `${info.id}:text`, sessionID: info.sessionID, messageID: info.id }] })
    }
    group = []
  }
  for (const message of messages) {
    const match = message.parts.some((part) => part.type === "text" && part.metadata?.claudeType === claudeType)
    if (match) group.push(message)
    else {
      flush()
      result.push(message)
    }
  }
  flush()
  return result
}
