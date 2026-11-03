import type { ModelChoice } from "./state"
import { ModelEffort } from "@stodex-ai/schema/model-effort"

export function modelEffortLevels(model: ModelChoice | undefined) {
  if (model?.model.effortInfo && model.model.effortInfo.status !== "known") return []
  return ModelEffort.modelEffortLevels(model?.model)
}

export function panelEffortLevels(model: ModelChoice | undefined) {
  const order = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]
  const rank = (level: string) => order.includes(level) ? order.indexOf(level) : order.length
  return modelEffortLevels(model).sort((left, right) => rank(left) - rank(right))
}

export function ultracodeEffort(levels: readonly string[]) {
  const thinking = levels.filter(level => level !== "none" && level !== "default")
  return thinking.at(-2) ?? thinking.at(-1)
}

export function ultracodeEffortMessage(level: string) {
  return `Set effort level to ${level}. Start a workflow with /ultracode followed by your task.`
}

export function effortCapabilityMessage(model: ModelChoice | undefined) {
  const info = model?.model.effortInfo
  if (info?.status === "disabled") return "Effort controls disabled"
  if (info?.status === "unsupported") return "Effort not supported"
  if (info?.status === "unknown" || modelEffortLevels(model).length === 0) return "Effort capability unknown"
  if (info?.source === "family") return "From model family rules"
  return undefined
}

export function displayedEffort(
  model: ModelChoice | undefined,
  variant: string | undefined,
  providerOptions?: Record<string, unknown>,
) {
  if (model?.model.effortInfo && model.model.effortInfo.status !== "known") {
    return variant && variant !== "default" ? variant : undefined
  }
  return ModelEffort.displayedEffort(model?.model, variant, providerOptions)
}

export function switchedEffort(model: ModelChoice, current?: string) {
  return ModelEffort.switchedEffort(model.model, current)
}
