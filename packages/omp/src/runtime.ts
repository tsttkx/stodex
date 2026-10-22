import { Effort, THINKING_EFFORTS } from "./catalog/effort"
import { resolveWireModelId } from "./catalog/model-thinking"
import type { ModelSpec, ThinkingConfig } from "./catalog/types"

// Stodex's serializable model boundary. The upstream helpers only read these fields.
export type Thinking = Omit<ThinkingConfig, "efforts" | "defaultLevel"> & {
  efforts: readonly `${Effort}`[]
  defaultLevel?: `${Effort}`
}

export type RuntimeModel = {
  id?: string
  reasoning?: boolean
  thinking?: Thinking
  requestModelId?: string
}

export function spec(model: RuntimeModel): ModelSpec {
  return {
    id: model.id ?? "",
    provider: "",
    name: "",
    api: "",
    baseUrl: "",
    reasoning: model.reasoning ?? model.thinking !== undefined,
    thinking: model.thinking as ThinkingConfig | undefined,
    requestModelId: model.requestModelId,
    input: [],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: null,
    maxTokens: null,
  }
}

export function resolveEffort(model: RuntimeModel, value: string | undefined): Effort | "none" | undefined {
  if (value === undefined || model.reasoning === false) return undefined
  if (value === "none") {
    return model.thinking?.requiresEffort && !model.thinking.suppressWhenOff ? undefined : "none"
  }
  const direct = THINKING_EFFORTS.find((effort) => effort === value && model.thinking?.efforts.includes(effort))
  if (direct) return direct
  const mapped = model.thinking?.effortMap?.[value as Effort]
  return THINKING_EFFORTS.find((effort) => effort === mapped && model.thinking?.efforts.includes(effort))
}

export function requireEffort(model: RuntimeModel, value: string | undefined) {
  const effort = resolveEffort(model, value)
  if (value !== undefined && effort === undefined)
    throw new Error(
      `Thinking effort ${value} is not supported by ${model.id ?? "this model"}. Supported efforts: ${model.thinking?.efforts.join(", ") || "none"}. Select a supported effort; no lower effort was substituted.`,
    )
  return effort
}

// An explicit choice survives a model switch. Unsupported values remain visible
// and are rejected at request admission instead of silently lowering quality.
export function modelSwitchEffort(model: RuntimeModel, current?: string) {
  if (current !== undefined) return resolveEffort(model, current) ?? current
  if (model.reasoning === false) return undefined
  return (
    model.thinking?.defaultLevel ??
    (model.thinking?.efforts.includes(Effort.High) ? Effort.High : model.thinking?.efforts[0])
  )
}

export function wireModelId(model: RuntimeModel, effort?: string) {
  return resolveWireModelId(
    spec(model),
    THINKING_EFFORTS.find((level) => level === effort),
  )
}

export function wireEffort(model: RuntimeModel, value: string | undefined) {
  const level = requireEffort(model, value)
  if (level === undefined || level === "none") return level
  return model.thinking?.effortMap?.[level] ?? level
}

// Map only Stodex's existing transport names; OMP owns identity and host policies.
export function catalogApi(npm: string | undefined) {
  if (npm === "@ai-sdk/anthropic") return "anthropic-messages" as const
  if (npm === "@ai-sdk/openai") return "openai-responses" as const
  if (npm === "@ai-sdk/google" || npm === "@ai-sdk/google-vertex") return "google-generative-ai" as const
  return "openai-completions" as const
}
