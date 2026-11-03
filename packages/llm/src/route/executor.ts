import { Cause, Context, Effect, Layer, Random, Stream } from "effect"
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/unstable/http"
import {
  AuthenticationReason,
  ContentPolicyReason,
  HttpContext,
  HttpRateLimitDetails,
  HttpRequestDetails,
  HttpResponseDetails,
  InvalidRequestReason,
  LLMError,
  ProviderInternalReason,
  type QuerySource,
  QuotaExceededReason,
  RateLimitReason,
  TransportReason,
  UnknownProviderReason,
} from "../schema"
import { isContextOverflow } from "../provider-error"
import { booleanEnvironment, numericEnvironment } from "./runtime-config"

export interface Interface {
  readonly execute: (
    request: HttpClientRequest.HttpClientRequest,
    options?: RetryOptions,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, LLMError>
}

export interface RetryOptions {
  /** The decoded stream owns the attempt and its admission permit. */
  readonly singleAttempt?: boolean
  readonly onRetry?: RetryObserver
  readonly querySource?: QuerySource
  /** One request owns one retry budget across status and stream failures. */
  readonly state?: RetryState
  /** Per-attempt request deadline; retries own independent, cancellable attempts. */
  readonly timeoutMs?: number
  readonly firstByteTimeoutMs?: number
  readonly firstByteRetryTimeoutMs?: number
}

/** One bounded provider retry, reported before its delay is applied. */
export interface RetryNotice {
  readonly attempt: number
  readonly maxRetries: number
  readonly delayMs: number
  readonly error: LLMError
}

export type RetryObserver = (notice: RetryNotice) => Effect.Effect<void>

export interface RetryState {
  readonly maxRetries: number
  remaining: number
  attempt: number
  capacityFailures: number
  readonly persistent?: boolean
  firstByteFailures?: number
}

export class Service extends Context.Service<Service, Interface>()("@stodex/LLM/RequestExecutor") {}

const BODY_LIMIT = 16_384
const DEFAULT_MAX_RETRIES = 10
const MAX_529_RETRIES = 3
const BASE_DELAY_MS = 500
const MAX_DELAY_MS = 32_000
const PERSISTENT_MAX_DELAY_MS = 300_000
const PERSISTENT_RESET_CAP_MS = 6 * 60 * 60 * 1000
const REDACTED = "<redacted>"

const FOREGROUND_529_RETRY_SOURCES = new Set<QuerySource>([
  "repl_main_thread",
  "repl_main_thread:outputStyle:custom",
  "repl_main_thread:outputStyle:Explanatory",
  "repl_main_thread:outputStyle:Learning",
  "sdk",
  "agent:custom",
  "agent:default",
  "agent:builtin",
  "compact",
  "hook_agent",
  "hook_prompt",
  "verification_agent",
  "side_question",
  "auto_mode",
  "bash_classifier",
])

// One source of truth for what counts as a sensitive name across headers,
// URL query keys, and field names embedded inside request/response bodies.
//
// `SENSITIVE_NAME` is used as both a substring matcher (for free-form header
// names like `Authorization` / `X-API-Key`) and as the body-field alternation
// list. `SHORT_QUERY_NAME` covers anchored short keys like `?key=…` / `?sig=…`
// that are too generic to redact substring-style without false positives.
const SENSITIVE_NAME_SOURCE =
  "authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|credential|signature|x-amz-signature"
const SENSITIVE_NAME = new RegExp(SENSITIVE_NAME_SOURCE, "i")
const SHORT_QUERY_NAME = /^(key|sig)$/i
const SENSITIVE_BODY_FIELD = new RegExp(`(?:${SENSITIVE_NAME_SOURCE}|key)`, "i")
const REDACT_JSON_FIELD = new RegExp(`("(?:${SENSITIVE_BODY_FIELD.source})"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, "gi")
const REDACT_QUERY_FIELD = new RegExp(`((?:${SENSITIVE_BODY_FIELD.source})=)[^&\\s"]+`, "gi")

const isSensitiveHeaderName = (name: string) => SENSITIVE_NAME.test(name)

const isSensitiveQueryName = (name: string) => isSensitiveHeaderName(name) || SHORT_QUERY_NAME.test(name)

const redactHeaders = (headers: Headers.Headers, redactedNames: ReadonlyArray<string | RegExp>) =>
  Object.fromEntries(
    Object.entries(Headers.redact(headers, [...redactedNames, SENSITIVE_NAME])).map(([name, value]) => [
      name,
      String(value),
    ]),
  )

const redactUrl = (value: string) => {
  if (!URL.canParse(value)) return REDACTED
  const url = new URL(value)
  if (url.username) url.username = REDACTED
  if (url.password) url.password = REDACTED
  url.searchParams.forEach((_, key) => {
    if (isSensitiveQueryName(key)) url.searchParams.set(key, REDACTED)
  })
  return url.toString()
}

const normalizedHeaders = (headers: Headers.Headers) =>
  Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))

const requestId = (headers: Record<string, string>) => {
  return (
    headers["x-request-id"] ??
    headers["request-id"] ??
    headers["x-amzn-requestid"] ??
    headers["x-amz-request-id"] ??
    headers["x-goog-request-id"] ??
    headers["cf-ray"]
  )
}

const retryableStatus = (status: number) => status === 408 || status === 409 || status === 429 || status >= 500

const retryAfterMs = (headers: Record<string, string>) => {
  const millis = Number(headers["retry-after-ms"])
  if (Number.isFinite(millis)) return Math.max(0, millis)

  const value = headers["retry-after"]
  if (!value) return undefined

  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)

