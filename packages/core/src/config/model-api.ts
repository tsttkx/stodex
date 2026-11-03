export * as ConfigModelAPI from "./model-api"

import { Schema, SchemaGetter } from "effect"
import { PositiveInt } from "../schema"
import { contextBudget } from "@stodex-ai/schema/context-budget"
import { ModelV2 } from "../model"
import { ProviderV2 } from "../provider"
import type { ModelV2Info } from "@stodex-ai/sdk/v2/types"
import type { ModelDiscovery } from "../model-discovery"

export const ApiFormat = Schema.Literals(["openai_chat", "openai_responses", "anthropic_messages"])
export type ApiFormat = typeof ApiFormat.Type

export const Effort = Schema.Literals(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
const EffortInput = Schema.String.pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transform((value) => value.trim().toLowerCase()),
    encode: SchemaGetter.passthrough(),
  }),
  Schema.decodeTo(Effort),
)

export class Info extends Schema.Class<Info>("Config.ModelAPI")(
  Schema.Struct({
    providerName: Schema.String,
    catalogProvider: Schema.String,
    model: Schema.String,
    apiFormat: ApiFormat,
    baseUrl: Schema.String,
    apiKey: Schema.String,
    effort: Schema.Array(EffortInput).pipe(Schema.optional),
    defaultEffort: EffortInput.pipe(Schema.optional).annotate({
      description:
        "Default effort when no session or agent effort is selected. Must belong to the supported effort list.",
    }),
    contextWindow: PositiveInt.pipe(Schema.optional).annotate({
      description: "Context window size in tokens. Omit to use the model catalog default.",
    }),
    autoCompactTokens: PositiveInt.pipe(Schema.optional).annotate({
      description:
        "Current context token count that triggers automatic compaction. Omit to use the existing compaction strategy.",
    }),
  }).check(
    Schema.makeFilter((input) =>
      input.defaultEffort !== undefined && input.effort !== undefined && !input.effort.includes(input.defaultEffort)
        ? "defaultEffort must be included in effort"
        : undefined,
    ),
  ),
) {}

export function limits(input: Info, defaults: { context: number; input?: number; output: number }) {
  const limit = { ...defaults, context: input.contextWindow ?? defaults.context }
  if (input.autoCompactTokens === undefined) return limit
  const maximum = contextBudget(limit.context, undefined, limit.input).threshold
  if (input.autoCompactTokens > maximum) {
    throw new Error(
      `Model ${providerID(input)}/${input.model}: autoCompactTokens must be at most ${maximum} tokens for contextWindow ${limit.context}, leaving compaction headroom and respecting the input limit`,
    )
  }
  return limit
}

export function name(input: Info) {
  return input.providerName.trim() || "OpenAI Compatible"
}

export function providerID(input: Info) {
  return name(input).toLocaleLowerCase("en-US")
}

export function identity(input: Info) {
  return `${providerID(input)}\u0000${input.model.trim().toLocaleLowerCase("en-US")}`
}

export function deduplicate(input: readonly Info[]) {
  return [
    ...input
      .reduce((result, item) => {
        result.delete(identity(item))
        return result.set(identity(item), item)
      }, new Map<string, Info>())
      .values(),
  ]
}

export function packageName(format: ApiFormat) {
  if (format === "openai_chat") return "@ai-sdk/openai-compatible"
  if (format === "openai_responses") return "@ai-sdk/openai"
  return "@ai-sdk/anthropic"
}

/** Known metadata identities only; never use this value as the request model. */
export function catalogAlias(input: Info) {
  if (input.catalogProvider.trim() !== "deepseek") return
  // DeepSeek documents deepseek-flash as DeepSeek-V4.1-Flash-1017.
  if (/^deepseek-v4\.1-flash(?:-1017)?$/i.test(input.model.trim())) return "deepseek-flash"
}

