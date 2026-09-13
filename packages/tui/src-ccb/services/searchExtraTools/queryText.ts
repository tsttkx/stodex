import { isRecord } from "../../../src-ink/public/util/record.js"

export function extractQueryFromMessages(input: string | null, messages: readonly unknown[]): string {
  const parts = input ? [input] : []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!isRecord(message) || message.type !== "user") continue
    const content = isRecord(message.message) ? message.message.content : message.content
    if (typeof content === "string" && content.trim()) {
      parts.push(content.slice(0, 500))
      break
    }
    if (!Array.isArray(content)) continue
    const text = content.find(
      (block): block is { text: string } =>
        isRecord(block) &&
        (block.type === undefined || block.type === "text") &&
        typeof block.text === "string" &&
        Boolean(block.text.trim()),
    )
    if (!text) continue
    parts.push(text.text.slice(0, 500))
    break
  }
  return parts.join(" ")
}
