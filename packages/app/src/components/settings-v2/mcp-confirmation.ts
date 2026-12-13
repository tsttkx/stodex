import { Equal } from "effect"
import type { StodexClient } from "@stodex-ai/sdk/v2/client"

export type Resource = NonNullable<NonNullable<Parameters<StodexClient["plugin"]["createResources"]>[0]>["resources"]>[number]
type McpResource = Extract<Resource, { kind: "mcp" }>

// Reloading integrations can interrupt the response after the config has been
// committed. Read back the same scope and every submitted entry, never replay
// the POST or treat a same-named connection on another host as confirmation.
export async function confirmMcpResources(
  client: StodexClient,
  scope: "global" | "project",
  resources: McpResource[],
  signal: AbortSignal,
) {
  const options = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    throwOnError: true as const,
    headers: { "Cache-Control": "no-cache" },
  }
  const config = await (scope === "global" ? client.global.config.get(options) : client.config.get({}, options))
  if (!resources.length || !resources.every(row => Equal.equals(
    config.data.mcp?.[row.name],
    Object.fromEntries(Object.entries(row.config).filter(([, value]) => value !== undefined)),
  ))) return "unknown"
  const details = await client.mcp.inspect({}, options).catch(() => undefined)
  const confirmed = resources.every(row => {
    const server = details?.data[row.name]
    if (!server || server.scope !== (scope === "global" ? "user" : "local")) return false
    if (server.status !== (row.config.enabled === false ? "disabled" : "connected")) return false
    return row.config.type === "local" ? Equal.equals(server.command, row.config.command) : server.url === row.config.url
  })
  return confirmed ? "confirmed" : "unverified"
}