/** Local operating budgets, not claims about an unlisted provider's limits. */
export function customModel(input: Info): ModelV2.Info {
  const modelID = ModelV2.ID.make(input.model.trim())
  const efforts = (input.effort ?? []).filter((effort) => effort !== "none")
  return {
    ...ModelV2.Info.empty(ProviderV2.ID.make(providerID(input)), modelID),
    api: { id: modelID, type: "aisdk", package: packageName(input.apiFormat), url: input.baseUrl, settings: {} },
    capabilities: { tools: true, reasoning: efforts.length > 0, input: ["text"], output: ["text"] },
    contextInfo: { source: input.contextWindow === undefined ? "fallback" : "config" },
    effortInfo: {
      status: input.effort === undefined ? "unknown" : input.effort.length ? "known" : "disabled",
      source: "config",
    },
    ...(efforts.length > 0
      ? {
          thinking: {
            mode: "effort",
            efforts,
            defaultLevel: input.defaultEffort === "none" ? undefined : (input.defaultEffort ?? efforts[0]),
            effortMap: {},
          } as const,
        }
      : {}),
    request: { headers: {}, body: {}, variant: input.defaultEffort ?? input.effort?.[0] },
    variants: (input.effort ?? []).map((effort): ModelV2.Info["variants"][number] => ({
      id: ModelV2.VariantID.make(effort),
      headers: {},
      body:
        input.apiFormat === "openai_responses"
          ? { reasoning: { effort } }
          : input.apiFormat === "anthropic_messages"
            ? effort === "none"
              ? { thinking: { type: "disabled" } }
              : { output_config: { effort } }
            : { reasoning_effort: effort },
    })),
    limit: limits(input, { context: 65_536, output: Math.min(4_096, input.contextWindow ?? 65_536) }),
  }
}

