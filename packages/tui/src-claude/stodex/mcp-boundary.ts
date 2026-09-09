import type { ConfigScope, ScopedMcpServerConfig } from '../services/mcp/types.js'

export type McpBoundary = {
  authenticate: (serverName: string, signal?: AbortSignal) => Promise<void>
  removeAuthentication: (serverName: string) => Promise<void>
  isAuthenticated: (serverName: string) => boolean | undefined
  getConfigByName: (serverName: string) => ScopedMcpServerConfig | null
  describeConfigFilePath: (scope: ConfigScope, serverName?: string) => string | undefined
}

let current: McpBoundary | undefined

export function installMcpBoundary(value: McpBoundary) {
  current = value
  return () => {
    if (current === value) current = undefined
  }
}

export function getMcpBoundary() {
  return current
}
