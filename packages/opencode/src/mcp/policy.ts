export * as McpPolicy from "./policy"

import type { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import type { ConfigMCPV1 } from "@opencode-ai/core/v1/config/mcp"
import type { ConfigMCP } from "@opencode-ai/core/config/mcp"

// Project settings cannot redefine variables used by the allowlist.
const startupEnvironment = { ...process.env }

export function blocked(
  name: string,
  server: ConfigMCPV1.Info,
  policy: Pick<ConfigV1.Info, "allowedMcpServers" | "deniedMcpServers">,
) {
  const matches = (entry: ConfigMCP.PolicyEntry, allowlist = false) => {
    if (entry.serverName !== undefined) return entry.serverName === name
    if (entry.serverCommand !== undefined) {
      const command = entry.serverCommand.map((part) => expand(part))
      return (
        server.type === "local" &&
        command.length === server.command.length &&
        command.every((part, index) => part !== undefined && part === server.command[index])
      )
    }
    const pattern = entry.serverUrl === undefined ? undefined : expand(entry.serverUrl, allowlist)
    return server.type !== "local" && pattern !== undefined && urlMatches(server.url, pattern)
  }
  if (policy.deniedMcpServers?.some((entry) => matches(entry)))
    return `MCP server ${name} was blocked by deniedMcpServers.`
  if (policy.allowedMcpServers === undefined) return
  const transportEntries = policy.allowedMcpServers.filter((entry) =>
    server.type === "local" ? entry.serverCommand !== undefined : entry.serverUrl !== undefined,
  )
  if (
    (transportEntries.length
      ? transportEntries
      : policy.allowedMcpServers.filter(
          (entry) => entry.serverName !== undefined && /^[A-Za-z0-9_-]+$/.test(entry.serverName),
        )
    ).some((entry) => matches(entry, true))
  )
    return
  return `MCP server ${name} was blocked by allowedMcpServers.`
}

function expand(value: string, constrainURL = false) {
  const missing: string[] = []
  const result = value.replace(
    /\$\{([^}:]+)(?::-([^}]*))?\}/g,
    (original, variable: string, fallback: string | undefined, offset: number) => {
      const found = startupEnvironment[variable] ?? fallback
      if (found !== undefined && (!constrainURL || preservesURLScope(value.slice(0, offset), found))) return found
      missing.push(variable)
      return original
    },
  )
  return missing.length ? undefined : result
}

function preservesURLScope(prefix: string, replacement: string) {
  // A policy variable supplies a URL component, never new wildcard syntax or
  // delimiters that turn a path/host restriction into a different destination.
  if (/[\u0000-\u0020\u007f*?#\\]/.test(replacement)) return false
  const scheme = prefix.indexOf("://")
  if (scheme < 0) return /^[A-Za-z0-9+.-]+$/.test(replacement)
  if (prefix.indexOf("/", scheme + 3) < 0) return /^[A-Za-z0-9._~-]+$/.test(replacement)
  return !/(^|\/)\.{1,2}(\/|$)/.test(replacement.replace(/%2e/gi, ".").replace(/%2f|%5c/gi, "/"))
}

function urlMatches(url: string, pattern: string) {
  const normalize = (value: string) => {
    const parsed = /^([^:]+):\/\/([^/?#]+)(.*)$/.exec(value)
    if (!parsed) return value
    const authority = parsed[2]!.toLowerCase().replace(/\.(?=:\d+$|$)/, "")
    return `${parsed[1]!.toLowerCase()}://${authority}${parsed[3] || "/*"}`
  }
  const expression = normalize(pattern)
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*")
  return new RegExp(`^${expression}$`).test(normalize(URL.canParse(url) ? new URL(url).href : url))
}
