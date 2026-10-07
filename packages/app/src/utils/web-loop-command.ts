import { buildPrompt, USAGE_MESSAGE } from "@stodex-ai/schema/loop"

export function parseWebLoopCommand(text: string) {
  const match = text.trim().match(/^\/loop(?:\s+([\s\S]*))?$/i)
  if (!match) return
  const args = match[1]?.trim()
  if (!args) return { kind: "usage" as const, text: USAGE_MESSAGE }
  return { kind: "prompt" as const, text: buildPrompt(args) }
}
