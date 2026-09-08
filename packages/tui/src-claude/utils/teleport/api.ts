/**
 * Remote/Teleport API boundary. Types mirror the copied CCB surface while all
 * operations remain local no-ops; no Claude-hosted endpoint is reachable.
 */
export const CCR_BYOC_BETA = 'ccr-byoc-2025-07-29'

export type SessionStatus = 'requires_action' | 'running' | 'idle' | 'archived'
export type GitSource = { type?: string; url?: string; revision?: string }
export type KnowledgeBaseSource = Record<string, unknown>
export type SessionContextSource = GitSource | KnowledgeBaseSource
export type GitRepositoryOutcome = Record<string, unknown>
export type SessionResource = Record<string, unknown>
export type CodeSession = Record<string, unknown>
export type RemoteMessageContent = Record<string, unknown>

export function isTransientNetworkError() {
  return false
}

export async function prepareApiRequest() {
  throw new Error('Remote sessions are disabled in Stodex')
}

export async function prepareWorkspaceApiRequest() {
  throw new Error('Remote sessions are disabled in Stodex')
}

export function getOAuthHeaders(_accessToken: string) {
  return {}
}

export async function fetchCodeSessionsFromSessionsAPI() {
  return []
}

export async function fetchSession() {
  return null
}

export function getBranchFromSession() {
  return undefined
}

export async function sendEventToRemoteSession() {
  return false
}

export async function updateSessionTitle() {
  return false
}
