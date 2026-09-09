import React from 'react'
import { Link, Text } from '../ink.js'

export function MCPServerDialogCopy() {
  return <Text>MCP servers may execute code or access system resources. Tool calls follow your session permissions. Learn more in the{' '}
    <Link url="https://code.claude.com/docs/en/mcp">MCP documentation</Link>.
  </Text>
}
