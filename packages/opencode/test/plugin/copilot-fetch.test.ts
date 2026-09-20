import { expect, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { CopilotAuthPlugin } from "@/plugin/github-copilot/copilot"

test.each(["headers", "tuples", "object"])(
  "Copilot preserves %s and replaces credentials case-insensitively",
  async (kind) => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        return Response.json({ headers: Object.fromEntries(request.headers), body: await request.text() })
      },
    })
    try {
      const hooks = await CopilotAuthPlugin({} as PluginInput)
      const options = await hooks.auth!.loader!(
        async () => ({ type: "oauth", access: "unused", refresh: "copilot-token", expires: 0 }),
        {} as Parameters<NonNullable<NonNullable<typeof hooks.auth>["loader"]>>[1],
      )
      const tuples: [string, string][] = [
        ["X-Keep", "preserved"],
        ["AUTHORIZATION", "Bearer old-token"],
        ["X-API-Key", "old-key"],
        ["X-Initiator", "agent"],
      ]
      const headers = kind === "headers" ? new Headers(tuples) : kind === "tuples" ? tuples : Object.fromEntries(tuples)
      const body = JSON.stringify({ messages: [{ role: "user", content: "hello" }] })
      const response = await options.fetch(`${server.url}chat/completions`, { method: "POST", headers, body })
      const result = await response.json()
      expect(result.headers["x-keep"]).toBe("preserved")
      expect(result.headers.authorization).toBe("Bearer copilot-token")
      expect(result.headers["x-api-key"]).toBeUndefined()
      expect(result.headers["x-initiator"]).toBe("agent")
      expect(result.body).toBe(body)
      expect(new Headers(headers).get("authorization")).toBe("Bearer old-token")
    } finally {
      await server.stop(true)
    }
  },
)

test("Copilot detects images and agent continuations in a Request body", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      return Response.json({ headers: Object.fromEntries(request.headers), body: await request.json() })
    },
  })
  try {
    const hooks = await CopilotAuthPlugin({} as PluginInput)
    const options = await hooks.auth!.loader!(
      async () => ({ type: "oauth", access: "unused", refresh: "copilot-token", expires: 0 }),
      {} as Parameters<NonNullable<NonNullable<typeof hooks.auth>["loader"]>>[1],
    )
    const body = {
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] },
        { role: "assistant", content: "describe the image" },
      ],
    }
    const response = await options.fetch(
      new Request(`${server.url}chat/completions`, {
        method: "POST",
        headers: { "x-request-header": "kept" },
        body: JSON.stringify(body),
      }),
    )
    const result = await response.json()
    expect(result.headers["x-request-header"]).toBe("kept")
    expect(result.headers["copilot-vision-request"]).toBe("true")
    expect(result.headers["x-initiator"]).toBe("agent")
    expect(result.body).toEqual(body)
  } finally {
    await server.stop(true)
  }
})
