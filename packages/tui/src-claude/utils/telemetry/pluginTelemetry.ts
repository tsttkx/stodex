export function initializePluginTelemetry(): void {}
export function shutdownPluginTelemetry(): void {}

export function buildPluginTelemetryFields(
  _name: string,
  _marketplace?: string,
  _managedNames: Set<string> | null = null,
) {
  // Stodex has no plugin telemetry sink or event metadata to populate.
  return {}
}

export function buildPluginCommandTelemetryFields(
  _pluginInfo: { pluginManifest: { name: string }; repository: string },
  _managedNames: Set<string> | null = null,
) {
  return {}
}

export function classifyPluginCommandError(_error: unknown) {
  return 'unknown' as const
}
