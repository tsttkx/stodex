import { afterEach, expect, test } from "bun:test"
import { Server } from "../../src/server/server"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

test("config provider endpoint exposes execution catalog thinking, defaults and context without credentials", async () => {
  await using directory = await tmpdir({
    config: {
      formatter: false,
      lsp: false,
      provider: {
        "omp-test": {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: "https://api.x.ai/v1", apiKey: "test-catalog-only-key" },
          models: {
            "grok-4.6": {
              name: "Catalog Grok",
              reasoning: true,
              tool_call: true,
              limit: { context: 500000, output: 500000 },
              options: { reasoningEffort: "medium" },
            },
          },
        },
      },
    },
  })
  const response = await Server.Default().app.request("/config/providers", {
    headers: { "x-opencode-directory": directory.path },
  })
  const body = await response.json()
  expect(response.status).toBe(200)
  const model = body.providers.find((provider: { id: string }) => provider.id === "omp-test")?.models["grok-4.6"]
  expect(model).toMatchObject({
    name: "Catalog Grok",
    capabilities: { reasoning: true, toolcall: true },
    limit: { context: 500000, output: 500000 },
    thinking: { mode: "effort" },
    options: { reasoning_effort: "medium" },
  })
  expect(model.thinking.efforts).toContain("high")
  expect(model.variants.high).toBeDefined()
  expect(JSON.stringify(body)).not.toContain("test-catalog-only-key")
}, 30000)
