/** Remote/CCR agents are intentionally not part of Stodex. */
export async function checkRemoteAgentEligibility(): Promise<{
  eligible: false
  errors: string[]
}> {
  return { eligible: false, errors: ['Remote agents are disabled in Stodex'] }
}

export function formatPreconditionError(error: string): string {
  return error
}

export function getRemoteTaskSessionUrl(_sessionId: string): string {
  return ''
}

export function registerRemoteAgentTask(): never {
  throw new Error('Remote agents are disabled in Stodex')
}

export async function teleportToRemote(): Promise<null> {
  return null
}
