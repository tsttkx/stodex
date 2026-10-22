import { define } from "./internal"
import { ModelV2 } from "../model"
import type { ModelV2Info } from "@stodex-ai/sdk/v2/types"
import { applyModelPolicy } from "../model-policy"
import { Effect, Stream } from "effect"
import { EventV2 } from "../event"
import { ModelsDev } from "../models-dev"
import { ProviderV2 } from "../provider"
import { Catalog } from "../catalog"

function released(date: string) {
  const time = Date.parse(date)
  return Number.isFinite(time) ? time : 0
}

function cost(input: ModelsDev.Model["cost"]): ModelV2Info["cost"] {
  const base = {
    input: input?.input ?? 0,
    output: input?.output ?? 0,
    cache: {
      read: input?.cache_read ?? 0,
      write: input?.cache_write ?? 0,
    },
  }
  return [
    base,
    ...(input?.tiers?.map((item) => ({
      tier: item.tier,
      input: item.input,
      output: item.output,
      cache: {
        read: item.cache_read ?? 0,
        write: item.cache_write ?? 0,
      },
    })) ?? []),
    ...(input?.context_over_200k
      ? [
          {
            tier: {
              type: "context" as const,
              size: 200_000,
            },
            input: input.context_over_200k.input,
            output: input.context_over_200k.output,
            cache: {
              read: input.context_over_200k.cache_read ?? 0,
              write: input.context_over_200k.cache_write ?? 0,
            },
          },
        ]
      : []),
  ]
}

function mergeCost(base: ModelV2Info["cost"], override: ModelsDev.Model["cost"] | undefined) {
  if (!override) return base
  const next = cost(override)
  const [baseDefault, ...baseTiers] = base
  const [nextDefault, ...nextTiers] = next
  const tierKey = (item: ModelV2Info["cost"][number]) => `${item.tier?.type ?? "base"}:${item.tier?.size ?? 0}`
  const merge = (left: ModelV2Info["cost"][number], right: ModelV2Info["cost"][number]) => ({
    ...left,
    ...right,
    tier: right.tier ?? left.tier,
    cache: { ...left.cache, ...right.cache },
  })
  const tiers = new Map(baseTiers.map((item) => [tierKey(item), item]))
  for (const item of nextTiers) {
    const current = tiers.get(tierKey(item))
    tiers.set(tierKey(item), current ? merge(current, item) : item)
  }
  return [merge(baseDefault ?? { input: 0, output: 0, cache: { read: 0, write: 0 } }, nextDefault), ...tiers.values()]
}

function modeName(model: ModelsDev.Model, mode: string) {
  return `${model.name} ${mode.charAt(0).toUpperCase()}${mode.slice(1)}`
}

function applyModel(
  draft: ModelV2Info,
  model: ModelsDev.Model,
  input: {
    readonly name?: string
    readonly cost?: ModelV2Info["cost"]
    readonly request?: NonNullable<NonNullable<ModelsDev.Model["experimental"]>["modes"]>[string]["provider"]
    readonly package?: string
  } = {},
) {
  draft.name = input.name ?? model.name
  draft.family = model.family === undefined ? undefined : ModelV2.Family.make(model.family)
  draft.api = model.provider?.npm
    ? {
        id: ModelV2.ID.make(model.id),
        type: "aisdk",
        package: model.provider.npm,
        url: model.provider.api,
      }
    : {
        id: ModelV2.ID.make(model.id),
        type: "native",
        url: model.provider?.api,
        settings: {},
      }
  draft.capabilities = {
    tools: model.tool_call,
    reasoning: model.reasoning,
    input: [...(model.modalities?.input ?? [])],
    output: [...(model.modalities?.output ?? [])],
  }
  draft.variants =
    model.reasoning_options
      ?.filter((item): item is Extract<typeof item, { type: "effort" }> => item.type === "effort")
      .flatMap((item) => item.values)
      .filter((id): id is string => id !== null)
      .map((id) => ({
        id: ModelV2.VariantID.make(id),
        headers: {},
        body:
          (model.provider?.npm ?? input.package) === "@ai-sdk/anthropic"
            ? { output_config: { effort: id } }
            : { reasoning_effort: id },
      })) ?? []
  draft.time.released = released(model.release_date)
  draft.cost = input.cost ?? cost(model.cost)
  draft.status = model.status ?? "active"
  draft.enabled = model.status !== "deprecated"
  draft.limit = {
    context: model.limit.context,
    input: model.limit.input,
    output: model.limit.output,
  }
  Object.assign(draft.request.headers, input.request?.headers ?? {})
  Object.assign(draft.request.body, input.request?.body ?? {})
}

