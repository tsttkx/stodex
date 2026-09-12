/**
 * Stodex authentication boundary. Claude Code UI modules still import these
 * names because they are part of the upstream component graph, but Stodex
 * never reads account credentials, OAuth state, billing, or provider tokens.
 */
import type { AccountInfo } from './config.js'
export type { AccountInfo } from './config.js'
export type ApiKeySource = 'none' | 'ANTHROPIC_API_KEY' | 'apiKeyHelper' | '/login managed key'

// Retain the data contracts used by copied presentation components. These
// types do not enable credential storage or provider authentication.
export type SubscriptionType = 'max' | 'pro' | 'team' | 'enterprise'
export type OAuthTokens = {
  accessToken: string
  refreshToken: string | null
  expiresAt: number | null
  scopes: string[]
  subscriptionType: SubscriptionType | null
  rateLimitTier: string | null
}
export type UserAccountInfo = {
  subscription?: string
  tokenSource?: string
  apiKeySource?: ApiKeySource
  organization?: string
  email?: string
}
export type OrgValidationResult = { valid: true } | { valid: false; message: string }

export function isAnthropicAuthEnabled(): boolean { return false }
export function getAuthTokenSource(): {
  source: 'none' | 'apiKeyHelper' | 'ANTHROPIC_AUTH_TOKEN' | 'CLAUDE_CODE_OAUTH_TOKEN' | 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR' | 'CCR_OAUTH_TOKEN_FILE' | 'claude.ai'
  hasToken: boolean
} { return { source: 'none', hasToken: false } }
export function getAnthropicApiKey(): string | null { return null }
export function hasAnthropicApiKeyAuth(): boolean { return false }
export function getAnthropicApiKeyWithSource(
  _opts?: { skipRetrievingKeyFromApiKeyHelper?: boolean },
): { key: string | null; source: ApiKeySource } {
  return { key: null, source: 'none' }
}
export function getConfiguredApiKeyHelper(): string | undefined { return undefined }
export function isAwsAuthRefreshFromProjectSettings(): boolean { return false }
export function isAwsCredentialExportFromProjectSettings(): boolean { return false }
export function calculateApiKeyHelperTTL(): number { return 0 }
export function getApiKeyHelperElapsedMs(): number { return 0 }
export async function getApiKeyFromApiKeyHelper(_isNonInteractiveSession: boolean): Promise<string | null> { return null }
export function getApiKeyFromApiKeyHelperCached(): string | null { return null }
export function clearApiKeyHelperCache(): void {}
export function prefetchApiKeyFromApiKeyHelperIfSafe(): void {}
export async function refreshAwsAuth(): Promise<boolean> { return false }
export const refreshAndGetAwsCredentials = async (): Promise<{
  accessKeyId: string
  secretAccessKey: string
  sessionToken: string
} | null> => null
export function clearAwsCredentialsCache(): void {}
export function isGcpAuthRefreshFromProjectSettings(): boolean { return false }
export async function checkGcpCredentialsValid(): Promise<boolean> { return false }
export async function refreshGcpAuth(): Promise<boolean> { return false }
export const refreshGcpCredentialsIfNeeded = async (): Promise<null> => null
export function clearGcpCredentialsCache(): void {}
export function prefetchGcpCredentialsIfSafe(): void {}
export function prefetchAwsCredentialsAndBedRockInfoIfSafe(): void {}
export function getApiKeyFromConfigOrMacOSKeychain(): string | null { return null }
export async function saveApiKey(_apiKey: string): Promise<void> {}
export function isCustomApiKeyApproved(_apiKey: string): boolean { return false }
export async function removeApiKey(): Promise<void> {}
export function saveOAuthTokensIfNeeded(_tokens: OAuthTokens): { success: boolean; warning?: string } {
  return { success: false, warning: 'Anthropic OAuth is not available in Stodex' }
}
export function getClaudeAIOAuthTokens(): OAuthTokens | null { return null }
export function clearOAuthTokenCache(): void {}
export async function handleOAuth401Error(_failedAccessToken: string): Promise<boolean> { return false }
export async function getClaudeAIOAuthTokensAsync(): Promise<OAuthTokens | null> { return null }
export async function checkAndRefreshOAuthTokenIfNeeded(_retryCount = 0, _force = false): Promise<boolean> { return false }
export function isClaudeAISubscriber(): boolean { return false }
export function hasProfileScope(): boolean { return false }
export function is1PApiCustomer(): boolean { return false }
export function getOauthAccountInfo(): AccountInfo | undefined { return undefined }
export function isOverageProvisioningAllowed(): boolean { return false }
export function hasOpusAccess(): boolean { return false }
export function getSubscriptionType(): SubscriptionType | null { return null }
export function isMaxSubscriber(): boolean { return false }
export function isTeamSubscriber(): boolean { return false }
export function isTeamPremiumSubscriber(): boolean { return false }
export function isEnterpriseSubscriber(): boolean { return false }
export function isProSubscriber(): boolean { return false }
export function getRateLimitTier(): string | null { return null }
export function getSubscriptionName(): string { return 'local' }
export function isUsing3PServices(): boolean { return true }
export function isOtelHeadersHelperFromProjectOrLocalSettings(): boolean { return false }
export function getOtelHeadersFromHelper(): Record<string, string> { return {} }
export function isConsumerSubscriber(): boolean { return false }
export function getAccountInformation(): UserAccountInfo | undefined { return undefined }
export async function validateForceLoginOrg(): Promise<OrgValidationResult> {
  return { valid: false, message: 'Anthropic OAuth is not available in Stodex' }
}
