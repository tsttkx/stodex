/** No first-party Claude client is shipped in Stodex. */
export async function getAnthropicClient(_options?: unknown): Promise<never> {
  throw new Error('Claude official API services are disabled in Stodex')
}
