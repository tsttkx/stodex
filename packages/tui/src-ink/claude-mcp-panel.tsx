import path from "node:path"
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { call } from "../src-claude/commands/mcp/mcp"
import { MCPConnectionBoundaryProvider } from "../src-claude/services/mcp/MCPConnectionManager"
import type { MCPConnectionContextValue } from "../src-claude/services/mcp/MCPConnectionManager"
import type { ConfigScope, MCPServerConnection, ScopedMcpServerConfig } from "../src-claude/services/mcp/types"
import { useAppStateStore } from "../src-claude/state/AppState"
import { installMcpBoundary } from "../src-claude/stodex/mcp-boundary"
import type { McpBoundary } from "../src-claude/stodex/mcp-boundary"
import type { ConfigData } from "./claude-config-panel"

export type ClaudeMcpStatus = { status: string; error?: string }

export function ClaudeMcpPanel({
  args,
  statuses,
  config,
  directory,
  configDirectory,
  onRefresh,
  onConnect,
  onDisconnect,
  onAuthenticate,
  onRemoveAuthentication,
  onDone,
}: {
  args?: string
  statuses: Record<string, ClaudeMcpStatus>
  config: ConfigData
  directory: string
  configDirectory: string
  onRefresh: () => Promise<Record<string, ClaudeMcpStatus>>
  onConnect: (name: string) => Promise<void>
  onDisconnect: (name: string) => Promise<void>
  onAuthenticate: (name: string, signal?: AbortSignal) => Promise<void>
  onRemoveAuthentication: (name: string) => Promise<void>
  onDone: (result?: string) => void
}) {
  const store = useAppStateStore()
  const [current, setCurrent] = useState(() => normalizeMcpStatuses(statuses))
  const currentRef = useRef(current)
  const configRef = useRef(config)
  configRef.current = config
  const propsRef = useRef({
    directory,
    configDirectory,
    onRefresh,
    onConnect,
    onDisconnect,
    onAuthenticate,
    onRemoveAuthentication,
  })
  propsRef.current = {
    directory,
    configDirectory,
    onRefresh,
    onConnect,
    onDisconnect,
    onAuthenticate,
    onRemoveAuthentication,
  }
  const clients = useMemo(() => toMcpClients(current, config), [config, current])
  const refreshRef = useRef<() => Promise<Record<string, ClaudeMcpStatus>>>(async () => currentRef.current)
  const [boundary] = useState<McpBoundary>(() => ({
    authenticate: async (serverName, signal) => {
      await propsRef.current.onAuthenticate(serverName, signal)
      await refreshRef.current()
    },
    removeAuthentication: async (serverName) => {
      await propsRef.current.onRemoveAuthentication(serverName)
      await refreshRef.current()
    },
    isAuthenticated: (serverName) => {
      const status = currentRef.current[serverName]?.status
      if (!status) return undefined
      return status === "connected"
    },
    getConfigByName: (serverName) => toScopedConfigs(configRef.current).get(serverName) ?? null,
    describeConfigFilePath: (scope) => describeConfigFilePath(
      scope,
      propsRef.current.directory,
      propsRef.current.configDirectory,
    ),
  }))
  const refresh = useCallback(async () => {
    const next = normalizeMcpStatuses(await propsRef.current.onRefresh())
    currentRef.current = next
    setCurrent(next)
    return next
  }, [])
  refreshRef.current = refresh
  const [uninstallBoundary] = useState(() => {
    syncMcpClients(store, clients)
    return installMcpBoundary(boundary)
  })
  useEffect(() => uninstallBoundary, [uninstallBoundary])
  useLayoutEffect(() => {
    currentRef.current = current
    syncMcpClients(store, clients)
  }, [clients, current, store])

  const connection = useMemo<MCPConnectionContextValue>(() => ({
    reconnectMcpServer: async (serverName) => {
      await propsRef.current.onConnect(serverName)
      const next = await refresh()
      const client = toMcpClients(next, config).find((candidate) => candidate.name === serverName)
      if (!client) throw new Error(`MCP server "${serverName}" not found`)
      return { client, tools: [], commands: [], resources: [] }
    },
    toggleMcpServer: async (serverName) => {
      const status = currentRef.current[serverName]?.status
      await (status === "disabled"
        ? propsRef.current.onConnect(serverName)
        : propsRef.current.onDisconnect(serverName))
      await refresh()
    },
  }), [config, refresh])

  return (
    <MCPConnectionBoundaryProvider value={connection}>
      <McpCommand args={args} onDone={onDone} />
    </MCPConnectionBoundaryProvider>
  )
}

