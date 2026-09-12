import figures from 'figures'
import React, { useEffect, useRef, useState } from 'react'
import type { CommandResultDisplay } from '../../types/command.js'
import { Box, Text } from '../../ink.js'
import { useMcpReconnect, useMcpToggleEnabled } from '../../services/mcp/MCPConnectionManager.js'
import { describeMcpConfigFilePath } from '../../services/mcp/utils.js'
import { errorMessage } from '../../utils/errors.js'
import { capitalize } from '../../utils/stringUtils.js'
import { Select } from '../CustomSelect/index.js'
import { Dialog } from '../design-system/Dialog.js'
import { Spinner } from '../Spinner.js'
import type { StdioServerInfo } from './types.js'
import { handleReconnectError, handleReconnectResult } from './utils/reconnectHelpers.js'

type Props = {
  server: StdioServerInfo
  serverToolsCount: number
  onViewTools: () => void
  onCancel: () => void
  onComplete: (result?: string, options?: { display?: CommandResultDisplay }) => void
  borderless?: boolean
}

// Same actions as Claude's stdio menu; framing and label columns follow the supplied screenshots.
export function MCPStdioServerMenu({ server, serverToolsCount, onViewTools, onCancel, onComplete, borderless = false }: Props) {
  const reconnect = useMcpReconnect()
  const toggle = useMcpToggleEnabled()
  const [pending, setPending] = useState<'reconnect' | 'toggle'>()
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])
  const disabled = server.client.type === 'disabled'
  const connected = server.client.type === 'connected'
  const options = [
    ...(!disabled && serverToolsCount > 0 ? [{ label: 'View tools', value: 'tools' }] : []),
    ...(!disabled ? [{ label: 'Reconnect', value: 'reconnect' }] : []),
    { label: disabled ? 'Enable' : 'Disable', value: 'toggle' },
  ]
  const status = disabled ? <Text color="inactive">{figures.radioOff} disabled</Text>
    : connected ? <Text><Text color="success">{figures.tick}</Text> connected</Text>
    : server.client.type === 'pending' ? <Text dimColor>{figures.radioOff} connecting…</Text>
    : <Text><Text color="error">{figures.cross}</Text> failed</Text>
  return <Dialog title={`${capitalize(server.name)} MCP Server`} onCancel={onCancel} hideBorder={borderless}
    inputGuide={() => <Text>↑/↓ to navigate · Enter to select · Esc to back</Text>} hideInputGuide={Boolean(pending)}>
    {pending ? <Box flexDirection="column" gap={1}>
      <Text>{pending === 'reconnect' ? 'Reconnecting to ' : disabled ? 'Enabling ' : 'Disabling '}<Text bold>{server.name}</Text></Text>
      <Box><Spinner /><Text> {pending === 'reconnect' || disabled ? 'Restarting MCP server process' : 'Stopping MCP server process'}</Text></Box>
      <Text dimColor>This may take a few moments.</Text>
    </Box> : <Box flexDirection="column">
      <Box flexDirection="column">
        <Field label="Status:">{status}</Field>
        <Field label="Command:"><Text dimColor>{server.config.command}</Text></Field>
        {server.config.args?.length > 0 && <Field label="Args:"><Text dimColor>{server.config.args.join(' ')}</Text></Field>}
        <Field label="Config location:"><Text dimColor>{describeMcpConfigFilePath(server.scope, server.name)}</Text></Field>
        {server.client.type === 'connected' && <Text>Capabilities: {Object.keys(server.client.capabilities).filter((key) => ['tools', 'prompts', 'resources'].includes(key)).join(', ') || 'none'}</Text>}
        {connected && serverToolsCount > 0 && <Text>Tools: <Text dimColor>{serverToolsCount} tools</Text></Text>}
      </Box>
      <Box marginTop={1}><Select options={options} onCancel={onCancel} onChange={async (value: string) => {
        if (value === 'tools') return onViewTools()
        setPending(value === 'reconnect' ? 'reconnect' : 'toggle')
        if (value === 'reconnect') {
          await reconnect(server.name).then(
            (result) => { if (mounted.current) onComplete(handleReconnectResult(result, server.name).message) },
            (error) => { if (mounted.current) onComplete(handleReconnectError(error, server.name)) },
          )
          if (mounted.current) setPending(undefined)
          return
        }
        await toggle(server.name).then(() => { if (mounted.current) onCancel() }, (error) => {
          if (mounted.current) onComplete(`Failed to ${disabled ? 'enable' : 'disable'} MCP server '${server.name}': ${errorMessage(error)}`)
        })
        if (mounted.current) setPending(undefined)
      }} /></Box>
    </Box>}
  </Dialog>
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <Box><Box width={18} flexShrink={0}><Text>{label}</Text></Box><Box flexShrink={1}>{children}</Box></Box>
}
