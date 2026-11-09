import type { LLMRequest, ToolContent, ToolResultValue } from "@stodex-ai/llm"
import { Token } from "../util/token"

// A conservative provisional image allowance, not a provider billing count.
// Actual provider usage remains a lower bound in the compaction decision.
// Encoded byte length is unrelated to visual tokens and must not be tokenized.
export const IMAGE_TOKEN_ALLOWANCE = 4096

export function estimateRequestTokens(request: Pick<LLMRequest, "system" | "messages" | "tools" | "responseFormat">) {
  let media = 0
  const messages = request.messages.map((message) => ({
    id: message.id,
    role: message.role,
    content: message.content.map((part) => {
      // Providers tokenize the reasoning, not its transport encoding. The
      // original part (including its signature) must still be sent intact.
      if (part.type === "reasoning") return { type: part.type, text: part.text }
      if (part.type === "media" && part.mediaType.startsWith("image/")) {
        media += IMAGE_TOKEN_ALLOWANCE
        return { ...part, data: "[image]" }
      }
      if (part.type !== "tool-result" || part.result.type !== "content") return part
      const result = imageSafeResult(part.result)
      media += result.images * IMAGE_TOKEN_ALLOWANCE
      return { ...part, result: result.value }
    }),
    native: message.native,
  }))
  return Token.estimate(JSON.stringify({ system: request.system, messages, tools: request.tools, responseFormat: request.responseFormat })) + media
}

export function estimateToolResultTokens(result: ToolResultValue) {
  const safe = imageSafeResult(result)
  return Token.estimate(JSON.stringify(safe.value)) + safe.images * IMAGE_TOKEN_ALLOWANCE
}

function imageSafeResult(result: ToolResultValue) {
  let images = 0
  if (result.type !== "content") return { value: result, images }
  const value = {
    ...result,
    value: result.value.map((item: ToolContent) => {
      if (!item || item.type !== "file" || typeof item.mime !== "string" || !item.mime.startsWith("image/")) return item
      images += 1
      return { ...item, uri: "[image]" }
    }),
  }
  return { value, images }
}
