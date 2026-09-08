/**
 * Claude remote-session credential boundary. Stodex never accepts or persists
 * Claude OAuth/API/session credentials; these helpers intentionally resolve to
 * no credentials so copied remote transports stay inert.
 */
export const CCR_OAUTH_TOKEN_PATH = ''
export const CCR_API_KEY_PATH = ''
export const CCR_SESSION_INGRESS_TOKEN_PATH = ''

export function maybePersistTokenForSubprocesses(_path: string, _token: string, _tokenName: string) {}

export function readTokenFromWellKnownFile(_path: string, _tokenName: string) {
  return null
}

export function getOAuthTokenFromFileDescriptor() {
  return null
}

export function getApiKeyFromFileDescriptor() {
  return null
}
