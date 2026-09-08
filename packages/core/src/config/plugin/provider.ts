export * as ConfigProviderPlugin from "./provider"

import { define } from "../../plugin/internal"
import { Effect } from "effect"
import { Config } from "../../config"
import { ConfigModelAPI } from "../model-api"
import { Integration } from "../../integration"
import { ModelV2 } from "../../model"
import { ProviderV2 } from "../../provider"

export const Plugin = define({
  id: "config-provider",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    yield* ctx.integration.transform(
      Effect.fn(function* (integrations) {
        const entries = yield* config.entries()
        const files = entries.filter((entry): entry is Config.Document => entry.type === "document")
        const modelAPIs = ConfigModelAPI.deduplicate(Config.latest(entries, "models") ?? [])
        const configuredIntegrations = new Set(
          files.flatMap((file) =>
            Object.entries(file.info.providers ?? {}).flatMap(([id, provider]) =>
              provider.env === undefined ? [] : [id],
            ),
          ),
        )
        for (const file of files) {
          for (const [id, item] of Object.entries(file.info.providers ?? {})) {
            const integrationID = id
            if (!configuredIntegrations.has(id) && !integrations.get(integrationID)) continue
            integrations.update(integrationID, (integration) => {
              integration.name = item.name ?? integration.name
            })
            if (item.env !== undefined) {
              integrations.method.update({
                integrationID,
                method: { type: "env", names: [...item.env] },
              })
            }
          }
        }
        for (const item of modelAPIs) {
          const integrationID = Integration.ID.make(ConfigModelAPI.providerID(item))
          if (integrationID !== Integration.ID.make("opencode")) integrations.remove(integrationID)
        }
      }),
    )

    yield* ctx.catalog.transform(
      Effect.fn(function* (catalog) {
        const entries = yield* config.entries()
        const files = entries.filter((entry): entry is Config.Document => entry.type === "document")
        const modelAPIs = ConfigModelAPI.deduplicate(Config.latest(entries, "models") ?? [])
        const configuredDefault = Config.latest(entries, "model")
        if (configuredDefault !== undefined) {
          const model = ModelV2.parse(configuredDefault)
          catalog.model.default.set(model.providerID, model.modelID)
        }
        const materialized = yield* Effect.forEach(modelAPIs, (item) => {
          const catalogProvider = item.catalogProvider.trim()
          const modelID = item.model.trim()
          const source = catalog.provider.get(ProviderV2.ID.make(catalogProvider))
          const model = source?.models.get(ModelV2.ID.make(modelID))
          if (!source || !model) {
            return Effect.logWarning("Skipping model API because its exact catalog model was not found", {
              catalogProvider,
              modelID,
            }).pipe(Effect.as(undefined))
          }
          const providerID = ProviderV2.ID.make(ConfigModelAPI.providerID(item))
          if (providerID === ProviderV2.ID.opencode) {
            return Effect.logWarning("Skipping model API because providerName 'opencode' is reserved for OpenCode Zen", {
              catalogProvider,
              modelID,
            }).pipe(Effect.as(undefined))
          }
          return Effect.succeed({
            config: item,
            model: structuredClone(model),
            providerID,
          })
        }).pipe(Effect.map((items) => items.filter((item): item is NonNullable<typeof item> => item !== undefined)))

        for (const file of files) {
          for (const [id, item] of Object.entries(file.info.providers ?? {})) {
            const providerID = id
            catalog.provider.update(providerID, (provider) => {
              if (item.name !== undefined) provider.name = item.name
              if (item.api !== undefined) provider.api = { ...item.api }
              if (item.request !== undefined) {
                Object.assign(provider.request.headers, item.request.headers)
                Object.assign(provider.request.body, item.request.body)
              }
            })
            for (const [id, config] of Object.entries(item.models ?? {})) {
              catalog.model.update(providerID, id, (model) => {
                if (config.family !== undefined) model.family = config.family
                if (config.name !== undefined) model.name = config.name
                if (config.api !== undefined) model.api = { ...model.api, ...config.api }
                if (config.capabilities !== undefined) {
                  model.capabilities = {
                    tools: config.capabilities.tools,
                    input: [...config.capabilities.input],
                    output: [...config.capabilities.output],
                  }
                }
                if (config.request !== undefined) {
                  Object.assign(model.request.headers, config.request.headers)
                  Object.assign(model.request.body, config.request.body)
                  if (config.request.variant !== undefined) model.request.variant = config.request.variant
                }
                if (config.variants !== undefined) {
                  for (const variant of config.variants) {
                    let existing = model.variants.find((item) => item.id === variant.id)
                    if (!existing) {
                      existing = {
                        id: variant.id,
                        headers: {},
                        body: {},
                      }
                      model.variants.push(existing)
                    }
                    Object.assign(existing.headers, variant.headers)
                    Object.assign(existing.body, variant.body)
                  }
                }
                if (config.cost !== undefined) {
                  model.cost = (Array.isArray(config.cost) ? config.cost : [config.cost]).map((cost) => ({
                    tier: cost.tier && { ...cost.tier },
                    input: cost.input,
                    output: cost.output,
                    cache: {
                      read: cost.cache?.read ?? 0,
                      write: cost.cache?.write ?? 0,
                    },
                  }))
                }
                if (config.disabled !== undefined) model.enabled = !config.disabled
                if (config.limit !== undefined) model.limit = { ...model.limit, ...config.limit }
              })
            }
          }
        }

        for (const providerID of new Set(materialized.map((item) => item.providerID))) {
          catalog.provider.remove(providerID)
        }
        for (const item of materialized) {
          catalog.provider.update(item.providerID, (provider) => {
            provider.name = ConfigModelAPI.name(item.config)
            provider.api = { type: "native", settings: {} }
            provider.request.headers = {}
            provider.request.body = {}
            delete provider.integrationID
          })
          catalog.model.update(item.providerID, item.model.id, (model) => {
            Object.assign(model, item.model)
            model.id = item.model.id
            model.providerID = item.providerID
            model.api = {
              id: item.model.api.id,
              type: "aisdk",
              package: ConfigModelAPI.packageName(item.config.apiFormat),
              url: item.config.baseUrl,
              settings: {},
            }
            model.request = {
              headers: { ...item.model.request.headers },
              body: {
                ...item.model.request.body,
                ...ConfigModelAPI.requestBody(item.config.apiFormat),
                apiKey: item.config.apiKey,
              },
              variant: item.model.request.variant,
            }
            const variants = new Map(item.model.variants.map((variant) => [variant.id, variant]))
            model.variants = (item.config.effort ?? [...variants.keys()]).flatMap((id) =>
              variants.has(id)
                ? [
                    {
                      id: ModelV2.VariantID.make(id),
                      headers: {},
                      body: ConfigModelAPI.variantBody(item.config.apiFormat, id),
                    },
                  ]
                : [],
            )
          })
        }

        const configuredProviders = new Set(
          files.flatMap((file) => Object.keys(file.info.providers ?? {})).map((id) => ProviderV2.ID.make(id)),
        )
        const available = new Set([
          ProviderV2.ID.opencode,
          ...configuredProviders,
          ...materialized.map((item) => item.providerID),
        ])
        for (const record of catalog.provider.list()) {
          const providerID = ProviderV2.ID.make(record.provider.id)
          if (!available.has(providerID)) catalog.provider.remove(providerID)
        }
      }),
    )
  }),
})
