// SDK logs include messages with unknown payloads. Validate the fields used by
// the activity summary while preserving each block's identity for the UI cache.
export function remoteToolUseBlocks(message: unknown) {
  if (!message || typeof message !== "object" || !("type" in message) || message.type !== "assistant") return []
  if (!("message" in message) || !message.message || typeof message.message !== "object") return []
  if (!("content" in message.message) || !Array.isArray(message.message.content)) return []
  return message.message.content.filter(
    (block: unknown): block is { type: "tool_use"; name: string; input: unknown } =>
      !!block &&
      typeof block === "object" &&
      "type" in block &&
      block.type === "tool_use" &&
      "name" in block &&
      typeof block.name === "string" &&
      "input" in block,
  )
}
