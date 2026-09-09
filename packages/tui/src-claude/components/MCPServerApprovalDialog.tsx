import React from 'react'
import { getSettings_DEPRECATED, updateSettingsForSource } from '../utils/settings/settings.js'
import { Select } from './CustomSelect/index.js'
import { Dialog } from './design-system/Dialog.js'
import { MCPServerDialogCopy } from './MCPServerDialogCopy.js'

type Choice = 'yes' | 'yes_all' | 'no'

// Claude's original JSX and choices, without generated React compiler caches.
// Stodex supplies onChoice to persist through its MCP server boundary.
export function MCPServerApprovalDialog({ serverName, onDone, onChoice }: {
  serverName: string
  onDone(): void
  onChoice?: (choice: Choice) => void
}) {
  const onChange = (value: Choice) => {
    if (onChoice) {
      onChoice(value)
      return
    }
    const settings = getSettings_DEPRECATED() || {}
    if (value === 'no') {
      updateSettingsForSource('localSettings', {
        disabledMcpjsonServers: [...new Set([...(settings.disabledMcpjsonServers || []), serverName])],
      })
      onDone()
      return
    }
    updateSettingsForSource('localSettings', {
      enabledMcpjsonServers: [...new Set([...(settings.enabledMcpjsonServers || []), serverName])],
      ...(value === 'yes_all' ? { enableAllProjectMcpServers: true } : {}),
    })
    onDone()
  }
  return <Dialog title={`New MCP server found in .mcp.json: ${serverName}`} color="warning" onCancel={() => onChange('no')}>
    <MCPServerDialogCopy />
    <Select options={[
      { label: 'Use this and all future MCP servers in this project', value: 'yes_all' },
      { label: 'Use this MCP server', value: 'yes' },
      { label: 'Continue without using this MCP server', value: 'no' },
    ]} onChange={(value: string) => onChange(value as Choice)} onCancel={() => onChange('no')} />
  </Dialog>
}
