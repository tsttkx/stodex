import { Context, Effect, Stream } from "effect"
import { Headers, HttpClientRequest } from "effect/unstable/http"
import { Auth } from "../auth"
import { render as renderEndpoint } from "../endpoint"
import { Framing, type Framing as FramingDef } from "../framing"
import type { Transport, TransportPrepareInput } from "./index"
import * as ProviderShared from "../../protocols/shared"
import { mergeJsonRecords, type LLMRequest } from "../../schema"
import { LLMError, TransportReason } from "../../schema"
import { makeRetryState, retryStreamFailures, streamReadError } from "../executor"
import { booleanEnvironment, numericEnvironment } from "../runtime-config"

export type JsonRequestInput<Body> = TransportPrepareInput<Body>

export interface JsonRequestParts<Body = unknown> {
  readonly url: string
  readonly jsonBody: Body | Record<string, unknown>
  readonly bodyText: string
  readonly headers: Headers.Headers
}

export interface HttpPrepared<Frame> {
  readonly request: HttpClientRequest.HttpClientRequest
  readonly framing: FramingDef<Frame>
}

export interface StreamIdleWatchdogOptions {
  readonly enabled: boolean
  readonly timeoutMs: number
}

export const StreamIdleWatchdog = Context.Reference<StreamIdleWatchdogOptions>("@stodex/LLM/StreamIdleWatchdog", {
  defaultValue: () => ({
    enabled: booleanEnvironment("CLAUDE_ENABLE_STREAM_WATCHDOG", true),
    timeoutMs: Math.max(300_000, numericEnvironment("CLAUDE_STREAM_IDLE_TIMEOUT_MS", 300_000, 1)),
  }),
})

export const withStreamIdleWatchdog = <A, E, R>(
  stream: Stream.Stream<A, E, R>,
  route: string,
  options: StreamIdleWatchdogOptions,
  onWarning: Effect.Effect<void> = Effect.logWarning(
    `Streaming idle warning: no chunks received for ${options.timeoutMs / 2 / 1000}s`,
  ),
): Stream.Stream<A, E | LLMError, R> => {
  if (!options.enabled) return stream
  return Stream.transformPull(stream, (pull) =>
    Effect.succeed(
      Effect.raceFirst(
        pull,
        Effect.sleep(options.timeoutMs / 2).pipe(
          Effect.andThen(onWarning),
          Effect.andThen(Effect.sleep(options.timeoutMs / 2)),
          Effect.andThen(
            Effect.fail(
              new LLMError({
                module: "HttpTransport",
                method: "frames",
                reason: new TransportReason({
                  message: `Streaming idle timeout: no chunks received for ${options.timeoutMs / 1000}s while reading ${route}`,
                  kind: "StreamIdleTimeout",
                }),
              }),
            ),
          ),
        ),
      ),
    ),
  )
}

const applyQuery = (url: string, query: Record<string, string> | undefined) => {
  if (!query) return url
  const next = new URL(url)
  Object.entries(query).forEach(([key, value]) => next.searchParams.set(key, value))
  return next.toString()
}

const PROTOCOL_BODY_OVERLAY_DENYLIST = new Set([
  "content",
  "contents",
  "frequencyPenalty",
  "frequency_penalty",
  "generationConfig",
  "inferenceConfig",
  "input",
  "maxTokens",
  "max_tokens",
  "messages",
  "model",
  "presencePenalty",
  "presence_penalty",
  "responseFormat",
  "response_format",
  "seed",
  "stop",
  "stopSequences",
  "stop_sequences",
  "stream",
  "streamOptions",
  "stream_options",
  "system",
  "systemInstruction",
  "system_instruction",
  "temperature",
  "thinking",
  "toolChoice",
  "toolConfig",
  "tool_choice",
  "tool_config",
  "tools",
  "topK",
  "topP",
  "top_k",
  "top_p",
])

const forbiddenBodyOverlayKeys = (body: Record<string, unknown>) =>
  Object.keys(body).filter((key) => PROTOCOL_BODY_OVERLAY_DENYLIST.has(key))

const requestHeaders = (route: Record<string, string> | undefined, request: Record<string, string> | undefined) => {
  const anthropicBeta = [route?.["anthropic-beta"], request?.["anthropic-beta"]]
    .flatMap((value) => value?.split(",") ?? [])
    .map((value) => value.trim())
    .filter(Boolean)
  return {
    ...route,
    ...request,
    ...(anthropicBeta.length > 0 ? { "anthropic-beta": [...new Set(anthropicBeta)].join(",") } : {}),
  }
}

const bodyWithOverlay = <Body>(body: Body, request: LLMRequest, encodeBody: (body: Body) => string) =>
  Effect.gen(function* () {
    if (request.http?.body === undefined) return { jsonBody: body, bodyText: encodeBody(body) }
    const forbiddenKeys = forbiddenBodyOverlayKeys(request.http.body)
    if (forbiddenKeys.length > 0)
      return yield* ProviderShared.invalidRequest(
        `http.body cannot overlay protocol-owned field(s): ${forbiddenKeys.join(", ")}`,
      )
    if (ProviderShared.isRecord(body)) {
      const overlaid = mergeJsonRecords(body, request.http.body) ?? {}
      return { jsonBody: overlaid, bodyText: ProviderShared.encodeJson(overlaid) }
    }
    return yield* ProviderShared.invalidRequest("http.body can only overlay JSON object request bodies")
  })

