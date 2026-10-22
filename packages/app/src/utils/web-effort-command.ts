import { ModelEffort } from "@stodex-ai/schema/model-effort"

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
  if (["help", "-h", "--help"].includes(requested))
    return {
      type: "message" as const,
      message: `Usage: /effort [${[...ModelEffort.modelEffortLevels(model), "auto"].join("|")}]\n\nauto: Use the default effort level for your model`,
    }
  if (requested === "auto" || requested === "unset") {
    const defaultEffort = ModelEffort.displayedEffort(model, undefined, providerOptions)
    return {
      type: "set" as const,
      variant: undefined,
      message: defaultEffort ? `Effort level reset to model default: ${defaultEffort}` : "Effort not supported",
    }
  }
  const variants = model?.variants ?? {}
  const resolved = ModelEffort.displayedEffort(model, requested) ?? requested
  const options = Object.hasOwn(variants, resolved) ? variants[resolved] : undefined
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
  return { type: "set" as const, variant: resolved, message: `Set effort level to ${resolved}` }
}
