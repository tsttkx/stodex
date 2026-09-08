/**
 * Stodex authentication boundary. Claude Code UI modules still import these
 * names because they are part of the upstream component graph, but Stodex
 * never reads account credentials, OAuth state, billing, or provider tokens.
 */
export type ApiKeySource = 'none' | 'env' | 'config' | 'helper'
export type OAuthTokens = Record<string, unknown>
export type AccountInfo = Record<string, unknown>

export function isAnthropicAuthEnabled(): boolean { return false }
export function getAuthTokenSource(): null { return null }
export function getAnthropicApiKey(): null { return null }
export function hasAnthropicApiKeyAuth(): boolean { return false }
export function getAnthropicApiKeyWithSource(): { apiKey: null; source: 'none' } {
  return { apiKey: null, source: 'none' }
}
export function getConfiguredApiKeyHelper(): undefined { return undefined }
export function isAwsAuthRefreshFromProjectSettings(): boolean { return false }
export function isAwsCredentialExportFromProjectSettings(): boolean { return false }
export function calculateApiKeyHelperTTL(): number { return 0 }
export function getApiKeyHelperElapsedMs(): number { return 0 }
export async function getApiKeyFromApiKeyHelper(): Promise<null> { return null }
export function getApiKeyFromApiKeyHelperCached(): null { return null }
export function clearApiKeyHelperCache(): void {}
export function prefetchApiKeyFromApiKeyHelperIfSafe(): void {}
export async function refreshAwsAuth(): Promise<boolean> { return false }
export const refreshAndGetAwsCredentials = async (): Promise<null> => null
export function clearAwsCredentialsCache(): void {}
export function isGcpAuthRefreshFromProjectSettings(): boolean { return false }
export async function checkGcpCredentialsValid(): Promise<boolean> { return false }
export async function refreshGcpAuth(): Promise<boolean> { return false }
export const refreshGcpCredentialsIfNeeded = async (): Promise<null> => null
export function clearGcpCredentialsCache(): void {}
export function prefetchGcpCredentialsIfSafe(): void {}
export function prefetchAwsCredentialsAndBedRockInfoIfSafe(): void {}
export function getApiKeyFromConfigOrMacOSKeychain(): null { return null }
export async function saveApiKey(): Promise<void> {}
export function isCustomApiKeyApproved(): boolean { return false }
export async function removeApiKey(): Promise<void> {}
export function saveOAuthTokensIfNeeded(tokens: OAuthTokens): OAuthTokens { return tokens }
export function getClaudeAIOAuthTokens(): null { return null }
export function clearOAuthTokenCache(): void {}
export function handleOAuth401Error(): void {}
export async function getClaudeAIOAuthTokensAsync(): Promise<null> { return null }
export function checkAndRefreshOAuthTokenIfNeeded(): false { return false }
export function isClaudeAISubscriber(): boolean { return false }
export function hasProfileScope(): boolean { return false }
export function is1PApiCustomer(): boolean { return false }
export function getOauthAccountInfo(): undefined { return undefined }
export function isOverageProvisioningAllowed(): boolean { return false }
export function hasOpusAccess(): boolean { return false }
export function getSubscriptionType(): null { return null }
export function isMaxSubscriber(): boolean { return false }
export function isTeamSubscriber(): boolean { return false }
export function isTeamPremiumSubscriber(): boolean { return false }
export function isEnterpriseSubscriber(): boolean { return false }
export function isProSubscriber(): boolean { return false }
export function getRateLimitTier(): null { return null }
export function getSubscriptionName(): string { return 'local' }
export function isUsing3PServices(): boolean { return true }
export function isOtelHeadersHelperFromProjectOrLocalSettings(): boolean { return false }
export function getOtelHeadersFromHelper(): Record<string, string> { return {} }
export function isConsumerSubscriber(): boolean { return false }
export function getAccountInformation(): undefined { return undefined }
export async function validateForceLoginOrg(): Promise<{ valid: false }> { return { valid: false } }
