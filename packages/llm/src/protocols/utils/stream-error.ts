import { Schema } from "effect"
import { isContextOverflow } from "../../provider-error"
import { LLMEvent } from "../../schema"
import { optionalNull } from "../shared"

export const Payload = Schema.Struct({
  code: optionalNull(Schema.Union([Schema.String, Schema.Number])),
  type: optionalNull(Schema.String),
  message: optionalNull(Schema.String),
  status: optionalNull(Schema.Number),
  retry_after_ms: optionalNull(Schema.Number),
})

const TEMPORARY = new Set([
  "server_error",
  "internal_error",
  "rate_limit_exceeded",
  "gateway_concurrency_limit",
  "overloaded_error",
  "rate_limit_error",
  "api_error",
])

const PERMANENT = new Set([
  "invalid_request_error",
  "invalid_request",
  "invalid_prompt",
  "invalid_api_key",
  "incorrect_api_key",
  "authentication_error",
  "permission_error",
  "permission_denied",
  "access_denied",
  "insufficient_quota",
  "insufficient_balance",
  "insufficient_credits",
  "quota_exceeded",
  "billing_not_active",
  "billing_hard_limit_reached",
  "content_filter",
  "content_policy_violation",
  "not_found_error",
  "model_not_found",
  "request_too_large",
])

// Compatible gateways sometimes report exhausted credit as a 429 or server_error.
// Explicit permanent details must win over their generic temporary wrapper.
const PERMANENT_MESSAGE =
  /insufficient[-_\s]?(?:quota|balance|credits?|funds)|quota[-_\s]?(?:exceeded|exhausted)|exceeded your (?:current )?quota|out of (?:quota|credits?)|(?:credit )?balance is too low|payment required|billing (?:hard limit|not active)|spend(?:ing)? (?:cap|limit)|usage credits? (?:exhausted|exceeded)|余额不足|余额已用尽|欠费|invalid api key|incorrect api key|permission denied|authentication failed/i

export function providerError(error: Schema.Schema.Type<typeof Payload> | null | undefined, fallback: string) {
  const code = error?.code === "" ? undefined : (error?.code ?? undefined)
  const type = error?.type || undefined
  const prefix = code ?? type
  const message = error?.message
    ? prefix === undefined
      ? error.message
      : `${prefix}: ${error.message}`
    : prefix === undefined
      ? fallback
      : String(prefix)
  const labels = [code, type]
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.toLowerCase())
  const status = error?.status ?? (typeof code === "number" ? code : undefined)
  const context = labels.includes("context_length_exceeded") || isContextOverflow(message)
  const permanent =
    context ||
    labels.some((value) => PERMANENT.has(value)) ||
    PERMANENT_MESSAGE.test(message) ||
    (status !== undefined && status >= 400 && status < 500 && status !== 429)
  const retryable =
    !permanent &&
    (labels.some((value) => TEMPORARY.has(value)) ||
      status === 429 ||
      (status !== undefined && status >= 500 && status < 600))
  const retryAfterMs =
    error?.retry_after_ms !== undefined &&
    error.retry_after_ms !== null &&
    Number.isFinite(error.retry_after_ms) &&
    error.retry_after_ms >= 0
      ? error.retry_after_ms
      : undefined
  return LLMEvent.providerError({
    message,
    retryable,
    classification: context
      ? "context-overflow"
      : retryable && labels.some((value) => value === "overloaded_error" || value === "gateway_concurrency_limit")
        ? "capacity"
        : undefined,
    providerMetadata:
      code !== undefined || type !== undefined || status !== undefined || retryAfterMs !== undefined
        ? {
            streamError: {
              ...(code === undefined ? {} : { code }),
              ...(type === undefined ? {} : { type }),
              ...(status === undefined ? {} : { status }),
              ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
            },
          }
        : undefined,
  })
}

export * as StreamError from "./stream-error"