export const ModelsDevPlugin = define({
  id: "models-dev",
  effect: Effect.fn(function* (ctx) {
    const modelsDev = yield* ModelsDev.Service
    const events = yield* EventV2.Service
    const service = yield* Catalog.Service
    yield* ctx.integration.transform(
      Effect.fn(function* (integrations) {
        const data = yield* modelsDev.get()
        for (const item of Object.values(data)) {
          if (item.id === "opencode" || item.env.length === 0) continue
          const integrationID = item.id
          integrations.update(integrationID, (integration) => (integration.name = item.name))
          integrations.method.update({
            integrationID,
            method: { type: "key" },
          })
          integrations.method.update({
            integrationID,
            method: { type: "env", names: [...item.env] },
          })
        }
      }),
    )
    yield* service.transform(
      Effect.fn(function* (catalog) {
        const data = yield* modelsDev.get()
        for (const item of Object.values(data)) {
          if (item.id === "opencode") continue
          const providerID = ProviderV2.ID.make(item.id)
          catalog.provider.update(providerID, (provider) => {
            provider.name = item.name
            provider.api = item.npm
              ? {
                  type: "aisdk",
                  package: item.npm,
                  url: item.api,
                }
              : {
                  type: "native",
                  url: item.api,
                  settings: {},
                }
          })

          // OMP's bundled registry materializes a provider on first lookup. Keep
          // its baseline API here so later provider overrides cannot affect it.
          const provider = structuredClone(catalog.provider.get(providerID)!.provider)
          catalog.model.defer(providerID, (models) => {
            for (const model of Object.values(item.models)) {
              const baseCost = cost(model.cost)
              const id = ModelV2.ID.make(model.id)
              const draft = models.get(id) ?? (ModelV2.Info.empty(providerID, id) as ModelV2.MutableInfo)
              applyModel(draft, model, { cost: baseCost, package: item.npm })
              applyModelPolicy(draft, provider, true, effortControls(model))
              models.set(id, draft)
              for (const [mode, options] of Object.entries(model.experimental?.modes ?? {})) {
                const id = ModelV2.ID.make(`${model.id}-${mode}`)
                const draft = models.get(id) ?? (ModelV2.Info.empty(providerID, id) as ModelV2.MutableInfo)
                applyModel(draft, model, {
                  name: modeName(model, mode),
                  cost: mergeCost(baseCost, options.cost),
                  request: options.provider,
                  package: item.npm,
                })
                applyModelPolicy(draft, provider, true, effortControls(model))
                models.set(id, draft)
              }
            }
          })
        }
      }),
    )
    yield* events.subscribe(ModelsDev.Event.Refreshed).pipe(
      Stream.runForEach(() => ctx.integration.reload().pipe(Effect.andThen(ctx.catalog.reload()))),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
})

function effortControls(model: ModelsDev.Model) {
  const options = model.reasoning_options?.filter((item) => item.type === "effort")
  if (!options?.length) return undefined
  const efforts = options.flatMap((item) => item.values).filter((value): value is string => value !== null)
  return {
    efforts,
    toggle: efforts.includes("none") || model.reasoning_options!.some((item) => item.type === "toggle"),
  }
}
