/**
 * Local formatting helpers for copied Claude error-message components.
 *
 * This file deliberately has no transport, auth, telemetry, or remote
 * dependency.  It formats the error object already supplied by Stodex.
 */

const SSL_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_SIGNATURE_FAILURE',
  'CERT_NOT_YET_VALID',
  'CERT_HAS_EXPIRED',
  'CERT_REVOKED',
  'CERT_REJECTED',
  'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_CHAIN_TOO_LONG',
  'PATH_LENGTH_EXCEEDED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'HOSTNAME_MISMATCH',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC',
])

export type ConnectionErrorDetails = {
  code: string
  message: string
  isSSLError: boolean
}

export function extractConnectionErrorDetails(
  error: unknown,
): ConnectionErrorDetails | null {
  let current: unknown = error
  for (let depth = 0; current && depth < 5; depth++) {
    if (
      current instanceof Error &&
      'code' in current &&
      typeof current.code === 'string'
    ) {
      return {
        code: current.code,
        message: current.message,
        isSSLError: SSL_ERROR_CODES.has(current.code),
      }
    }
    if (
      current instanceof Error &&
      'cause' in current &&
      current.cause !== current
    ) {
      current = current.cause
      continue
    }
    break
  }
  return null
}

export function getSSLErrorHint(error: unknown): string | null {
  const details = extractConnectionErrorDetails(error)
  if (!details?.isSSLError) return null
  return `SSL certificate error (${details.code}). Check your configured provider's CA bundle or corporate proxy settings.`
}

function sanitizeMessageHTML(message: string): string {
  if (!message.includes('<!DOCTYPE html') && !message.includes('<html')) {
    return message
  }
  return message.match(/<title>([^<]+)<\/title>/)?.[1]?.trim() ?? ''
}

function nestedErrorMessage(error: unknown): string | null {
  if (!error || typeof error !== 'object' || !('error' in error)) return null
  const outer = (error as { error?: unknown }).error
  if (!outer || typeof outer !== 'object') return null
  const deep = (outer as { error?: unknown }).error
  if (deep && typeof deep === 'object') {
    const message = (deep as { message?: unknown }).message
    if (typeof message === 'string' && message) return sanitizeMessageHTML(message)
  }
  const message = (outer as { message?: unknown }).message
  return typeof message === 'string' && message
    ? sanitizeMessageHTML(message)
    : null
}

export function formatAPIError(error: unknown): string {
  const details = extractConnectionErrorDetails(error)
  if (details?.code === 'ETIMEDOUT') {
    return 'Request timed out. Check your provider connection and proxy settings'
  }
  if (details?.isSSLError) {
    return `Unable to connect: SSL certificate error (${details.code})`
  }

  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
        ? error.message
        : nestedErrorMessage(error)
  if (message === 'Connection error.') {
    return details?.code
      ? `Unable to connect (${details.code})`
      : 'Unable to connect. Check your provider connection'
  }
  return message ? sanitizeMessageHTML(message) || message : 'Provider error'
}

