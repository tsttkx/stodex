import { ConfigMCPV1 } from "@opencode-ai/core/v1/config/mcp"
import path from "node:path"

type Result = {
  servers: Record<string, ConfigMCPV1.Info>
  errors: string[]
}

export async function loadClaudeMcpConfig(values: readonly string[], directory: string): Promise<Result> {
  const result: Result = { servers: {}, errors: [] }
  for (const item of values.map((value) => value.trim()).filter(Boolean)) {
    const inline = parseJson(item)
    const loaded = inline.parsed
      ? parseConfig(inline.value)
      : await Bun.file(path.resolve(directory, item))
          .text()
          .then(
            (text) => {
              const parsed = parseJson(text)
              if (!parsed.parsed) return { servers: {}, errors: ["MCP config is not a valid JSON"] }
              return parseConfig(parsed.value)
            },
            (error) => ({
              servers: {},
              errors: [
                error instanceof Error && "code" in error && error.code === "ENOENT"
                  ? `MCP config file not found: ${path.resolve(directory, item)}`
                  : `Failed to read file: ${String(error)}`,
              ],
            }),
          )
    if (loaded.errors.length > 0) {
      result.errors.push(...loaded.errors)
      continue
    }
    result.servers = { ...result.servers, ...loaded.servers }
  }
  return result
}

function parseConfig(value: unknown): Result {
  if (!isRecord(value) || !isRecord(value.mcpServers))
    return { servers: {}, errors: ["mcpServers: Does not adhere to MCP server configuration schema"] }
  const entries = Object.entries(value.mcpServers).map(([name, server]) => [name, parseServer(name, server)] as const)
  const errors = entries.flatMap(([, server]) => ("error" in server ? [server.error] : []))
  if (errors.length > 0) return { servers: {}, errors }
  return {
    servers: Object.fromEntries(
      entries.flatMap(([name, server]) => ("config" in server ? [[name, server.config] as const] : [])),
    ),
    errors: [],
  }
}

function parseServer(name: string, value: unknown): { config: ConfigMCPV1.Info } | { error: string } {
  const error = { error: `mcpServers.${name}: Does not adhere to MCP server configuration schema` }
  if (!isRecord(value)) return error
  if (value.type === undefined || value.type === "stdio") {
    if (typeof value.command !== "string" || value.command.length === 0) return error
    if (value.args !== undefined && !isStringArray(value.args)) return error
    if (value.env !== undefined && !isStringRecord(value.env)) return error
    const command = [value.command, ...(value.args ?? [])].map(expandEnv).map((item) => item.value)
    const environment = value.env
      ? Object.fromEntries(Object.entries(value.env).map(([key, item]) => [key, expandEnv(item).value]))
      : undefined
    return { config: { type: "local", command, environment } }
  }
  if (value.type === "http" || value.type === "sse") {
    if (typeof value.url !== "string") return error
    if (value.headers !== undefined && !isStringRecord(value.headers)) return error
    if (value.headersHelper !== undefined && typeof value.headersHelper !== "string") return error
    if (value.oauth !== undefined && value.oauth !== false && !isOAuth(value.oauth)) return error
    return {
      config: {
        type: "remote",
        transport: value.type,
        url: expandEnv(value.url).value,
        headers: value.headers
          ? Object.fromEntries(Object.entries(value.headers).map(([key, item]) => [key, expandEnv(item).value]))
          : undefined,
        headersHelper: value.headersHelper,
        oauth: value.oauth
          ? {
              clientId: value.oauth.clientId,
              callbackPort: value.oauth.callbackPort,
              authServerMetadataUrl: value.oauth.authServerMetadataUrl,
            }
          : value.oauth,
      },
    }
  }
  if (value.type === "ws") {
    if (typeof value.url !== "string") return error
    if (value.headers !== undefined && !isStringRecord(value.headers)) return error
    if (value.headersHelper !== undefined && typeof value.headersHelper !== "string") return error
    return {
      config: {
        type: "websocket",
        url: expandEnv(value.url).value,
        headers: value.headers
          ? Object.fromEntries(Object.entries(value.headers).map(([key, item]) => [key, expandEnv(item).value]))
          : undefined,
        headersHelper: value.headersHelper,
      },
    }
  }
  return error
}

function parseJson(value: string): { parsed: true; value: unknown } | { parsed: false } {
  try {
    return { parsed: true, value: JSON.parse(value) as unknown }
  } catch {
    return { parsed: false }
  }
}

function expandEnv(value: string) {
  const missing: string[] = []
  const expanded = value.replace(/\$\{([^}]+)\}/g, (match, content: string) => {
    const separator = content.indexOf(":-")
    const name = separator < 0 ? content : content.slice(0, separator)
    const fallback = separator < 0 ? undefined : content.slice(separator + 2)
    if (process.env[name] !== undefined) return process.env[name]!
    if (fallback !== undefined) return fallback
    missing.push(name)
    return match
  })
  return { value: expanded, missing }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === "string")
}

function isOAuth(value: unknown): value is {
  clientId?: string
  callbackPort?: number
  authServerMetadataUrl?: string
} {
  if (!isRecord(value)) return false
  if (value.clientId !== undefined && typeof value.clientId !== "string") return false
  if (value.callbackPort !== undefined && (!Number.isInteger(value.callbackPort) || Number(value.callbackPort) <= 0))
    return false
  if (
    value.authServerMetadataUrl !== undefined &&
    (typeof value.authServerMetadataUrl !== "string" ||
      !value.authServerMetadataUrl.startsWith("https://") ||
      !URL.canParse(value.authServerMetadataUrl))
  )
    return false
  return true
}
