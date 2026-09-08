/** Claude account installation is intentionally disabled in Stodex. */
export async function installOAuthTokens(_tokens: unknown): Promise<never> {
  throw new Error('Anthropic OAuth is not available in Stodex')
}
