/**
 * Local Stodex boundary for Claude's official MCP registry.
 *
 * The copied UI can still ask whether a server is official, but Stodex never
 * contacts Anthropic or keeps a remote registry cache.
 */

export async function prefetchOfficialMcpUrls(): Promise<void> {}

export function isOfficialMcpUrl(_normalizedUrl: string): boolean {
  return false
}

export function resetOfficialMcpUrlsForTesting(): void {}
