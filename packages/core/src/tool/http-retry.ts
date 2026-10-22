import { Cause, Clock, Duration, Effect, Schedule } from "effect"
import { HttpClient, HttpClientError } from "effect/unstable/http"

/** Only read-only web tools use this policy. Callers retain their total timeout. */
export function retryWebRequests(http: HttpClient.HttpClient) {
  return http.pipe(
    HttpClient.filterStatus((status) => status >= 200 && status < 400),
    HttpClient.transformResponse((response) => retryWebOperation(response)),
  )
}

/** Share one attempt budget across transport failures and service-level throttling. */
export function retryWebOperation<A, E, R>(operation: Effect.Effect<A, E, R>, transient?: (error: E) => boolean) {
  return operation.pipe(
    Effect.retry({
      while: (error) => transient?.(error) === true || Cause.isTimeoutError(error) ||
        (HttpClientError.isHttpClientError(error) &&
          (error.reason._tag === "TransportError" ||
            (error.reason._tag === "StatusCodeError" && [408, 429, 500, 502, 503, 504].includes(error.reason.response.status)))),
      times: 2,
      schedule: Schedule.exponential("1 second").pipe(
        Schedule.passthrough,
        Schedule.modifyDelay((error, delay) =>
          Effect.gen(function* () {
            if (!HttpClientError.isHttpClientError(error) || error.reason._tag !== "StatusCodeError") return delay
            const header = error.reason.response.headers["retry-after"]?.trim()
            if (!header) return delay
            const now = yield* Clock.currentTimeMillis
            const milliseconds = /^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now
            return Number.isFinite(milliseconds) ? Math.max(Duration.toMillis(delay), milliseconds) : delay
          }),
        ),
      ),
    }),
  )
}
