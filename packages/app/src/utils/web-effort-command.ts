import { ModelEffort } from "@stodex-ai/schema/model-effort"

export const effortHelp =
  "Usage: /effort [low|medium|high|max|auto]\n\nEffort levels:\n- low: Quick, straightforward implementation\n- medium: Balanced approach with standard testing\n- high: Comprehensive implementation with extensive testing\n- max: Maximum capability with deepest reasoning\n- auto: Use the default effort level for your model"

export function resolveWebEffort(
  model: Parameters<typeof ModelEffort.displayedEffort>[0],
  variant: string | undefined,
  providerOptions: Record<string, unknown> | undefined,
  args: string,
) {
  const requested = args.trim().toLowerCase()
  const current = ModelEffort.displayedEffort(model, variant, providerOptions)
  if (!requested) return { type: "picker" as const, current }
  if (requested === "current" || requested === "status")
    return { type: "message" as const, message: current ? `Current effort level: ${current}` : "Effort not supported" }
  if (["help", "-h", "--help"].includes(requested)) return { type: "message" as const, message: effortHelp }
  if (requested === "auto" || requested === "unset") {
    const defaultEffort = ModelEffort.displayedEffort(model, undefined, providerOptions)
    return {
      type: "set" as const,
      variant: undefined,
      message: defaultEffort ? `Effort level reset to model default: ${defaultEffort}` : "Effort not supported",
    }
  }
  const variants = model?.variants ?? {}
  const options = Object.hasOwn(variants, requested) ? variants[requested] : undefined
  if (!options || options.disabled === true)
    return {
      type: "error" as const,
      message: `Invalid argument: ${requested}. Valid options are: ${[
        ...Object.entries(variants)
          .filter(([, value]) => value.disabled !== true)
          .map(([value]) => value),
        "auto",
      ].join(", ")}`,
    }
  return { type: "set" as const, variant: requested, message: `Set effort level to ${requested}` }
}