  const date = Date.parse(value)
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now())
  return undefined
}

const addRateLimitValue = (target: Record<string, string>, key: string, value: string) => {
  if (key.length > 0) target[key] = value
}

const rateLimitDetails = (headers: Record<string, string>, retryAfter: number | undefined) => {
  const limit: Record<string, string> = {}
  const remaining: Record<string, string> = {}
  const reset: Record<string, string> = {}

  Object.entries(headers).forEach(([name, value]) => {
    const openaiLimit = /^x-ratelimit-limit-(.+)$/.exec(name)?.[1]
    if (openaiLimit) return addRateLimitValue(limit, openaiLimit, value)

    const openaiRemaining = /^x-ratelimit-remaining-(.+)$/.exec(name)?.[1]
    if (openaiRemaining) return addRateLimitValue(remaining, openaiRemaining, value)

    const openaiReset = /^x-ratelimit-reset-(.+)$/.exec(name)?.[1]
    if (openaiReset) return addRateLimitValue(reset, openaiReset, value)

    const anthropic = /^anthropic-ratelimit-(.+)-(limit|remaining|reset)$/.exec(name)
    if (!anthropic) return
    if (anthropic[2] === "limit") return addRateLimitValue(limit, anthropic[1], value)
    if (anthropic[2] === "remaining") return addRateLimitValue(remaining, anthropic[1], value)
    return addRateLimitValue(reset, anthropic[1], value)
  })

  if (
    retryAfter === undefined &&
    Object.keys(limit).length === 0 &&
    Object.keys(remaining).length === 0 &&
    Object.keys(reset).length === 0
  )
    return undefined

  return new HttpRateLimitDetails({
    retryAfterMs: retryAfter,
    limit: Object.keys(limit).length === 0 ? undefined : limit,
    remaining: Object.keys(remaining).length === 0 ? undefined : remaining,
    reset: Object.keys(reset).length === 0 ? undefined : reset,
  })
}

const requestDetails = (request: HttpClientRequest.HttpClientRequest, redactedNames: ReadonlyArray<string | RegExp>) =>
  new HttpRequestDetails({
    method: request.method,
    url: redactUrl(request.url),
    headers: redactHeaders(request.headers, redactedNames),
  })

