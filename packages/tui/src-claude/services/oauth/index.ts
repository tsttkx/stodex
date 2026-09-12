/**
 * Anthropic OAuth boundary. The class shape is retained for copied UI imports,
 * but Stodex never starts a listener, opens a browser, exchanges a code, or
 * stores Claude credentials.
 */
import type { OAuthTokens } from '../../utils/auth.js'

export class OAuthService {
  async startOAuthFlow(
    _authURLHandler: (url: string, automaticUrl?: string) => Promise<void>,
    _options?: Record<string, unknown>,
  ): Promise<OAuthTokens> {
    throw new Error('Anthropic OAuth is not available in Stodex')
  }

  handleManualAuthCodeInput(_params: { authorizationCode: string; state: string }) {}

  cleanup() {}
}
