import path from "node:path"
import type { MessageBundle } from "./state"

export function formatClaudeExportTimestamp(date: Date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  const hours = String(date.getHours()).padStart(2, "0")
  const minutes = String(date.getMinutes()).padStart(2, "0")
  const seconds = String(date.getSeconds()).padStart(2, "0")
  return `${year}-${month}-${day}-${hours}${minutes}${seconds}`
}

export function extractClaudeFirstPrompt(messages: readonly MessageBundle[]) {
  const first = messages.find((message) => message.info.role === "user")
  const text =
    first?.parts
      .filter(
        (part): part is Extract<MessageBundle["parts"][number], { type: "text" }> =>
          part.type === "text" && !part.synthetic,
      )
      .map((part) => part.text.trim())
      .find(Boolean) ?? ""
  const line = text.split("\n")[0] ?? ""
  return line.length > 50 ? `${line.slice(0, 49)}…` : line
}

export function sanitizeClaudeFilename(text: string) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
}

export function defaultClaudeExportFilename(messages: readonly MessageBundle[], now = new Date()) {
  const timestamp = formatClaudeExportTimestamp(now)
  const prompt = sanitizeClaudeFilename(extractClaudeFirstPrompt(messages))
  return prompt ? `${timestamp}-${prompt}.txt` : `conversation-${timestamp}.txt`
}

export function ensureClaudeTextFilename(filename: string) {
  const trimmed = filename.trim()
  if (!trimmed) return "conversation.txt"
  return trimmed.endsWith(".txt") ? trimmed : `${trimmed.replace(/\.[^./\\]+$/, "")}.txt`
}

/** Plain-text counterpart of Claude's export renderer, using Stodex's projected message parts. */
export function renderClaudeMessagesToPlainText(messages: readonly MessageBundle[]) {
  return messages
    .flatMap((message) => {
      const role = message.info.role === "user" ? "User" : "Assistant"
      const parts = message.parts.flatMap((part) => {
        if (part.type === "text" && !part.synthetic) return [part.text]
        if (part.type === "reasoning" && part.text) return [`[Thinking]\n${part.text}`]
        if (part.type === "tool") return [`[Tool: ${part.tool}]`]
        if (part.type === "subtask") return [`[Task: ${part.agent}] ${part.description}`]
        if (part.type === "file") return [`[Attachment: ${part.filename}]`]
        if (part.type === "compaction") return ["[Conversation compacted]"]
        return []
      })
      if (parts.length === 0) return []
      return [`${role}:`, ...parts, ""]
    })
    .join("\n")
    .trimEnd()
}

export function exportPathForDirectory(directory: string, filename: string) {
  return path.resolve(directory, ensureClaudeTextFilename(filename))
}

export type ClaudeExportData = {
  content: string
  defaultFilename: string
}