const responseDetails = (
  response: HttpClientResponse.HttpClientResponse,
  redactedNames: ReadonlyArray<string | RegExp>,
) =>
  new HttpResponseDetails({
    status: response.status,
    headers: redactHeaders(response.headers, redactedNames),
  })

const secretValues = (request: HttpClientRequest.HttpClientRequest, redactedNames: ReadonlyArray<string | RegExp>) => {
  const values = new Set<string>()
  const add = (value: string) => {
    if (value.length < 4) return
    values.add(value)
    values.add(encodeURIComponent(value))
  }

  const headers = Headers.redact(request.headers, [...redactedNames, SENSITIVE_NAME])
  Object.entries(request.headers).forEach(([name, value]) => {
    if (typeof headers[name] === "string") return
    add(value)
    const bearer = /^Bearer\s+(.+)$/i.exec(value)?.[1]
    if (bearer) add(bearer)
  })

  request.urlParams.params.forEach(([key, value]) => {
    if (isSensitiveQueryName(key)) add(value)
  })
  if (!URL.canParse(request.url)) return values
  const url = new URL(request.url)
  add(url.username)
  add(url.password)
  url.searchParams.forEach((value, key) => {
    if (isSensitiveQueryName(key)) add(value)
  })
  return values
}

// Two passes: structural (redact `"name": "value"` and `name=value` patterns
// for any field name that looks sensitive) plus literal (replace any actual
// secret values we sent in the request, in case the response echoes one back).
const redactBody = (body: string, request: HttpClientRequest.HttpClientRequest, redactedNames: ReadonlyArray<string | RegExp> = []) =>
  Array.from(secretValues(request, redactedNames)).sort((left, right) => right.length - left.length).reduce(
    (text, secret) => text.split(secret).join(REDACTED),
    body.replace(REDACT_JSON_FIELD, `$1"${REDACTED}"`).replace(REDACT_QUERY_FIELD, `$1${REDACTED}`),
  )

export const streamReadError = (
  request: HttpClientRequest.HttpClientRequest,
  route: string,
  error: unknown,
  redactedNames: ReadonlyArray<string | RegExp> = [],
) => {
  const cause = HttpClientError.isHttpClientError(error) ? error.reason.cause : error
  const detail = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : undefined
  return new LLMError({
    module: "HttpTransport",
    method: "frames",
    reason: new TransportReason({
      message: `Failed to read ${route} stream${detail ? `: ${redactBody(detail, request, redactedNames).slice(0, 500)}` : ""}`,
      kind: "StreamReadError",
    }),
  })
}

const responseBody = (body: string | void, request: HttpClientRequest.HttpClientRequest, redactedNames: ReadonlyArray<string | RegExp>) => {
  if (body === undefined) return {}
  const redacted = redactBody(body, request, redactedNames)
  if (redacted.length <= BODY_LIMIT) return { body: redacted }
  return { body: redacted.slice(0, BODY_LIMIT), bodyTruncated: true }
}

const providerMessage = (status: number, body: { readonly body?: string }) => {
  if (body.body && body.body.length <= 500) return `Provider request failed with HTTP ${status}: ${body.body}`
  return `Provider request failed with HTTP ${status}`
}

const responseHttp = (input: {
  readonly request: HttpClientRequest.HttpClientRequest
  readonly response: HttpClientResponse.HttpClientResponse
  readonly redactedNames: ReadonlyArray<string | RegExp>
  readonly body: ReturnType<typeof responseBody>
  readonly requestId?: string | undefined
  readonly rateLimit?: HttpRateLimitDetails | undefined
}) =>
  new HttpContext({
    request: requestDetails(input.request, input.redactedNames),
    response: responseDetails(input.response, input.redactedNames),
    ...input.body,
    requestId: input.requestId,
    rateLimit: input.rateLimit,
  })

