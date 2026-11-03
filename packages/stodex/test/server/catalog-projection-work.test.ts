import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { ModelDiscovery } from "@stodex-ai/core/model-discovery"
import { ModelsDev } from "@stodex-ai/core/models-dev"
import type { ProviderV2 } from "@stodex-ai/core/provider"
import { Model } from "@stodex-ai/schema/model"
import { AppNodeBuilderV1 } from "../../src/effect/app-node-builder-v1"
import { AppRuntime } from "../../src/effect/app-runtime"
import { InstanceRef } from "../../src/effect/instance-ref"
import { CatalogProjection } from "../../src/provider/catalog-projection"
import { Provider } from "../../src/provider/provider"
import { Server } from "../../src/server/server"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir, withTestInstance } from "../fixture/fixture"

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

async function read<T>(url: URL, directory: string, route: string): Promise<T> {
  const response = await fetch(new URL(route, url), { headers: { "x-stodex-directory": directory } })
  expect(response.status).toBe(200)
  return response.json()
}

test("empty provider configuration projects the available Core catalog in order without reading the legacy baseline", async () => {
  await using directory = await tmpdir()
  // Populate a separate real execution catalog. This exercises the projection
  // boundary without adding any overrides to the empty configuration under test.
  await using source = await tmpdir({
    config: {
      provider: Object.fromEntries(
        ["third", "first", "second"].map((id) => [
          id,
          {
            npm: "@ai-sdk/openai-compatible",
            options: { apiKey: "isolated" },
            models: { older: {}, "newer-latest": { reasoning: true, limit: { context: 32000, output: 4096 } } },
          },
        ]),
      ),
    },
  })
  const server = await Server.listen({ hostname: "127.0.0.1", port: 0, preferDefaultPort: false })
  try {
    const empty = await read<Provider.ConfigProvidersResult>(server.url, directory.path, "/config/providers")
    expect(empty).toEqual({ providers: [], default: {} })
    expect((await read<{ data: ProviderV2.Info[] }>(server.url, directory.path, "/api/provider")).data).toEqual([])
    expect((await read<{ data: Model.Info[] }>(server.url, directory.path, "/api/model")).data).toEqual([])
    const { data: providers } = await read<{ data: ProviderV2.Info[] }>(server.url, source.path, "/api/provider")
    const { data: models } = await read<{ data: Model.Info[] }>(server.url, source.path, "/api/model")
    const available = providers.filter((provider) => models.some((model) => model.providerID === provider.id))
    expect(available.length).toBeGreaterThan(1)
    expect(models.length).toBeGreaterThan(available.length)
    const work = { baselineReads: 0, providerIDReads: 0 }
    const observed = models.map(
      (model) =>
        new Proxy(model, {
          get(target, key, receiver) {
            if (key === "providerID") work.providerIDReads++
            return Reflect.get(target, key, receiver)
          },
        }),
    )
    const checked = await withTestInstance({
      directory: directory.path,
      fn: (instance) =>
        AppRuntime.runPromise(
          Effect.gen(function* () {
            const baseline = yield* ModelsDev.Service
            return yield* CatalogProjection.providers({ providers, models: observed }).pipe(
              Effect.provideService(ModelsDev.Service, {
                ...baseline,
                get: () => {
                  work.baselineReads++
                  return baseline.get()
                },
              }),
            )
          }).pipe(
            Effect.provide(AppNodeBuilderV1.build(ModelDiscovery.node)),
            Effect.provideService(InstanceRef, instance),
          ),
        ),
    })
    expect(checked.providers.map((provider) => provider.id)).toEqual(available.map((provider) => provider.id))
    for (const [index, provider] of available.entries()) {
      const group = models.filter((model) => model.providerID === provider.id)
      const actual = checked.providers[index]
      expect(actual.name).toBe(provider.name)
      expect(actual.env).toEqual([])
      expect(Object.keys(actual.models)).toEqual(group.map((model) => model.id))
      expect(actual.models).toEqual(
        Object.fromEntries(
          group.map((model) => [model.id, JSON.parse(JSON.stringify(CatalogProjection.projectCatalogModel(model)))]),
        ),
      )
      expect(checked.default[provider.id]).toBe(Provider.sort(group)[0].id)
    }
    expect(work.baselineReads).toBe(0)
    // At most one ownership lookup to group the model and one to expose it.
    expect(work.providerIDReads).toBeLessThanOrEqual(models.length * 2)
  } finally {
    await server.stop(true)
  }
}, 30_000)

