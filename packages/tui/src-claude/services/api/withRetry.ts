/** Local retry policy boundary. Provider retry loops are owned by Stodex. */
export function getDefaultMaxRetries(): number {
  const configured = Number.parseInt(process.env.STODEX_MAX_RETRIES ?? '', 10)
  return Number.isFinite(configured) && configured >= 0 ? configured : 0
}

export const BASE_DELAY_MS = 500

export function getRetryDelay(
  attempt: number,
  retryAfterHeader?: string | null,
  maxDelayMs = 32_000,
): number {
  if (retryAfterHeader) {
    const seconds = Number.parseInt(retryAfterHeader, 10)
    if (Number.isFinite(seconds)) return seconds * 1000
  }
  const baseDelay = Math.min(BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1), maxDelayMs)
  return baseDelay + Math.random() * 0.25 * baseDelay
}
