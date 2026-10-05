import { expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { Effect, Result } from "effect"
import { FetchHttpClient } from "effect/unstable/http"
import { Account } from "../../src/account/account"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(Account.node, [[httpClient, FetchHttpClient.layer]]))

for (const verification of [
  "https://login.example.com/device?code=ABCD",
  "http://localhost/device?code=ABCD",
  "/device?code=ABCD",
]) {
  it.live(`login preserves the verification address ${verification}`, () =>
    Effect.gen(function* () {
      const requested: string[] = []
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(request) {
              requested.push(`${request.method} ${new URL(request.url).pathname}`)
              return Response.json({
                device_code: "device-code",
                user_code: "ABCD",
                verification_uri_complete: verification,
                expires_in: 600,
                interval: 5,
              })
            },
          }),
        ),
        (server) => Effect.sync(() => server.stop(true)),
      )
      const account = yield* Account.Service
      const base = `http://127.0.0.1:${server.port}/tenant`
      const result = yield* account.login(base)
      expect(requested).toEqual(["POST /tenant/auth/device/code"])
      expect(result.url).toBe(verification.startsWith("/") ? `${base}${verification}` : verification)
      expect(result.server).toBe(base)
    }),
  )
}

for (const verification of ["javascript:alert(1)", "file:///tmp/device", "not-a-url", ""]) {
  it.live(`login rejects an invalid browser address ${JSON.stringify(verification)}`, () =>
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: () =>
              Response.json({
                device_code: "device-code",
                user_code: "ABCD",
                verification_uri_complete: verification,
                expires_in: 600,
                interval: 5,
              }),
          }),
        ),
        (server) => Effect.sync(() => server.stop(true)),
      )
      const account = yield* Account.Service
      const result = yield* Effect.result(account.login(server.url.origin))
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(Account.AccountServiceError)
    }),
  )
}
