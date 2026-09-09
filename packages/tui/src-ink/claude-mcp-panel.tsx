import path from "node:path"
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { z } from "zod/v4"
import { buildTool } from "../src-claude/Tool"
import { filterToolsByServer } from "../src-claude/services/mcp/utils"
import { call } from "../src-claude/commands/mcp/mcp"
import { MCPConnectionBoundaryProvider } from "../src-claude/services/mcp/MCPConnectionManager"
import type { MCPConnectionContextValue } from "../src-claude/services/mcp/MCPConnectionManager"
import type { ConfigScope, MCPServerConnection, ScopedMcpServerConfig } from "../src-claude/services/mcp/types"
import { useAppStateStore } from "../src-claude/state/AppState"
import { installMcpBoundary } from "../src-claude/stodex/mcp-boundary"
import type { McpBoundary } from "../src-claude/stodex/mcp-boundary"
import type { ConfigData } from "./claude-config-panel"

export type ClaudeMcpStatus = {
  status: string
  error?: string
  scope?: "project" | "local" | "user" | "dynamic"
  configPath?: string
  command?: string[]
  url?: string
  capabilities?: string[]
  tools?: Array<{
    name: string
    fullName: string
    description: string
    inputSchema: { type: "object"; properties?: Record<string, unknown>; required?: readonly string[] }
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean }
  }>
}

export function ClaudeMcpPanel({
  args,
  statuses,
  config,
  directory,
  configDirectory,
  onRefresh,
  onConnect,
  onEnable,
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
  onEnable: (name: string) => Promise<void>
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
    onEnable,
    onDisconnect,
    onAuthenticate,
    onRemoveAuthentication,
  })
  propsRef.current = {
    directory,
    configDirectory,
    onRefresh,
    onConnect,
    onEnable,
    onDisconnect,
    onAuthenticate,
    onRemoveAuthentication,
  }
  const clients = useMemo(() => toMcpClients(current, config), [config, current])
  const tools = useMemo(() => toMcpTools(current), [current])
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
    getConfigByName: (serverName) => toMcpClients(currentRef.current, configRef.current).find((client) => client.name === serverName)?.config ?? null,
    describeConfigFilePath: (scope, serverName) => (serverName ? currentRef.current[serverName]?.configPath : undefined) ?? describeConfigFilePath(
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
    syncMcpClients(store, clients, tools)
    return installMcpBoundary(boundary)
  })
  useEffect(() => uninstallBoundary, [uninstallBoundary])
  useLayoutEffect(() => {
    currentRef.current = current
    syncMcpClients(store, clients, tools)
  }, [clients, current, store, tools])

  const connection = useMemo<MCPConnectionContextValue>(() => ({
    reconnectMcpServer: async (serverName) => {
      await propsRef.current.onConnect(serverName)
      const next = await refresh()
      const client = toMcpClients(next, config).find((candidate) => candidate.name === serverName)
      if (!client) throw new Error(`MCP server "${serverName}" not found`)
      return { client, tools: filterToolsByServer(toMcpTools(next), serverName), commands: [], resources: [] }
    },
    toggleMcpServer: async (serverName) => {
      const status = currentRef.current[serverName]?.status
      await (status === "disabled"
        ? propsRef.current.onEnable(serverName)
        : propsRef.current.onDisconnect(serverName))
      const next = await refresh()
      if (status === "disabled" && next[serverName]?.status === "failed") {
        throw new Error(next[serverName]?.error || "MCP server connection failed")
      }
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

function syncMcpClients(store: ReturnType<typeof useAppStateStore>, clients: MCPServerConnection[], tools: ReturnType<typeof toMcpTools>) {
  store.setState((current) => ({
    ...current,
    mcp: {
      ...current.mcp,
      clients,
      tools,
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
      config: {
        ...(configs.get(name) ?? {
        type: "stdio",
        command: name,
        args: [],
        scope: "dynamic",
        }),
        ...(status?.command?.length ? { type: "stdio", command: status.command[0], args: status.command.slice(1) } : {}),
        ...(status?.url ? { type: configs.get(name)?.type === "sse" ? "sse" : "http", url: status.url } : {}),
        ...(status?.scope ? { scope: status.scope } : {}),
      },
      capabilities: Object.fromEntries((status?.capabilities ?? []).map((name) => [name, {}])),
      configPath: status?.configPath,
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
      ...mcpMetadata(value),
    }]]
  }))
}

const metadata = z.object({
  scope: z.enum(["project", "local", "user", "dynamic"]).optional(),
  configPath: z.string().optional(),
  command: z.array(z.string()).optional(),
  url: z.string().optional(),
  capabilities: z.array(z.string()).optional(),
  tools: z.array(z.object({
    name: z.string(), fullName: z.string(), description: z.string(),
    inputSchema: z.object({ type: z.literal("object"), properties: z.record(z.string(), z.unknown()).optional(), required: z.array(z.string()).optional() }).passthrough(),
    annotations: z.object({ readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional(), openWorldHint: z.boolean().optional() }).optional(),
  })).optional(),
})

function mcpMetadata(value: Record<string, unknown>) {
  const result = metadata.safeParse(value)
  return result.success ? result.data : {}
}

function toMcpTools(statuses: Record<string, ClaudeMcpStatus>) {
  return Object.entries(statuses).flatMap(([serverName, status]) => status.status !== "connected" ? [] : (status.tools ?? []).map((tool) => buildTool({
    name: tool.fullName,
    isMcp: true,
    mcpInfo: { serverName, toolName: tool.name },
    userFacingName: () => tool.name,
    description: async () => tool.description,
    prompt: async () => tool.description,
    inputSchema: z.object({}).passthrough(),
    inputJSONSchema: tool.inputSchema,
    maxResultSizeChars: 0,
    renderToolUseMessage: () => null,
    isReadOnly: () => tool.annotations?.readOnlyHint ?? false,
    isDestructive: () => tool.annotations?.destructiveHint ?? false,
    isOpenWorld: () => tool.annotations?.openWorldHint ?? false,
    call: async () => { throw new Error("MCP tools execute through the Stodex server") },
    mapToolResultToToolResultBlockParam: (_result, toolUseID) => ({ type: "tool_result" as const, tool_use_id: toolUseID, content: "" }),
  })))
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
