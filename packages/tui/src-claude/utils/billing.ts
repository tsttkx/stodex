/**
 * Stodex billing boundary for the copied Claude Code UI.
 *
 * Claude's billing helpers are presentation gates around Anthropic account
 * state. Stodex does not use Claude's account, OAuth, or billing services, so
 * the boundary deliberately reports no billing access and keeps only the
 * in-memory test override used by the copied rate-limit UI.
 */
let mockBillingAccessOverride: boolean | null = null

export function hasConsoleBillingAccess() {
  return false
}

export function setMockBillingAccessOverride(value: boolean | null) {
  mockBillingAccessOverride = value
}

export function hasClaudeAiBillingAccess() {
  return mockBillingAccessOverride ?? false
}
