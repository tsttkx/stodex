import type { ConfigScope, MCPServerConnection, McpStdioServerConfig, McpSSEServerConfig, McpHTTPServerConfig, McpClaudeAIProxyServerConfig } from '../../services/mcp/types.js'

type BaseServerInfo = { name: string; client: MCPServerConnection; scope: ConfigScope; isAuthenticated?: boolean }
export type StdioServerInfo = BaseServerInfo & { transport: 'stdio'; config: McpStdioServerConfig }
export type SSEServerInfo = BaseServerInfo & { transport: 'sse'; config: McpSSEServerConfig }
export type HTTPServerInfo = BaseServerInfo & { transport: 'http'; config: McpHTTPServerConfig }
export type ClaudeAIServerInfo = BaseServerInfo & { transport: 'claudeai-proxy'; config: McpClaudeAIProxyServerConfig }
export type ServerInfo = StdioServerInfo | SSEServerInfo | HTTPServerInfo | ClaudeAIServerInfo
export type AgentMcpServerInfo = { name: string; sourceAgents: string[]; transport: 'stdio' | 'http' | 'sse' | 'ws'; command?: string; url?: string; needsAuth: boolean; isAuthenticated?: boolean }
export type MCPViewState = { type: 'list'; defaultTab?: string }
  | { type: 'server-menu' | 'server-tools'; server: ServerInfo }
  | { type: 'server-tool-detail'; server: ServerInfo; toolIndex: number }
  | { type: 'agent-server-menu'; agentServer: AgentMcpServerInfo }
