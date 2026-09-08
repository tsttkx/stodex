/** Local provider boundary. Stodex has no Claude account or subscription. */
export function isClaudeAISubscriber(): boolean {
  return false
}

export function getSubscriptionType(): string | undefined {
  return undefined
}

export function getRateLimitTier(): string | undefined {
  return undefined
}
