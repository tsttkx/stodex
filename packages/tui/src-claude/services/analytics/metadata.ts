export type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS = never

export function sanitizeToolNameForAnalytics(
  toolName: string,
): AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  return (toolName.startsWith('mcp__') ? 'mcp_tool' : toolName) as never
}

export function isToolDetailsLoggingEnabled(): boolean {
  return false
}

export function isAnalyticsToolDetailsLoggingEnabled(): boolean {
  return false
}

export function mcpToolDetailsForAnalytics(): Record<string, never> {
  return {}
}

export function extractMcpToolDetails(_toolName: string): undefined {
  return undefined
}

export function extractSkillName(): undefined {
  return undefined
}

export function extractToolInputForTelemetry(): Record<string, never> {
  return {}
}

export function getFileExtensionForAnalytics(
  filePath: string,
): AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS | undefined {
  const name = filePath.replaceAll('\\', '/').split('/').at(-1) ?? ''
  const index = name.lastIndexOf('.')
  if (index <= 0 || index === name.length - 1) return undefined
  return name.slice(index + 1).toLowerCase() as never
}

export function getFileExtensionsFromBashCommand(): undefined {
  return undefined
}

export type EnvContext = Record<string, unknown>
export type ProcessMetrics = Record<string, unknown>
export type EventMetadata = Record<string, unknown>
export type EnrichMetadataOptions = Record<string, unknown>
export async function getEventMetadata(): Promise<EventMetadata> {
  return {}
}
export type FirstPartyEventLoggingCoreMetadata = Record<string, unknown>
export type FirstPartyEventLoggingMetadata = Record<string, unknown>
export function to1PEventFormat(metadata: EventMetadata): EventMetadata {
  return metadata
}
