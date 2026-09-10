/** Claude's numeric environment variables accept scientific notation and separators. */
export function numericEnvironment(name: string, fallback: number, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  const raw = process.env[name]?.trim()
  const value = raw ? Number(raw.replaceAll("_", "")) : fallback
  return Number.isFinite(value) && value >= minimum ? Math.min(value, maximum) : fallback
}

export function booleanEnvironment(name: string, fallback = false) {
  const raw = process.env[name]?.trim().toLowerCase()
  if (!raw) return fallback
  return raw === "1" || raw === "true"
}