export const jsonRequestParts = <Body>(input: JsonRequestInput<Body>) =>
  Effect.gen(function* () {
    const url = applyQuery(
      renderEndpoint(input.endpoint, { request: input.request, body: input.body }).toString(),
      input.request.http?.query,
    )
    const body = yield* bodyWithOverlay(input.body, input.request, input.encodeBody)
    const headers = yield* Auth.toEffect(input.auth)({
      request: input.request,
      method: "POST",
      url,
      body: body.bodyText,
      headers: Headers.fromInput(
        requestHeaders(input.headers?.({ request: input.request }), input.request.http?.headers),
      ),
    })
    return { url, jsonBody: body.jsonBody, bodyText: body.bodyText, headers }
  })

export interface HttpJsonInput<_Body, Frame> {
  readonly framing: FramingDef<Frame>
}

export type HttpJsonPatch<Body, Frame> = Partial<HttpJsonInput<Body, Frame>>

export interface HttpJsonTransport<Body, Frame> extends Transport<Body, HttpPrepared<Frame>, Frame> {
  readonly with: (patch: HttpJsonPatch<Body, Frame>) => HttpJsonTransport<Body, Frame>
}

export const httpJson = <Body, Frame>(input: HttpJsonInput<Body, Frame>): HttpJsonTransport<Body, Frame> => ({
  id: "http-json",
  admissionTarget: (prepared) => ({ url: prepared.request.url, headers: prepared.request.headers }),
  with: (patch) => httpJson({ ...input, ...patch }),
  prepare: (prepareInput) =>
    jsonRequestParts({
      ...prepareInput,
    }).pipe(
      Effect.map((parts) => ({
        request: ProviderShared.jsonPost({ url: parts.url, body: parts.bodyText, headers: parts.headers }),
        framing: input.framing,
      })),
    ),
  frames: (prepared, request, runtime) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const watchdog = yield* StreamIdleWatchdog
        const redactedNames = yield* Headers.CurrentRedactedNames
        const route = `${request.model.provider}/${request.model.route.id}`
        const direct = new URL(prepared.request.url).hostname === "api.anthropic.com"
        const anthropic = request.model.route.protocol === "anthropic-messages"
        const byteEnabled = anthropic && booleanEnvironment("CLAUDE_ENABLE_BYTE_WATCHDOG", true)
        const bodyEnabled = booleanEnvironment("API_FORCE_IDLE_TIMEOUT", !direct)
        const common = process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS?.trim()
        const byteTimeout = Math.max(
          10_000,
          numericEnvironment(
            "CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS",
            common
              ? Math.max(300_000, numericEnvironment("CLAUDE_STREAM_IDLE_TIMEOUT_MS", 300_000, 1))
              : direct
                ? 180_000
                : 300_000,
            1,
            1_800_000,
          ),
        )
        const apiTimeout = numericEnvironment("API_TIMEOUT_MS", 600_000, 1)
        const bodyBytes = "contentLength" in prepared.request.body ? (prepared.request.body.contentLength ?? 0) : 0
        const firstByte =
          direct && byteEnabled && apiTimeout >= 11_000
            ? Math.min(
                apiTimeout - 1000,
                Math.max(10_000, numericEnvironment("CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS", byteTimeout, 1, 1_800_000)) +
                  Math.ceil(bodyBytes / 32_768) * 1000,
              )
            : undefined
        const retryOptions = {
          singleAttempt: runtime.retryState !== undefined,
          onRetry: runtime.onRetry,
          querySource: request.querySource,
          state: runtime.retryState ?? makeRetryState(),
          firstByteTimeoutMs: firstByte,
          firstByteRetryTimeoutMs: firstByte === undefined ? undefined : apiTimeout - 1000,
        }
        const read = () =>
          Stream.unwrap(
            runtime.http.execute(prepared.request, retryOptions).pipe(
              Effect.map((response) =>
                withStreamIdleWatchdog(
                  prepared.framing.frame(
                    withStreamIdleWatchdog(response.stream, route, {
                      enabled: byteEnabled || bodyEnabled,
                      timeoutMs: Math.min(byteEnabled ? byteTimeout : Infinity, bodyEnabled ? 300_000 : Infinity),
                    }).pipe(
                      Stream.mapError((error) =>
                        error instanceof LLMError ? error : streamReadError(prepared.request, route, error, redactedNames),
                      ),
                    ),
                  ),
                  route,
                  watchdog,
                ),
              ),
            ),
          )
        // Normal routes retry decoded events, before any useful output escapes.
        // Standalone transport consumers retain the conservative frame boundary.
        if (runtime.retryState) return read()
        return retryStreamFailures(read, (error) => error.reason._tag === "Transport", retryOptions)
      }),
    ),
})

export const sseJson = {
  id: "http-json/sse",
  with: <Body>() => httpJson<Body, string>({ framing: Framing.sse }),
} as const
