import { Model } from "@stodex-ai/schema/model"
import { Provider } from "./provider"
import { Config } from "@/config/config"
import { ConfigModelAPI } from "@stodex-ai/core/config/model-api"
import { ModelsDev } from "@stodex-ai/core/models-dev"
import { ModelDiscovery } from "@stodex-ai/core/model-discovery"
import type { ProviderV2 } from "@stodex-ai/core/provider"
import { Effect } from "effect"
import { RuntimeFlags } from "@/effect/runtime-flags"

type Compatibility = {
  api: Pick<Provider.Model["api"], "npm" | "url">
  capabilities: Pick<Provider.Model["capabilities"], "temperature" | "interleaved">
}

/** The execution catalog owns model resolution. Read only the extra V1 display fields here. */
export const providers = Effect.fn("CatalogProjection.providers")(function* (catalog: {
  providers: readonly ProviderV2.Info[]
  models: readonly Model.Info[]
}) {
  const config = yield* Config.Service
  const modelsDev = yield* ModelsDev.Service
  const discovery = yield* ModelDiscovery.Service
  const flags = yield* RuntimeFlags.Service
  const cfg = yield* config.get()
  const inputs = ConfigModelAPI.deduplicate(cfg.models ?? [])
  const baseline: ModelsDev.Catalog = inputs.length || catalog.providers.some((provider) => cfg.provider?.[provider.id])
    ? yield* modelsDev.get()
    : {}
  const apis = yield* Effect.forEach(inputs, (input) =>
    discovery.lookup(input).pipe(Effect.map((found) => ({ input, found }))),
  )
  const byProvider = Map.groupBy(catalog.models, (model) => model.providerID)
  const overrides = Map.groupBy(apis, (item) => ConfigModelAPI.providerID(item.input))
  const result = Object.fromEntries(
    catalog.providers.map((provider) => {
      const explicit = overrides.get(provider.id) ?? []
      const configured = explicit.length ? undefined : cfg.provider?.[provider.id]
      const allowed =
        !cfg.disabled_providers?.includes(provider.id) &&
        (!cfg.enabled_providers || cfg.enabled_providers.includes(provider.id))
      // Unconfigured providers already have their public model fields in the
      // execution catalog. Only legacy overrides need its baseline aliases.
      const source = configured && Object.hasOwn(baseline, provider.id) ? baseline[provider.id] : undefined
      const rules = cfg.provider?.[provider.id]
      const included = (id: string, status: string | undefined) =>
        allowed &&
        (status !== "deprecated" || explicit.some((item) => item.input.model.trim() === id)) &&
        (status !== "alpha" || flags.enableExperimentalModels) &&
        !rules?.blacklist?.includes(id) &&
        (!rules?.whitelist || rules.whitelist.includes(id))
      const existing = Object.fromEntries(
        Object.entries(source?.models ?? {}).flatMap(([id, model]) => [
          [id, model] as const,
          ...Object.keys(model.experimental?.modes ?? {})
            .filter(Boolean)
            .map((mode) => [`${model.id}-${mode}`, model] as const),
        ]),
      )
      const connected =
        explicit.length > 0 ||
        (configured &&
          [...new Set([...Object.keys(existing), ...Object.keys(configured.models ?? {})])].some((id) =>
            included(id, configured.models?.[id]?.status ?? existing[configured.models?.[id]?.id ?? id]?.status),
          ))
      return [
        provider.id,
        {
          id: provider.id,
          name: provider.name,
          source: "config" as const,
          env: !connected || explicit.length ? [] : [...(configured?.env ?? (configured ? (source?.env ?? []) : []))],
          options: {},
          models: Object.fromEntries(
            (byProvider.get(provider.id) ?? [])
              .map((model) => {
                const api = explicit.find((item) => item.input.model.trim() === model.id)
                if (!api && !configured) return [model.id, projectCatalogModel(model)]
                const definition = configured?.models?.[model.id]
                const base = api
                  ? Object.hasOwn(baseline, api.input.catalogProvider.trim())
                    ? baseline[api.input.catalogProvider.trim()]
                    : undefined
                  : source
                const id = definition?.id ?? model.id
                const previous = api
                  ? [api.found?.canonicalID, model.id, ConfigModelAPI.catalogAlias(api.input)].flatMap((key) =>
                      key && base && Object.hasOwn(base.models, key) ? [base.models[key]] : [],
                    )[0]
                  : Object.hasOwn(existing, id)
                    ? existing[id]
                    : undefined
                const npm = api
                  ? ConfigModelAPI.packageName(api.input.apiFormat)
                  : (definition?.provider?.npm ??
                    configured?.npm ??
                    previous?.provider?.npm ??
                    base?.npm ??
                    "@ai-sdk/openai-compatible")
                const status = (api ? undefined : definition?.status) ?? previous?.status
                const compatibility: Compatibility | undefined =
                  included(model.id, status) && (api || configured)
                    ? {
                        api: {
                          npm,
                          url:
                            api?.input.baseUrl ??
                            definition?.provider?.api ??
                            configured?.api ??
                            previous?.provider?.api ??
                            base?.api ??
                            "",
                        },
                        capabilities: {
                          temperature: (api ? undefined : definition?.temperature) ?? previous?.temperature ?? false,
                          interleaved:
                            (api ? undefined : definition?.interleaved) ??
                            previous?.interleaved ??
                            (!api && !previous && npm === "@ai-sdk/openai-compatible" && id.includes("deepseek")
                              ? { field: "reasoning_content" as const }
                              : false),
                        },
                      }
                    : undefined
                return [model.id, projectCatalogModel(model, compatibility)]
              }),
          ),
        },
      ]
    }),
  )
  const available = Object.fromEntries(
    Object.entries(result).filter(([, provider]) => Object.keys(provider.models).length),
  )
  return {
    providers: Object.values(available).map(Provider.toPublicInfo),
    default: Provider.defaultModelIDs(available),
  }
})

