import React, { useEffect, useRef } from 'react'
import { MCPSettings } from '../../components/mcp/MCPSettings.js'
import { MCPReconnect } from '../../components/mcp/MCPReconnect.js'
import { useMcpToggleEnabled } from '../../services/mcp/MCPConnectionManager.js'
import { useAppState } from '../../state/AppState.js'
import type { MCPServerConnection } from '../../services/mcp/types.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { Box, Text } from '../../ink.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { Spinner } from '../../components/Spinner.js'

// TODO: This is a hack to get the context value from toggleMcpServer (useContext only works in a component)
// Ideally, all MCP state and functions would be in global state.
function MCPToggle({
  action,
  target,
  onComplete,
}: {
  action: 'enable' | 'disable'
  target: string
  onComplete: (result: string) => void
}): React.ReactNode {
  const mcpClients = useAppState((s: { mcp: { clients: MCPServerConnection[] } }) => s.mcp.clients) as MCPServerConnection[]
  const toggleMcpServer = useMcpToggleEnabled()
  const didRun = useRef(false)
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])

  useEffect(() => {
    if (didRun.current) return
    didRun.current = true

    const isEnabling = action === 'enable'
    const clients = mcpClients.filter(c => c.name !== 'ide')
    const targets = clients.filter(c => target === 'all' || c.name === target)
    const toToggle = targets.filter(c => isEnabling ? c.type === 'disabled' : c.type !== 'disabled')

    if (toToggle.length === 0) {
      onComplete(
        target === 'all'
          ? `All MCP servers are already ${isEnabling ? 'enabled' : 'disabled'}`
          : targets.length ? `MCP server "${target}" already ${isEnabling ? 'enabled' : 'disabled'}` : `MCP server "${target}" not found`,
      )
      return
    }

    void Promise.allSettled(toToggle.map(s => toggleMcpServer(s.name))).then((results) => {
      if (!mounted.current) return
      const failures = results.flatMap((result, index) => result.status === 'rejected' ? [`${toToggle[index]?.name}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`] : [])
      if (failures.length) {
        onComplete(`Failed to ${action} MCP servers: ${failures.join('; ')}`)
        return
      }
      onComplete(
        target === 'all'
          ? `${isEnabling ? 'Enabled' : 'Disabled'} ${toToggle.length} MCP server(s)`
          : `MCP server "${target}" ${isEnabling ? 'enabled' : 'disabled'}`,
      )
    })
  }, [action, target, mcpClients, toggleMcpServer, onComplete])

  return <Dialog title="Manage MCP servers" onCancel={() => onComplete('MCP dialog dismissed')}
    inputGuide={() => <Text>Esc to cancel</Text>}>
    <Box><Spinner /><Text> {action === 'enable' ? 'Enabling' : 'Disabling'} {target === 'all' ? 'MCP servers' : target}…</Text></Box>
  </Dialog>
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  _context: unknown,
  args?: string,
): Promise<React.ReactNode> {
  if (args) {
    const parts = args.trim().split(/\s+/)

    // Allow /mcp no-redirect to bypass the redirect for testing
    if (parts[0] === 'no-redirect') {
      return <MCPSettings onComplete={onDone} />
    }

    if (parts[0] === 'reconnect' && parts[1]) {
      return (
        <MCPReconnect
          serverName={parts.slice(1).join(' ')}
          onComplete={onDone}
        />
      )
    }

    if (parts[0] === 'enable' || parts[0] === 'disable') {
      return (
        <MCPToggle
          action={parts[0]}
          target={parts.length > 1 ? parts.slice(1).join(' ') : 'all'}
          onComplete={onDone}
        />
      )
    }
  }

  // Redirect base /mcp command to /plugins installed tab for ant users
  if ("external" === 'ant') {
    const { PluginSettings } = await import('../plugin/PluginSettings.js')
    return (
      <PluginSettings
        onComplete={onDone}
        args="manage"
        showMcpRedirectMessage
      />
    )
  }

  return <MCPSettings onComplete={onDone} />
}
