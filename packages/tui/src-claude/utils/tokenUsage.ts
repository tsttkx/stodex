import type { AssistantMessage, Message } from '../types/message.js'
import { SYNTHETIC_MESSAGES, SYNTHETIC_MODEL } from './uiMessages.js'

// Shared usage validation for rendering and estimation. Keep provider execution
// imports in tokens.ts so progress rendering does not load the execution engine.
export function getTokenUsage(message: Message) {
  if (
    message?.type === 'assistant' &&
    message.message && typeof message.message === 'object' &&
    'usage' in message.message &&
    !(
      message.message.content?.[0]?.type === 'text' &&
      SYNTHETIC_MESSAGES.has(message.message.content[0].text)
    ) &&
    message.message.model !== SYNTHETIC_MODEL
  ) {
    const usage = message.message.usage
    if (!usage || typeof usage.input_tokens !== 'number' || typeof usage.output_tokens !== 'number') return undefined
    if (![usage.input_tokens, usage.output_tokens].every(value => Number.isFinite(value) && value >= 0)) return undefined
    if ([usage.cache_creation_input_tokens, usage.cache_read_input_tokens].some(value => value != null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0))) return undefined
    // Partial stream usage cannot replace a complete response's context size.
    // Providers may omit cache counters; preserve their additional metadata.
    return {
      ...usage,
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      cache_creation_input_tokens: typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0,
      cache_read_input_tokens: typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : 0,
    }
  }
  return undefined
}

/** Full context size for one API response, including input, cache and output. */
export function getTokenCountFromUsage(usage: AssistantMessage['message']['usage']): number {
  if (!usage) return 0
  return [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens, usage.output_tokens]
    .reduce<number>((sum, value) => sum + (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0), 0)
}
