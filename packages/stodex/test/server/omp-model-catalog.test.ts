import { afterEach, expect, test } from "bun:test"
import { Server } from "../../src/server/server"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { CatalogProjection } from "../../src/provider/catalog-projection"
import { Provider } from "../../src/provider/provider"
import type { Model } from "@stodex-ai/schema/model"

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
    headers: { "x-stodex-directory": directory.path },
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

test("catalog compatibility fields match the legacy provider without changing V2 identities or effort", async () => {
  await using directory = await tmpdir({
    config: {
      formatter: false,
      lsp: false,
      provider: {
        "compatibility-test": {
          npm: "@ai-sdk/openai-compatible",
          api: "http://127.0.0.1:1/v1",
          env: ["PRIVATE_COMPATIBILITY_API_KEY"],
          blacklist: ["hidden"],
          models: {
            alias: { id: "custom-deepseek-name", temperature: true, limit: { context: 64000, output: 4096 } },
            explicit: {
              interleaved: { field: "reasoning_details" },
              provider: { npm: "@ai-sdk/openai", api: "http://127.0.0.1:1/override" },
            },
            hidden: { temperature: true },
          },
        },
        openai: {
          npm: "@ai-sdk/openai",
          whitelist: ["local-alias"],
          models: { "local-alias": { id: "gpt-4o", temperature: false } },
        },
        "filtered-empty": {
          env: ["FILTERED_SECRET"],
          blacklist: ["hidden"],
          models: { hidden: { temperature: true } },
        },
      },
      models: [
        {
          providerName: "Explicit Custom",
          catalogProvider: "not-in-catalog",
          model: "EXACT-Custom-ID",
          apiFormat: "openai_chat",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "secret-compatibility-marker",
          effort: ["low", "high"],
          defaultEffort: "high",
          contextWindow: 128000,
        },
      ],
    },
  })
  const headers = { "x-stodex-directory": directory.path }
  const app = Server.Default().app
  // Capture the new path before deliberately opening the legacy provider as the comparison oracle.
  const actual: Provider.ConfigProvidersResult = await (await app.request("/config/providers", { headers })).json()
  const legacy: Provider.ListResult = await (await app.request("/provider", { headers })).json()
  const catalog: { data: Model.Info[] } = await (await app.request("/api/model", { headers })).json()
  for (const provider of actual.providers) {
    const previous = legacy.all.find((item) => item.id === provider.id)
    expect(provider.env).toEqual(previous?.env ?? [])
    expect(provider.source).toBe(previous?.source ?? "config")
    for (const model of catalog.data.filter((item) => item.providerID === provider.id)) {
      expect(provider.models[model.id]).toEqual(
        JSON.parse(JSON.stringify(CatalogProjection.projectCatalogModel(model, previous?.models[model.id]))),
      )
    }
  }
  const custom = actual.providers.find((item) => item.id === "explicit custom")!.models["EXACT-Custom-ID"]
  expect(custom.api.id).toBe("EXACT-Custom-ID")
  expect(custom.options.effort).toBe("high")
  expect(Object.keys(custom.variants ?? {})).toEqual(["low", "high"])
  expect(JSON.stringify(actual)).not.toContain("secret-compatibility-marker")
}, 30000)
