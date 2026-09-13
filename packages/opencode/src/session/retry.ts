import type { NamedError } from "@opencode-ai/core/util/error"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Cause, Clock, Duration, Effect, Schedule } from "effect"
import { MessageV2 } from "./message-v2"
import { iife } from "@/util/iife"
import { isRecord } from "@/util/record"

export type Err = ReturnType<NamedError["toObject"]>

export const GO_UPSELL_MESSAGE = "Free usage exceeded, subscribe to Go"
export const GO_UPSELL_URL = "https://opencode.ai/go"
export type RetryReason = "free_tier_limit" | "account_rate_limit" | (string & {})

export type Retryable = {
  message: string
  action?: {
    reason: RetryReason
    provider: string
    title: string
    message: string
    label: string
    link?: string
  }
}

export const RETRY_INITIAL_DELAY = 2000
export const RETRY_BACKOFF_FACTOR = 2
export const RETRY_MAX_DELAY_NO_HEADERS = 30_000 // 30 seconds
// 单次退避上限 15 分钟（原为 setTimeout 的 32 位上限 ≈ 24.8 天）：服务商 retry-after 提示仍被尊重，
// 但病态的超长提示不该让会话无声睡到天荒地老——超出上限的等待截断后由重试次数上限兜底转为可见失败。
export const RETRY_MAX_DELAY = 900_000
// 重试总次数上限（Claude Code 语义：瞬时错误客户端自动退避，但耗尽后必须浮出为可见错误，
// 而不是无限重试卡死——上层各有自己的恢复机制：交互会话给人看，流水线 worker 由协调器换凭据重派）。
export const RETRY_MAX_ATTEMPTS = 10

function cap(ms: number) {
  return Math.min(ms, RETRY_MAX_DELAY)
}

export function delay(attempt: number, error?: SessionV1.APIError) {
  const numeric = /^(?:\d+(?:\.\d*)?|\.\d+)$/
  const retryAfterMs = error?.data.responseHeaders?.["retry-after-ms"]?.trim()
  if (retryAfterMs && numeric.test(retryAfterMs)) {
    const parsedMs = Number(retryAfterMs)
    if (Number.isFinite(parsedMs)) return cap(parsedMs)
  }

  const retryAfter = error?.data.responseHeaders?.["retry-after"]?.trim()
  if (retryAfter) {
    const parsedSeconds = numeric.test(retryAfter) ? Number(retryAfter) : NaN
    if (Number.isFinite(parsedSeconds)) return cap(Math.ceil(parsedSeconds * 1000))
    // HTTP dates start with a weekday. Avoid Date.parse treating an invalid numeric hint as a year.
    if (/^[a-z]/i.test(retryAfter)) {
      const parsed = Date.parse(retryAfter) - Date.now()
      if (Number.isFinite(parsed) && parsed > 0) return cap(parsed)
    }
  }

  // Unrelated or malformed headers must not remove the normal exponential backoff cap.
  return cap(Math.min(RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1), RETRY_MAX_DELAY_NO_HEADERS))
}

/**
 * 额度/余额/账单类耗尽的信号。这类是**永久性**失败：重试一万次也不会好，钱不会自己回来。
 * 很多 provider（含 DeepSeek 等）用 429 返回它——和"限流"同一个状态码，若不看消息体就会被
 * 下面的"限流 → 可重试"逻辑吞掉、无限重试，永远变不成一次真正的失败。
 * 刻意只匹配"永久耗尽"的强信号（余额/配额/账单/信用额度），**不碰**普通限流（那才该重试）。
 */
export function isQuotaExhausted(error: Err): boolean {
  const data = isRecord(error.data) ? error.data : {}
  const text = [typeof data.message === "string" ? data.message : "", typeof data.responseBody === "string" ? data.responseBody : ""]
    .join("\n")
    .toLowerCase()
  if (!text.trim()) return false
  return (
    /insufficient[_ ]?quota|quota (exceeded|exhausted)|exceeded your (current )?quota|out of quota/.test(text) ||
    /insufficient[_ ]?balance|balance is too low|credit balance|insufficient (credit|funds)|out of credit/.test(text) ||
    /payment required|billing (hard limit|not active)/.test(text) ||
    /余额不足|余额已用尽|账户余额|欠费/.test(text)
  )
}

