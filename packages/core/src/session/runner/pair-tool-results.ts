export * as PairToolResults from "./pair-tool-results"

import { Message, ToolResultPart } from "@opencode-ai/llm"

export const SYNTHETIC_TOOL_RESULT_PLACEHOLDER = "[Tool result missing due to internal error]"
export const TOOL_USE_INTERRUPTED_PLACEHOLDER = "[Tool use interrupted]"
export const ORPHANED_TOOL_RESULT_PLACEHOLDER = "[Orphaned tool result removed due to conversation resume]"
export const NO_CONTENT_PLACEHOLDER = "(no content)"

export const repair = (messages: ReadonlyArray<Message>) => {
  const output: Message[] = []
  const seenToolUseIDs = new Set<string>()

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (message.role !== "assistant") {
      if (message.role !== "tool" || output.at(-1)?.role === "assistant") {
        output.push(message)
        continue
      }
      const content = message.content.filter((part) => part.type !== "tool-result")
      if (content.length > 0) {
        output.push(Message.make({ ...message, role: "user", content }))
        continue
      }
      if (output.length === 0) output.push(Message.user(ORPHANED_TOOL_RESULT_PLACEHOLDER))
      continue
    }

    const serverResultIDs = new Set(
      message.content.flatMap((part) =>
        part.type === "tool-result" && part.providerExecuted === true ? [part.id] : [],
      ),
    )
    const toolUseIDs = new Set<string>()
    const content = message.content.filter((part) => {
      if (part.type !== "tool-call") return true
      if (part.providerExecuted === true) return serverResultIDs.has(part.id)
      if (seenToolUseIDs.has(part.id)) return false
      seenToolUseIDs.add(part.id)
      toolUseIDs.add(part.id)
      return true
    })
    output.push(
      content.length > 0
        ? Message.make({ ...message, content })
        : Message.make({ ...message, content: TOOL_USE_INTERRUPTED_PLACEHOLDER }),
    )

    const resultIDs = new Set<string>()
    const results: Message[] = []
    const remaining: Message[] = []
    while (messages[index + 1]?.role === "tool") {
      const candidate = messages[++index]!
      const filtered = candidate.content.filter((part) => {
        if (part.type !== "tool-result") return true
        if (!toolUseIDs.has(part.id) || resultIDs.has(part.id)) return false
        resultIDs.add(part.id)
        results.push(Message.make({ ...candidate, content: [part] }))
        return false
      })
      if (filtered.length > 0) remaining.push(Message.make({ ...candidate, role: "user", content: filtered }))
    }
    output.push(
      ...Array.from(toolUseIDs)
        .filter((id) => !resultIDs.has(id))
        .map((id) =>
          Message.tool(
            ToolResultPart.make({
              id,
              name: toolName(content, id),
              result: SYNTHETIC_TOOL_RESULT_PLACEHOLDER,
              resultType: "error",
            }),
          ),
        ),
      ...results,
      ...remaining,
    )
    if (toolUseIDs.size === 0 && results.length === 0 && remaining.length === 0 && messages[index]?.role === "tool")
      output.push(Message.user(NO_CONTENT_PLACEHOLDER))
  }
  return output
}

function toolName(content: ReadonlyArray<Message["content"][number]>, id: string) {
  const part = content.find((item) => item.type === "tool-call" && item.id === id)
  return part?.type === "tool-call" ? part.name : "unknown"
}
