/** Remote session ingress is intentionally disabled in Stodex. */
export async function appendSessionLog(): Promise<boolean> { return false }
export async function getSessionLogs(): Promise<null> { return null }
export async function getTeleportEvents(): Promise<null> { return null }
export async function getSessionLogsViaOAuth(): Promise<null> { return null }
export function clearAllSessions(): void {}