export function retryable(error: Err, provider: string) {
  // context overflow errors should not be retried
  if (SessionV1.ContextOverflowError.isInstance(error)) return undefined
  // 额度/余额耗尽 = 永久失败，绝不重试——让它浮出为错误，由上层（协调器 fatal 分类）停掉整个执行、
  // 交回用户换模型。OpenCode 自家的 Free/Go 额度由下面带 upsell 的分支处理，不在此拦截。
  const body = SessionV1.APIError.isInstance(error) ? (error.data.responseBody ?? "") : ""
  const isOpencodeOwnLimit = body.includes("FreeUsageLimitError") || body.includes("GoUsageLimitError")
  if (!isOpencodeOwnLimit && isQuotaExhausted(error)) return undefined
  if (SessionV1.APIError.isInstance(error)) {
    const status = error.data.statusCode
    // 5xx errors are transient server failures and should always be retried,
    // even when the provider SDK doesn't explicitly mark them as retryable.
    if (!error.data.isRetryable && !(status !== undefined && status >= 500)) return undefined
    if (error.data.responseBody?.includes("FreeUsageLimitError")) {
      return {
        message: GO_UPSELL_MESSAGE,
        action: {
          reason: "free_tier_limit",
          provider,
          title: "Free limit reached",
          message: "Subscribe to OpenCode Go for reliable access to the best open-source models, starting at $5/month.",
          label: "subscribe",
          link: GO_UPSELL_URL,
        },
      }
    }
    if (error.data.responseBody?.includes("GoUsageLimitError")) {
      const body = parseJSON(error.data.responseBody)
      const workspace = str(body?.metadata?.workspace)
      const limitName = str(body?.metadata?.limitName)
      const retryAfter = num(error.data.responseHeaders?.["retry-after"])
      const resetIn = iife(() => {
        if (retryAfter === undefined) return ""
        const seconds = Math.max(0, Math.ceil(retryAfter))
        const days = Math.floor(seconds / 86_400)
        const hours = Math.floor((seconds % 86_400) / 3_600)
        const minutes = Math.ceil((seconds % 3_600) / 60)
        const unit = (value: number, name: string) => `${value} ${name}${value === 1 ? "" : "s"}`

        if (days > 0) return hours > 0 ? `${unit(days, "day")} ${unit(hours, "hour")}` : unit(days, "day")
        if (hours > 0) return minutes > 0 ? `${unit(hours, "hour")} ${unit(minutes, "minute")}` : unit(hours, "hour")
        return minutes > 0 ? unit(minutes, "minute") : "less than a minute"
      })

      const message = `${limitName ? `${limitName} usage limit` : "Usage limit"} reached. It will reset in ${resetIn}. To continue using this model now, enable usage from your available balance`

      const link = `https://opencode.ai/workspace/${workspace}/go`
      return {
        message: `${message} - ${link}`,
        action: {
          reason: "account_rate_limit",
          provider,
          title: "Go limit reached",
          message,
          label: "open settings",
          link,
        },
      }
    }
    return { message: error.data.message.includes("Overloaded") ? "Provider is overloaded" : error.data.message }
  }

  // Check for rate limit patterns in plain text error messages
  const msg = isRecord(error.data) ? error.data.message : undefined
  if (typeof msg === "string") {
    const lower = msg.toLowerCase()
    if (
      lower.includes("rate increased too quickly") ||
      lower.includes("rate limit") ||
      lower.includes("too many requests")
    ) {
      return { message: msg }
    }
  }

  const json = parseJSON(msg)
  if (!json || typeof json !== "object") return undefined
  const code = typeof json.code === "string" ? json.code : ""

  if (json.type === "error" && json.error?.type === "too_many_requests") {
    return { message: "Too Many Requests" }
  }
  if (code.includes("exhausted") || code.includes("unavailable")) {
    return { message: "Provider is overloaded" }
  }
  if (json.type === "error" && typeof json.error?.code === "string" && json.error.code.includes("rate_limit")) {
    return { message: "Rate Limited" }
  }
  return undefined
}

function str(value: unknown) {
  if (value === undefined || value === null) return ""
  return String(value)
}

function num(value: unknown) {
  const parsed = Number.parseFloat(str(value))
  if (Number.isNaN(parsed)) return undefined
  return parsed
}

function parseJSON(value: unknown) {
  return iife(() => {
    try {
      if (typeof value !== "string") return undefined
      return JSON.parse(value)
    } catch {
      return undefined
    }
  })
}

export function policy(opts: {
  provider: string
  parse: (error: unknown) => Err
  set: (input: { attempt: number; message: string; action?: Retryable["action"]; next: number }) => Effect.Effect<void>
}) {
  return Schedule.fromStepWithMetadata(
    Effect.succeed((meta: Schedule.InputMetadata<unknown>) => {
      const error = opts.parse(meta.input)
      const retry = retryable(error, opts.provider)
      if (!retry) return Cause.done(meta.attempt)
      if (meta.attempt >= RETRY_MAX_ATTEMPTS) return Cause.done(meta.attempt)
      return Effect.gen(function* () {
        const wait = delay(meta.attempt, SessionV1.APIError.isInstance(error) ? error : undefined)
        const now = yield* Clock.currentTimeMillis
        yield* opts.set({
          attempt: meta.attempt,
          message: retry.message,
          action: retry.action,
          next: now + wait,
        })
        return [meta.attempt, Duration.millis(wait)] as [number, Duration.Duration]
      })
    }),
  )
}

export * as SessionRetry from "./retry"
