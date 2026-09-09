import { Effort, THINKING_EFFORTS } from "./catalog/effort"
import { clampThinkingLevelForModel, defaultSupportedEffort, resolveWireModelId } from "./catalog/model-thinking"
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

export function clampEffort(model: RuntimeModel, value: string | undefined): Effort | "none" | undefined {
  if (value === "none") {
    return model.thinking?.requiresEffort && !model.thinking.suppressWhenOff
      ? defaultSupportedEffort(spec(model))
      : model.reasoning === false
        ? undefined
        : "none"
  }
  return clampThinkingLevelForModel(
    spec(model),
    THINKING_EFFORTS.find((effort) => effort === value),
  )
}

// OMP model-controls.setModel: target default wins; otherwise clamp the current level.
export function modelSwitchEffort(model: RuntimeModel, current?: string) {
  return clampEffort(model, model.thinking?.defaultLevel ?? current ?? Effort.High)
}

export function wireModelId(model: RuntimeModel, effort?: string) {
  return resolveWireModelId(
    spec(model),
    THINKING_EFFORTS.find((level) => level === effort),
  )
}

export function wireEffort(model: RuntimeModel, value: string | undefined) {
  const level = clampEffort(model, value)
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
