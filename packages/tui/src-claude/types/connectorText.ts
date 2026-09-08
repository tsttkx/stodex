import type { ContentBlock } from '@anthropic-ai/sdk/resources/messages.mjs'

/**
 * Claude Code's connector blocks are provider extensions. Stodex does not
 * originate these blocks, but it must preserve them when rendering a
 * transcript returned by a compatible provider.
 */
export type ConnectorTextBlock = ContentBlock & {
  type: 'connector_text'
  connector_text: string
  signature?: string
}

export type ConnectorTextDelta = {
  type: 'connector_text_delta'
  connector_text?: string
  text?: string
  thinking?: string
  signature?: string
}

export function isConnectorTextBlock(value: unknown): value is ConnectorTextBlock {
  if (typeof value !== 'object' || value === null) return false
  const block = value as { type?: unknown; connector_text?: unknown }
  return block.type === 'connector_text' && typeof block.connector_text === 'string'
}
