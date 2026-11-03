export * as SessionRunnerModel from "./model"

import { makeLocationNode } from "../../effect/app-node"
import { resolveEffort, requireEffort, modelSwitchEffort } from "@stodex-ai/omp/runtime"
import { ANTHROPIC_THINKING } from "@stodex-ai/omp/thinking-budgets"
import { HttpOptions, mergeJsonRecords, type Model } from "@stodex-ai/llm"
import { Auth, type AnyRoute } from "@stodex-ai/llm/route"
import { Context, Effect, Layer, Schema } from "effect"
import { produce } from "immer"
import { AgentV2 } from "../../agent"
import { Catalog } from "../../catalog"
import { Credential } from "../../credential"
import { Integration } from "../../integration"
import { ModelV2 } from "../../model"
import { ProviderV2 } from "../../provider"
import { BaseInstructions } from "../base-instructions"
import { SessionSchema } from "../schema"

export class ModelNotSelectedError extends Schema.TaggedErrorClass<ModelNotSelectedError>()(
  "SessionRunnerModel.ModelNotSelectedError",
  {
    sessionID: SessionSchema.ID,
  },
) {
  override get message() {
    return `No model is available for session ${this.sessionID}`
  }
}

export class ModelUnavailableError extends Schema.TaggedErrorClass<ModelUnavailableError>()(
  "SessionRunnerModel.ModelUnavailableError",
  {
    providerID: ProviderV2.ID,
    modelID: ModelV2.ID,
  },
) {
  override get message() {
    return `Model unavailable: ${this.providerID}/${this.modelID}`
  }
}

export class VariantUnavailableError extends Schema.TaggedErrorClass<VariantUnavailableError>()(
  "SessionRunnerModel.VariantUnavailableError",
  {
    providerID: ProviderV2.ID,
    modelID: ModelV2.ID,
    variant: ModelV2.VariantID,
  },
) {
  override get message() {
    return `Variant unavailable for ${this.providerID}/${this.modelID}: ${this.variant}. Select a supported effort; no lower effort was substituted.`
  }
}

export class UnsupportedApiError extends Schema.TaggedErrorClass<UnsupportedApiError>()(
  "SessionRunnerModel.UnsupportedApiError",
  {
    providerID: ProviderV2.ID,
    modelID: ModelV2.ID,
    api: Schema.String,
  },
) {
  override get message() {
    return `Unsupported API for ${this.providerID}/${this.modelID}: ${this.api}`
  }
}

export class InvalidFallbackModelError extends Schema.TaggedErrorClass<InvalidFallbackModelError>()(
  "SessionRunnerModel.InvalidFallbackModelError",
  {
    providerID: ProviderV2.ID,
    modelID: ModelV2.ID,
  },
) {
  override get message() {
    return `Fallback model cannot be the current model: ${this.providerID}/${this.modelID}`
  }
}

export type Error =
  | ModelNotSelectedError
  | ModelUnavailableError
  | VariantUnavailableError
  | UnsupportedApiError
  | InvalidFallbackModelError
  | Integration.AuthorizationError

export interface Interface {
  readonly resolve: (session: SessionSchema.Info, agent?: AgentV2.Selection) => Effect.Effect<Model, Error>
  readonly resolveHook: (session: SessionSchema.Info, configured?: string) => Effect.Effect<Model, Error>
  readonly baseInstructions: (model: Model) => ReadonlyArray<string>
  readonly cost: (model: Model, tokens: UsageTokens) => Effect.Effect<number | undefined>
}

export type UsageTokens = {
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cache: { readonly read: number; readonly write: number }
}

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/SessionRunnerModel") {}

/** Test or embedding seam for supplying a model resolver directly. */
export const layerWith = (
  resolve: Interface["resolve"],
  resolveHook: Interface["resolveHook"] = (session) => resolve(session),
  baseInstructions: Interface["baseInstructions"] = (model) => BaseInstructions.select(model.id),
  cost: Interface["cost"] = () => Effect.succeed(undefined),
) => Layer.succeed(Service, Service.of({ resolve, resolveHook, baseInstructions, cost }))

