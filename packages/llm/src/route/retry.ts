import { Effect, Stream } from "effect"
import {
  LLMError,
  LLMEvent,
  ProviderInternalReason,
  RateLimitReason,
  type LLMRequest,
  type ProviderErrorEvent,
} from "../schema"
import { RequestExecutor } from "./executor"
import type { TransportRuntime } from "./transport"

/** Retry one HTTP provider turn, sharing its budget with status failures. */
export const retryProviderStream = (
  stream: (runtime: TransportRuntime) => Stream.Stream<LLMEvent, LLMError>,
  request: LLMRequest,
  runtime: TransportRuntime,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const state = runtime.retryState ?? RequestExecutor.makeRetryState(yield* RequestExecutor.RetryLimit)
      let failure: { error: LLMError; event: ProviderErrorEvent } | undefined
      return RequestExecutor.retryStreamFailures(
        () =>
          Stream.unwrap(
            Effect.sync(() => {
              failure = undefined
              let committed = false
              const pending: LLMEvent[] = []
              return stream({ ...runtime, retryState: state }).pipe(
                Stream.mapEffect((event): Effect.Effect<ReadonlyArray<LLMEvent>, LLMError> => {
                  if (!committed && LLMEvent.is.providerError(event) && event.retryable === true) {
                    const error = providerStreamError(event)
                    failure = { error, event }
                    return Effect.fail(error)
                  }
                  // Classifier output is consumed only as a complete decision: its
                  // private reasoning/tool fragments cannot commit an attempt.
                  // Other streams still commit on visible output to avoid replaying work.
                  const pendingDecision =
                    request.querySource === "auto_mode" && !LLMEvent.is.finish(event) && !LLMEvent.is.providerError(event)
                  if (!committed && (pendingDecision || (pending.length < 64 && isPreamble(event)))) {
                    pending.push(event)
                    return Effect.succeed([])
                  }
                  committed = true
                  if (pending.length === 0) return Effect.succeed([event])
                  return Effect.succeed([...pending.splice(0), event])
                }),
                Stream.flatMap((events) => Stream.fromIterable(events)),
                // Preserve a clean, preamble-only response for existing consumers.
                Stream.concat(Stream.unwrap(Effect.sync(() => Stream.fromIterable(pending.splice(0))))),
              )
            }),
          ),
        (error) => error.retryable,
        { state, onRetry: runtime.onRetry, querySource: request.querySource },
      ).pipe(
        Stream.catchTag("LLM.Error", (error) =>
          failure?.error === error ? Stream.make(failure.event) : Stream.fail(error),
        ),
      )
    }),
  )

function isPreamble(event: LLMEvent) {
  switch (event.type) {
    case "step-start":
    case "text-start":
    case "text-end":
    case "reasoning-start":
    case "reasoning-end":
      return true
    case "text-delta":
    case "reasoning-delta":
      return event.text.length === 0
    default:
      return false
  }
}

function providerStreamError(event: ProviderErrorEvent) {
  const metadata = event.providerMetadata?.streamError
  const details = typeof metadata === "object" && metadata !== null ? metadata : {}
  const status = "status" in details && typeof details.status === "number" ? details.status : undefined
  const retryAfterMs =
    "retryAfterMs" in details && typeof details.retryAfterMs === "number" ? details.retryAfterMs : undefined
  const code = "code" in details ? details.code : undefined
  const type = "type" in details ? details.type : undefined
  return new LLMError({
    module: "ProviderStream",
    method: "stream",
    reason:
      status === 429 || code === "rate_limit_exceeded" || type === "rate_limit_error"
        ? new RateLimitReason({ message: event.message, retryAfterMs, providerMetadata: event.providerMetadata })
        : new ProviderInternalReason({
            message: event.message,
            status: status ?? (event.classification === "capacity" ? 529 : 500),
            retryAfterMs,
            providerMetadata: event.providerMetadata,
          }),
  })
}