const statusReason = (input: {
  readonly status: number
  readonly message: string
  readonly retryAfterMs?: number | undefined
  readonly rateLimit?: HttpRateLimitDetails | undefined
  readonly http: HttpContext
}) => {
  const body = input.http.body ?? ""
  if (/content[-_\s]?policy|content_filter|safety/i.test(body)) {
    return new ContentPolicyReason({ message: input.message, http: input.http })
  }
  if (input.status === 401) {
    return new AuthenticationReason({ message: input.message, kind: "invalid", http: input.http })
  }
  if (input.status === 403) {
    return new AuthenticationReason({ message: input.message, kind: "insufficient-permissions", http: input.http })
  }
  if (
    input.status === 402 ||
    ((input.status === 400 || input.status === 429) &&
      /insufficient[-_\s]?(?:quota|balance|credits?|funds)|quota[-_\s]?(?:exceeded|exhausted)|exceeded your (?:current )?quota|out of (?:quota|credits?)|(?:credit )?balance is too low|payment required|billing (?:hard limit|not active)|spend(?:ing)? (?:cap|limit)|usage credits? (?:exhausted|exceeded)|余额不足|余额已用尽|欠费/i.test(
        body,
      ))
  ) {
    return new QuotaExceededReason({ message: input.message, http: input.http })
  }
  if (input.status === 429) {
    return new RateLimitReason({
      message: input.message,
      retryAfterMs: input.retryAfterMs,
      rateLimit: input.rateLimit,
      http: input.http,
    })
  }
  if (input.status === 400 || input.status === 404 || input.status === 413 || input.status === 422) {
    return new InvalidRequestReason({
      message: input.message,
      classification: isContextOverflow(body) ? "context-overflow" : undefined,
      http: input.http,
    })
  }
  if (input.status >= 500 || retryableStatus(input.status)) {
    return new ProviderInternalReason({
      message: input.message,
      status: input.status,
      retryAfterMs: input.retryAfterMs,
      http: input.http,
    })
  }
  return new UnknownProviderReason({ message: input.message, status: input.status, http: input.http })
}

const statusError =
  (request: HttpClientRequest.HttpClientRequest, redactedNames: ReadonlyArray<string | RegExp>) =>
  (response: HttpClientResponse.HttpClientResponse) =>
    Effect.gen(function* () {
      if (response.status < 400) return response
      const body = yield* response.text.pipe(Effect.catch(() => Effect.void))
      const headers = normalizedHeaders(response.headers)
      const retryAfter = retryAfterMs(headers)
      const rateLimit = rateLimitDetails(headers, retryAfter)
      const details = responseBody(body, request, redactedNames)
      return yield* new LLMError({
        module: "RequestExecutor",
        method: "execute",
        reason: statusReason({
          status: response.status,
          message: providerMessage(response.status, details),
          retryAfterMs: retryAfter,
          rateLimit,
          http: responseHttp({
            request,
            response,
            redactedNames,
            body: details,
            requestId: requestId(headers),
            rateLimit,
          }),
        }),
      })
    })

const toHttpError = (redactedNames: ReadonlyArray<string | RegExp>) => (error: unknown) => {
  const transportError = (input: {
    readonly message: string
    readonly kind?: string | undefined
    readonly request?: HttpClientRequest.HttpClientRequest | undefined
  }) =>
    new LLMError({
      module: "RequestExecutor",
      method: "execute",
      reason: new TransportReason({
        message: input.request ? redactBody(input.message, input.request, redactedNames) : input.message,
        kind: input.kind,
        url: input.request ? redactUrl(input.request.url) : undefined,
        http: input.request ? new HttpContext({ request: requestDetails(input.request, redactedNames) }) : undefined,
      }),
    })

  if (Cause.isTimeoutError(error)) {
    return transportError({ message: error.message, kind: "Timeout" })
  }
  if (!HttpClientError.isHttpClientError(error)) {
    return transportError({ message: "HTTP transport failed" })
  }
  const request = "request" in error ? error.request : undefined
  if (error.reason._tag === "TransportError") {
    const cause = error.reason.cause
    const detail = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : undefined
    return transportError({
      message: error.reason.description ?? (detail ? `HTTP transport failed: ${detail}` : "HTTP transport failed"),
      kind: error.reason._tag,
      request,
    })
  }
  return transportError({
    message: `HTTP transport failed: ${error.reason._tag}`,
    kind: error.reason._tag,
    request,
  })
}

