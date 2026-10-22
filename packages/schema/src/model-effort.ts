export * as ModelEffort from "./model-effort"

// Shared unchanged CLI effort precedence, consumed by terminal and Web controls.
import { resolveEffort, modelSwitchEffort } from "@stodex-ai/omp/runtime"
import type { Thinking } from "@stodex-ai/omp/runtime"

type Model = {
  thinking?: Thinking
  capabilities: { reasoning: boolean }
  variants?: Record<string, { disabled?: boolean; [key: string]: unknown }>
  options?: Record<string, unknown>
}

export function modelEffortLevels(model: Model | undefined) {
  if (model?.thinking) {
    const levels = model.thinking.efforts.filter((level) => model.variants?.[level]?.disabled !== true)
    return model.variants?.none && model.variants.none.disabled !== true ? ["none", ...levels] : [...levels]
  }
  return Object.entries(model?.variants ?? {})
    .filter(([level, options]) => level !== "ultracode" && options.disabled !== true)
    .map(([level]) => level)
}

// OMP metadata comes from the execution catalog. Preserve legacy configuration
// precedence at the Stodex boundary before falling back to OMP's default level.
export function displayedEffort(
  model: Model | undefined,
  variant: string | undefined,
  providerOptions?: Record<string, unknown>,
) {
  const levels = modelEffortLevels(model)
  if (!model) return undefined
  if (model?.thinking && variant && variant !== "default") {
    return resolveEffort({ reasoning: model.capabilities.reasoning, thinking: model.thinking }, variant) ?? variant
  }
  if (variant && variant !== "default") return variant
  const options = model?.options
  const configured = options?.reasoningEffort ?? options?.effort
  if (isEffort(configured))
    return model.thinking
      ? (resolveEffort({ reasoning: model.capabilities.reasoning, thinking: model.thinking }, configured) ?? configured)
      : configured
  const inherited = providerOptions?.body
  const body = {
    ...(inherited && typeof inherited === "object" && !Array.isArray(inherited) ? inherited : {}),
    ...options,
    ...(options?.outputConfig !== undefined ? { output_config: options.outputConfig } : {}),
  }
  const inheritedEffort = effortFromBody(body)
  return inheritedEffort
    ? model.thinking
      ? (resolveEffort({ reasoning: model.capabilities.reasoning, thinking: model.thinking }, inheritedEffort) ??
        inheritedEffort)
      : inheritedEffort
    : model?.thinking
      ? modelSwitchEffort({ reasoning: model.capabilities.reasoning, thinking: model.thinking })
      : levels.includes("high")
        ? "high"
        : levels[0]
}

export function switchedEffort(model: Model, current?: string) {
  if (model.capabilities?.reasoning === false) return undefined
  if (!model.thinking) return current ?? displayedEffort(model, undefined)
  if (current === undefined) return displayedEffort(model, undefined)
  return modelSwitchEffort(
    {
      reasoning: model.capabilities.reasoning,
      thinking: model.thinking,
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
  return (
    typeof value === "string" && ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(value)
  )
}
