export function initializePluginTelemetry(): void {}
export function shutdownPluginTelemetry(): void {}

export function buildPluginTelemetryFields(
  _name: string,
  _marketplace?: string,
  _managedNames: Set<string> | null = null,
) {
  return {
    plugin_id_hash: 'stodex-local',
    plugin_scope: 'user-local',
    plugin_name_redacted: 'third-party',
    marketplace_name_redacted: 'third-party',
    is_official_plugin: false,
  }
}

export function buildPluginCommandTelemetryFields(
  pluginInfo: { pluginManifest: { name: string }; repository: string },
  managedNames: Set<string> | null = null,
) {
  const marketplace = pluginInfo.repository.split('@')[1]
  return buildPluginTelemetryFields(pluginInfo.pluginManifest.name, marketplace, managedNames)
}

export function classifyPluginCommandError(_error: unknown) {
  return 'unknown' as const
}