function McpCommand({ args, onDone }: { args?: string; onDone: (result?: string) => void }) {
  const [content, setContent] = useState<React.ReactNode>(null)
  useEffect(() => {
    let active = true
    void call(onDone, undefined, args).then((next) => {
      if (active) setContent(next)
    })
    return () => {
      active = false
    }
  }, [args, onDone])
  return content
}

function syncMcpClients(store: ReturnType<typeof useAppStateStore>, clients: MCPServerConnection[]) {
  store.setState((current) => ({
    ...current,
    mcp: {
      ...current.mcp,
      clients,
    },
  }))
}

function toMcpClients(statuses: Record<string, ClaudeMcpStatus>, config: ConfigData) {
  const configs = toScopedConfigs(config)
  const names = new Set([...configs.keys(), ...Object.keys(statuses)])
  return Array.from(names).map((name) => {
    const status = statuses[name]
    const type = status?.status === "needs_auth" || status?.status === "needs-auth"
      ? "needs-auth"
      : status?.status === "connecting" || status?.status === "pending"
        ? "pending"
        : status?.status === "connected" || status?.status === "disabled"
          ? status.status
          : "failed"
    return {
      name,
      type,
      config: configs.get(name) ?? {
        type: "stdio",
        command: name,
        args: [],
        scope: "dynamic",
      },
      ...(status?.error ? { error: status.error } : {}),
    } as unknown as MCPServerConnection
  })
}

function toScopedConfigs(config: ConfigData) {
  const configs = new Map<string, ScopedMcpServerConfig>()
  Object.entries(recordValue(config.global.mcp)).forEach(([name, value]) => {
    const scoped = toScopedConfig(name, value, "user")
    if (scoped) configs.set(name, scoped)
  })
  Object.entries(recordValue(config.project.mcp)).forEach(([name, value]) => {
    const scoped = toScopedConfig(name, value, "local")
    if (scoped) configs.set(name, scoped)
  })
  return configs
}

function toScopedConfig(name: string, value: unknown, scope: ConfigScope): ScopedMcpServerConfig | undefined {
  if (!isRecord(value)) return
  if (value.type === "local" && Array.isArray(value.command)) {
    const command = value.command.filter((part): part is string => typeof part === "string")
    if (!command[0]) return
    return {
      type: "stdio",
      command: command[0],
      args: command.slice(1),
      env: stringRecord(value.environment),
      scope,
    }
  }
  if ((value.type === "remote" || value.type === "websocket") && typeof value.url === "string") {
    return {
      type: value.type === "remote" && value.transport === "sse" ? "sse" : "http",
      url: value.url,
      headers: stringRecord(value.headers),
      ...(typeof value.headersHelper === "string" ? { headersHelper: value.headersHelper } : {}),
      ...(isRecord(value.oauth) ? {
        oauth: {
          ...(typeof value.oauth.clientId === "string" ? { clientId: value.oauth.clientId } : {}),
          ...(typeof value.oauth.callbackPort === "number" ? { callbackPort: value.oauth.callbackPort } : {}),
          ...(typeof value.oauth.authServerMetadataUrl === "string"
            ? { authServerMetadataUrl: value.oauth.authServerMetadataUrl }
            : {}),
        },
      } : {}),
      scope,
    }
  }
  if (typeof value.enabled === "boolean") {
    return {
      type: "stdio",
      command: name,
      args: [],
      scope,
    }
  }
}

function describeConfigFilePath(scope: ConfigScope, directory: string, configDirectory: string) {
  if (scope === "user") return path.join(configDirectory, "stodex.json")
  if (scope === "project") return path.join(directory, "stodex.json")
  if (scope === "local") return path.join(directory, ".stodex", "stodex.json")
  if (scope === "dynamic") return "Dynamically configured"
  return undefined
}

export function normalizeMcpStatuses(input: unknown): Record<string, ClaudeMcpStatus> {
  if (!isRecord(input)) return {}
  return Object.fromEntries(Object.entries(input).flatMap(([name, value]) => {
    if (!isRecord(value) || typeof value.status !== "string") return []
    return [[name, {
      status: value.status,
      ...(typeof value.error === "string" ? { error: value.error } : {}),
    }]]
  }))
}

function recordValue(value: unknown) {
  return isRecord(value) ? value : {}
}

function stringRecord(value: unknown) {
  if (!isRecord(value)) return undefined
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
