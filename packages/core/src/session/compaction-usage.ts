import { createHash } from "node:crypto"
import type { LLMRequest } from "@stodex-ai/llm"
import type { SessionMessage } from "./message"
import { estimateRequestTokens } from "./request-token-estimate"

type Estimate = Omit<SessionMessage.CompactionDecision, "trigger" | "threshold">

/** Capture the prefix actually presented to the provider. System instructions,
 * tools and transient trailing reminders are re-priced on the next request.
 * The hash and an estimate of this variable portion survive process restarts;
 * no copy of prompts, credentials or attachments goes into the measurement. */
export function measureCompactionInput(
  request: LLMRequest,
  entries: readonly { readonly message: SessionMessage.Message }[],
): { basis: SessionMessage.InputBasis; estimate: Estimate } {
  const previous = lastMeasuredInput(entries, request.model)
  const last = previous?.message
  const tokens = last?.tokens
  const previousInput = previous?.input
  const prior = last?.inputBasis
  const messages = request.messages
  const prefixLength = messages.findLastIndex((message) => message.id !== undefined) + 1
  const prefix = fingerprintPrefix(request, prefixLength, prior)
  const variableTokens = (start: number) =>
    estimateRequestTokens({
      system: request.system,
      tools: request.tools,
      responseFormat: request.responseFormat,
      messages: messages.slice(start),
    })
  const basis = { prefixLength, prefixHash: prefix.hash, variableTokens: variableTokens(prefixLength) }
  const replyIndex = last
    ? messages.findLastIndex((message) => message.role === "assistant" && message.id === last.id)
    : -1
  const reply = messages[replyIndex]
  const replyEstimate = reply ? appendedTokens([reply]) : 0
  // Hidden reasoning that is actually replayed has a measured output cost.
  // Tool results following the assistant belong to the new input separately.
  const replayed =
    tokens && reply
      ? tokens.output + (reply.content.some((part) => part.type === "reasoning") ? tokens.reasoning : 0)
      : 0
  const replyAdjustment = Math.max(0, replayed - replyEstimate)
  if (previousInput !== undefined && prior && prefix.matches && replyIndex >= prior.prefixLength) {
    const delta = variableTokens(prior.prefixLength) - prior.variableTokens + replyAdjustment
    if (previousInput + delta >= 0) {
      return { basis, estimate: { source: "usage-delta", previousInput, projectedInput: previousInput + delta } }
    }
  }
  // Old histories have no request fingerprint. A matching model's last usage
  // remains a floor; a switched model or a replaced prefix needs a fresh count.
  const comparable = !prior && previousInput !== undefined && replyIndex >= 0
  const floor = comparable
    ? previousInput + Math.max(replayed, replyEstimate) + appendedTokens(messages.slice(replyIndex + 1))
    : 0
  return {
    basis,
    estimate: {
      source: "estimated",
      previousInput: comparable ? previousInput : undefined,
      projectedInput: Math.max(
        floor,
        (prefixLength === 0 ? basis.variableTokens : variableTokens(0)) + replyAdjustment,
      ),
    },
  }
}

const emptyEnvelope = estimateRequestTokens({ system: [], messages: [], tools: [] })

function lastMeasuredInput(
  entries: readonly { readonly message: SessionMessage.Message }[],
  model: LLMRequest["model"],
) {
  for (let index = entries.length - 1; index >= 0; index--) {
    const message = entries[index]!.message
    if (message.type === "compaction") return
    if (message.type !== "assistant" && message.type !== "model-switched") continue
    if (String(message.model.providerID) !== String(model.provider) || String(message.model.id) !== String(model.id))
      return
    if (message.type !== "assistant" || message.error || message.usageKnown === false || !message.tokens) continue
    const input = message.tokens.input + message.tokens.cache.read + message.tokens.cache.write
    if (Number.isSafeInteger(input) && (input > 0 || (input === 0 && message.usageKnown === true)))
      return { message, input }
  }
}

function appendedTokens(messages: LLMRequest["messages"]) {
  return estimateRequestTokens({ system: [], messages, tools: [] }) - emptyEnvelope
}

function fingerprintPrefix(request: LLMRequest, length: number, prior?: SessionMessage.InputBasis) {
  const route = request.model.route
  const prefix = createHash("sha256").update(
    JSON.stringify([
      "stodex-input-basis-v1",
      request.model.provider,
      request.model.id,
      route.id,
      route.protocol,
      route.endpoint.baseURL,
      String(route.endpoint.path),
      route.endpoint.query,
      ...[route.defaults, request.model.defaults, request].map((options) => [
        // These change without altering the retained input messages.
        JSON.stringify(options?.providerOptions, (key, value) =>
          key === "taskBudget" || key === "promptCacheKey" ? undefined : value,
        ),
        options?.http?.body,
        options?.http?.query,
      ]),
    ]),
  )
  let matches = false
  for (let index = 0; index < length; index++) {
    const message = request.messages[index]!
    // Session metadata is not sent. Hash the actual contents of attachments
    // so that replacing a file of equal length invalidates its measurement.
    prefix
      .update(
        JSON.stringify([message.id, message.role, message.content, message.native], (_, value) =>
          value instanceof Uint8Array ? { sha256: createHash("sha256").update(value).digest("hex") } : value,
        ),
      )
      .update("\n")
    if (prior?.prefixLength === index + 1) matches = prefix.copy().digest("hex") === prior.prefixHash
  }
  return { hash: prefix.digest("hex"), matches }
}