export function usageCost(model: ModelV2.Info, tokens: UsageTokens) {
  const contextTokens = tokens.input + tokens.cache.read + tokens.cache.write
  const pricing =
    model.cost
      .filter((item) => item.tier?.type === "context" && contextTokens > item.tier.size)
      .sort((a, b) => (b.tier?.size ?? 0) - (a.tier?.size ?? 0))[0] ?? model.cost.find((item) => !item.tier)
  if (!pricing) return undefined
  return (
    (tokens.input * pricing.input +
      (tokens.output + tokens.reasoning) * pricing.output +
      tokens.cache.read * pricing.cache.read +
      tokens.cache.write * pricing.cache.write) /
    1_000_000
  )
}

const apiKey = (model: ModelV2.Info, credential?: Credential.Value) => {
  if (credential?.type === "key") return Auth.value(credential.key)
  if (credential?.type === "oauth") return Auth.value(credential.access)
  const value = model.request.body.apiKey ?? model.api.settings?.apiKey
  if (typeof value === "string") return Auth.value(value)
}

const withDefaults = (model: ModelV2.Info, route: AnyRoute) => {
  const body = model.request.body
  const normalized = model.capabilities.reasoning !== undefined || model.thinking !== undefined
  const httpBody = Object.fromEntries(
    Object.entries(body).flatMap(([key, value]) => {
      if (key === "apiKey") return []
      if (!normalized) return [[key, value]]
      if (key === "thinking" || key === "reasoning_effort") return []
      if ((key === "reasoning" || key === "output_config") && typeof value === "object" && value !== null) {
        const rest = Object.fromEntries(Object.entries(value).filter(([name]) => name !== "effort"))
        return Object.keys(rest).length > 0 ? [[key, rest]] : []
      }
      return [[key, value]]
    }),
  )
  return route.with({
    provider: model.providerID,
    endpoint: model.api.url === undefined ? undefined : { baseURL: model.api.url },
    headers: model.request.headers,
    http: Schema.decodeUnknownSync(HttpOptions)({ body: httpBody, concurrency: model.api.settings?.concurrency }),
    limits: {
      context: model.limit.context > 0 ? model.limit.context : undefined,
      input: model.limit.input,
      output: model.limit.output > 0 ? model.limit.output : undefined,
      autoCompactTokens: model.autoCompactTokens,
    },
  })
}

