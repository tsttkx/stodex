import type { Model } from "../schema"

// History conversion needs this capability without constructing the protocol.
// DeepSeek Responses consumes plain reasoning, not OpenAI summaries or encrypted state.
export const usesReasoningText = (model: Model) =>
  model.route.protocol === "openai-responses" &&
  (model.provider === "deepseek" || /^https:\/\/api\.deepseek\.com(?:\/|$)/i.test(model.route.endpoint.baseURL ?? ""))
