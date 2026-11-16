import type { McpProjectResponse, McpStatus, StodexClient } from "@stodex-ai/sdk/v2/client"

export type WebMcpAction =
  | { action: "enable" | "disable" | "reconnect" | "authenticate"; target: string }
  | { action: "enable" | "disable"; all: true }
export type WebMcpState = {
  project: McpProjectResponse
  statuses: Record<string, McpStatus>
  message?: string
  error?: string
}

export function parseWebMcpArgs(args?: string): WebMcpAction | undefined {
  const parts = args?.trim().split(/\s+/) ?? []
  if (parts[0] === "enable" || parts[0] === "disable") {
    const target = parts.slice(1).join(" ")
    return !target || target === "all" ? { action: parts[0], all: true } : { action: parts[0], target }
  }
  if (parts[0] === "reconnect" && parts[1]) return { action: "reconnect", target: parts.slice(1).join(" ") }
}

export async function readWebMcpState(client: StodexClient, signal?: AbortSignal): Promise<WebMcpState> {
  const [project, statuses] = await Promise.all([
    client.mcp.project({}, { throwOnError: true, signal }),
    client.mcp.status({}, { throwOnError: true, signal }),
  ])
  return { project: project.data, statuses: statuses.data }
}

export async function runWebMcpAction(
  client: StodexClient,
  input: WebMcpAction,
  owner?: { current: () => boolean; signal?: AbortSignal },
): Promise<WebMcpState> {
  const requireCurrent = () => {
    owner?.signal?.throwIfAborted()
    if (owner && !owner.current()) throw new DOMException("MCP settings owner changed", "AbortError")
  }
  requireCurrent()
  const before = await readWebMcpState(client, owner?.signal)
  requireCurrent()
  // setEnabled(true) also saves project approval. Always stop before this boundary.
  if (before.project.pending.length || before.project.errors.length) return before
  const all = "all" in input
  const targets = Object.entries(before.statuses).filter(([name]) => name !== "ide" && (all || name === input.target))
  if (!targets.length && !all) return { ...before, error: `MCP server "${input.target}" not found` }
  const changed = targets.filter(([, status]) =>
    input.action === "enable"
      ? status.status === "disabled"
      : input.action === "disable"
        ? status.status !== "disabled"
        : true,
  )
  const adjective = input.action === "enable" ? "enabled" : "disabled"
  if (!changed.length) {
    return {
      ...before,
      message: all
        ? `All MCP servers are already ${adjective}`
        : `MCP server "${input.target}" already ${adjective} (${targets[0]?.[1].status})`,
    }
  }
  const outcomes = await Promise.allSettled(
    changed.map(async ([name]) => {
      requireCurrent()
      const options = { throwOnError: true as const, signal: owner?.signal }
      if (input.action === "authenticate") {
        await client.mcp.auth.authenticate({ name }, options)
        return
      }
      if (input.action === "reconnect") {
        await client.mcp.connect({ name }, options)
        return
      }
      await client.mcp.setEnabled({ name, enabled: input.action === "enable" }, options)
    }),
  )
  requireCurrent()
  const after = await readWebMcpState(client, owner?.signal)
  requireCurrent()
  const failures = outcomes.flatMap((result, index) => {
    const name = changed[index]![0]
    if (result.status === "rejected") return [`${name}: ${webMcpError(result.reason)}`]
    const status = after.statuses[name]
    const expected = input.action === "disable" ? "disabled" : "connected"
    if (status?.status === expected) return []
    return [`${name}: ${status && "error" in status ? status.error : (status?.status ?? "Server no longer exists")}`]
  })
  if (failures.length) return { ...after, error: `Failed to ${input.action} MCP servers: ${failures.join("; ")}` }
  return {
    ...after,
    message: all
      ? `${input.action === "enable" ? "Enabled" : "Disabled"} ${changed.length} MCP server(s)`
      : `MCP server "${input.target}" ${input.action === "reconnect" ? "reconnected" : input.action === "authenticate" ? "authenticated" : adjective}`,
  }
}

export function webMcpError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null) {
    if ("message" in error && typeof error.message === "string") return error.message
    if ("error" in error && typeof error.error === "string") return error.error
  }
  return String(error)
}
