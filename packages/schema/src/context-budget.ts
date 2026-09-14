import { resolveThresholdTokens } from "@opencode-ai/omp/compaction"

/** Stodex input-limit boundary around the unmodified OMP budget implementation. */
export function contextBudget(context: number, reserved?: number, input?: number, autoCompactTokens?: number) {
  if (!Number.isFinite(context) || context <= 0) return { threshold: 0, reserved: 0 }
  const window = Math.floor(context)
  const configured = reserved !== undefined && Number.isFinite(reserved) && reserved >= 0 ? reserved : undefined
  const threshold = Math.max(
    0,
    Math.min(
      resolveThresholdTokens(window, {
        enabled: true,
        keepRecentTokens: 20_000,
        reserveTokens: configured,
        thresholdTokens: autoCompactTokens,
      }),
      input !== undefined && Number.isFinite(input) && input > 0 ? Math.floor(input) : window,
    ),
  )
  return { threshold, reserved: window - threshold }
}
