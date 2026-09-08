/**
 * Local Stodex boundary for Claude's official marketplace startup service.
 *
 * Keep the result shape so copied notification code remains import-compatible,
 * while never reading official config, spawning git, or fetching marketplace
 * data from Anthropic/GCS.
 */

export type OfficialMarketplaceSkipReason =
  | 'already_attempted'
  | 'already_installed'
  | 'policy_blocked'
  | 'git_unavailable'
  | 'gcs_unavailable'
  | 'unknown'

export type OfficialMarketplaceCheckResult = {
  installed: boolean
  skipped: boolean
  reason?: OfficialMarketplaceSkipReason
  configSaveFailed?: boolean
}

export const RETRY_CONFIG = {
  MAX_ATTEMPTS: 10,
  INITIAL_DELAY_MS: 60 * 60 * 1000,
  BACKOFF_MULTIPLIER: 2,
  MAX_DELAY_MS: 7 * 24 * 60 * 60 * 1000,
} as const

export function isOfficialMarketplaceAutoInstallDisabled(): boolean {
  return true
}

export async function checkAndInstallOfficialMarketplace(): Promise<OfficialMarketplaceCheckResult> {
  return { installed: false, skipped: true, reason: 'policy_blocked' }
}