const retryDelay = (error: LLMError, state: RetryState) => {
  if (error.retryAfterMs !== undefined && Number.isFinite(error.retryAfterMs))
    return Effect.succeed(
      Math.min(state.persistent ? PERSISTENT_RESET_CAP_MS : Number.MAX_SAFE_INTEGER, Math.max(0, error.retryAfterMs)),
    )
  const base = Math.min(
    BASE_DELAY_MS * 2 ** (state.attempt - 1),
    state.persistent ? PERSISTENT_MAX_DELAY_MS : MAX_DELAY_MS,
  )
  return Random.nextBetween(base, base * 1.25).pipe(Effect.map((delay) => Math.round(delay)))
}

const shouldRetry = (error: LLMError, querySource: QuerySource | undefined) => {
  // Billing failures cannot recover by waiting, even when a gateway says to retry.
  if (error.reason._tag === "QuotaExceeded") return false
  if (
    error.reason._tag === "ProviderInternal" &&
    error.reason.status === 529 &&
    querySource !== undefined &&
    !FOREGROUND_529_RETRY_SOURCES.has(querySource) &&
    !querySource.startsWith("agent:builtin:")
  )
    return false
  const headers = "http" in error.reason ? error.reason.http?.response?.headers : undefined
  if (headers?.["x-should-retry"] === "false") return false
  if (headers?.["x-should-retry"] === "true") return true
  return error.retryable
}

export const getDefaultMaxRetries = () =>
  Math.floor(
    numericEnvironment(
      "CLAUDE_CODE_MAX_RETRIES",
      booleanEnvironment("CLAUDE_CODE_RETRY_WATCHDOG") ? 300 : DEFAULT_MAX_RETRIES,
      0,
      booleanEnvironment("CLAUDE_CODE_RETRY_WATCHDOG") ? Number.MAX_SAFE_INTEGER : 15,
    ),
  )

export const RetryLimit = Context.Reference<number>("@stodex/LLM/RetryLimit", {
  defaultValue: getDefaultMaxRetries,
})

export const makeRetryState = (maxRetries = getDefaultMaxRetries()): RetryState => {
  const persistent = booleanEnvironment("CLAUDE_CODE_RETRY_WATCHDOG")
  const maximum =
    Number.isSafeInteger(maxRetries) && maxRetries >= 0
      ? Math.min(maxRetries, persistent ? Number.MAX_SAFE_INTEGER : 15)
      : getDefaultMaxRetries()
  return { maxRetries: maximum, remaining: maximum, attempt: 0, capacityFailures: 0, persistent }
}

const reserveRetry = (error: LLMError, state: RetryState, querySource: QuerySource | undefined) => {
  if (!shouldRetry(error, state.persistent ? undefined : querySource)) return false
  if (error.reason._tag === "Transport" && error.reason.kind === "FirstByteTimeout") {
    state.firstByteFailures = (state.firstByteFailures ?? 0) + 1
    if (!state.persistent && state.firstByteFailures > 1) return false
  }
  if (
    state.persistent &&
    (error.reason._tag === "RateLimit" || (error.reason._tag === "ProviderInternal" && error.reason.status === 529))
  ) {
    state.attempt++
    return true
  }
  if (error.reason._tag === "ProviderInternal" && error.reason.status === 529) {
    state.capacityFailures++
    if (state.capacityFailures >= MAX_529_RETRIES) return false
  }
  if (!Number.isSafeInteger(state.remaining) || state.remaining <= 0) return false
  state.remaining--
  state.attempt++
  return true
}

