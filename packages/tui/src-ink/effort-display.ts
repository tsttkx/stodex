import type { ModelChoice } from "./state"
import { clampEffort, modelSwitchEffort } from "@opencode-ai/omp/runtime"

export function modelEffortLevels(model: ModelChoice | undefined) {
  if (model?.model.thinking) {
    const levels = model.model.thinking.efforts.filter((level) => model.model.variants?.[level]?.disabled !== true)
    return model.model.variants?.none && model.model.variants.none.disabled !== true ? ["none", ...levels] : [...levels]
  }
  return Object.entries(model?.model.variants ?? {})
    .filter(([level, options]) => level !== "ultracode" && options.disabled !== true)
    .map(([level]) => level)
}

// OMP metadata comes from the execution catalog. Preserve legacy configuration
// precedence at the Stodex boundary before falling back to OMP's default level.
export function displayedEffort(
  model: ModelChoice | undefined,
  variant: string | undefined,
  providerOptions?: Record<string, unknown>,
) {
  const levels = modelEffortLevels(model)
  if (levels.length === 0) return undefined
  if (model?.model.thinking && variant && variant !== "default") {
    return clampEffort({ reasoning: model.model.capabilities.reasoning, thinking: model.model.thinking }, variant)
  }
  if (variant && variant !== "default" && levels.includes(variant)) return variant
  const options = model?.model.options
  const configured = options?.reasoningEffort ?? options?.effort
  if (isEffort(configured) && levels.includes(configured)) return configured
  const inherited = providerOptions?.body
  const body = {
    ...(inherited && typeof inherited === "object" && !Array.isArray(inherited) ? inherited : {}),
    ...options,
    ...(options?.outputConfig !== undefined ? { output_config: options.outputConfig } : {}),
  }
  const inheritedEffort = effortFromBody(body)
  return inheritedEffort && levels.includes(inheritedEffort)
    ? inheritedEffort
    : model?.model.thinking
      ? modelSwitchEffort({ reasoning: model.model.capabilities.reasoning, thinking: model.model.thinking })
      : levels.includes("high")
        ? "high"
        : levels[0]
}

export function switchedEffort(model: ModelChoice, current?: string) {
  if (!model.model.thinking) return displayedEffort(model, undefined)
  const configured =
    model.model.options?.reasoningEffort ?? model.model.options?.effort ?? effortFromBody(model.model.options)
  if (isEffort(configured))
    return clampEffort({ reasoning: model.model.capabilities.reasoning, thinking: model.model.thinking }, configured)
  return modelSwitchEffort(
    {
      reasoning: model.model.capabilities.reasoning,
      thinking: model.model.thinking,
    },
    current,
  )
}

function effortFromBody(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const body = value as Record<string, unknown>
  const reasoning = body.reasoning
  const output = body.output_config ?? body.outputConfig
  const effort =
    (reasoning && typeof reasoning === "object" && "effort" in reasoning ? reasoning.effort : undefined) ??
    (output && typeof output === "object" && "effort" in output ? output.effort : undefined) ??
    body.reasoning_effort
  return isEffort(effort) ? effort : undefined
}

function isEffort(value: unknown): value is string {
  return typeof value === "string" && ["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value)
}
