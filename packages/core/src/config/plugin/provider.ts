export * as ConfigProviderPlugin from "./provider"

import { define } from "../../plugin/internal"
import { Effect } from "effect"
import { Config } from "../../config"
import { ConfigModelAPI } from "../model-api"
import { Integration } from "../../integration"
import { applyModelPolicy } from "../../model-policy"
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
          integrations.remove(integrationID)
        }
        integrations.remove(Integration.ID.make("opencode"))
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
          if (providerID === ProviderV2.ID.stodex) {
            return Effect.logWarning("Skipping model API because OpenCode Zen has been removed from Stodex", {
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
            // Keep explicitly configured endpoints available after catalog retirement.
            // The explicit disabled override below still takes precedence.
            if (model.status === "deprecated") model.enabled = true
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
            delete model.thinking
            delete model.compat
            model.thinking = applyModelPolicy(
              model,
              catalog.provider.get(item.providerID)!.provider,
              true,
              item.model.thinking && {
                efforts: item.model.thinking.efforts,
                toggle: item.model.variants.some((variant) => variant.id === "none"),
              },
            )
            const variants = new Map(model.variants.map((variant) => [variant.id, variant]))
            model.variants = (item.config.effort ?? [...variants.keys()]).flatMap((id) =>
              variants.has(id)
                ? [
                    {
                      id: ModelV2.VariantID.make(id),
                      headers: { ...variants.get(id)?.headers },
                      body: { ...variants.get(id)?.body },
                    },
                  ]
                : [],
            )
            if (model.thinking)
              model.thinking.efforts = model.thinking.efforts.filter((effort) =>
                model.variants.some((variant) => variant.id === effort),
              )
          })
        }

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
            const models = new Map(Object.entries(item.models ?? {}))
            if (item.api !== undefined) {
              for (const model of catalog.provider.get(providerID)?.models.values() ?? []) {
                if (model.api.type === "native" && !models.has(model.id)) models.set(model.id, {})
              }
            }
            for (const [id, config] of models) {
              catalog.model.update(providerID, id, (model) => {
                const controls =
                  model.thinking && config.thinking === undefined
                    ? {
                        efforts: model.thinking.efforts,
                        toggle: model.variants.some((variant) => variant.id === "none"),
                      }
                    : undefined
                if (config.family !== undefined) model.family = config.family
                if (config.name !== undefined) model.name = config.name
                const inheritedAPIChanged = item.api !== undefined && model.api.type === "native"
                if (config.api !== undefined || inheritedAPIChanged) {
                  if (config.api !== undefined) model.api = { ...model.api, ...config.api }
                  delete model.thinking
                  delete model.compat
                }
                if (config.capabilities !== undefined) {
                  model.capabilities = {
                    tools: config.capabilities.tools ?? model.capabilities.tools,
                    reasoning: config.capabilities.reasoning ?? model.capabilities.reasoning,
                    input: config.capabilities.input ? [...config.capabilities.input] : model.capabilities.input,
                    output: config.capabilities.output ? [...config.capabilities.output] : model.capabilities.output,
                  }
                }
                if (config.compat !== undefined) model.compat = { ...config.compat }
                if (config.thinking !== undefined)
                  model.thinking = structuredClone({ ...config.thinking, efforts: [...config.thinking.efforts] })
                if (config.requestModelId !== undefined) model.requestModelId = config.requestModelId
                if (config.omitMaxOutputTokens !== undefined) model.omitMaxOutputTokens = config.omitMaxOutputTokens
                if (
                  inheritedAPIChanged ||
                  config.compat !== undefined ||
                  config.api !== undefined ||
                  config.capabilities?.reasoning !== undefined ||
                  config.thinking !== undefined ||
                  (!model.thinking && model.capabilities.reasoning)
                ) {
                  applyModelPolicy(model, catalog.provider.get(providerID)!.provider, false, controls)
                }
                if (config.request !== undefined) {
                  Object.assign(model.request.headers, config.request.headers)
                  Object.assign(model.request.body, config.request.body)
                  if (config.request.variant !== undefined) model.request.variant = config.request.variant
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

        for (const item of materialized) {
          catalog.model.update(item.providerID, item.model.id, (model) => {
            model.limit = ConfigModelAPI.limits(item.config, model.limit)
            model.autoCompactTokens = item.config.autoCompactTokens
          })
        }

        // OMP applies explicit overrides after catalog and host policy resolution.
        // Delay variant overlays so a later transport/capability override cannot erase them.
        for (const file of files) {
          for (const [providerID, provider] of Object.entries(file.info.providers ?? {})) {
            for (const [modelID, config] of Object.entries(provider.models ?? {})) {
              if (!config.variants) continue
              catalog.model.update(providerID, modelID, (model) => {
                if (config.variants !== undefined) {
                  for (const variant of config.variants) {
                    if (variant.disabled === true) {
                      model.variants = model.variants.filter((item) => item.id !== variant.id)
                      if (model.request.variant === variant.id) delete model.request.variant
                      continue
                    }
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
              })
            }
          }
        }
        const configuredProviders = new Set(
          files.flatMap((file) => Object.keys(file.info.providers ?? {})).map((id) => ProviderV2.ID.make(id)),
        )
        const available = new Set([...configuredProviders, ...materialized.map((item) => item.providerID)])
        for (const record of catalog.provider.list()) {
          const providerID = ProviderV2.ID.make(record.provider.id)
          if (providerID === ProviderV2.ID.stodex || !available.has(providerID)) {
            catalog.provider.remove(providerID)
            continue
          }
          for (const model of record.models.values()) {
            if (!model.thinking) continue
            catalog.model.update(record.provider.id, model.id, (draft) => {
              if (draft.thinking)
                draft.thinking.efforts = draft.thinking.efforts.filter((effort) =>
                  draft.variants.some((variant) => variant.id === effort),
                )
            })
          }
        }
      }),
    )
  }),
})
