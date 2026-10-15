import { buildModel } from "@stodex-ai/omp/catalog/build"
import { catalogApi } from "@stodex-ai/omp/runtime"
import { ANTHROPIC_THINKING } from "@stodex-ai/omp/thinking-budgets"
import type { ThinkingConfig, CompatConfigOf } from "@stodex-ai/omp/catalog/types"
import type { ModelV2Info, ProviderV2Info } from "@stodex-ai/sdk/v2/types"
import { ModelV2 } from "./model"
import { ProviderV2 } from "./provider"

/** Catalogue boundary for OMP buildModel; call before applying explicit user overrides. */
export function applyModelPolicy(model: ModelV2Info, provider: ProviderV2Info, catalogDefaults = true) {
  const api = model.api.type === "aisdk" ? model.api : provider.api
  const protocol = catalogApi(api.type === "aisdk" ? api.package : undefined)
  const built = buildModel({
    id: model.api.id,
    provider: model.providerID,
    name: model.name,
    api: protocol,
    compat: model.compat as CompatConfigOf<typeof protocol> | undefined,
    baseUrl: model.api.url ?? provider.api.url ?? "",
    reasoning:
      model.capabilities.reasoning ??
      model.variants.some((variant) => ["minimal", "low", "medium", "high", "xhigh", "max"].includes(variant.id)),
    thinking: model.thinking as ThinkingConfig | undefined,
    input: model.capabilities.input.includes("image") ? ["text", "image"] : ["text"],
    contextWindow: model.limit.context > 0 ? model.limit.context : null,
    maxTokens: model.limit.output > 0 ? model.limit.output : null,
    cost: {
      input: model.cost[0]?.input ?? 0,
      output: model.cost[0]?.output ?? 0,
      cacheRead: model.cost[0]?.cache.read ?? 0,
      cacheWrite: model.cost[0]?.cache.write ?? 0,
    },
  })
  if (catalogDefaults) model.name = built.name
  // OMP includes absent optional keys as undefined; the HTTP JSON codec rejects
  // those values instead of silently dropping them like JSON.stringify does.
  model.compat = built.compat && JSON.parse(JSON.stringify(built.compat))
  model.thinking = built.thinking && structuredClone({ ...built.thinking, efforts: [...built.thinking.efforts] })
  if (catalogDefaults) {
    model.limit.context = built.contextWindow ?? 0
    model.limit.output = built.maxTokens ?? 0
  }
  if (catalogDefaults && model.cost[0]) {
    model.cost[0].input = built.cost.input
    model.cost[0].output = built.cost.output
    model.cost[0].cache = { read: built.cost.cacheRead, write: built.cost.cacheWrite }
  }
  model.variants = (built.thinking?.efforts ?? []).map((effort) => ({
    id: ModelV2.VariantID.make(effort),
    headers: {},
    body:
      built.api === "anthropic-messages"
        ? {
            thinking:
              built.thinking?.mode === "anthropic-adaptive"
                ? { type: "adaptive" }
                : {
                    type: "enabled",
                    budget_tokens: built.thinking?.effortBudgets?.[effort] ?? ANTHROPIC_THINKING[effort],
                  },
            ...(built.thinking?.mode === "anthropic-adaptive" || built.thinking?.mode === "anthropic-budget-effort"
              ? { output_config: { effort } }
              : {}),
          }
        : built.api === "openai-responses"
          ? { reasoning: { effort } }
          : { reasoning_effort: effort },
  }))
  if (model.variants.length > 0 && (!built.thinking?.requiresEffort || built.thinking.suppressWhenOff)) {
    model.variants.unshift({
      id: ModelV2.VariantID.make("none"),
      headers: {},
      body:
        built.api === "anthropic-messages"
          ? { thinking: { type: "disabled" } }
          : built.api === "openai-responses"
            ? { reasoning: { effort: "none" } }
            : { reasoning_effort: "none" },
    })
  }
  return model.thinking
}
