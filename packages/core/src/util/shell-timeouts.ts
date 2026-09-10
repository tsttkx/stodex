/** Port of Claude utils/timeouts.ts, with finite numeric environment validation. */
export function getDefaultBashTimeoutMs(env: Record<string, string | undefined> = process.env) {
  return positive(env.BASH_DEFAULT_TIMEOUT_MS, 120_000)
}

export function getMaxBashTimeoutMs(env: Record<string, string | undefined> = process.env) {
  return Math.max(positive(env.BASH_MAX_TIMEOUT_MS, 600_000), getDefaultBashTimeoutMs(env))
}

function positive(raw: string | undefined, fallback: number) {
  const value = raw?.trim() ? Number(raw.replaceAll("_", "")) : fallback
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}
