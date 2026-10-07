import type { Message, Part } from "@stodex-ai/sdk/v2/client"

// The CLI's plain-text export format, applied to the Web's projected history.
export function webSessionExport(messages: readonly { info: Message; parts: Part[] }[]) {
  return messages
    .flatMap((message) => {
      const parts = message.parts.flatMap((part) => {
        if (part.type === "text" && !part.synthetic) return [part.text]
        if (part.type === "reasoning" && part.text) return [`[Thinking]\n${part.text}`]
        if (part.type === "tool") return [`[Tool: ${part.tool}]`]
        if (part.type === "subtask") return [`[Task: ${part.agent}] ${part.description}`]
        if (part.type === "file") return [`[Attachment: ${part.filename}]`]
        if (part.type === "compaction") return ["[Conversation compacted]"]
        return []
      })
      return parts.length ? [`${message.info.role === "user" ? "User" : "Assistant"}:`, ...parts, ""] : []
    })
    .join("\n")
    .trimEnd()
}

export function webExportFilename(value: string) {
  const name =
    value
      .trim()
      .split(/[\\/]/)
      .at(-1)
      ?.replace(/[<>:"|?*\x00-\x1f]/g, "-") || "conversation"
  return name.endsWith(".txt") ? name : `${name.replace(/\.[^.]+$/, "")}.txt`
}
