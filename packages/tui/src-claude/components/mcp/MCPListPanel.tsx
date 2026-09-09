import figures from 'figures'
import React, { useMemo, useState } from 'react'
import { useTerminalSize } from '@anthropic/ink'
import { useModalOrTerminalSize } from '../../context/modalContext.js'
import { Box, Text, Link } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import { describeMcpConfigFilePath, filterToolsByServer } from '../../services/mcp/utils.js'
import { useAppState } from '../../state/AppState.js'
import { truncateToWidth } from '../../../src-ink/claude/truncate.js'
import { Dialog } from '../design-system/Dialog.js'
import { Spinner } from '../Spinner.js'
import { McpParsingWarnings } from './McpParsingWarnings.js'
import type { AgentMcpServerInfo, ServerInfo } from './types.js'
import type { Tool } from '../../Tool.js'

const SCOPE_ORDER = ['project', 'local', 'user', 'enterprise', 'claudeai', 'dynamic']
const LABELS: Record<string, string> = { project: 'Project MCPs', local: 'Local MCPs', user: 'User MCPs', enterprise: 'Enterprise MCPs', claudeai: 'claude.ai', dynamic: 'Built-in MCPs' }

// Claude's grouped list, with a bounded viewport for the Stodex modal.
export function MCPListPanel({ servers, agentServers = [], onSelectServer, onSelectAgentServer, onComplete }: {
  servers: ServerInfo[]
  agentServers?: AgentMcpServerInfo[]
  onSelectServer: (server: ServerInfo) => void
  onSelectAgentServer?: (server: AgentMcpServerInfo) => void
  onComplete: (result?: string, options?: { display?: 'system' }) => void
  defaultTab?: string
}) {
  const size = useModalOrTerminalSize(useTerminalSize())
  const tools = useAppState((state: { mcp: { tools: Tool[] } }) => state.mcp.tools) as Tool[]
  const preparing = useAppState((state: { mcp: { clients: { name: string }[] } }) => state.mcp.clients.some((client) => client.name !== 'ide')) && servers.length === 0
  const toolCounts = useMemo(() => new Map(servers.map((server) => [server.name, filterToolsByServer(tools, server.name).length])), [servers, tools])
  const [selected, setSelected] = useState<string>()
  const groups = useMemo(() => {
    const groups = new Map<string, { label: string; path?: string; servers: ServerInfo[] }>()
    servers.toSorted((a, b) => SCOPE_ORDER.indexOf(a.scope) - SCOPE_ORDER.indexOf(b.scope) || a.name.localeCompare(b.name)).forEach((server) => {
      const source = describeMcpConfigFilePath(server.scope, server.name)
      const key = `${server.scope}:${source}`
      const group = groups.get(key) ?? { label: LABELS[server.scope] ?? server.scope, path: source, servers: [] }
      group.servers.push(server)
      groups.set(key, group)
    })
    return [...groups.values()]
  }, [servers])
  const entries = groups.flatMap((group) => group.servers.map((server) => ({ key: server.name, server })))
  const agents = agentServers.map((agent) => ({ key: `agent:${agent.name}:${agent.sourceAgents.join(',')}`, agent }))
  const items = [...entries, ...agents]
  const index = Math.max(0, items.findIndex((item) => item.key === selected))
  const rows = groups.flatMap((group) => [
    { key: `heading:${group.label}:${group.path}`, content: <Box paddingLeft={2}><Text>{group.label}</Text><Text dimColor> ({truncateToWidth(group.path ?? '', Math.max(5, size.columns - group.label.length - 10))})</Text></Box> },
    ...group.servers.map((server) => {
      const focused = items[index]?.key === server.name
      const state = server.client.type
      const status = state === 'connected' ? { icon: figures.tick, text: 'connected', color: 'success' }
        : state === 'disabled' ? { icon: figures.radioOff, text: 'disabled', color: 'inactive' }
        : state === 'pending' ? { icon: figures.radioOff, text: 'connecting…', color: 'inactive' }
        : state === 'needs-auth' ? { icon: figures.triangleUpOutline, text: 'needs authentication', color: 'warning' }
        : { icon: figures.cross, text: 'failed', color: 'error' }
      const count = state === 'connected' ? toolCounts.get(server.name) ?? 0 : 0
      return { key: server.name, content: <Box>
        <Text color="suggestion">{focused ? `${figures.pointer} ` : '  '}</Text>
        <Text color={focused ? 'suggestion' : undefined}>{truncateToWidth(server.name, Math.max(5, size.columns - 42))}</Text>
        <Text dimColor> · </Text><Text color={state === 'connected' ? 'success' : state === 'needs-auth' ? 'warning' : state === 'failed' ? 'error' : 'inactive'}>{status.icon} </Text><Text dimColor={!focused}>{status.text}{state === 'connected' ? ` · ${count} ${count === 1 ? 'tool' : 'tools'}` : ''}</Text>
      </Box> }
    }),
  ])
  if (agents.length) {
    rows.push({ key: 'agents', content: <Text>  Agent MCPs</Text> })
    agents.forEach((item) => rows.push({ key: item.key, content: <Text color={items[index]?.key === item.key ? 'suggestion' : undefined}>{items[index]?.key === item.key ? `${figures.pointer} ` : '  '}{item.agent.name} · agent-only</Text> }))
  }
  const count = Math.max(1, size.rows - 10)
  const rowIndex = rows.findIndex((row) => row.key === items[index]?.key)
  const start = Math.max(0, Math.min(rowIndex - Math.floor(count / 2), rows.length - count))
  const cancel = () => onComplete('MCP dialog dismissed', { display: 'system' })
  useKeybindings({
    'confirm:previous': () => setSelected(items[(index + items.length - 1) % items.length]?.key),
    'confirm:next': () => setSelected(items[(index + 1) % items.length]?.key),
    'confirm:yes': () => {
      const item = items[index]
      if (!item) return
      if ('server' in item) onSelectServer(item.server)
      if ('agent' in item) onSelectAgentServer?.(item.agent)
    },
  }, { context: 'Confirmation' })
  if (items.length === 0) return <Dialog title="Manage MCP servers" onCancel={cancel}
    inputGuide={() => <Text>Esc to cancel</Text>}>
    {preparing ? <Box><Spinner /><Text> Loading MCP servers…</Text></Box> : <>
      <Text>No MCP servers configured.</Text>
      <Text dimColor>Please run /doctor if this is unexpected. Otherwise, run `stodex mcp --help` to learn more.</Text>
    </>}
  </Dialog>
  return <Dialog title="Manage MCP servers" subtitle={`${items.length} ${items.length === 1 ? 'server' : 'servers'}`} onCancel={cancel}
    inputGuide={() => <Text>↑/↓ to navigate · Enter to confirm · Esc to cancel</Text>}>
    <McpParsingWarnings />
    <Box flexDirection="column">{rows.slice(start, start + count).map((row) => <Box key={row.key}>{row.content}</Box>)}</Box>
    <Box flexDirection="column">
      {servers.some((server) => server.client.type === 'failed') && <Text dimColor>※ Run stodex --log-level DEBUG to record debug logs</Text>}
      <Text dimColor><Link url="https://code.claude.com/docs/en/mcp" /> for help</Text>
    </Box>
  </Dialog>
}
