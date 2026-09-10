export * as McpRuntime from "./runtime"

/** Claude Code env-vars and services/mcp/client.ts; transport and tool deadlines are separate. */
export function numberSetting(
  name: string,
  fallback: number,
  minimum = 1,
  env: Record<string, string | undefined> = process.env,
) {
  const raw = env[name]?.trim()
  const value = raw ? Number(raw.replaceAll("_", "")) : fallback
  return Number.isFinite(value) && value >= minimum ? value : fallback
}

export function timeouts(
  configured?: number,
  transport?: string,
  env: Record<string, string | undefined> = process.env,
) {
  const server = Number.isFinite(configured) && configured! >= 1000 ? configured : undefined
  const overall = server ?? numberSetting("MCP_TOOL_TIMEOUT", 100_000_000, 1, env)
  const idle = numberSetting("CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT", transport === "local" ? 1_800_000 : 300_000, 0, env)
  return {
    overall,
    idle: idle === 0 ? overall : Math.min(overall, Math.max(1000, idle, server ?? 0)),
    network: Math.max(
      60_000,
      server ?? numberSetting("MCP_TOOL_TIMEOUT", 0, 0, env),
      numberSetting("MCP_TIMEOUT", 30_000, 1, env),
    ),
    background: numberSetting("CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS", 120_000, 0, env),
  }
}

/** Fresh, released timer for each POST; long-lived SSE GET requests stay open. */
export function fetchWithTimeout(timeout: number): typeof fetch {
  const request = async (input: string | URL | Request, init?: RequestInit) => {
    if ((init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() === "GET")
      return fetch(input, init)
    const controller = new AbortController()
    const parent = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const abort = () => controller.abort(parent?.reason)
    parent?.addEventListener("abort", abort, { once: true })
    if (parent?.aborted) abort()
    const timer = setTimeout(() => controller.abort(new DOMException("MCP request timed out", "TimeoutError")), timeout)
    timer.unref?.()
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    if (!headers.has("accept")) headers.set("accept", "application/json, text/event-stream")
    return fetch(input, { ...init, headers, signal: controller.signal }).finally(() => {
      clearTimeout(timer)
      parent?.removeEventListener("abort", abort)
    })
  }
  return Object.assign(request, { preconnect: fetch.preconnect })
}

/** Recovery is for connection/catalog reads; tool side effects must never be blindly replayed. */
export function transient(error: unknown) {
  if (error instanceof Error && /timeout|timed out|abort|unauthoriz|oauth|forbidden/i.test(error.message)) return false
  const code = typeof error === "object" && error !== null && "code" in error ? Number(error.code) : undefined
  if (code !== undefined && Number.isFinite(code)) return code === 408 || code === 429 || (code >= 500 && code <= 599)
  return (
    error instanceof Error &&
    /ECONNRESET|ECONNREFUSED|EPIPE|ENETUNREACH|EAI_AGAIN|fetch failed|connection (?:closed|reset)|overloaded|temporarily unavailable/i.test(
      error.message,
    )
  )
}
