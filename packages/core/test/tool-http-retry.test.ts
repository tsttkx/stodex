import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { retryWebRequests } from "../src/tool/http-retry"
import { it } from "./lib/effect"

for (const retryAfter of ["5", "Thu, 01 Jan 1970 00:00:05 GMT"]) {
  it.effect(`honors Retry-After ${retryAfter} and succeeds without repeating permission admission`, () =>
    Effect.gen(function* () {
      const requests: number[] = []
      const http = retryWebRequests(HttpClient.make((request) => Effect.sync(() => {
        requests.push(requests.length)
        return HttpClientResponse.fromWeb(request, new Response("", {
          status: requests.length === 1 ? 429 : 200, headers: { "retry-after": retryAfter },
        }))
      })))
      const fiber = yield* http.execute(HttpClientRequest.get("https://fixture.invalid/")).pipe(Effect.forkChild)
      yield* TestClock.adjust("4 seconds")
      expect(requests).toHaveLength(1)
      yield* TestClock.adjust("1 second")
      expect((yield* Fiber.join(fiber)).status).toBe(200)
      expect(requests).toHaveLength(2)
    }),
  )
}

it.effect("bounds repeated transient failures to three requests", () => Effect.gen(function* () {
  const requests: number[] = []
  const http = retryWebRequests(HttpClient.make((request) => Effect.sync(() => {
    requests.push(requests.length)
    return HttpClientResponse.fromWeb(request, new Response("", { status: 503 }))
  })))
  const fiber = yield* http.get("https://fixture.invalid/").pipe(Effect.flip, Effect.forkChild)
  yield* TestClock.adjust("10 seconds")
  expect((yield* Fiber.join(fiber)).reason._tag).toBe("StatusCodeError")
  expect(requests).toHaveLength(3)
}))

it.effect("cancellation stops a pending retry", () => Effect.gen(function* () {
  const requests: number[] = []
  const http = retryWebRequests(HttpClient.make((request) => Effect.sync(() => {
    requests.push(requests.length)
    return HttpClientResponse.fromWeb(request, new Response("", { status: 429, headers: { "retry-after": "600" } }))
  })))
  const fiber = yield* http.get("https://fixture.invalid/").pipe(Effect.forkChild)
  yield* TestClock.adjust("1 second")
  yield* Fiber.interrupt(fiber)
  yield* TestClock.adjust("1 hour")
  expect(requests).toHaveLength(1)
}))

it.effect("recovers a transient transport failure", () => Effect.gen(function* () {
  const requests: number[] = []
  const http = retryWebRequests(HttpClient.make((request) => Effect.suspend(() => {
    requests.push(requests.length)
    if (requests.length === 1) return Effect.fail(new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request, description: "connection reset" }),
    }))
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 })))
  })))
  const fiber = yield* http.get("https://fixture.invalid/").pipe(Effect.forkChild)
  yield* TestClock.adjust("1 second")
  expect((yield* Fiber.join(fiber)).status).toBe(200)
  expect(requests).toHaveLength(2)
}))

it.effect("the total deadline interrupts Retry-After without sending an early retry", () => Effect.gen(function* () {
  const requests: number[] = []
  const http = retryWebRequests(HttpClient.make((request) => Effect.sync(() => {
    requests.push(requests.length)
    return HttpClientResponse.fromWeb(request, new Response("", { status: 429, headers: { "retry-after": "600" } }))
  })))
  const fiber = yield* http.get("https://fixture.invalid/").pipe(
    Effect.timeoutOrElse({ duration: "25 seconds", orElse: () => Effect.fail(new Error("deadline")) }),
    Effect.flip, Effect.forkChild,
  )
  yield* TestClock.adjust("25 seconds")
  expect((yield* Fiber.join(fiber)).message).toBe("deadline")
  yield* TestClock.adjust("1 hour")
  expect(requests).toHaveLength(1)
}))

for (const status of [401, 403, 404]) {
  it.effect(`does not retry permanent status ${status}`, () => Effect.gen(function* () {
    const requests: number[] = []
    const http = retryWebRequests(HttpClient.make((request) => Effect.sync(() => {
      requests.push(requests.length)
      return HttpClientResponse.fromWeb(request, new Response("", { status }))
    })))
    yield* http.get("https://fixture.invalid/").pipe(Effect.flip)
    expect(requests).toHaveLength(1)
  }))
}
