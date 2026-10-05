import { expect } from "bun:test"
import { Effect, Result } from "effect"
import { HttpClient, HttpClientRequest } from "effect/unstable/http"
import { Integration } from "@opencode-ai/core/integration"
import { PluginV2 } from "@opencode-ai/core/plugin"
import { PluginHost } from "@opencode-ai/core/plugin/host"
import { OpencodePlugin } from "@opencode-ai/core/plugin/provider/opencode"
import { PluginTestLayer } from "./fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(PluginTestLayer)

for (const verification of [
  "https://login.example.com/device?code=ABCD",
  "/device?code=ABCD",
  "file:///tmp/device",
  "javascript:alert(1)",
]) {
  it.live(`Console plugin validates the device address ${verification}`, () =>
    Effect.gen(function* () {
      const requests: string[] = []
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(request) {
              requests.push(`${request.method} ${new URL(request.url).pathname}`)
              return Response.json({
                device_code: "device-code",
                user_code: "ABCD",
                verification_uri_complete: verification,
                expires_in: 600,
                interval: 60,
              })
            },
          }),
        ),
        (server) => Effect.sync(() => server.stop(true)),
      )
      const http = yield* HttpClient.HttpClient
      const plugin = yield* PluginV2.Service
      const host = yield* PluginHost.make(plugin)
      yield* OpencodePlugin.effect(host).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          http.pipe(
            HttpClient.mapRequest((request) =>
              HttpClientRequest.setUrl(request, new URL(new URL(request.url).pathname, server.url)),
            ),
          ),
        ),
      )
      const integrations = yield* Integration.Service
      const result = yield* Effect.result(
        integrations.connection.oauth({
          integrationID: Integration.ID.make("opencode"),
          methodID: Integration.MethodID.make("device"),
          inputs: {},
        }),
      )
      if (verification.startsWith("file:") || verification.startsWith("javascript:")) {
        expect(Result.isFailure(result)).toBe(true)
        return
      }
      expect(Result.isSuccess(result)).toBe(true)
      if (Result.isSuccess(result)) {
        expect(result.success.url).toBe(
          verification.startsWith("/") ? `https://console.opencode.ai${verification}` : verification,
        )
        expect(result.success.instructions).toContain("ABCD")
      }
      expect(requests[0]).toBe("POST /auth/device/code")
    }),
  )
}