const withVariant = (
  model: ModelV2.Info,
  variantID: ModelV2.VariantID | undefined,
): Effect.Effect<ModelV2.Info, VariantUnavailableError> => {
  const body = model.request.body
  const hasEffort =
    [body.reasoning, body.output_config].some(
      (value) => typeof value === "object" && value !== null && "effort" in value,
    ) ||
    body.reasoning_effort !== undefined ||
    body.thinking !== undefined
  // OMP's defaultThinkingLevel is high; preserve an explicit model/provider default.
  const fallback = hasEffort
    ? undefined
    : model.thinking
      ? modelSwitchEffort({ reasoning: model.capabilities.reasoning, thinking: model.thinking })
      : (model.variants.find((item) => item.id === "high")?.id ??
        model.variants.find((item) => ["none", "minimal", "low", "medium", "xhigh", "max"].includes(item.id))?.id)
  const requested = variantID === "default" || variantID === undefined ? (model.request.variant ?? fallback) : variantID
  const id =
    requested && model.thinking && !model.variants.some((variant) => variant.id === requested)
      ? (resolveEffort({ reasoning: model.capabilities.reasoning, thinking: model.thinking }, requested) ?? requested)
      : requested
  const variant = model.variants.find((item) => item.id === id)
  if (!variant && id !== undefined)
    return Effect.fail(
      new VariantUnavailableError({
        providerID: model.providerID,
        modelID: model.id,
        variant: ModelV2.VariantID.make(id),
      }),
    )
  const configuredEffort = [body.reasoning, body.output_config]
    .flatMap((value) => (typeof value === "object" && value !== null && "effort" in value ? [value.effort] : []))
    .concat(body.reasoning_effort === undefined ? [] : [body.reasoning_effort])
    .find((value): value is string => typeof value === "string")
  if (
    !variant &&
    model.thinking &&
    configuredEffort !== undefined &&
    resolveEffort({ reasoning: model.capabilities.reasoning, thinking: model.thinking }, configuredEffort) === undefined
  )
    return Effect.fail(
      new VariantUnavailableError({
        providerID: model.providerID,
        modelID: model.id,
        variant: ModelV2.VariantID.make(configuredEffort),
      }),
    )
  return Effect.succeed(
    variant
      ? produce(model, (draft) => {
          Object.assign(draft.request.headers, variant.headers)
          if (model.thinking && ["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(variant.id)) {
            delete draft.request.body.reasoning_effort
            delete draft.request.body.thinking
            for (const key of ["reasoning", "output_config"]) {
              const value = draft.request.body[key]
              if (value && typeof value === "object" && "effort" in value) delete value.effort
            }
          }
          Object.assign(draft.request.body, mergeJsonRecords(draft.request.body, variant.body))
        })
      : model,
  )
}

const apiName = (model: ModelV2.Info) =>
  model.api.type === "aisdk" ? `${model.api.type}:${model.api.package}` : model.api.type

const openAIProviderOptions = (model: ModelV2.Info) => {
  const body = model.request.body
  const reasoning =
    typeof body.reasoning === "object" && body.reasoning !== null && !Array.isArray(body.reasoning)
      ? (body.reasoning as Record<string, unknown>)
      : undefined
  const effort =
    typeof (reasoning?.effort ?? body.reasoning_effort) === "string"
      ? (reasoning?.effort ?? body.reasoning_effort)
      : undefined
  const options = {
    store: typeof body.store === "boolean" ? body.store : undefined,
    include: Array.isArray(body.include) ? body.include : undefined,
    reasoningEffort: effort,
    reasoningSummary: reasoning?.summary === "auto" ? ("auto" as const) : undefined,
  }
  if (Object.values(options).every((value) => value === undefined)) return undefined
  return { openai: options }
}

const anthropicProviderOptions = (
  model: ModelV2.Info,
  protocol: Pick<
    typeof import("@stodex-ai/llm/protocols/anthropic-messages"),
    "modelSupportsThinking" | "modelSupportsAdaptiveThinking"
  >,
) => {
  const configured = model.request.body.thinking
  const thinking =
    typeof configured === "object" && configured !== null && !Array.isArray(configured)
      ? (configured as Record<string, unknown>)
      : undefined
  const configuredBudget =
    typeof thinking?.budgetTokens === "number"
      ? thinking.budgetTokens
      : typeof thinking?.budget_tokens === "number"
        ? thinking.budget_tokens
        : undefined
  if (model.capabilities.reasoning !== undefined || model.thinking !== undefined) {
    const output = model.request.body.output_config
    const requested = typeof output === "object" && output !== null && "effort" in output ? output.effort : undefined
    const effort =
      typeof requested === "string"
        ? requireEffort({ reasoning: model.capabilities.reasoning, thinking: model.thinking }, requested)
        : undefined
    const selected =
      model.capabilities.reasoning === false || thinking?.type === "disabled" || effort === "none"
        ? { type: "disabled" }
        : thinking?.type === "enabled" && configuredBudget !== undefined
          ? { type: "enabled", budgetTokens: configuredBudget }
          : model.thinking?.mode === "anthropic-adaptive"
            ? { type: "adaptive" }
            : model.thinking?.mode === "effort"
              ? undefined
              : effort
                ? { type: "enabled", budgetTokens: ANTHROPIC_THINKING[effort] }
                : undefined
    return { anthropic: { thinking: selected, effort } }
  }
  const id = model.api.id.toLowerCase()
  const disabled = (value: string | undefined) =>
    value !== undefined && ["1", "true", "yes", "on"].includes(value.toLowerCase())
  const maxThinkingTokens =
    process.env.MAX_THINKING_TOKENS === undefined ? undefined : Number.parseInt(process.env.MAX_THINKING_TOKENS, 10)
  const selected =
    thinking?.type === "disabled"
      ? ({ type: "disabled" } as const)
      : thinking?.type === "enabled" && configuredBudget !== undefined
        ? ({ type: "enabled", budgetTokens: configuredBudget } as const)
        : thinking?.type === "adaptive"
          ? ({ type: "adaptive" } as const)
          : maxThinkingTokens === 0
            ? ({ type: "disabled" } as const)
            : maxThinkingTokens !== undefined && maxThinkingTokens > 0
              ? ({ type: "enabled", budgetTokens: maxThinkingTokens } as const)
              : ({ type: "adaptive" } as const)
  if (selected.type === "disabled" || disabled(process.env.CLAUDE_CODE_DISABLE_THINKING))
    return { anthropic: { thinking: { type: "disabled" } } }
  const capability = { id, provider: model.providerID, baseURL: model.api.url }
  if (!protocol.modelSupportsThinking(capability)) return undefined
  if (
    protocol.modelSupportsAdaptiveThinking(capability) &&
    !disabled(process.env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING)
  )
    return { anthropic: { thinking: { type: "adaptive" } } }
  return {
    anthropic: {
      thinking: {
        type: "enabled",
        budgetTokens: Math.min(
          model.limit.output - 1,
          selected.type === "enabled" ? selected.budgetTokens : model.limit.output - 1,
        ),
      },
    },
  }
}

export const fromCatalogModel = (
  model: ModelV2.Info,
  credential?: Credential.Value,
): Effect.Effect<Model, UnsupportedApiError> => {
  const resolved =
    credential?.type !== "key" || credential.metadata === undefined
      ? model
      : produce(model, (draft) => {
          Object.assign(draft.request.body, credential.metadata)
        })
  const key = apiKey(resolved, credential)
  if (resolved.api.type === "aisdk" && resolved.api.package === "@ai-sdk/openai") {
    return Effect.gen(function* () {
      const { route } = yield* Effect.promise(() => import("@stodex-ai/llm/protocols/openai-responses"))
      return withDefaults(resolved, route)
        .with({ providerOptions: openAIProviderOptions(resolved) })
        .with({ auth: key === undefined ? Auth.none : Auth.bearer(key) })
        .model({
          id: resolved.api.id,
          compatibility: {
            reasoning: resolved.capabilities.reasoning,
            thinking: resolved.thinking,
            omp: resolved.compat,
            requestModelId: resolved.requestModelId,
            omitMaxOutputTokens: resolved.omitMaxOutputTokens,
          },
        })
    })
  }
  if (resolved.api.type === "aisdk" && resolved.api.package === "@ai-sdk/anthropic") {
    return Effect.gen(function* () {
      const { route, modelSupportsThinking, modelSupportsAdaptiveThinking } = yield* Effect.promise(
        () => import("@stodex-ai/llm/protocols/anthropic-messages"),
      )
      return withDefaults(resolved, route)
        .with({
          providerOptions: anthropicProviderOptions(resolved, { modelSupportsThinking, modelSupportsAdaptiveThinking }),
        })
        .with({ auth: key === undefined ? Auth.none : Auth.header("x-api-key", key) })
        .model({
          id: resolved.api.id,
          compatibility: {
            reasoning: resolved.capabilities.reasoning,
            thinking: resolved.thinking,
            omp: resolved.compat,
            requestModelId: resolved.requestModelId,
            omitMaxOutputTokens: resolved.omitMaxOutputTokens,
          },
        })
    })
  }
  if (resolved.api.type === "aisdk" && resolved.api.package === "@ai-sdk/openai-compatible" && resolved.api.url) {
    return Effect.gen(function* () {
      const { route } = yield* Effect.promise(() => import("@stodex-ai/llm/protocols/openai-compatible-chat"))
      return withDefaults(resolved, route)
        .with({ providerOptions: openAIProviderOptions(resolved) })
        .with({ auth: key === undefined ? Auth.none : Auth.bearer(key) })
        .model({
          id: resolved.api.id,
          compatibility: {
            reasoning: resolved.capabilities.reasoning,
            thinking: resolved.thinking,
            omp: resolved.compat,
            requestModelId: resolved.requestModelId,
            omitMaxOutputTokens: resolved.omitMaxOutputTokens,
          },
        })
    })
  }
  return Effect.fail(
    new UnsupportedApiError({
      providerID: resolved.providerID,
      modelID: resolved.id,
      api: apiName(resolved),
    }),
  )
}

export const runtimeOptions = (model: Model) => {
  const anthropicThinking =
    model.defaults?.providerOptions?.anthropic?.thinking ?? model.route.defaults.providerOptions?.anthropic?.thinking
  const thinking =
    typeof anthropicThinking === "object" && anthropicThinking !== null && !Array.isArray(anthropicThinking)
      ? (anthropicThinking as Record<string, unknown>)
      : undefined
  const configuredBudget =
    typeof thinking?.budgetTokens === "number"
      ? thinking.budgetTokens
      : typeof thinking?.budget_tokens === "number"
        ? thinking.budget_tokens
        : undefined
  const resolvedThinking =
    thinking?.type === "adaptive"
      ? ({ type: "adaptive" } as const)
      : thinking?.type === "enabled" && configuredBudget !== undefined
        ? ({ type: "enabled", budgetTokens: configuredBudget } as const)
        : thinking?.type === "disabled"
          ? ({ type: "disabled" } as const)
          : undefined
  const body = model.defaults?.http?.body ?? model.route.defaults.http?.body
  const reasoning =
    typeof body?.reasoning === "object" && body.reasoning !== null && !Array.isArray(body.reasoning)
      ? (body.reasoning as Record<string, unknown>)
      : undefined
  const outputConfig =
    typeof body?.output_config === "object" && body.output_config !== null && !Array.isArray(body.output_config)
      ? (body.output_config as Record<string, unknown>)
      : undefined
  const configuredEffort =
    model.defaults?.providerOptions?.anthropic?.effort ??
    model.route.defaults.providerOptions?.anthropic?.effort ??
    model.defaults?.providerOptions?.openai?.reasoningEffort ??
    model.route.defaults.providerOptions?.openai?.reasoningEffort ??
    reasoning?.effort ??
    outputConfig?.effort ??
    body?.reasoning_effort
  const envEffort = (() => {
    if (model.route.protocol !== "anthropic-messages" || configuredEffort !== undefined) return undefined
    const value = process.env.CLAUDE_CODE_EFFORT_LEVEL
    if (!value || value.toLowerCase() === "unset" || value.toLowerCase() === "auto") return undefined
    const normalized = value.toLowerCase()
    if (["low", "medium", "high", "max"].includes(normalized)) return normalized
    const numeric = Number.parseInt(normalized, 10)
    return Number.isNaN(numeric) || process.env.USER_TYPE !== "ant" ? undefined : numeric
  })()
  const effort = configuredEffort ?? envEffort
  if (model.compatibility?.reasoning !== undefined || model.compatibility?.thinking !== undefined) {
    const effective = typeof effort === "string" ? requireEffort(model.compatibility, effort) : undefined
    return {
      thinking: effective === "none" ? { type: "disabled" as const } : resolvedThinking,
      effort: effective === "none" && model.route.protocol === "anthropic-messages" ? undefined : effective,
    }
  }
  const values =
    model.route.protocol === "anthropic-messages"
      ? ["low", "medium", "high", "max"]
      : ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
  return {
    thinking: resolvedThinking,
    effort:
      typeof effort === "number" || values.includes(String(effort))
        ? (effort as "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | number)
        : undefined,
  }
}

// Provider request IDs can be shared by catalog aliases with different pricing.
// Keep the selected identity with the resolved instance, including inherited fork models.
const catalogModelIDs = new WeakMap<Model, ModelV2.ID>()

export const reference = (model: Model): ModelV2.Ref => ({
  id: catalogModelIDs.get(model) ?? ModelV2.ID.make(model.id),
  providerID: ProviderV2.ID.make(model.provider),
})

export const resolve = (session: SessionSchema.Info, model: ModelV2.Info, credential?: Credential.Value) =>
  withVariant(model, session.model?.variant).pipe(
    Effect.flatMap((model) => fromCatalogModel(model, credential)),
    Effect.map((resolved) => {
      catalogModelIDs.set(resolved, model.id)
      return resolved
    }),
  )

export const supported = (model: ModelV2.Info) =>
  model.api.type === "aisdk" &&
  (model.api.package === "@ai-sdk/openai" ||
    model.api.package === "@ai-sdk/anthropic" ||
    (model.api.package === "@ai-sdk/openai-compatible" && model.api.url !== undefined))

/** Resolves models from the catalog belonging to the current Location runtime. */
export const locationLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const catalog = yield* Catalog.Service
    const integrations = yield* Integration.Service
    const selected = Effect.fn("SessionRunnerModel.selected")(function* (
      session: SessionSchema.Info,
      agent?: AgentV2.Selection,
    ) {
      const reference = session.model ?? agent?.info?.model
      const defaultModel = reference ? undefined : yield* catalog.model.default()
      const value = reference
        ? (yield* catalog.model.available()).find(
            (model) => model.providerID === reference.providerID && model.id === reference.id,
          )
        : defaultModel && supported(defaultModel)
          ? defaultModel
          : (yield* catalog.model.available()).find(supported)
      if (!value && reference)
        return yield* new ModelUnavailableError({
          providerID: reference.providerID,
          modelID: reference.id,
        })
      if (!value) return yield* new ModelNotSelectedError({ sessionID: session.id })
      return value
    })
    const resolveSelected = Effect.fn("SessionRunnerModel.resolveSelected")(function* (
      session: SessionSchema.Info,
      model: ModelV2.Info,
      variant?: ModelV2.VariantID,
      agent?: AgentV2.Selection,
    ) {
      const provider = yield* catalog.provider.get(model.providerID)
      const connection = yield* integrations.connection.active(
        provider?.integrationID ?? Integration.ID.make(model.providerID),
      )
      return yield* resolve(
        { ...session, model: { id: model.id, providerID: model.providerID, variant } },
        agent?.info
          ? produce(model, (draft) => {
              Object.assign(draft.request.headers, agent.info?.request.headers)
              Object.assign(draft.request.body, agent.info?.request.body)
            })
          : model,
        connection ? yield* integrations.connection.resolve(connection) : undefined,
      )
    })
    return Service.of({
      baseInstructions: (model) => BaseInstructions.select(model.id),
      cost: Effect.fn("SessionRunnerModel.cost")(function* (model, tokens) {
        const info = yield* catalog.model.get(
          ProviderV2.ID.make(model.provider),
          catalogModelIDs.get(model) ?? ModelV2.ID.make(model.id),
        )
        return info ? usageCost(info, tokens) : undefined
      }),
      resolve: Effect.fn("SessionRunnerModel.resolve")(function* (session, agent) {
        const reference = session.model ?? agent?.info?.model
        return yield* resolveSelected(session, yield* selected(session, agent), reference?.variant, agent)
      }),
      resolveHook: Effect.fn("SessionRunnerModel.resolveHook")(function* (session, configured) {
        const current = yield* selected(session)
        const ref = configured
          ? configured.includes("/")
            ? ModelV2.parse(configured)
            : { providerID: current.providerID, modelID: ModelV2.ID.make(configured) }
          : undefined
        const hookModel = ref
          ? (yield* catalog.model.available()).find(
              (model) => model.providerID === ref.providerID && model.id === ref.modelID,
            )
          : ((yield* catalog.model.small(current.providerID)) ?? current)
        if (!hookModel && ref)
          return yield* new ModelUnavailableError({ providerID: ref.providerID, modelID: ref.modelID })
        if (!hookModel) return yield* new ModelNotSelectedError({ sessionID: session.id })
        return yield* resolveSelected(session, hookModel)
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer: locationLayer, deps: [Catalog.node, Integration.node] })
