import { afterEach, expect, test } from "bun:test"
import { Server } from "../../src/server/server"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { isTitleRequest } from "../lib/llm-server"

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

test("first model request after configuration invalidation uses new credentials and preserves both sides of history", async () => {
  const hits: { body: unknown; authorization: string | null; receivedAt: number }[] = []
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      hits.push({ body: await request.json(), authorization: request.headers.get("authorization"), receivedAt: performance.now() })
      const chunk = (delta: object, finish_reason: string | null = null) => ({
        id: "chatcmpl-startup-test",
        object: "chat.completion.chunk",
        created: 1,
        model: "startup-model",
        choices: [{ index: 0, delta, finish_reason }],
      })
      return new Response(
        [
          chunk({ role: "assistant", content: "MODEL_REQUEST_OK" }),
          { ...chunk({}, "stop"), usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
        ]
          .map((item) => "data: " + JSON.stringify(item) + "\n\n")
          .join("") + "data: [DONE]\n\n",
        {
          headers: { "content-type": "text/event-stream" },
        },
      )
    },
  })
  try {
    await using directory = await tmpdir({
      config: {
        formatter: false,
        lsp: false,
        autoMemoryEnabled: false,
        model: "startup-test/startup-model",
        provider: {
          "startup-test": {
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: provider.url.origin + "/v1", apiKey: "before-invalidation" },
            models: { "startup-model": { limit: { context: 64000, output: 2048 } } },
          },
        },
      },
    })
    const app = Server.Default().app
    const request = async (route: string, body?: unknown, method = "POST") => {
      const response = await app.request(route, {
        method,
        headers: { "x-stodex-directory": directory.path, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      if (!response.ok) throw new Error(route + ": " + response.status + " " + (await response.text()))
      return response.status === 204 ? undefined : response.json()
    }
    const { data: session } = await request("/api/session", {
      location: { directory: directory.path },
      agent: "general",
      model: { providerID: "startup-test", id: "startup-model" },
    })
    const base = "/api/session/" + session.id
    await request(base + "/prompt", {
      id: "msg_startup_config_first",
      prompt: { text: "QA_FIRST_REQUEST", attachments: [] },
      resume: false,
    })
    await request(base + "/resume", {})
    const first = hits.find((hit) => !isTitleRequest(hit.body) && JSON.stringify(hit.body).includes("QA_FIRST_REQUEST"))
    expect(first?.authorization).toBe("Bearer before-invalidation")
    const invalidating = performance.now()
    await request("/config", { provider: { "startup-test": { options: { apiKey: "after-invalidation" } } } }, "PATCH")
    const updated = await request("/config/providers", undefined, "GET")
    expect(JSON.stringify(updated)).not.toContain("after-invalidation")
    const count = hits.length
    await request(base + "/prompt", {
      id: "msg_startup_config_second",
      prompt: { text: "QA_SECOND_REQUEST", attachments: [] },
      resume: false,
    })
    await request(base + "/resume", {})
    const next = hits
      .slice(count)
      .find((hit) => !isTitleRequest(hit.body) && JSON.stringify(hit.body).includes("QA_SECOND_REQUEST"))
    expect(next?.authorization).toBe("Bearer after-invalidation")
    expect(JSON.stringify(next?.body)).toContain("QA_FIRST_REQUEST")
    expect(JSON.stringify(next?.body)).toContain("MODEL_REQUEST_OK")
    console.log("CONFIG_INVALIDATION_TO_MODEL_REQUEST_MS", Math.round((next?.receivedAt ?? NaN) - invalidating))
  } finally {
    await provider.stop(true)
  }
}, 30_000)
