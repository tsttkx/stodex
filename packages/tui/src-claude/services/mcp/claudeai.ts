import memoize from 'lodash-es/memoize.js'
import type { ScopedMcpServerConfig } from './types.js'

/**
 * Claude Code's UI imports this helper while building the MCP list. Stodex
 * keeps the public shape for compatibility, but does not authenticate with,
 * fetch from, or persist data for any Anthropic-hosted connector.
 */
export const fetchClaudeAIMcpConfigsIfEligible = memoize(
  async (): Promise<Record<string, ScopedMcpServerConfig>> => ({}),
)

export function clearClaudeAIMcpConfigsCache(): void {
  fetchClaudeAIMcpConfigsIfEligible.cache.clear?.()
}

export function markClaudeAiMcpConnected(_name: string): void {}

export function hasClaudeAiMcpEverConnected(_name: string): boolean {
  return false
}
