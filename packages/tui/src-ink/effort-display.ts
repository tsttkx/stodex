import type { ModelChoice } from "./state"
import { ModelEffort } from "@stodex-ai/schema/model-effort"

export function modelEffortLevels(model: ModelChoice | undefined) {
  return ModelEffort.modelEffortLevels(model?.model)
}

export function displayedEffort(
  model: ModelChoice | undefined,
  variant: string | undefined,
  providerOptions?: Record<string, unknown>,
) {
  return ModelEffort.displayedEffort(model?.model, variant, providerOptions)
}

export function switchedEffort(model: ModelChoice, current?: string) {
  return ModelEffort.switchedEffort(model.model, current)
}