/** Merge capabilities field by field; discovery never supplies a request identity. */
export function applyMetadata(
  model: ModelV2Info,
  input: Info,
  found: ModelDiscovery.ModelInfo | undefined,
  matched: boolean,
) {
  model.contextInfo = {
    source:
      input.contextWindow !== undefined
        ? "config"
        : found?.context !== undefined
          ? "endpoint"
          : matched
            ? "catalog"
            : "fallback",
  }
  if (found?.name !== undefined) model.name = found.name
  if (found?.context !== undefined) model.limit.context = found.context
  if (found?.output !== undefined) model.limit.output = found.output
  if (found?.inputModalities !== undefined) model.capabilities.input = [...found.inputModalities]
  if (found?.outputModalities !== undefined) model.capabilities.output = [...found.outputModalities]
  if (found?.tools !== undefined) model.capabilities.tools = found.tools
  if (found?.reasoning !== undefined) model.capabilities.reasoning = found.reasoning
  model.limit = limits(input, model.limit)
  model.limit.output = Math.min(model.limit.output, model.limit.context)

  // This documented family shares effort controls, not necessarily budgets or pricing.
  // https://api-docs.deepseek.com/guides/thinking_mode/
  const family =
    input.catalogProvider.trim() === "deepseek" &&
    /^(?:(?:deepseek|deepseek-ai)\/)?deepseek-(?:flash|v4(?:\.1)?-flash(?:-1017|-vision-exp)?|v4-pro(?:-0813)?)$/i.test(
      found?.canonicalID ?? input.model.trim(),
    )
  const levels = input.effort ?? (found?.reasoning === false ? [] : found?.effort?.levels)
  if (levels === undefined && matched) {
    model.effortInfo = {
      status: model.variants.length > 0 ? "known" : model.capabilities.reasoning === false ? "unsupported" : "unknown",
      source: "catalog",
    }
    applyDefaultEffort(model, input)
    return
  }
  if (levels === undefined && !family) {
    model.effortInfo = { status: "unknown", source: "config" }
    applyDefaultEffort(model, input)
    return
  }
  const selected = levels ?? ["low", "high", "max"]
  const toggle =
    input.effort !== undefined
      ? input.effort.includes("none")
      : found?.reasoning === false
        ? false
        : found?.effort !== undefined
          ? found.effort.toggle === true || selected.includes("none")
          : family && levels === undefined
  const efforts = selected.filter(
    (value): value is Exclude<typeof Effort.Type, "none"> => value !== "none" && Schema.is(Effort)(value),
  )
  const source = input.effort !== undefined ? "config" : levels !== undefined ? "endpoint" : "family"
  const previous = new Map(model.variants.map((variant) => [variant.id, variant]))
  const thinking = matched && (input.effort !== undefined || found?.reasoning !== false) ? model.thinking : undefined
  const supported = [...(toggle ? ["none"] : []), ...efforts]
  const defaultEffort =
    input.defaultEffort ?? input.effort?.[0] ?? found?.effort?.default ?? (source === "family" ? "high" : undefined)
  model.effortInfo = {
    status:
      input.effort?.length === 0
        ? "disabled"
        : supported.length > 0
          ? "known"
          : selected.length > 0
            ? "unknown"
            : "unsupported",
    source,
  }
  if (efforts.length > 0) model.capabilities.reasoning = true
  model.thinking = {
    ...thinking,
    mode: thinking?.mode ?? "effort",
    efforts,
    effortMap: {},
    requiresEffort: !toggle,
    ...(efforts.some((effort) => effort === defaultEffort)
      ? { defaultLevel: defaultEffort as (typeof efforts)[number] }
      : {}),
  }
  if (model.thinking.defaultLevel && !efforts.includes(model.thinking.defaultLevel)) delete model.thinking.defaultLevel
  model.variants = (input.effort ?? supported).flatMap((id) => {
    if (!supported.includes(id)) return []
    if (matched && previous.has(id)) return [previous.get(id)!]
    const body: ModelV2Info["request"]["body"] =
      input.apiFormat === "anthropic_messages"
        ? id === "none"
          ? { thinking: { type: "disabled" } }
          : { output_config: { effort: id } }
        : input.apiFormat === "openai_responses"
          ? { reasoning: { effort: id } }
          : family && id === "none"
            ? { thinking: { type: "disabled" } }
            : { reasoning_effort: id }
    return [{ id, headers: {}, body }]
  })
  if (source !== "config" || !matched) {
    delete model.request.body.reasoning
    delete model.request.body.reasoning_effort
    delete model.request.body.output_config
    delete model.request.body.thinking
    delete model.request.body.include
  }
  if (defaultEffort && model.variants.some((variant) => variant.id === defaultEffort))
    model.request.variant = defaultEffort
  if (model.request.variant && !model.variants.some((variant) => variant.id === model.request.variant))
    delete model.request.variant
  applyDefaultEffort(model, input)
}

function applyDefaultEffort(model: ModelV2Info, input: Info) {
  if (input.defaultEffort === undefined) return
  if (model.effortInfo?.status !== "unknown" && !model.variants.some((variant) => variant.id === input.defaultEffort)) {
    throw new Error(
      `Model ${providerID(input)}/${input.model}: defaultEffort ${input.defaultEffort} is not in the supported effort list`,
    )
  }
  // Preserve an explicit default while discovery is pending; execution validates availability.
  model.request.variant = input.defaultEffort
  if (!model.thinking) return
  if (input.defaultEffort === "none") {
    delete model.thinking.defaultLevel
    return
  }
  if (model.thinking.efforts.includes(input.defaultEffort)) model.thinking.defaultLevel = input.defaultEffort
}

export function requestBody(format: ApiFormat) {
  if (format !== "openai_responses") return {}
  return {
    store: false,
    include: ["reasoning.encrypted_content"],
    reasoning: { summary: "auto" },
  }
}

export function variantBody(format: ApiFormat, effort: string) {
  if (format === "anthropic_messages") return { output_config: { effort } }
  if (format === "openai_responses")
    return {
      store: false,
      include: ["reasoning.encrypted_content"],
      reasoning: { effort, summary: "auto" },
    }
  return { reasoning_effort: effort }
}