const retryStatusFailures = <A, R>(
  effect: Effect.Effect<A, LLMError, R>,
  state: RetryState,
  options?: RetryOptions,
): Effect.Effect<A, LLMError, R> =>
  Effect.catchTag(effect, "LLM.Error", (error): Effect.Effect<A, LLMError, R> => {
    if (!reserveRetry(error, state, options?.querySource)) return Effect.fail(error)
    return retryDelay(error, state).pipe(
      Effect.tap(
        (delayMs) =>
          options?.onRetry?.({ attempt: state.attempt, maxRetries: state.maxRetries, delayMs, error }) ?? Effect.void,
      ),
      Effect.flatMap((delay) => Effect.sleep(delay)),
      Effect.flatMap(() => retryStatusFailures(effect, state, options)),
    )
  })

export const retryStreamFailures = <A, R>(
  stream: () => Stream.Stream<A, LLMError, R>,
  retryIf: (error: LLMError) => boolean,
  options?: RetryOptions,
  state = options?.state ?? makeRetryState(),
): Stream.Stream<A, LLMError, R> => {
  const emitted = { value: false }
  return stream().pipe(
    Stream.tap(() =>
      Effect.sync(() => {
        emitted.value = true
      }),
    ),
    Stream.catchTag("LLM.Error", (error) => {
      if (emitted.value || !retryIf(error) || !reserveRetry(error, state, options?.querySource))
        return Stream.fail(error)
      return Stream.unwrap(
        retryDelay(error, state).pipe(
          Effect.tap(
            (delayMs) =>
              options?.onRetry?.({ attempt: state.attempt, maxRetries: state.maxRetries, delayMs, error }) ??
              Effect.void,
          ),
          Effect.flatMap((delay) => Effect.sleep(delay)),
          Effect.as(retryStreamFailures(stream, retryIf, options, state)),
        ),
      )
    }),
  )
}

export const layer: Layer.Layer<Service, never, HttpClient.HttpClient> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const executeOnce = (request: HttpClientRequest.HttpClientRequest, timeoutMs: number, firstByteTimeout?: number) =>
      Effect.gen(function* () {
        const redactedNames = yield* Headers.CurrentRedactedNames
        const response = http.execute(request).pipe(Effect.mapError(toHttpError(redactedNames)))
        return yield* (
          firstByteTimeout === undefined
            ? response
            : response.pipe(
                Effect.timeoutOrElse({
                  duration: firstByteTimeout,
                  orElse: () =>
                    Effect.fail(
                      new LLMError({
                        module: "RequestExecutor",
                        method: "execute",
                        reason: new TransportReason({
                          kind: "FirstByteTimeout",
                          message: `No response from API (waited ${Math.round(firstByteTimeout / 1000)}s). If a proxy or gateway holds responses until they complete, raise API_TIMEOUT_MS or CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS.`,
                          http: new HttpContext({ request: requestDetails(request, redactedNames) }),
                        }),
                      }),
                    ),
                }),
              )
        ).pipe(
          Effect.flatMap(statusError(request, redactedNames)),
          Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () =>
              Effect.fail(
                new LLMError({
                  module: "RequestExecutor",
                  method: "execute",
                  reason: new TransportReason({
                    message: `API request timed out after ${timeoutMs}ms`,
                    kind: "Timeout",
                    http: new HttpContext({ request: requestDetails(request, redactedNames) }),
                  }),
                }),
              ),
          }),
        )
      })
    return Service.of({
      execute: (request, options) => {
        const configured = options?.timeoutMs ?? numericEnvironment("API_TIMEOUT_MS", 600_000, 1)
        const timeout = Number.isFinite(configured) && configured > 0 ? configured : 600_000
        const state = options?.state ?? makeRetryState()
        const attempt = Effect.suspend(() =>
          executeOnce(
            request,
            timeout,
            state.firstByteFailures
              ? (options?.firstByteRetryTimeoutMs ?? options?.firstByteTimeoutMs)
              : options?.firstByteTimeoutMs,
          ),
        )
        return options?.singleAttempt ? attempt : retryStatusFailures(attempt, state, options)
      },
    })
  }),
)

export const fetchLayer = layer.pipe(Layer.provide(FetchHttpClient.layer))

export * as RequestExecutor from "./executor"