test("configured HTTP projection retains individual API formats, unmatched IDs, exclusions and catalog aliases", async () => {
  const discovery = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ data: [] }) })
  const key = "STODEX_TEST_CATALOG_CONNECTION"
  const original = process.env[key]
  process.env[key] = "private-integration-key"
  try {
    const url = discovery.url.origin
    await using directory = await tmpdir({
      config: {
        disabled_providers: ["not-enabled"],
        provider: {
          openai: {
            npm: "@ai-sdk/openai",
            env: [key],
            whitelist: ["local-alias"],
            models: { "local-alias": { id: "gpt-4o", temperature: false } },
          },
          "not-enabled": {
            npm: "@ai-sdk/openai-compatible",
            options: { apiKey: "excluded" },
            env: [key],
            models: { hidden: { temperature: true } },
          },
        },
        models: [
          {
            providerName: "Mixed Formats",
            catalogProvider: "missing",
            model: "Unmatched-Chat",
            apiFormat: "openai_chat",
            baseUrl: url + "/chat/v1",
            apiKey: "mixed-chat-private",
            effort: ["low", "high"],
            defaultEffort: "high",
            contextWindow: 96000,
          },
          {
            providerName: "mixed formats",
            catalogProvider: "openai",
            model: "gpt-4o",
            apiFormat: "openai_responses",
            baseUrl: url + "/response/v1",
            apiKey: "mixed-responses-private",
          },
        ],
      },
    })
    const server = await Server.listen({ hostname: "127.0.0.1", port: 0, preferDefaultPort: false })
    try {
      const projected = await read<Provider.ConfigProvidersResult>(server.url, directory.path, "/config/providers")
      const { data: core } = await read<{ data: Model.Info[] }>(server.url, directory.path, "/api/model")
      const mixed = projected.providers.find((provider) => provider.id === "mixed formats")!
      expect(Object.keys(mixed.models)).toEqual(
        core.filter((model) => model.providerID === mixed.id).map((model) => model.id),
      )
      expect(mixed.models["Unmatched-Chat"]).toMatchObject({
        api: { id: "Unmatched-Chat", npm: "@ai-sdk/openai-compatible", url: url + "/chat/v1" },
        limit: { context: 96000 },
        options: { effort: "high" },
      })
      expect(Object.keys(mixed.models["Unmatched-Chat"].variants ?? {})).toEqual(["low", "high"])
      expect(mixed.models["gpt-4o"].api).toMatchObject({
        id: "gpt-4o",
        npm: "@ai-sdk/openai",
        url: url + "/response/v1",
      })
      expect(projected.default[mixed.id]).toBe(Provider.sort(Object.values(mixed.models))[0].id)
      const openai = projected.providers.find((provider) => provider.id === "openai")!
      const alias = core.find((model) => model.providerID === "openai" && model.id === "local-alias")!
      expect(alias.api.id).toBe(Model.ID.make("gpt-4o"))
      expect(openai.models["local-alias"]).toMatchObject({
        api: { id: "gpt-4o" },
        capabilities: { temperature: false },
      })
      // Membership comes from Core. V1 disables the compatibility fields of
      // this otherwise connected execution provider.
      const disabled = projected.providers.find((provider) => provider.id === "not-enabled")
      expect(core.some((model) => model.providerID === "not-enabled" && model.id === "hidden")).toBe(true)
      expect(disabled?.env).toEqual([])
      expect(disabled?.models.hidden.capabilities.temperature).toBe(false)
      expect(JSON.stringify(projected)).not.toContain("mixed-chat-private")
      expect(JSON.stringify(projected)).not.toContain("mixed-responses-private")
    } finally {
      await server.stop(true)
    }
  } finally {
    await discovery.stop(true)
    if (original === undefined) delete process.env[key]
    else process.env[key] = original
  }
}, 30_000)
