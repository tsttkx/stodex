/**
 * Local data/service boundary for copied Claude Code presentation components.
 * No Anthropic account, API, telemetry, remote-control, or subscription
 * service is reachable from this module.
 */
export const API_ERROR_MESSAGE_PREFIX = 'API Error'
export const API_TIMEOUT_ERROR_MESSAGE = 'Request timed out'
export const CREDIT_BALANCE_TOO_LOW_ERROR_MESSAGE = 'Credit balance is too low'
export const CUSTOM_OFF_SWITCH_MESSAGE = 'The configured model is temporarily unavailable'
export const ERROR_MESSAGE_USER_ABORT = 'API Error: Request was aborted.'
export const INVALID_API_KEY_ERROR_MESSAGE = 'Not logged in · Please configure a Stodex provider'
export const INVALID_API_KEY_ERROR_MESSAGE_EXTERNAL = 'Invalid API key · Fix provider credentials'
export const NO_RESPONSE_REQUESTED = 'No response requested.'
export const ORG_DISABLED_ERROR_MESSAGE_ENV_KEY = 'The configured provider organization is disabled'
export const ORG_DISABLED_ERROR_MESSAGE_ENV_KEY_WITH_OAUTH = ORG_DISABLED_ERROR_MESSAGE_ENV_KEY
export const PROMPT_TOO_LONG_ERROR_MESSAGE = 'Prompt is too long'
export const TOKEN_REVOKED_ERROR_MESSAGE = 'Provider token revoked · Update provider credentials'

export function startsWithApiErrorPrefix(text: string) {
  return text.startsWith(API_ERROR_MESSAGE_PREFIX) || text.startsWith(`Please run /login · ${API_ERROR_MESSAGE_PREFIX}`)
}

export function isEmptyMessageText(text: string) {
  return text.replace(/<(commit_analysis|context|function_analysis|pr_analysis)>.*?<\/\1>\n?/gs, '').trim() === '' || text.trim() === '(no content)'
}

export function isRateLimitErrorMessage(text: string) {
  return ["You've hit your", "You've used", "You're now using extra usage", "You're close to", "You're out of extra usage"].some((prefix) => text.startsWith(prefix))
}

export function getUpgradeMessage(_level?: string) {
  return null
}

export function getDefaultSonnetModel() {
  return 'another configured model'
}

export function renderModelName(model: string) {
  return model
}

export function isMacOsKeychainLocked() {
  return false
}