/** Adapt the execution catalog to the existing TUI provider contract. */
export function projectCatalogModel(model: Model.Info, previous?: Compatibility): Provider.Model {
  return {
    id: model.id,
    providerID: model.providerID,
    name: model.name,
    family: model.family,
    api: {
      id: model.api.id,
      npm: model.api.type === "aisdk" ? model.api.package : (previous?.api.npm ?? "@ai-sdk/openai-compatible"),
      url: model.api.url ?? previous?.api.url ?? "",
    },
    capabilities: {
      temperature: previous?.capabilities.temperature ?? false,
      reasoning: model.capabilities.reasoning ?? model.thinking !== undefined,
      attachment: model.capabilities.input.some((item) => item !== "text"),
      toolcall: model.capabilities.tools,
      interleaved: previous?.capabilities.interleaved ?? false,
      input: {
        text: model.capabilities.input.includes("text"),
        image: model.capabilities.input.includes("image"),
        audio: model.capabilities.input.includes("audio"),
        video: model.capabilities.input.includes("video"),
        pdf: model.capabilities.input.includes("pdf"),
      },
      output: {
        text: model.capabilities.output.includes("text"),
        image: model.capabilities.output.includes("image"),
        audio: model.capabilities.output.includes("audio"),
        video: model.capabilities.output.includes("video"),
        pdf: model.capabilities.output.includes("pdf"),
      },
    },
    thinking: model.thinking && structuredClone({ ...model.thinking, efforts: [...model.thinking.efforts] }),
    effortInfo: model.effortInfo,
    contextInfo: model.contextInfo,
    requestModelId: model.requestModelId,
    omitMaxOutputTokens: model.omitMaxOutputTokens,
    autoCompactTokens: model.autoCompactTokens,
    limit: { ...model.limit },
    cost: {
      input: model.cost[0]?.input ?? 0,
      output: model.cost[0]?.output ?? 0,
      cache: { ...model.cost[0]?.cache, read: model.cost[0]?.cache.read ?? 0, write: model.cost[0]?.cache.write ?? 0 },
    },
    status: model.status,
    options: {
      ...Object.fromEntries(Object.entries(model.request.body).filter(([key]) => key !== "apiKey")),
      ...(model.request.variant && model.variants.some((variant) => variant.id === model.request.variant)
        ? { effort: model.request.variant }
        : {}),
    },
    headers: {},
    release_date: model.time.released > 0 ? new Date(model.time.released).toISOString().slice(0, 10) : "",
    variants: Object.fromEntries(model.variants.map((variant) => [variant.id, { ...variant.body }])),
  }
}

export * as CatalogProjection from "./catalog-projection"
