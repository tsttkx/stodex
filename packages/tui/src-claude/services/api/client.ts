/** No first-party Claude client is shipped in Stodex. */
import type Anthropic from '@anthropic-ai/sdk'

export async function getAnthropicClient(_options?: unknown): Promise<Anthropic> {
  throw new Error('Claude official API services are disabled in Stodex')
}
