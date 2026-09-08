import type {
  ReferralCampaign,
  ReferralEligibilityResponse,
  ReferralRedemptionsResponse,
  ReferrerRewardInfo,
} from '../oauth/types.js'

export async function fetchReferralEligibility(
  _campaign: ReferralCampaign = 'claude_code_guest_pass',
): Promise<ReferralEligibilityResponse> {
  throw new Error('Claude referral services are unavailable in Stodex')
}

export async function fetchReferralRedemptions(
  _campaign = 'claude_code_guest_pass',
): Promise<ReferralRedemptionsResponse> {
  throw new Error('Claude referral services are unavailable in Stodex')
}

export function checkCachedPassesEligibility(): {
  eligible: boolean
  needsRefresh: boolean
  hasCache: boolean
} {
  return { eligible: false, needsRefresh: false, hasCache: false }
}

export function formatCreditAmount(reward: ReferrerRewardInfo): string {
  const symbols: Record<string, string> = {
    USD: '$',
    EUR: '€',
    GBP: '£',
    BRL: 'R$',
    CAD: 'CA$',
    AUD: 'A$',
    NZD: 'NZ$',
    SGD: 'S$',
  }
  const amount = reward.amount_minor_units / 100
  return `${symbols[reward.currency] ?? `${reward.currency} `}${amount % 1 === 0 ? amount : amount.toFixed(2)}`
}

export function getCachedReferrerReward(): ReferrerRewardInfo | null {
  return null
}

export function getCachedRemainingPasses(): number | null {
  return null
}

export async function fetchAndStorePassesEligibility(): Promise<ReferralEligibilityResponse | null> {
  return null
}

export async function getCachedOrFetchPassesEligibility(): Promise<ReferralEligibilityResponse | null> {
  return null
}

export async function prefetchPassesEligibility(): Promise<void> {}
