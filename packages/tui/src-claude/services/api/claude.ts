/**
 * Stodex provider boundary for copied Claude presentation code.
 *
 * Claude's source tree references its first-party API from a number of
 * modules that are also imported by UI components.  Those services are not
 * part of Stodex.  Keeping the boundary here makes that exclusion explicit:
 * UI imports can resolve, while an accidental attempt to use an official
 * service fails locally instead of contacting Anthropic.
 */

import type { AssistantMessage, StreamEvent, SystemAPIErrorMessage } from '../../types/message.js'

export function getMaxOutputTokensForModel(_model: string): number {
  return 32_000
}

export function getAPIMetadata(): Record<string, never> {
  return {}
}

export function getExtraBodyParams(): Record<string, never> {
  return {}
}

export function getCacheControl(_options?: unknown): undefined {
  return undefined
}

export async function verifyApiKey(_apiKey: string, _isOAuth: boolean): Promise<boolean> {
  return false
}

export function updateUsage<T extends Record<string, unknown>>(
  usage: T,
  _delta: unknown,
): T {
  return usage
}

export function accumulateUsage<T extends Record<string, unknown>>(
  usage: T,
  _delta: T,
): T {
  return usage
}

export async function queryModelWithoutStreaming(_options: unknown): Promise<AssistantMessage> {
  throw new Error('Claude official API services are disabled in Stodex')
}

export async function queryWithModel(_options: unknown): Promise<AssistantMessage> {
  throw new Error('Claude official API services are disabled in Stodex')
}

export async function queryHaiku(_options: unknown): Promise<AssistantMessage> {
  throw new Error('Claude official API services are disabled in Stodex')
}

export async function* queryModelWithStreaming(_options: unknown): AsyncGenerator<StreamEvent | AssistantMessage | SystemAPIErrorMessage, void> {
  throw new Error('Claude official API services are disabled in Stodex')
}
