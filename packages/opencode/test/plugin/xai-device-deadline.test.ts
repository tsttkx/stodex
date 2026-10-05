import { expect, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { pollDeviceCodeToken, XaiAuthPlugin } from "../../src/plugin/xai"

test("device authorization expiry includes time before the callback is invoked", async () => {
  let polls = 0
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      if (new URL(request.url).pathname === "/device")
        return Response.json({
          device_code: "fixture",
          user_code: "code",
          verification_uri: "https://example.invalid/device",
          expires_in: 0.01,
        })
      polls++
      return Response.json({ access_token: "fixture", refresh_token: "refresh", expires_in: 3600 })
    },
  })
  const hooks = await XaiAuthPlugin({} as PluginInput, {
    deviceAuthorizationUrl: new URL("/device", server.url).href,
    tokenUrl: new URL("/token", server.url).href,
  })
  const method = hooks.auth!.methods.find((entry) => entry.type === "oauth" && entry.label.includes("Headless"))!
  if (method.type !== "oauth") throw new Error("Missing device method")
  const attempt = await method.authorize()
  if (attempt.method !== "auto") throw new Error("Unexpected callback mode")
  // Elapse the actual device-code lifetime; this is the behavior under test.
  await Bun.sleep(30)
  expect(await attempt.callback()).toEqual({ type: "failed" })
  expect(polls).toBe(0)
})

for (const phase of ["headers", "body", "error body"] as const) {
  test(`device polling deadline also bounds stalled ${phase}`, async () => {
    const release = Promise.withResolvers<Response>()
    let requests = 0
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        requests++
        if (phase === "headers") return release.promise
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"access_token":'))
            },
          }),
          { status: phase === "error body" ? 400 : 200, headers: { "Content-Type": "application/json" } },
        )
      },
    })
    const poll = pollDeviceCodeToken(
      {
        device_code: "fixture",
        user_code: "code",
        verification_uri: "https://example.invalid/device",
        expires_in: 0.2,
      },
      { tokenUrl: server.url.href },
    ).then(
      () => "success",
      () => "failed",
    )
    try {
      expect(await Promise.race([poll, Bun.sleep(2000).then(() => "still waiting")])).toBe("failed")
      expect(requests).toBe(1)
    } finally {
      release.resolve(Response.json({ access_token: "late", refresh_token: "refresh" }))
      await server.stop(true)
      await poll
    }
  })
}
